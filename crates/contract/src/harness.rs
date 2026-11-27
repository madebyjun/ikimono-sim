use crate::engine::SimEngine;
use crate::genome::{BRAIN_HIDDEN, GENOME_LENGTH, N_IN, N_OUT, TRAITS};
use crate::types::Scenario;
use serde::Serialize;
use std::collections::BTreeSet;

pub fn state_hash(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub name: &'static str,
    pub passed: bool,
    pub detail: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeterminismReport {
    pub engine: String,
    pub scenario: String,
    pub seed: u32,
    pub requested_ticks: u32,
    pub keyframe_interval: u32,
    pub final_tick: u32,
    pub final_population: u32,
    pub final_hash: String,
    pub keyframe_hashes: Vec<(u32, String)>,
    pub checks: Vec<CheckResult>,
    pub passed: bool,
}

fn check(name: &'static str, failures: Vec<String>, ok_detail: String) -> CheckResult {
    let passed = failures.is_empty();
    let detail = if passed {
        ok_detail
    } else {
        let shown: Vec<_> = failures.iter().take(5).cloned().collect();
        format!("{} failure(s): {}", failures.len(), shown.join("; "))
    };
    CheckResult { name, passed, detail }
}

fn shape_failures<E: SimEngine>(sim: &E) -> Vec<String> {
    let mut out = Vec::new();
    let tick = sim.tick();
    let frame = sim.render_frame();
    let stats = sim.stats();
    let c = &frame.creatures;
    let n = c.count as usize;
    if frame.tick != tick || stats.tick != tick {
        out.push(format!("tick {tick}: frame.tick={} stats.tick={}", frame.tick, stats.tick));
    }
    let lengths = [
        c.id.len(), c.species_id.len(), c.x.len(), c.y.len(), c.hx.len(), c.hy.len(), c.radius.len(),
        c.hue.len(), c.energy.len(), c.age.len(), c.mature.len(), c.sense_range.len(), c.diet.len(),
    ];
    if lengths.iter().any(|len| *len != n) {
        out.push(format!("tick {tick}: creature column lengths {lengths:?} != count {n}"));
    }
    if stats.population as usize != n {
        out.push(format!("tick {tick}: stats.population {} != frame count {n}", stats.population));
    }
    if frame.food.amount.len() != (frame.food.cols * frame.food.rows) as usize {
        out.push(format!("tick {tick}: food amount length != cols*rows"));
    }
    let trait_keys: BTreeSet<&str> = stats.traits.keys().map(String::as_str).collect();
    if trait_keys != TRAITS.iter().copied().collect() {
        out.push(format!("tick {tick}: stats.traits keys {trait_keys:?}"));
    }
    if let Some(&id) = c.id.first() {
        match sim.inspect(id as u32) {
            None => out.push(format!("tick {tick}: inspect({id}) returned None for a live creature")),
            Some(ins) => {
                if ins.id != id as u32 || ins.tick != tick {
                    out.push(format!("tick {tick}: inspect id/tick mismatch"));
                }
                if ins.genome.len() != GENOME_LENGTH
                    || ins.brain.inputs.len() != N_IN
                    || ins.brain.hidden.len() != BRAIN_HIDDEN
                    || ins.brain.outputs.len() != N_OUT
                {
                    out.push(format!("tick {tick}: inspect genome/brain lengths are off"));
                }
            }
        }
    }
    if sim.inspect(u32::MAX).is_some() {
        out.push(format!("tick {tick}: inspect(u32::MAX) returned Some"));
    }
    out
}

pub fn check_determinism<E: SimEngine>(engine: &str, scenario: &Scenario, ticks: u32) -> Result<DeterminismReport, String> {
    let interval = scenario.recording.keyframe_interval.max(1);

    let mut a = E::new(scenario)?;
    let mut hashes = vec![state_hash(&a.snapshot())];
    let mut keyframes: Vec<(u32, Vec<u8>)> = vec![(0, a.snapshot())];
    let mut steps = 0u32;
    let mut tick_failures = Vec::new();
    let mut shape_fails = shape_failures(&a);
    while steps < ticks && !a.is_extinct() {
        a.step();
        steps += 1;
        if a.tick() != steps {
            tick_failures.push(format!("after {steps} steps tick()={}", a.tick()));
        }
        let snap = a.snapshot();
        hashes.push(state_hash(&snap));
        if a.tick() % interval == 0 {
            keyframes.push((a.tick(), snap));
            shape_fails.extend(shape_failures(&a));
        }
    }
    let ran = steps;
    let final_population = a.stats().population;
    let mut checks = vec![check("tickCounter", tick_failures, format!("{ran} steps"))];

    let scheduled = a.scheduled_events();
    let mut schedule_fails = Vec::new();
    for (i, e) in scheduled.iter().enumerate() {
        if e.index as usize != i {
            schedule_fails.push(format!("scheduled[{i}].index = {}", e.index));
        }
        if i > 0 && scheduled[i - 1].start_tick > e.start_tick {
            schedule_fails.push(format!("scheduled[{i}] is not sorted by startTick"));
        }
    }
    checks.push(check("scheduleOrdered", schedule_fails, format!("{} scheduled events", scheduled.len())));
    checks.push(check("observerShapes", shape_fails, format!("{} keyframes inspected", keyframes.len())));

    let mut b = E::new(scenario)?;
    let mut rerun_fails = Vec::new();
    for t in 1..=ran {
        b.step();
        if state_hash(&b.snapshot()) != hashes[t as usize] {
            rerun_fails.push(format!("first divergence at tick {t}"));
            break;
        }
    }
    checks.push(check("sameSeedSameRun", rerun_fails, format!("{ran} ticks identical")));

    let mut c = E::new(scenario)?;
    let mut observer_fails = Vec::new();
    for t in 1..=ran {
        let _ = c.stats();
        let frame = c.render_frame();
        let _ = c.species();
        if let Some(&id) = frame.creatures.id.first() {
            let _ = c.inspect(id as u32);
        }
        let _ = c.snapshot();
        let _ = c.scheduled_events();
        let _ = c.is_extinct();
        c.step();
        if state_hash(&c.snapshot()) != hashes[t as usize] {
            observer_fails.push(format!("observers changed the run at tick {t}"));
            break;
        }
    }
    checks.push(check("observersArePure", observer_fails, "stats/renderFrame/species/inspect/snapshot leave the run unchanged".into()));

    let mut canonical_fails = Vec::new();
    let mut probe = E::new(scenario)?;
    for (tick, bytes) in &keyframes {
        probe.restore(bytes)?;
        if probe.tick() != *tick {
            canonical_fails.push(format!("restore of keyframe {tick} gives tick() {}", probe.tick()));
        }
        if &probe.snapshot() != bytes {
            canonical_fails.push(format!("snapshot(restore(k{tick})) differs from k{tick}"));
        }
    }
    checks.push(check("snapshotCanonical", canonical_fails, format!("{} keyframes round-trip byte-exact", keyframes.len())));

    let mut seek_fails = Vec::new();
    let mut probes: Vec<u32> = Vec::new();
    for (tick, _) in &keyframes {
        for offset in [0, 1, interval / 2, interval - 1] {
            probes.push(tick + offset);
        }
    }
    probes.push(ran);
    probes.retain(|t| *t <= ran);
    probes.sort_unstable();
    probes.dedup();
    for (i, &target) in probes.iter().enumerate() {
        let (kf_tick, kf_bytes) = keyframes.iter().rev().find(|(t, _)| *t <= target).expect("keyframe 0 exists");
        let mut sim = if i % 2 == 0 { E::new(scenario)? } else { std::mem::replace(&mut a, E::new(scenario)?) };
        sim.restore(kf_bytes)?;
        while sim.tick() < target {
            sim.step();
        }
        if state_hash(&sim.snapshot()) != hashes[target as usize] {
            seek_fails.push(format!("seek to {target} from keyframe {kf_tick} ({})", if i % 2 == 0 { "fresh" } else { "dirty" }));
        }
        if i % 2 == 1 {
            a = sim;
        }
    }
    checks.push(check("seekEquivalence", seek_fails, format!("{} probe ticks, fresh and dirty instances", probes.len())));

    let mut idempotent_fails = Vec::new();
    if let Some((kf_tick, kf_bytes)) = keyframes.get(1).or(keyframes.first()) {
        let span = 37.min(ran - kf_tick);
        let mut sim = E::new(scenario)?;
        let mut results = Vec::new();
        for _ in 0..2 {
            sim.restore(kf_bytes)?;
            for _ in 0..span {
                sim.step();
            }
            results.push(state_hash(&sim.snapshot()));
        }
        if results[0] != results[1] || results[0] != hashes[(kf_tick + span) as usize] {
            idempotent_fails.push(format!("restoring keyframe {kf_tick} twice gave different futures"));
        }
    }
    checks.push(check("restoreIsIdempotent", idempotent_fails, "same keyframe restored twice gives the same future".into()));

    let mut seed_fails = Vec::new();
    let compare_at = ran.min(50);
    if compare_at > 0 {
        let mut other = scenario.clone();
        other.seed = scenario.seed.wrapping_add(1);
        let mut d = E::new(&other)?;
        for _ in 0..compare_at {
            d.step();
        }
        if state_hash(&d.snapshot()) == hashes[compare_at as usize] {
            seed_fails.push(format!("seed {} and {} agree at tick {compare_at}", scenario.seed, other.seed));
        }
    }
    checks.push(check("differentSeedDiffers", seed_fails, format!("compared at tick {compare_at}")));

    let passed = checks.iter().all(|c| c.passed);
    Ok(DeterminismReport {
        engine: engine.to_string(),
        scenario: scenario.name.clone(),
        seed: scenario.seed,
        requested_ticks: ticks,
        keyframe_interval: interval,
        final_tick: ran,
        final_population,
        final_hash: hashes[ran as usize].clone(),
        keyframe_hashes: keyframes.iter().map(|(t, b)| (*t, state_hash(b))).collect(),
        checks,
        passed,
    })
}

pub fn run_check_cli<E: SimEngine>(engine: &str) {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut scenario_path = None;
    let mut ticks = None;
    let mut out = format!("e2e/out/determinism-{engine}.json");
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--ticks" => {
                ticks = Some(args[i + 1].parse::<u32>().expect("--ticks takes a number"));
                i += 1;
            }
            "--out" => {
                out = args[i + 1].clone();
                i += 1;
            }
            path => scenario_path = Some(path.to_string()),
        }
        i += 1;
    }
    let scenario_path = scenario_path.expect("usage: determinism <scenario.json> [--ticks N] [--out path]");
    let text = std::fs::read_to_string(&scenario_path).unwrap_or_else(|e| panic!("cannot read {scenario_path}: {e}"));
    let scenario = Scenario::from_json(&text).unwrap_or_else(|e| panic!("{e}"));
    let ticks = ticks.unwrap_or(scenario.ticks);
    let report = check_determinism::<E>(engine, &scenario, ticks).unwrap_or_else(|e| panic!("engine error: {e}"));
    if let Some(dir) = std::path::Path::new(&out).parent() {
        std::fs::create_dir_all(dir).expect("create report directory");
    }
    std::fs::write(&out, serde_json::to_string_pretty(&report).expect("serialize report")).expect("write report");
    for c in &report.checks {
        println!("{} {:<20} {}", if c.passed { "PASS" } else { "FAIL" }, c.name, c.detail);
    }
    println!(
        "{} ticks, population {}, final hash {} -> {out}",
        report.final_tick, report.final_population, report.final_hash
    );
    if !report.passed {
        std::process::exit(1);
    }
}
