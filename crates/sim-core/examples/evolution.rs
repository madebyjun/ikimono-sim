use contract::genome::{Trait, TRAITS};
use contract::{EnvEventSpec, Scenario, ScheduledEvent, SimEngine, SimEvent, SimParamsPatch, TickStats};
use sim_core::Engine;
use std::fmt::Write as _;
use std::time::Instant;

const PINNED_MARGIN: f64 = 0.05;
const START_WINDOW_TICKS: u32 = 2000;
const END_WINDOW_FRACTION: f64 = 0.1;

struct Args {
    scenario_path: String,
    seeds: Option<Vec<u32>>,
    ticks: Option<u32>,
    tuning: Vec<(String, f64)>,
    params: Vec<(String, f64)>,
    out_dir: String,
    tag: Option<String>,
    jobs: Option<usize>,
}

fn usage() -> ! {
    eprintln!(
        "usage: evolution <scenario.json> [--seeds 1-3|1,4,9] [--ticks N] [--set tuningKey=value]... \
         [--param paramKey=value]... [--out-dir dir] [--tag name] [--jobs N]"
    );
    std::process::exit(2);
}

fn parse_seeds(text: &str) -> Vec<u32> {
    let mut seeds = Vec::new();
    for part in text.split(',') {
        match part.split_once('-') {
            Some((a, b)) => {
                let (a, b): (u32, u32) = (a.parse().unwrap_or_else(|_| usage()), b.parse().unwrap_or_else(|_| usage()));
                seeds.extend(a..=b);
            }
            None => seeds.push(part.parse().unwrap_or_else(|_| usage())),
        }
    }
    seeds
}

fn parse_pair(text: &str) -> (String, f64) {
    let (key, value) = text.split_once('=').unwrap_or_else(|| usage());
    (key.to_string(), value.parse().unwrap_or_else(|_| usage()))
}

fn parse_args() -> Args {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let mut args = Args {
        scenario_path: String::new(),
        seeds: None,
        ticks: None,
        tuning: Vec::new(),
        params: Vec::new(),
        out_dir: "e2e/out".into(),
        tag: None,
        jobs: None,
    };
    let mut i = 0;
    while i < raw.len() {
        let flag = raw[i].clone();
        let mut value = || {
            i += 1;
            raw.get(i).cloned().unwrap_or_else(|| usage())
        };
        match flag.as_str() {
            "--seeds" => args.seeds = Some(parse_seeds(&value())),
            "--ticks" => args.ticks = Some(value().parse().unwrap_or_else(|_| usage())),
            "--set" => args.tuning.push(parse_pair(&value())),
            "--param" => args.params.push(parse_pair(&value())),
            "--out-dir" => args.out_dir = value(),
            "--tag" => args.tag = Some(value()),
            "--jobs" => args.jobs = Some(value().parse().unwrap_or_else(|_| usage())),
            flag if flag.starts_with("--") => usage(),
            path => args.scenario_path = path.to_string(),
        }
        i += 1;
    }
    if args.scenario_path.is_empty() {
        usage();
    }
    args
}

fn set_param(patch: &mut SimParamsPatch, key: &str, v: f64) {
    match key {
        "worldWidth" => patch.world_width = Some(v),
        "worldHeight" => patch.world_height = Some(v),
        "foodCellSize" => patch.food_cell_size = Some(v),
        "foodMaxPerCell" => patch.food_max_per_cell = Some(v),
        "foodGrowthRate" => patch.food_growth_rate = Some(v),
        "fertilityScale" => patch.fertility_scale = Some(v),
        "initialPopulation" => patch.initial_population = Some(v as u32),
        "maxPopulation" => patch.max_population = Some(v as u32),
        "rescueUntilTick" => patch.rescue_until_tick = Some(v as u32),
        "rescueMinPopulation" => patch.rescue_min_population = Some(v as u32),
        "baseTemperature" => patch.base_temperature = Some(v),
        "seasonAmplitude" => patch.season_amplitude = Some(v),
        "seasonPeriodTicks" => patch.season_period_ticks = Some(v as u32),
        "latitudeGradient" => patch.latitude_gradient = Some(v),
        "maturityAge" => patch.maturity_age = Some(v as u32),
        "maxAge" => patch.max_age = Some(v as u32),
        "maxTurnRate" => patch.max_turn_rate = Some(v),
        "mutationRate" => patch.mutation_rate = Some(v),
        "mutationScale" => patch.mutation_scale = Some(v),
        "speciesThreshold" => patch.species_threshold = Some(v),
        "speciesRefreshTicks" => patch.species_refresh_ticks = Some(v as u32),
        other => {
            eprintln!("unknown --param key {other}");
            std::process::exit(2);
        }
    }
}

