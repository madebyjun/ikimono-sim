use contract::codec::TaggedBytes;
use contract::harness::{check_determinism, state_hash};
use contract::session::{
    BatchEventOutcome, BatchResult, BatchRun, EndReason, PopulationSnapshot, ProgressInfo, SessionFile, SessionMeta, SimChoice,
    SimSnapshotJson, BATCH_KIND, SESSION_KIND,
};
use contract::{Scenario, ScheduledEvent, SimParamsPatch, SimEngine, SimEvent, SimParams, SpeciesRecord, TickStats, SCHEMA_VERSION};
use rayon::prelude::*;
use serde::Serialize;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const USAGE: &str = "usage: sim <command> <scenario.json> [options]
  run    <scenario> [--sim real|dummy] [--seed N] [--ticks N] [--out path]
  batch  <scenario> --seeds A-B [--sim real|dummy] [--ticks N] [--threads N] [--out path]
  record <scenario> [--sim real|dummy] [--seed N] [--ticks N] [--gzip] [--out path]   (a path ending in .gz is gzipped too)
  check  <scenario> [--sim real|dummy] [--seed N] [--ticks N] [--out path]
  every command: --set params.<name>=<value> and --set tuning.<key>=<value>, any number of times";

const RUN_KIND: &str = "ikimono-run";

macro_rules! with_engine_type {
    ($choice:expr, $E:ident => $body:expr) => {
        match $choice {
            SimChoice::Dummy => {
                type $E = dummy::DummyEngine;
                $body
            }
            #[cfg(feature = "real")]
            SimChoice::Real => {
                type $E = sim_core::Engine;
                $body
            }
            #[cfg(not(feature = "real"))]
            SimChoice::Real => Err(String::from(
                "this sim-cli build does not contain the real engine (sim-core); build it with `--features real` or pass `--sim dummy`",
            )),
        }
    };
}

fn choice_name(choice: SimChoice) -> &'static str {
    match choice {
        SimChoice::Real => "real",
        SimChoice::Dummy => "dummy",
    }
}

fn engine_label(choice: SimChoice) -> String {
    format!("sim-cli {} ({})", env!("CARGO_PKG_VERSION"), choice_name(choice))
}

struct Args {
    command: String,
    scenario_path: String,
    sim: SimChoice,
    seed: Option<u32>,
    ticks: Option<u32>,
    seeds: Option<(u32, u32)>,
    threads: Option<usize>,
    gzip: bool,
    out: Option<String>,
    sets: Vec<(String, String)>,
}

enum Failure {
    Usage(String),
    Runtime(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure::Runtime(message)
    }
}

fn parse_number<T: std::str::FromStr>(flag: &str, value: &str) -> Result<T, String> {
    value.parse().map_err(|_| format!("{flag} takes a non-negative integer, got {value:?}"))
}

