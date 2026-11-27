use contract::genome::BRAIN_INPUTS;
use contract::{Scenario, SimEngine};
use sim_core::Engine;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::time::Instant;

const SIGNIFICANCE: f64 = 0.05;
const FOOD: [&str; 3] = ["foodFwd", "foodLeft", "foodHere"];
const OTHER: [&str; 5] = ["otherFwd", "otherLeft", "otherProximity", "otherSizeRatio", "otherHueDiff"];
const TEMPERATURE: [&str; 2] = ["tempStress", "tempAhead"];
const SENSES: [&str; 10] = [
    "foodFwd", "foodLeft", "foodHere", "otherFwd", "otherLeft", "otherProximity", "otherSizeRatio", "otherHueDiff", "tempStress",
    "tempAhead",
];

struct Arm {
    name: &'static str,
    inputs: &'static [&'static str],
    outputs: bool,
    decides: bool,
}

const ARMS: [Arm; 6] = [
    Arm { name: "null", inputs: &[], outputs: false, decides: false },
    Arm { name: "senses", inputs: &SENSES, outputs: false, decides: true },
    Arm { name: "output", inputs: &[], outputs: true, decides: true },
    Arm { name: "food", inputs: &FOOD, outputs: false, decides: false },
    Arm { name: "other", inputs: &OTHER, outputs: false, decides: false },
    Arm { name: "temperature", inputs: &TEMPERATURE, outputs: false, decides: false },
];

struct Args {
    scenario_path: String,
    seeds: Vec<u32>,
    split: u32,
    window: u32,
    out_dir: String,
    tag: Option<String>,
    jobs: Option<usize>,
}

fn usage() -> ! {
    eprintln!("usage: knockout <scenario.json> [--seeds 1-12|1,4,9] [--split 30000] [--window 500] [--out-dir dir] [--tag name] [--jobs N]");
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

fn parse_args() -> Args {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let mut args = Args {
        scenario_path: String::new(),
        seeds: (1..=12).collect(),
        split: 30000,
        window: 500,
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
            "--seeds" => args.seeds = parse_seeds(&value()),
            "--split" => args.split = value().parse().unwrap_or_else(|_| usage()),
            "--window" => args.window = value().parse().unwrap_or_else(|_| usage()),
            "--out-dir" => args.out_dir = value(),
            "--tag" => args.tag = Some(value()),
            "--jobs" => args.jobs = Some(value().parse().unwrap_or_else(|_| usage())),
            flag if flag.starts_with("--") => usage(),
            path => args.scenario_path = path.to_string(),
        }
        i += 1;
    }
    if args.scenario_path.is_empty() || args.seeds.is_empty() || args.window == 0 {
        usage();
    }
    args
}

fn num(v: f64) -> String {
    if v.is_finite() { format!("{v}") } else { "null".into() }
}

fn ratio(a: f64, b: f64) -> f64 {
    if b > 0.0 { a / b } else { 0.0 }
}

fn mask(names: &[&str]) -> u32 {
    names.iter().map(|n| 1u32 << BRAIN_INPUTS.iter().position(|b| b == n).expect("a brain input name")).sum()
}

#[derive(Clone, Copy, Default)]
struct Half {
    members: u32,
    survivors: u32,
    offspring: u32,
}

impl Half {
    fn survival(&self) -> f64 {
        ratio(self.survivors as f64, self.members as f64)
    }

    fn offspring_per_member(&self) -> f64 {
        ratio(self.offspring as f64, self.members as f64)
    }

    fn json(&self) -> String {
        format!(
            "{{\"members\":{},\"survivors\":{},\"offspring\":{},\"survival\":{},\"offspringPerMember\":{}}}",
            self.members,
            self.survivors,
            self.offspring,
            num(self.survival()),
            num(self.offspring_per_member())
        )
    }
}

struct ArmRun {
    intact: Half,
    lesioned: Half,
    population_end: u32,
}

impl ArmRun {
    fn delta_survival(&self) -> f64 {
        self.intact.survival() - self.lesioned.survival()
    }

    fn delta_offspring(&self) -> f64 {
        self.intact.offspring_per_member() - self.lesioned.offspring_per_member()
    }
}

struct SeedRun {
    seed: u32,
    population_at_split: u32,
    arms: Vec<ArmRun>,
}