fn num(v: f64) -> String {
    if v.is_finite() { format!("{v}") } else { "null".into() }
}

fn opt(v: Option<u32>) -> String {
    v.map_or("null".into(), |v| v.to_string())
}

struct Sample {
    stats: TickStats,
    creature_ticks: f64,
    patch_focus: f64,
}

#[derive(Clone, Copy, Default)]
struct Foraging {
    from_tick: u32,
    to_tick: u32,
    mean_population: f64,
    intake_per_capita: f64,
    search_efficiency: f64,
    intake_per_distance: f64,
    patch_focus: f64,
    mean_energy: f64,
}

impl Foraging {
    fn json(&self) -> String {
        format!(
            "{{\"fromTick\":{},\"toTick\":{},\"meanPopulation\":{},\"meanEnergy\":{},\"patchFocus\":{},\"intakePerCapita\":{},\"searchEfficiency\":{},\"intakePerDistance\":{}}}",
            self.from_tick,
            self.to_tick,
            num(self.mean_population),
            num(self.mean_energy),
            num(self.patch_focus),
            num(self.intake_per_capita),
            num(self.search_efficiency),
            num(self.intake_per_distance)
        )
    }
}

fn ratio(a: f64, b: f64) -> f64 {
    if b > 0.0 { a / b } else { 0.0 }
}

fn foraging(samples: &[Sample], cells: f64, from_tick: u32, to_tick: u32) -> Option<Foraging> {
    let first = samples.iter().position(|s| s.stats.tick >= from_tick)?;
    let last = samples.iter().rposition(|s| s.stats.tick <= to_tick)?;
    if last <= first {
        return None;
    }
    let (a, b) = (&samples[first], &samples[last]);
    let ticks = (b.stats.tick - a.stats.tick) as f64;
    let creature_ticks = b.creature_ticks - a.creature_ticks;
    let eaten = b.stats.total_food_eaten - a.stats.total_food_eaten;
    let window = &samples[first..=last];
    let food_per_cell = window.iter().map(|s| s.stats.food_standing).sum::<f64>() / window.len() as f64 / cells;
    let intake_per_capita = ratio(eaten, creature_ticks);
    Some(Foraging {
        from_tick: a.stats.tick,
        to_tick: b.stats.tick,
        mean_population: ratio(creature_ticks, ticks),
        intake_per_capita,
        search_efficiency: ratio(intake_per_capita, food_per_cell),
        intake_per_distance: ratio(eaten, b.stats.total_distance - a.stats.total_distance),
        patch_focus: window.iter().map(|s| s.patch_focus).sum::<f64>() / window.len() as f64,
        mean_energy: window.iter().map(|s| s.stats.mean_energy).sum::<f64>() / window.len() as f64,
    })
}

fn patch_focus(sim: &Engine) -> f64 {
    let frame = sim.render_frame();
    let food = &frame.food;
    let world_mean = food.amount.iter().map(|v| *v as f64).sum::<f64>() / food.amount.len().max(1) as f64;
    let c = &frame.creatures;
    let mut under_creatures = 0.0;
    for (x, y) in c.x.iter().zip(&c.y) {
        let col = ((*x as f64 / food.cell_size) as u32).min(food.cols - 1);
        let row = ((*y as f64 / food.cell_size) as u32).min(food.rows - 1);
        under_creatures += food.amount[(row * food.cols + col) as usize] as f64;
    }
    ratio(ratio(under_creatures, c.count as f64), world_mean)
}

struct RunOutput {
    seed: u32,
    json: String,
    csv: String,
    summary_json: String,
    passed: bool,
    line: String,
    wall_seconds: f64,
    ticks_run: u32,
    mean_population: f64,
}

fn event_kind(spec: &EnvEventSpec) -> &'static str {
    match spec {
        EnvEventSpec::TemperatureShift { .. } => "temperatureShift",
        EnvEventSpec::Famine { .. } => "famine",
        EnvEventSpec::RegionWipe { .. } => "regionWipe",
    }
}