fn parse_args(raw: &[String]) -> Result<Args, String> {
    let command = raw.first().ok_or("missing command")?.clone();
    if !["run", "batch", "record", "check"].contains(&command.as_str()) {
        return Err(format!("unknown command {command:?}"));
    }
    let mut args = Args {
        command,
        scenario_path: String::new(),
        sim: SimChoice::Real,
        seed: None,
        ticks: None,
        seeds: None,
        threads: None,
        gzip: false,
        out: None,
        sets: Vec::new(),
    };
    let mut positional = Vec::new();
    let mut i = 1;
    while i < raw.len() {
        let flag = raw[i].as_str();
        if !flag.starts_with("--") {
            positional.push(raw[i].clone());
            i += 1;
            continue;
        }
        if flag == "--gzip" {
            args.gzip = true;
            i += 1;
            continue;
        }
        let value = raw.get(i + 1).ok_or_else(|| format!("{flag} needs a value"))?.as_str();
        match flag {
            "--sim" => {
                args.sim = match value {
                    "real" => SimChoice::Real,
                    "dummy" => SimChoice::Dummy,
                    other => return Err(format!("--sim takes real or dummy, got {other:?}")),
                }
            }
            "--seed" => args.seed = Some(parse_number(flag, value)?),
            "--ticks" => args.ticks = Some(parse_number(flag, value)?),
            "--threads" => args.threads = Some(parse_number(flag, value)?),
            "--out" => args.out = Some(value.to_string()),
            "--set" => {
                let (target, text) = value.split_once('=').ok_or_else(|| format!("--set {value}: expected <target>=<value>"))?;
                args.sets.push((target.to_string(), text.to_string()));
            }
            "--seeds" => {
                let (a, b) = value.split_once('-').unwrap_or((value, value));
                let range: (u32, u32) = (parse_number(flag, a)?, parse_number(flag, b)?);
                if range.0 > range.1 {
                    return Err(format!("--seeds {value}: the range is empty"));
                }
                args.seeds = Some(range);
            }
            other => return Err(format!("unknown option {other}")),
        }
        i += 2;
    }
    let allowed: &[&str] = match args.command.as_str() {
        "run" => &["--seed"],
        "batch" => &["--seeds", "--threads"],
        "record" => &["--seed", "--gzip"],
        _ => &["--seed"],
    };
    for (flag, given) in [
        ("--seed", args.seed.is_some()),
        ("--seeds", args.seeds.is_some()),
        ("--threads", args.threads.is_some()),
        ("--gzip", args.gzip),
    ] {
        if given && !allowed.contains(&flag) {
            return Err(format!("{} does not take {flag}", args.command));
        }
    }
    match positional.as_slice() {
        [path] => args.scenario_path = path.clone(),
        [] => return Err("missing scenario path".into()),
        _ => return Err(format!("expected one scenario path, got {positional:?}")),
    }
    if args.command == "batch" && args.seeds.is_none() {
        return Err("batch needs --seeds A-B".into());
    }
    Ok(args)
}

// Why not edit the scenario as untyped JSON: a misspelt name or a value of the wrong type would then surface
// only as a serde error about the whole scenario, or not at all; going through SimParamsPatch names the culprit.
fn apply_sets(scenario: &mut Scenario, sets: &[(String, String)]) -> Result<(), String> {
    for (target, text) in sets {
        let bad = |why: String| format!("--set {target}={text}: {why}");
        if let Some(name) = target.strip_prefix("params.") {
            let value: serde_json::Value =
                serde_json::from_str(text).map_err(|_| bad(format!("{text:?} is not a number, true or false")))?;
            let mut single = serde_json::Map::new();
            single.insert(name.to_string(), value);
            let known = serde_json::to_value(SimParamsPatch::default().apply(dummy::dummy_params()))
                .ok()
                .and_then(|v| v.as_object().map(|o| o.contains_key(name)))
                .unwrap_or(false);
            if !known {
                return Err(bad(format!("params has no field named {name:?}")));
            }
            let patch: SimParamsPatch = serde_json::from_value(serde_json::Value::Object(single))
                .map_err(|e| bad(format!("params.{name} does not take this value ({e})")))?;
            let mut merged = serde_json::to_value(scenario.params.clone().unwrap_or_default()).map_err(|e| bad(e.to_string()))?;
            let addition = serde_json::to_value(&patch).map_err(|e| bad(e.to_string()))?;
            if let (Some(into), Some(from)) = (merged.as_object_mut(), addition.as_object()) {
                into.extend(from.clone());
            }
            scenario.params = Some(serde_json::from_value(merged).map_err(|e| bad(e.to_string()))?);
        } else if let Some(key) = target.strip_prefix("tuning.") {
            let value: f64 = text.parse().ok().filter(|v: &f64| v.is_finite()).ok_or_else(|| bad("tuning values are finite numbers".into()))?;
            if key.is_empty() {
                return Err(bad("the tuning key is empty".into()));
            }
            scenario.tuning.get_or_insert_with(Default::default).insert(key.to_string(), value);
        } else {
            return Err(bad("the target must start with params. or tuning.".into()));
        }
    }
    Ok(())
}