fn run_arm(scenario: &Scenario, arm: &Arm, snapshot: &[u8], cohort: &BTreeSet<u32>, window: u32) -> Result<ArmRun, String> {
    let mut s = scenario.clone();
    let tuning = s.tuning.get_or_insert_default();
    tuning.insert("lesionInputs".into(), mask(arm.inputs) as f64);
    tuning.insert("lesionOutputs".into(), if arm.outputs { 1.0 } else { 0.0 });
    let mut sim = Engine::new(&s)?;
    sim.restore(snapshot)?;
    let mut newest = cohort.last().copied().unwrap_or(0);
    let mut offspring: BTreeMap<u32, u32> = BTreeMap::new();
    let end = sim.tick() + window;
    while sim.tick() < end && !sim.is_extinct() {
        sim.step();
        let frame = sim.render_frame();
        let mut highest = newest;
        for &id in &frame.creatures.id {
            let id = id as u32;
            if id <= newest {
                continue;
            }
            highest = highest.max(id);
            if let Some((a, b)) = sim.inspect(id).and_then(|c| c.parents) {
                for parent in [a, b] {
                    if cohort.contains(&parent) {
                        *offspring.entry(parent).or_default() += 1;
                    }
                }
            }
        }
        newest = highest;
    }
    let alive: BTreeSet<u32> = sim.render_frame().creatures.id.iter().map(|&id| id as u32).collect();
    let (mut intact, mut lesioned) = (Half::default(), Half::default());
    for &id in cohort {
        let half = if id % 2 == 1 { &mut lesioned } else { &mut intact };
        half.members += 1;
        half.survivors += alive.contains(&id) as u32;
        half.offspring += offspring.get(&id).copied().unwrap_or(0);
    }
    Ok(ArmRun { intact, lesioned, population_end: alive.len() as u32 })
}

fn run_seed(base: &Scenario, seed: u32, split: u32, window: u32) -> Result<SeedRun, String> {
    let mut scenario = base.clone();
    scenario.seed = seed;
    scenario.ticks = split + window;
    scenario.events = None;
    scenario.random_events = None;
    let mut sim = Engine::new(&scenario)?;
    while sim.tick() < split && !sim.is_extinct() {
        sim.step();
    }
    let cohort: BTreeSet<u32> = sim.render_frame().creatures.id.iter().map(|&id| id as u32).collect();
    let mut arms = Vec::new();
    if !cohort.is_empty() {
        let snapshot = sim.snapshot();
        for arm in &ARMS {
            arms.push(run_arm(&scenario, arm, &snapshot, &cohort, window)?);
        }
    }
    Ok(SeedRun { seed, population_at_split: cohort.len() as u32, arms })
}

fn sign_test(positive: u32, negative: u32) -> f64 {
    let n = positive + negative;
    let (mut tail, mut choose) = (0u128, 1u128);
    for i in 0..=n {
        if i >= positive {
            tail += choose;
        }
        choose = choose * (n - i) as u128 / (i + 1) as u128;
    }
    tail as f64 / (1u128 << n) as f64
}

fn median(mut values: Vec<f64>) -> f64 {
    if values.is_empty() {
        return f64::NAN;
    }
    values.sort_by(f64::total_cmp);
    let mid = values.len() / 2;
    if values.len() % 2 == 1 { values[mid] } else { (values[mid - 1] + values[mid]) / 2.0 }
}

struct ArmSummary {
    positive: u32,
    negative: u32,
    ties: u32,
    p: f64,
    reduced: bool,
    median_delta_survival: f64,
    median_delta_offspring: f64,
    mean_intact: f64,
    mean_lesioned: f64,
}

fn summarize(runs: &[&SeedRun], index: usize) -> ArmSummary {
    let deltas: Vec<f64> = runs.iter().map(|r| r.arms[index].delta_survival()).collect();
    let positive = deltas.iter().filter(|d| **d > 0.0).count() as u32;
    let negative = deltas.iter().filter(|d| **d < 0.0).count() as u32;
    let p = sign_test(positive, negative);
    let n = runs.len().max(1) as f64;
    ArmSummary {
        positive,
        negative,
        ties: deltas.len() as u32 - positive - negative,
        p,
        reduced: positive + negative > 0 && p < SIGNIFICANCE,
        median_delta_survival: median(deltas),
        median_delta_offspring: median(runs.iter().map(|r| r.arms[index].delta_offspring()).collect()),
        mean_intact: runs.iter().map(|r| r.arms[index].intact.survival()).sum::<f64>() / n,
        mean_lesioned: runs.iter().map(|r| r.arms[index].lesioned.survival()).sum::<f64>() / n,
    }
}