fn event_detail(spec: &EnvEventSpec) -> String {
    match *spec {
        EnvEventSpec::TemperatureShift { delta, ramp_ticks, duration_ticks, .. } => {
            format!("\"delta\":{},\"rampTicks\":{ramp_ticks},\"durationTicks\":{}", num(delta), opt(duration_ticks))
        }
        EnvEventSpec::Famine { duration_ticks, food_growth_multiplier, .. } => {
            format!("\"durationTicks\":{duration_ticks},\"foodGrowthMultiplier\":{}", num(food_growth_multiplier))
        }
        EnvEventSpec::RegionWipe { x, y, radius, .. } => {
            format!("\"x\":{},\"y\":{},\"radius\":{}", num(x), num(y), num(radius))
        }
    }
}

fn event_outcomes(samples: &[Sample], scheduled: &[ScheduledEvent], ticks_run: u32) -> String {
    let mut out = Vec::new();
    for (i, e) in scheduled.iter().enumerate() {
        if e.start_tick > ticks_run {
            continue;
        }
        let window_end = scheduled.get(i + 1).map_or(ticks_run, |next| next.start_tick.min(ticks_run));
        let before = samples.iter().rev().find(|s| s.stats.tick < e.start_tick);
        let window: Vec<&Sample> = samples.iter().filter(|s| s.stats.tick >= e.start_tick && s.stats.tick <= window_end).collect();
        let min = window.iter().min_by_key(|s| s.stats.population);
        let before_population = before.map_or(0, |s| s.stats.population);
        let recovered = min.and_then(|m| {
            window.iter().find(|s| s.stats.tick > m.stats.tick && s.stats.population >= before_population).map(|s| s.stats.tick)
        });
        out.push(format!(
            "{{\"index\":{},\"kind\":\"{}\",\"random\":{},\"startTick\":{},\"endTick\":{},{},\"before\":{{\"population\":{},\"diversity\":{},\"speciesAlive\":{}}},\"minPopulationAfter\":{},\"minPopulationTick\":{},\"survived\":{},\"recoveredTick\":{}}}",
            e.index,
            event_kind(&e.spec),
            e.random,
            e.start_tick,
            opt(e.end_tick),
            event_detail(&e.spec),
            before_population,
            num(before.map_or(0.0, |s| s.stats.diversity)),
            before.map_or(0, |s| s.stats.species_alive),
            opt(min.map(|s| s.stats.population)),
            opt(min.map(|s| s.stats.tick)),
            window.last().is_some_and(|s| s.stats.population > 0),
            opt(recovered),
        ));
    }
    format!("[{}]", out.join(","))
}