fn load_scenario(args: &Args) -> Result<Scenario, Failure> {
    let text = std::fs::read_to_string(&args.scenario_path).map_err(|e| format!("cannot read {}: {e}", args.scenario_path))?;
    let mut scenario = Scenario::from_json(&text)?;
    if let Some(seed) = args.seed {
        scenario.seed = seed;
    }
    if let Some(ticks) = args.ticks {
        scenario.ticks = ticks;
    }
    apply_sets(&mut scenario, &args.sets).map_err(Failure::Usage)?;
    if scenario.recording.keyframe_interval == 0 || scenario.recording.stats_interval == 0 {
        return Err(Failure::Runtime("recording.keyframeInterval and recording.statsInterval must be at least 1".into()));
    }
    // Why not let an unknown tuning key fail later like any engine error: only the engine knows its tuning keys,
    // and a rejected --set has to end with the usage exit code, not the runtime one.
    if args.sets.iter().any(|(target, _)| target.starts_with("tuning.")) {
        let choice = args.sim;
        with_engine_type!(choice, E => E::new(&scenario).map(|_| ()).map_err(|e| format!("{} engine: {e}", choice_name(choice))))
            .map_err(|e| Failure::Usage(format!("the scenario was rejected after applying --set: {e}")))?;
    }
    Ok(scenario)
}

#[derive(Clone, Copy, PartialEq)]
enum Keyframes {
    Skip,
    Hash,
    Keep,
}

struct Recorded {
    params: SimParams,
    scheduled_events: Vec<ScheduledEvent>,
    end_tick: u32,
    end_reason: EndReason,
    final_hash: String,
    keyframe_hashes: Vec<(u32, String)>,
    keyframes: Vec<SimSnapshotJson>,
    stats: Vec<TickStats>,
    events: Vec<SimEvent>,
    species: Vec<SpeciesRecord>,
}

fn record<E: SimEngine>(scenario: &Scenario, mode: Keyframes) -> Result<Recorded, String> {
    let recording = &scenario.recording;
    let mut engine = E::new(scenario)?;
    let mut keyframe_hashes = Vec::new();
    let mut keyframes = Vec::new();
    let mut keyframe = |engine: &E| {
        if mode == Keyframes::Skip {
            return;
        }
        let state = engine.snapshot();
        keyframe_hashes.push((engine.tick(), state_hash(&state)));
        if mode == Keyframes::Keep {
            keyframes.push(SimSnapshotJson { schema_version: SCHEMA_VERSION, tick: engine.tick(), state: TaggedBytes(state) });
        }
    };
    keyframe(&engine);
    let mut stats = vec![engine.stats()];
    let mut events = Vec::new();
    // Why not `while tick < ticks`: the browser-side recorder (src/reference/inline-session.ts) always steps
    // before it tests for the end, so a scenario with ticks = 0 still records tick 1; the two must agree.
    let end_reason = loop {
        events.extend(engine.step());
        let tick = engine.tick();
        let extinct = engine.is_extinct();
        let last = tick >= scenario.ticks || extinct;
        if tick % recording.stats_interval == 0 || last {
            stats.push(engine.stats());
        }
        if tick % recording.keyframe_interval == 0 {
            keyframe(&engine);
        }
        if last {
            break if extinct { EndReason::Extinct } else { EndReason::Completed };
        }
    };
    Ok(Recorded {
        params: engine.params().clone(),
        scheduled_events: engine.scheduled_events().to_vec(),
        end_tick: engine.tick(),
        end_reason,
        final_hash: state_hash(&engine.snapshot()),
        keyframe_hashes,
        keyframes,
        stats,
        events,
        species: engine.species(),
    })
}

fn record_with(choice: SimChoice, scenario: &Scenario, mode: Keyframes) -> Result<Recorded, String> {
    with_engine_type!(choice, E => record::<E>(scenario, mode).map_err(|e| format!("{} engine: {e}", choice_name(choice))))
}

fn reason_name(reason: EndReason) -> &'static str {
    match reason {
        EndReason::Completed => "completed",
        EndReason::Extinct => "extinct",
        EndReason::Error => "error",
    }
}