fn main() {
    let args = parse_args();
    let text = std::fs::read_to_string(&args.scenario_path).unwrap_or_else(|e| panic!("cannot read {}: {e}", args.scenario_path));
    let scenario = Scenario::from_json(&text).unwrap_or_else(|e| panic!("{e}"));
    let tag = args.tag.clone().unwrap_or_else(|| scenario.name.clone());
    let jobs = args.jobs.unwrap_or(args.seeds.len()).clamp(1, args.seeds.len());
    let started = Instant::now();

    // Why not threads inside a run: the contract keeps each run single-threaded; only whole seeds run side by side.
    let mut runs: Vec<SeedRun> = Vec::new();
    for chunk in args.seeds.chunks(jobs) {
        let results: Vec<Result<SeedRun, String>> = std::thread::scope(|scope| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|&seed| scope.spawn({
                    let s = &scenario;
                    move || run_seed(s, seed, args.split, args.window)
                }))
                .collect();
            handles.into_iter().map(|h| h.join().expect("run thread panicked")).collect()
        });
        for r in results {
            runs.push(r.unwrap_or_else(|e| panic!("engine error: {e}")));
        }
    }

    let valid: Vec<&SeedRun> = runs.iter().filter(|r| !r.arms.is_empty()).collect();
    let excluded: Vec<String> = runs.iter().filter(|r| r.arms.is_empty()).map(|r| r.seed.to_string()).collect();
    let summaries: Vec<ArmSummary> = (0..ARMS.len()).map(|i| summarize(&valid, i)).collect();
    let by_name = |name: &str| &summaries[ARMS.iter().position(|a| a.name == name).expect("arm")];
    let method_ok = !by_name("null").reduced;
    let verdict = |name: &str| {
        if !method_ok {
            "inconclusive"
        } else if by_name(name).reduced {
            "reduced"
        } else {
            "notReduced"
        }
    };

    let mut table = String::new();
    writeln!(table, "{:<12} {:>6} {:>8} {:>13} {:>13} {:>8} {:>9}", "arm", "Δ>0/n", "p", "median Δsurv", "median Δkids", "intact", "lesioned").unwrap();
    for (arm, s) in ARMS.iter().zip(&summaries) {
        writeln!(
            table,
            "{:<12} {:>6} {:>8.4} {:>+13.3} {:>+13.3} {:>8.3} {:>9.3}{}",
            arm.name,
            format!("{}/{}", s.positive, s.positive + s.negative),
            s.p,
            s.median_delta_survival,
            s.median_delta_offspring,
            s.mean_intact,
            s.mean_lesioned,
            if s.reduced { "  *" } else { "" }
        )
        .unwrap();
    }
    for r in &runs {
        let mut line = format!("seed {:>3} pop {:>4}", r.seed, r.population_at_split);
        for (arm, a) in ARMS.iter().zip(&r.arms) {
            write!(line, " | {} {:+.3}", arm.name, a.delta_survival()).unwrap();
        }
        println!("{line}");
    }
    print!("{table}");

    let arms_json: Vec<String> = ARMS
        .iter()
        .zip(&summaries)
        .map(|(arm, s)| {
            let inputs: Vec<String> = arm.inputs.iter().map(|n| format!("\"{n}\"")).collect();
            format!(
                "{{\"name\":\"{}\",\"lesionInputs\":[{}],\"lesionOutputs\":{},\"decides\":{},\"positive\":{},\"negative\":{},\"ties\":{},\"pOneSided\":{},\"reduced\":{},\"medianDeltaSurvival\":{},\"medianDeltaOffspring\":{},\"meanIntactSurvival\":{},\"meanLesionedSurvival\":{}}}",
                arm.name,
                inputs.join(","),
                arm.outputs,
                arm.decides,
                s.positive,
                s.negative,
                s.ties,
                num(s.p),
                s.reduced,
                num(s.median_delta_survival),
                num(s.median_delta_offspring),
                num(s.mean_intact),
                num(s.mean_lesioned)
            )
        })
        .collect();
    let runs_json: Vec<String> = runs
        .iter()
        .map(|r| {
            let arms: Vec<String> = ARMS
                .iter()
                .zip(&r.arms)
                .map(|(arm, a)| {
                    format!(
                        "\"{}\":{{\"intact\":{},\"lesioned\":{},\"deltaSurvival\":{},\"deltaOffspring\":{},\"populationEnd\":{}}}",
                        arm.name,
                        a.intact.json(),
                        a.lesioned.json(),
                        num(a.delta_survival()),
                        num(a.delta_offspring()),
                        a.population_end
                    )
                })
                .collect();
            format!("{{\"seed\":{},\"populationAtSplit\":{},\"arms\":{{{}}}}}", r.seed, r.population_at_split, arms.join(","))
        })
        .collect();
    let summary = format!(
        "{{\"kind\":\"ikimono-knockout\",\"scenario\":\"{}\",\"splitTick\":{},\"windowTicks\":{},\"significance\":{SIGNIFICANCE},\"seeds\":[{}],\"excludedSeeds\":[{}],\
\"conclusion\":{{\"nullArmDiffered\":{},\"senses\":\"{}\",\"output\":\"{}\"}},\"arms\":[\n{}\n],\"runs\":[\n{}\n]}}\n",
        scenario.name,
        args.split,
        args.window,
        args.seeds.iter().map(|s| s.to_string()).collect::<Vec<_>>().join(","),
        excluded.join(","),
        !method_ok,
        verdict("senses"),
        verdict("output"),
        arms_json.join(",\n"),
        runs_json.join(",\n")
    );
    std::fs::create_dir_all(&args.out_dir).expect("create output directory");
    let path = format!("{}/knockout-{tag}-summary.json", args.out_dir);
    std::fs::write(&path, summary).expect("write summary");
    println!(
        "senses: {} / output: {}{} ({:.0}s) -> {path}",
        verdict("senses"),
        verdict("output"),
        if excluded.is_empty() { String::new() } else { format!(" / excluded seeds {}", excluded.join(",")) },
        started.elapsed().as_secs_f64()
    );
}