fn run(base: &Scenario, seed: u32, ticks: u32) -> Result<RunOutput, String> {
    let mut scenario = base.clone();
    scenario.seed = seed;
    scenario.ticks = ticks;
    let interval = scenario.recording.stats_interval.max(1);
    let mut sim = Engine::new(&scenario)?;
    let params = sim.params().clone();
    let cells = (params.world_width / params.food_cell_size).ceil() * (params.world_height / params.food_cell_size).ceil();

    let started = Instant::now();
    let mut samples = vec![Sample { stats: sim.stats(), creature_ticks: 0.0, patch_focus: patch_focus(&sim) }];
    let mut creature_ticks = 0.0;
    let mut species_born = 0u32;
    let mut extinct_tick = None;
    let mut min_after_rescue: Option<(u32, u32)> = None;
    while sim.tick() < ticks && !sim.is_extinct() {
        for event in sim.step() {
            match event {
                SimEvent::SpeciesBorn { .. } => species_born += 1,
                SimEvent::PopulationExtinct { tick } => extinct_tick = Some(tick),
                _ => {}
            }
        }
        let population = sim.population();
        creature_ticks += population as f64;
        if sim.tick() >= params.rescue_until_tick && min_after_rescue.is_none_or(|(p, _)| population < p) {
            min_after_rescue = Some((population, sim.tick()));
        }
        if sim.tick() % interval == 0 || sim.tick() == ticks || sim.is_extinct() {
            samples.push(Sample { stats: sim.stats(), creature_ticks, patch_focus: patch_focus(&sim) });
        }
    }
    let wall_seconds = started.elapsed().as_secs_f64();
    let ticks_run = sim.tick();
    let first = &samples[0].stats;
    let last = &samples[samples.len() - 1].stats;

    let mut csv = String::from(
        "tick,population,speciesAlive,diversity,meanEnergy,meanAge,meanGeneration,foodStanding,temperatureGlobal,totalBirths,totalDeaths,totalImmigrants,intakePerCapita,searchEfficiency,intakePerDistance,patchFocus",
    );
    for t in TRAITS {
        write!(csv, ",{t}Mean,{t}Sd").unwrap();
    }
    csv.push('\n');
    let mut series = Vec::with_capacity(samples.len());
    for (i, s) in samples.iter().enumerate() {
        let f = if i == 0 { Foraging::default() } else { foraging(&samples[i - 1..=i], cells, 0, u32::MAX).unwrap_or_default() };
        let st = &s.stats;
        write!(
            csv,
            "{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{}",
            st.tick, st.population, st.species_alive, st.diversity, st.mean_energy, st.mean_age, st.mean_generation,
            st.food_standing, st.temperature_global, st.total_births, st.total_deaths, st.total_immigrants,
            f.intake_per_capita, f.search_efficiency, f.intake_per_distance, s.patch_focus
        )
        .unwrap();
        let mut traits = Vec::new();
        for t in TRAITS {
            let summary = st.traits[t];
            write!(csv, ",{},{}", summary.mean, summary.sd).unwrap();
            traits.push(format!("\"{t}\":{{\"mean\":{},\"sd\":{}}}", num(summary.mean), num(summary.sd)));
        }
        csv.push('\n');
        series.push(format!(
            "{{\"tick\":{},\"population\":{},\"speciesAlive\":{},\"diversity\":{},\"meanEnergy\":{},\"meanGeneration\":{},\"foodStanding\":{},\"temperatureGlobal\":{},\"totalBirths\":{},\"totalDeaths\":{},\"totalImmigrants\":{},\"intakePerCapita\":{},\"searchEfficiency\":{},\"intakePerDistance\":{},\"patchFocus\":{},\"traits\":{{{}}}}}",
            st.tick, st.population, st.species_alive, num(st.diversity), num(st.mean_energy), num(st.mean_generation),
            num(st.food_standing), num(st.temperature_global), st.total_births, st.total_deaths, st.total_immigrants,
            num(f.intake_per_capita), num(f.search_efficiency), num(f.intake_per_distance), num(s.patch_focus), traits.join(",")
        ));
    }

    let start_len = START_WINDOW_TICKS.min(ticks / 10).max(interval);
    let end_len = ((ticks as f64 * END_WINDOW_FRACTION) as u32).max(interval);
    let start = foraging(&samples, cells, 0, start_len).unwrap_or_default();
    let end = foraging(&samples, cells, ticks_run.saturating_sub(end_len), ticks_run).unwrap_or_default();
    let scheduled = sim.scheduled_events().to_vec();
    let before_events = scheduled
        .first()
        .filter(|e| e.start_tick > start_len + interval && e.start_tick <= ticks_run)
        .and_then(|e| foraging(&samples, cells, e.start_tick.saturating_sub(end_len).max(start_len), e.start_tick - 1));

    let immigrants_after_rescue = last.total_immigrants
        - samples.iter().rev().find(|s| s.stats.tick <= params.rescue_until_tick).map_or(0, |s| s.stats.total_immigrants);
    let survived = ticks_run == ticks && last.population > 0;
    let self_sustained = survived && ticks > params.rescue_until_tick;
    // Why not always compare the last window: scheduled events perturb it, so it would measure the event rather than the foragers.
    let evolved = before_events.unwrap_or(end);
    let intake_improved = evolved.intake_per_capita > start.intake_per_capita;
    let search_improved = evolved.search_efficiency > start.search_efficiency;
    let focus_improved = evolved.patch_focus > start.patch_focus;

    let mut trait_rows = Vec::new();
    let mut pinned = Vec::new();
    for t in Trait::ALL {
        let (min, max) = (t.range().0 as f64, t.range().1 as f64);
        let (a, b) = (first.traits[t.name()], last.traits[t.name()]);
        let position = (b.mean - min) / (max - min);
        let checked = !matches!(t, Trait::Diet | Trait::Hue);
        let is_pinned = checked && last.population > 0 && !(PINNED_MARGIN..=1.0 - PINNED_MARGIN).contains(&position);
        if is_pinned {
            pinned.push(format!("\"{}\"", t.name()));
        }
        trait_rows.push(format!(
            "\"{}\":{{\"min\":{},\"max\":{},\"startMean\":{},\"startSd\":{},\"endMean\":{},\"endSd\":{},\"endPosition\":{},\"checked\":{},\"pinned\":{}}}",
            t.name(), num(min), num(max), num(a.mean), num(a.sd), num(b.mean), num(b.sd), num(position), checked, is_pinned
        ));
    }
    let traits_free = pinned.is_empty() && last.population > 0;
    let passed = self_sustained && focus_improved && traits_free;

    let tuning: Vec<String> = scenario.tuning.iter().flatten().map(|(k, v)| format!("\"{k}\":{}", num(*v))).collect();
    let summary_json = format!(
        "{{\"seed\":{seed},\"requestedTicks\":{ticks},\"finalTick\":{ticks_run},\"extinctTick\":{},\"passed\":{passed},\
\"checks\":{{\"selfSustained\":{self_sustained},\"intakePerCapitaImproved\":{intake_improved},\"patchFocusImproved\":{focus_improved},\"searchEfficiencyImproved\":{search_improved},\"traitsNotPinned\":{traits_free}}},\
\"population\":{{\"start\":{},\"end\":{},\"rescueUntilTick\":{},\"minAfterRescue\":{},\"minAfterRescueTick\":{},\"immigrantsTotal\":{},\"immigrantsAfterRescue\":{immigrants_after_rescue},\"births\":{},\"deaths\":{},\"deathsByCause\":{{\"starvation\":{},\"oldAge\":{},\"temperature\":{},\"wipe\":{},\"predation\":{}}},\"meanGenerationEnd\":{},\"maxGenerationEnd\":{}}},\
\"diversity\":{{\"start\":{},\"end\":{}}},\"species\":{{\"atStart\":{},\"aliveAtEnd\":{},\"bornDuringRun\":{species_born}}},\
\"foraging\":{{\"start\":{},\"beforeFirstEvent\":{},\"end\":{}}},\
\"pinnedTraits\":[{}],\"traits\":{{{}}},\"events\":{}}}",
        opt(extinct_tick),
        first.population,
        last.population,
        params.rescue_until_tick,
        opt(min_after_rescue.map(|m| m.0)),
        opt(min_after_rescue.map(|m| m.1)),
        last.total_immigrants,
        last.total_births,
        last.total_deaths,
        last.deaths_by_cause.starvation,
        last.deaths_by_cause.old_age,
        last.deaths_by_cause.temperature,
        last.deaths_by_cause.wipe,
        last.deaths_by_cause.predation,
        num(last.mean_generation),
        last.max_generation,
        num(first.diversity),
        num(last.diversity),
        first.species_alive,
        last.species_alive,
        start.json(),
        before_events.map_or("null".into(), |f| f.json()),
        end.json(),
        pinned.join(","),
        trait_rows.join(","),
        event_outcomes(&samples, &scheduled, ticks_run),
    );
    let json = format!(
        "{{\"kind\":\"ikimono-evolution\",\"scenario\":\"{}\",\"tuning\":{{{}}},\"statsInterval\":{interval},\"summary\":{summary_json},\"series\":[\n{}\n]}}\n",
        scenario.name,
        tuning.join(","),
        series.join(",\n")
    );
    let mean_population = ratio(creature_ticks, ticks_run as f64);
    let line = format!(
        "seed {seed:>3} {} tick {ticks_run:>6} pop {:>4} (min after rescue {:>4}) species {:>3} div {:.3}->{:.3} gen {:>5.1} | intake/cap {:.4}->{:.4} focus {:.3}->{:.3} | size {:.1} speed {:.2} sense {:.0} tol {:.1} thr {:.2} inv {:.2} pick {:.2}{}",
        if passed { "PASS" } else { "FAIL" },
        last.population,
        min_after_rescue.map_or(0, |m| m.0),
        last.species_alive,
        first.diversity,
        last.diversity,
        last.mean_generation,
        start.intake_per_capita,
        evolved.intake_per_capita,
        start.patch_focus,
        evolved.patch_focus,
        last.traits["size"].mean,
        last.traits["maxSpeed"].mean,
        last.traits["senseRange"].mean,
        last.traits["tempTolerance"].mean,
        last.traits["reproThreshold"].mean,
        last.traits["offspringInvestment"].mean,
        last.traits["matePickiness"].mean,
        if pinned.is_empty() { String::new() } else { format!(" pinned [{}]", pinned.join(",")) },
    );
    Ok(RunOutput { seed, json, csv, summary_json, passed, line, wall_seconds, ticks_run, mean_population })
}