fn default_out(command: &str, scenario: &Scenario, suffix: &str) -> String {
    let name: String = scenario.name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    format!("e2e/out/sim-{command}-{name}{suffix}")
}

fn write_json<T: Serialize>(path: &str, value: &T, gzip: bool) -> Result<u64, String> {
    if let Some(dir) = Path::new(path).parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let file = File::create(path).map_err(|e| format!("cannot write {path}: {e}"))?;
    let failed = |e: &dyn std::fmt::Display| format!("cannot write {path}: {e}");
    if gzip {
        let mut writer = flate2::write::GzEncoder::new(BufWriter::new(file), flate2::Compression::default());
        serde_json::to_writer(&mut writer, value).map_err(|e| failed(&e))?;
        writer.finish().and_then(|mut inner| inner.flush()).map_err(|e| failed(&e))?;
    } else {
        let mut writer = BufWriter::new(file);
        serde_json::to_writer(&mut writer, value).map_err(|e| failed(&e))?;
        writer.flush().map_err(|e| failed(&e))?;
    }
    std::fs::metadata(path).map(|m| m.len()).map_err(|e| failed(&e))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunSummary {
    end_tick: u32,
    end_reason: EndReason,
    final_population: u32,
    final_species_alive: u32,
    final_diversity: f64,
    final_hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunResult {
    schema_version: u32,
    kind: &'static str,
    scenario: Scenario,
    sim: SimChoice,
    engine: String,
    params: SimParams,
    scheduled_events: Vec<ScheduledEvent>,
    summary: RunSummary,
    keyframe_hashes: Vec<(u32, String)>,
    stats: Vec<TickStats>,
    events: Vec<SimEvent>,
    species: Vec<SpeciesRecord>,
}

fn cmd_run(args: &Args, scenario: Scenario) -> Result<(), String> {
    let started = Instant::now();
    let rec = record_with(args.sim, &scenario, Keyframes::Hash)?;
    let elapsed = started.elapsed().as_secs_f64();
    let last = rec.stats.last().expect("tick 0 is always sampled");
    let out = args.out.clone().unwrap_or_else(|| default_out("run", &scenario, &format!("-seed{}.json", scenario.seed)));
    let line = format!(
        "run {} seed={} sim={} endTick={} endReason={} population={} species={} diversity={:.4} hash={} {:.2}s",
        scenario.name,
        scenario.seed,
        choice_name(args.sim),
        rec.end_tick,
        reason_name(rec.end_reason),
        last.population,
        last.species_alive,
        last.diversity,
        rec.final_hash,
        elapsed
    );
    let result = RunResult {
        schema_version: SCHEMA_VERSION,
        kind: RUN_KIND,
        summary: RunSummary {
            end_tick: rec.end_tick,
            end_reason: rec.end_reason,
            final_population: last.population,
            final_species_alive: last.species_alive,
            final_diversity: last.diversity,
            final_hash: rec.final_hash,
        },
        scenario,
        sim: args.sim,
        engine: engine_label(args.sim),
        params: rec.params,
        scheduled_events: rec.scheduled_events,
        keyframe_hashes: rec.keyframe_hashes,
        stats: rec.stats,
        events: rec.events,
        species: rec.species,
    };
    write_json(&out, &result, false)?;
    println!("{line} -> {out}");
    Ok(())
}

fn cmd_record(args: &Args, scenario: Scenario) -> Result<(), String> {
    let started = Instant::now();
    let rec = record_with(args.sim, &scenario, Keyframes::Keep)?;
    let simulated = started.elapsed().as_secs_f64();
    let gzip = args.gzip || args.out.as_deref().is_some_and(|p| p.ends_with(".gz"));
    let out = args
        .out
        .clone()
        .unwrap_or_else(|| default_out("record", &scenario, &format!("-seed{}.json{}", scenario.seed, if gzip { ".gz" } else { "" })));
    let file = SessionFile {
        schema_version: SCHEMA_VERSION,
        kind: SESSION_KIND.into(),
        meta: SessionMeta {
            scenario: scenario.clone(),
            params: rec.params,
            scheduled_events: rec.scheduled_events,
            sim: args.sim,
            engine: engine_label(args.sim),
        },
        progress: ProgressInfo {
            computed_tick: rec.end_tick,
            end_tick: scenario.ticks,
            done: true,
            end_reason: Some(rec.end_reason),
            error: None,
        },
        keyframes: rec.keyframes,
        stats: rec.stats,
        events: rec.events,
        species: rec.species,
    };
    let write_started = Instant::now();
    let bytes = write_json(&out, &file, gzip)?;
    println!(
        "record {} seed={} sim={} endTick={} endReason={} keyframes={} stats={} events={} bytes={} sim={:.2}s write={:.2}s -> {out}",
        scenario.name,
        scenario.seed,
        choice_name(args.sim),
        file.progress.computed_tick,
        reason_name(rec.end_reason),
        file.keyframes.len(),
        file.stats.len(),
        file.events.len(),
        bytes,
        simulated,
        write_started.elapsed().as_secs_f64()
    );
    Ok(())
}

fn population_snapshot(s: &TickStats) -> PopulationSnapshot {
    PopulationSnapshot {
        tick: s.tick,
        population: s.population,
        species_alive: s.species_alive,
        diversity: s.diversity,
        trait_sd: s.traits.iter().map(|(name, summary)| (name.clone(), summary.sd)).collect(),
    }
}

// Why not report events the run never reached (extinct, or --ticks shorter than the schedule) with a zero
// minimum: "died before the event" and "killed by the event" would then look the same in the survival counts.
// The same goes for an event whose window holds no stats sample: there is nothing to measure it with.
fn event_outcomes(scheduled: &[ScheduledEvent], stats: &[TickStats]) -> Vec<BatchEventOutcome> {
    let mut outcomes = Vec::new();
    for (i, event) in scheduled.iter().enumerate() {
        let window_end = scheduled.get(i + 1).map(|next| next.start_tick);
        let window: Vec<&TickStats> =
            stats.iter().filter(|s| s.tick >= event.start_tick && window_end.is_none_or(|end| s.tick < end)).collect();
        let Some(lowest) = window.iter().copied().reduce(|low, s| if s.population < low.population { s } else { low }) else {
            continue;
        };
        let before = stats.iter().rev().find(|s| s.tick < event.start_tick);
        let recovered_tick = before.and_then(|b| {
            if lowest.population >= b.population {
                return Some(event.start_tick);
            }
            window.iter().find(|s| s.tick > lowest.tick && s.population >= b.population).map(|s| s.tick)
        });
        outcomes.push(BatchEventOutcome {
            index: event.index,
            spec: event.spec.clone(),
            start_tick: event.start_tick,
            before: before.map(population_snapshot),
            min_population_after: lowest.population,
            min_population_tick: lowest.tick,
            survived: window.last().is_some_and(|s| s.population > 0),
            recovered_tick,
        });
    }
    outcomes
}

fn created_at() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rem) = (secs / 86_400, secs % 86_400);
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn cmd_batch(args: &Args, scenario: Scenario) -> Result<(), String> {
    let (first, last) = args.seeds.expect("checked in parse_args");
    let seeds: Vec<u32> = (first..=last).collect();
    let mut builder = rayon::ThreadPoolBuilder::new();
    if let Some(threads) = args.threads {
        builder = builder.num_threads(threads);
    }
    let pool = builder.build().map_err(|e| format!("cannot start the thread pool: {e}"))?;
    let started = Instant::now();
    let runs: Vec<BatchRun> = pool.install(|| {
        seeds
            .par_iter()
            .map(|&seed| {
                let mut seeded = scenario.clone();
                seeded.seed = seed;
                let rec = record_with(args.sim, &seeded, Keyframes::Skip).map_err(|e| format!("seed {seed}: {e}"))?;
                Ok(BatchRun {
                    seed,
                    end_tick: rec.end_tick,
                    end_reason: rec.end_reason,
                    final_population: rec.stats.last().map_or(0, |s| s.population),
                    events: event_outcomes(&rec.scheduled_events, &rec.stats),
                    stats: rec.stats,
                })
            })
            .collect::<Result<Vec<_>, String>>()
    })?;
    let elapsed = started.elapsed().as_secs_f64();
    let out = args.out.clone().unwrap_or_else(|| default_out("batch", &scenario, &format!("-seeds{first}-{last}.json")));
    let result = BatchResult {
        schema_version: SCHEMA_VERSION,
        kind: BATCH_KIND.into(),
        scenario,
        created_at: created_at(),
        engine: engine_label(args.sim),
        runs,
    };
    write_json(&out, &result, false)?;

    let runs = &result.runs;
    if runs.len() <= 32 {
        for run in runs {
            let events: Vec<String> = run
                .events
                .iter()
                .map(|e| format!("#{}:{}{}", e.index, e.min_population_after, if e.survived { "" } else { "x" }))
                .collect();
            println!(
                "seed={} endTick={} endReason={} population={} events(minPop)=[{}]",
                run.seed,
                run.end_tick,
                reason_name(run.end_reason),
                run.final_population,
                events.join(" ")
            );
        }
    }
    let extinct = runs.iter().filter(|r| r.end_reason == EndReason::Extinct).count();
    let reached: usize = runs.iter().map(|r| r.events.len()).sum();
    let survived: usize = runs.iter().map(|r| r.events.iter().filter(|e| e.survived).count()).sum();
    let mean_population = runs.iter().map(|r| r.final_population as f64).sum::<f64>() / runs.len() as f64;
    println!(
        "batch {} seeds={first}-{last} sim={} runs={} extinct={} eventsSurvived={}/{} meanFinalPopulation={:.1} threads={} {:.2}s -> {out}",
        result.scenario.name,
        choice_name(args.sim),
        runs.len(),
        extinct,
        survived,
        reached,
        mean_population,
        pool.current_num_threads(),
        elapsed
    );
    Ok(())
}

fn cmd_check(args: &Args, scenario: Scenario) -> Result<(), String> {
    let name = choice_name(args.sim);
    let report = with_engine_type!(args.sim, E => check_determinism::<E>(name, &scenario, scenario.ticks).map_err(|e| format!("{name} engine: {e}")))?;
    let out = args.out.clone().unwrap_or_else(|| format!("e2e/out/determinism-cli-{name}.json"));
    if let Some(dir) = Path::new(&out).parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let text = serde_json::to_string_pretty(&report).map_err(|e| format!("cannot serialize the report: {e}"))?;
    std::fs::write(&out, text).map_err(|e| format!("cannot write {out}: {e}"))?;
    for c in &report.checks {
        println!("{} {:<20} {}", if c.passed { "PASS" } else { "FAIL" }, c.name, c.detail);
    }
    println!(
        "check {} sim={name} ticks={} population={} hash={} {} -> {out}",
        report.scenario,
        report.final_tick,
        report.final_population,
        report.final_hash,
        if report.passed { "PASS" } else { "FAIL" }
    );
    if report.passed { Ok(()) } else { Err("determinism check failed".into()) }
}

fn main() {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let args = match parse_args(&raw) {
        Ok(args) => args,
        Err(message) => {
            eprintln!("error: {message}\n{USAGE}");
            std::process::exit(2);
        }
    };
    let result = load_scenario(&args).and_then(|scenario| {
        Ok(match args.command.as_str() {
            "run" => cmd_run(&args, scenario),
            "batch" => cmd_batch(&args, scenario),
            "record" => cmd_record(&args, scenario),
            _ => cmd_check(&args, scenario),
        }?)
    });
    match result {
        Ok(()) => {}
        Err(Failure::Usage(message)) => {
            eprintln!("error: {message}");
            std::process::exit(2);
        }
        Err(Failure::Runtime(message)) => {
            eprintln!("error: {message}");
            std::process::exit(1);
        }
    }
}
