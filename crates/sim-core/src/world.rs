use crate::tuning::Tuning;
use contract::events::event_end_tick;
use contract::rng::Rng;
use contract::{EnvEventKind, EnvEventSpec, RandomEventsConfig, ScheduledEvent, SimParams};

const FERTILITY_STREAM: u32 = 0x5bd1_e995;
const EVENT_STREAM: u32 = 0x27d4_eb2f;

pub fn wrap(v: f64, max: f64) -> f64 {
    // Why not `%` / rem_euclid on floats: the contract only allows integer remainders.
    let w = v - (v / max).floor() * max;
    if w >= max || w < 0.0 { 0.0 } else { w }
}

pub fn torus_delta(d: f64, max: f64) -> f64 {
    if d > max / 2.0 {
        d - max
    } else if d < -max / 2.0 {
        d + max
    } else {
        d
    }
}

pub fn reflect(v: f64, min: f64, max: f64) -> f64 {
    // Why not a plain clamp: clamping piles mutated values up exactly on the boundary.
    let r = if v < min {
        2.0 * min - v
    } else if v > max {
        2.0 * max - v
    } else {
        v
    };
    r.clamp(min, max)
}

fn smooth(t: f64) -> f64 {
    t * t * (3.0 - 2.0 * t)
}

struct Lattice {
    nx: usize,
    ny: usize,
    values: Vec<f64>,
}

impl Lattice {
    fn new(rng: &mut Rng, nx: usize, ny: usize) -> Lattice {
        Lattice { nx, ny, values: (0..nx * ny).map(|_| rng.next_f64()).collect() }
    }

    fn sample(&self, u: f64, v: f64) -> f64 {
        let fx = u * self.nx as f64;
        let fy = v * self.ny as f64;
        let x0 = (fx.floor() as usize).min(self.nx - 1);
        let y0 = (fy.floor() as usize).min(self.ny - 1);
        let x1 = (x0 + 1) % self.nx;
        let y1 = (y0 + 1) % self.ny;
        let tx = smooth((fx - x0 as f64).clamp(0.0, 1.0));
        let ty = smooth((fy - y0 as f64).clamp(0.0, 1.0));
        let at = |x: usize, y: usize| self.values[y * self.nx + x];
        let top = at(x0, y0) + (at(x1, y0) - at(x0, y0)) * tx;
        let bottom = at(x0, y1) + (at(x1, y1) - at(x0, y1)) * tx;
        top + (bottom - top) * ty
    }
}

pub fn fertility_map(seed: u32, params: &SimParams, tuning: &Tuning, cols: usize, rows: usize) -> Vec<f64> {
    let mut rng = Rng::new(seed ^ FERTILITY_STREAM);
    let nx = ((params.world_width / params.fertility_scale).round() as usize).max(1);
    let ny = ((params.world_height / params.fertility_scale).round() as usize).max(1);
    let coarse = Lattice::new(&mut rng, nx, ny);
    let fine = Lattice::new(&mut rng, nx * 2, ny * 2);
    let mut noise = Vec::with_capacity(cols * rows);
    for row in 0..rows {
        for col in 0..cols {
            let u = ((col as f64 + 0.5) * params.food_cell_size / params.world_width).min(1.0);
            let v = ((row as f64 + 0.5) * params.food_cell_size / params.world_height).min(1.0);
            noise.push((coarse.sample(u, v) + 0.5 * fine.sample(u, v)) / 1.5);
        }
    }
    // Why not fixed noise thresholds: a coarse lattice has few nodes, so the fertile share of the map would swing wildly between seeds.
    let mut sorted = noise.clone();
    sorted.sort_by(f64::total_cmp);
    let quantile = |q: f64| sorted[((q.clamp(0.0, 1.0) * (sorted.len() - 1) as f64) as usize).min(sorted.len() - 1)];
    let low = quantile(tuning.fertility_low);
    let span = (quantile(tuning.fertility_high) - low).max(1e-9);
    let out = noise
        .iter()
        .map(|n| {
            let t = ((n - low) / span).clamp(0.0, 1.0);
            (tuning.fertility_floor + (1.0 - tuning.fertility_floor) * smooth(t)).clamp(0.0, 1.0)
        })
        .collect();
    out
}

fn random_event(rng: &mut Rng, kind: EnvEventKind, at_tick: u32, severity: f64, params: &SimParams, t: &Tuning) -> EnvEventSpec {
    match kind {
        EnvEventKind::TemperatureShift => {
            let sign = if rng.next_f64() < t.event_cold_chance { -1.0 } else { 1.0 };
            let duration = t.event_temp_duration_min + (t.event_temp_duration_max - t.event_temp_duration_min) * severity;
            EnvEventSpec::TemperatureShift {
                at_tick,
                delta: sign * t.event_temp_delta_max * severity,
                ramp_ticks: t.event_temp_ramp.max(1.0) as u32,
                duration_ticks: Some(duration.max(1.0) as u32),
            }
        }
        EnvEventKind::Famine => {
            let duration = t.event_famine_duration_min + (t.event_famine_duration_max - t.event_famine_duration_min) * severity;
            EnvEventSpec::Famine {
                at_tick,
                duration_ticks: duration.max(1.0) as u32,
                food_growth_multiplier: (1.0 - t.event_famine_depth * severity).clamp(0.0, 1.0),
            }
        }
        EnvEventKind::RegionWipe => EnvEventSpec::RegionWipe {
            at_tick,
            x: rng.next_f64() * params.world_width,
            y: rng.next_f64() * params.world_height,
            radius: t.event_wipe_radius_max * severity * params.world_width.min(params.world_height),
        },
    }
}

pub fn schedule(
    seed: u32,
    fixed: &[EnvEventSpec],
    random: Option<&RandomEventsConfig>,
    params: &SimParams,
    tuning: &Tuning,
) -> Vec<ScheduledEvent> {
    let mut all: Vec<(EnvEventSpec, bool)> = fixed.iter().cloned().map(|s| (s, false)).collect();
    if let Some(cfg) = random.filter(|c| !c.kinds.is_empty() && c.mean_interval_ticks > 0) {
        let mut rng = Rng::new(seed ^ EVENT_STREAM);
        let mean = cfg.mean_interval_ticks as f64;
        let mut at = cfg.start_tick as f64;
        loop {
            // Why not exponential gaps: they need ln, which is not bit-identical between native and wasm.
            at += (mean * rng.range(0.5, 1.5)).max(1.0);
            if at >= cfg.end_tick as f64 {
                break;
            }
            let kind = cfg.kinds[rng.below(cfg.kinds.len() as u32) as usize];
            let severity = rng.range(cfg.severity.0, cfg.severity.1).clamp(0.0, 1.0);
            all.push((random_event(&mut rng, kind, at as u32, severity, params, tuning), true));
        }
    }
    all.sort_by_key(|(spec, _)| spec.at_tick());
    all.into_iter()
        .enumerate()
        .map(|(i, (spec, random))| ScheduledEvent {
            index: i as u32,
            start_tick: spec.at_tick(),
            end_tick: event_end_tick(&spec),
            spec,
            random,
        })
        .collect()
}