fn main() {
    let args = parse_args();
    let text = std::fs::read_to_string(&args.scenario_path).unwrap_or_else(|e| panic!("cannot read {}: {e}", args.scenario_path));
    let mut scenario = Scenario::from_json(&text).unwrap_or_else(|e| panic!("{e}"));
    for (key, value) in &args.tuning {
        scenario.tuning.get_or_insert_default().insert(key.clone(), *value);
    }
    for (key, value) in &args.params {
        set_param(scenario.params.get_or_insert_default(), key, *value);
    }
    let ticks = args.ticks.unwrap_or(scenario.ticks);
    let seeds = args.seeds.clone().unwrap_or_else(|| (0..3).map(|k| scenario.seed.wrapping_add(k)).collect());
    let jobs = args.jobs.unwrap_or(seeds.len()).clamp(1, seeds.len().max(1));
    let tag = args.tag.clone().unwrap_or_else(|| scenario.name.clone());

    // Why not threads inside a run: the contract keeps each run single-threaded; only whole seeds run side by side.
    let mut outputs: Vec<RunOutput> = Vec::new();
    for chunk in seeds.chunks(jobs) {
        let results: Vec<Result<RunOutput, String>> = std::thread::scope(|scope| {
            let handles: Vec<_> = chunk.iter().map(|&seed| scope.spawn({ let s = &scenario; move || run(s, seed, ticks) })).collect();
            handles.into_iter().map(|h| h.join().expect("run thread panicked")).collect()
        });
        for r in results {
            let r = r.unwrap_or_else(|e| panic!("engine error: {e}"));
            println!("{}", r.line);
            outputs.push(r);
        }
    }

    std::fs::create_dir_all(&args.out_dir).expect("create output directory");
    for r in &outputs {
        let base = format!("{}/evolution-{tag}-seed{}", args.out_dir, r.seed);
        std::fs::write(format!("{base}.json"), &r.json).expect("write run json");
        std::fs::write(format!("{base}.csv"), &r.csv).expect("write run csv");
    }
    let passed = outputs.iter().all(|r| r.passed);
    let tuning: Vec<String> = scenario.tuning.iter().flatten().map(|(k, v)| format!("\"{k}\":{}", num(*v))).collect();
    let summary = format!(
        "{{\"kind\":\"ikimono-evolution-summary\",\"scenario\":\"{}\",\"ticks\":{ticks},\"tuning\":{{{}}},\
\"criteria\":{{\"pinnedMargin\":{PINNED_MARGIN},\"startWindowTicks\":{START_WINDOW_TICKS},\"endWindowFraction\":{END_WINDOW_FRACTION}}},\
\"passed\":{passed},\"runs\":[\n{}\n]}}\n",
        scenario.name,
        tuning.join(","),
        outputs.iter().map(|r| r.summary_json.clone()).collect::<Vec<_>>().join(",\n")
    );
    let summary_path = format!("{}/evolution-{tag}-summary.json", args.out_dir);
    std::fs::write(&summary_path, summary).expect("write summary");

    let perf: Vec<String> = outputs
        .iter()
        .map(|r| {
            format!(
                "{{\"seed\":{},\"ticks\":{},\"wallSeconds\":{},\"ticksPerSecond\":{},\"meanPopulation\":{}}}",
                r.seed,
                r.ticks_run,
                num(r.wall_seconds),
                num(ratio(r.ticks_run as f64, r.wall_seconds)),
                num(r.mean_population)
            )
        })
        .collect();
    // Why not inside the summary: wall-clock numbers would stop the summary from being byte-identical between runs.
    std::fs::write(
        format!("{}/evolution-{tag}-perf.json", args.out_dir),
        format!("{{\"kind\":\"ikimono-evolution-perf\",\"jobs\":{jobs},\"runs\":[{}]}}\n", perf.join(",")),
    )
    .expect("write perf");
    for r in &outputs {
        println!(
            "seed {:>3} {:.0} ticks/s at mean population {:.0}",
            r.seed,
            ratio(r.ticks_run as f64, r.wall_seconds),
            r.mean_population
        );
    }
    println!("{} -> {summary_path}", if passed { "PASS" } else { "FAIL" });
    if !passed {
        std::process::exit(1);
    }
}
