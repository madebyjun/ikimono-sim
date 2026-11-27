mod grid;
pub mod tuning;
mod world;

use contract::bytes::{ByteReader, ByteWriter};
use contract::events::{is_active, latitude_offset, season_offset_at, temperature_offset_at};
use contract::genome::{
    hue_diff, softsign, Genome, Trait, B1_OFFSET, B2_OFFSET, BRAIN_HIDDEN, GENOME_LENGTH, N_IN, N_OUT, W1_OFFSET, W2_OFFSET,
};
use contract::rng::Rng;
use contract::{
    BrainActivity, CreatureColumns, CreatureInspection, DeathCause, DeathCounts, EnvEventSpec, FoodLayer, RenderFrame,
    Scenario, ScheduledEvent, SimEngine, SimEvent, SimParams, SpeciesRecord, TickStats, TraitSummary,
};
use grid::Grid;
use std::collections::BTreeMap;
use tuning::Tuning;
use world::{reflect, torus_delta, wrap};

const NONE: u32 = u32::MAX;
const DIVERSITY_SAMPLE: usize = 40;
const GRID_TARGET: f64 = 40.0;
const N_SELECTED_TRAITS: f64 = 9.0;

pub fn default_params() -> SimParams {
    SimParams {
        world_width: 1200.0,
        world_height: 800.0,
        food_cell_size: 20.0,
        food_max_per_cell: 10.0,
        food_growth_rate: 0.006,
        fertility_scale: 300.0,
        initial_population: 300,
        max_population: 1500,
        rescue_until_tick: 2000,
        rescue_min_population: 80,
        base_temperature: 20.0,
        season_amplitude: 4.0,
        season_period_ticks: 6000,
        latitude_gradient: 20.0,
        maturity_age: 200,
        max_age: 1500,
        max_turn_rate: 0.3,
        mutation_rate: 0.1,
        mutation_scale: 0.05,
        species_threshold: 0.2,
        species_refresh_ticks: 500,
        predation_enabled: false,
    }
}

#[derive(Clone)]
struct Creature {
    id: u32,
    x: f64,
    y: f64,
    hx: f64,
    hy: f64,
    energy: f64,
    age: u32,
    generation: u32,
    parent_a: u32,
    parent_b: u32,
    species: u32,
    cooldown: u32,
    genome: Genome,
}

impl Creature {
    fn gene(&self, t: Trait) -> f64 {
        self.genome[t.gene()] as f64
    }
}

#[derive(Clone)]
struct LiveSpecies {
    id: u32,
    count: u32,
    representative: Genome,
}

#[derive(Clone)]
struct State {
    tick: u32,
    rng: Rng,
    next_id: u32,
    creatures: Vec<Creature>,
    food: Vec<f64>,
    live: Vec<LiveSpecies>,
    records: Vec<SpeciesRecord>,
    total_births: u32,
    total_immigrants: u32,
    total_food_eaten: f64,
    total_distance: f64,
    deaths: DeathCounts,
    extinct_announced: bool,
    rescue_ended_announced: bool,
}

struct World {
    params: SimParams,
    tuning: Tuning,
    cols: usize,
    rows: usize,
    capacity: Vec<f64>,
    scheduled: Vec<ScheduledEvent>,
}

pub struct Engine {
    world: World,
    state: State,
    grid: Grid,
    outputs: Vec<[f64; N_OUT]>,
    causes: Vec<Option<DeathCause>>,
    mated: Vec<bool>,
}

fn think(g: &Genome, inputs: &[f64; N_IN]) -> ([f64; BRAIN_HIDDEN], [f64; N_OUT]) {
    let mut hidden = [0.0; BRAIN_HIDDEN];
    for (h, out) in hidden.iter_mut().enumerate() {
        let row = &g[W1_OFFSET + h * N_IN..W1_OFFSET + (h + 1) * N_IN];
        let mut sum = g[B1_OFFSET + h] as f64;
        for (w, x) in row.iter().zip(inputs) {
            sum += *w as f64 * x;
        }
        *out = softsign(sum);
    }
    let mut outputs = [0.0; N_OUT];
    for (o, out) in outputs.iter_mut().enumerate() {
        let row = &g[W2_OFFSET + o * BRAIN_HIDDEN..W2_OFFSET + (o + 1) * BRAIN_HIDDEN];
        let mut sum = g[B2_OFFSET + o] as f64;
        for (w, x) in row.iter().zip(&hidden) {
            sum += *w as f64 * x;
        }
        *out = softsign(sum);
    }
    (hidden, outputs)
}

fn random_heading(rng: &mut Rng) -> (f64, f64) {
    loop {
        // Why not an angle: turning it into a vector needs sin/cos.
        let x = rng.range(-1.0, 1.0);
        let y = rng.range(-1.0, 1.0);
        let len2 = x * x + y * y;
        if len2 > 1e-6 && len2 <= 1.0 {
            let len = len2.sqrt();
            return (x / len, y / len);
        }
    }
}

impl World {
    fn temperature_global(&self, tick: u32) -> f64 {
        let p = &self.params;
        let mut t = p.base_temperature + season_offset_at(p.season_amplitude, p.season_period_ticks, tick);
        for e in &self.scheduled {
            t += temperature_offset_at(&e.spec, tick);
        }
        t
    }

    fn temperature_at(&self, t_global: f64, y: f64) -> f64 {
        t_global + latitude_offset(self.params.latitude_gradient, y, self.params.world_height)
    }

    fn max_energy(&self, c: &Creature) -> f64 {
        let size = c.gene(Trait::Size);
        self.tuning.energy_per_size2 * size * size
    }

    fn radius(&self, c: &Creature) -> f64 {
        let growth = (c.age as f64 / self.params.maturity_age as f64).min(1.0);
        c.gene(Trait::Size) * (0.5 + 0.5 * growth)
    }

    fn mature(&self, c: &Creature) -> bool {
        c.age >= self.params.maturity_age
    }

    fn cell_of(&self, x: f64, y: f64) -> usize {
        let col = ((x / self.params.food_cell_size) as usize).min(self.cols - 1);
        let row = ((y / self.params.food_cell_size) as usize).min(self.rows - 1);
        row * self.cols + col
    }

    fn food_centroid(&self, food: &[f64], x: f64, y: f64, range: f64) -> (f64, f64) {
        let cs = self.params.food_cell_size;
        let (cols, rows) = (self.cols as i64, self.rows as i64);
        let row0 = ((y - range) / cs - 0.5).ceil() as i64;
        let row1 = (((y + range) / cs - 0.5).floor() as i64).min(row0 + rows - 1);
        let r2 = range * range;
        let (mut total, mut sx, mut sy) = (0.0, 0.0, 0.0);
        for row in row0..=row1 {
            let dy = (row as f64 + 0.5) * cs - y;
            let rest = r2 - dy * dy;
            if rest < 0.0 {
                continue;
            }
            let half = rest.sqrt();
            let col0 = ((x - half) / cs - 0.5).ceil() as i64;
            let col1 = (((x + half) / cs - 0.5).floor() as i64).min(col0 + cols - 1);
            let base = (row.rem_euclid(rows) * cols) as usize;
            let mut col = col0.rem_euclid(cols) as usize;
            let mut dx = (col0 as f64 + 0.5) * cs - x;
            let mut row_total = 0.0;
            for _ in col0..=col1 {
                let f = food[base + col];
                row_total += f;
                sx += f * dx;
                dx += cs;
                col += 1;
                if col == self.cols {
                    col = 0;
                }
            }
            total += row_total;
            sy += row_total * dy;
        }
        if total > 0.0 { (sx / total / range, sy / total / range) } else { (0.0, 0.0) }
    }

    fn inputs(&self, st: &State, i: usize, other: Option<usize>, t_global: f64) -> [f64; N_IN] {
        let p = &self.params;
        let c = &st.creatures[i];
        let range = c.gene(Trait::SenseRange);
        let (lx, ly) = (c.hy, -c.hx);
        let (fx, fy) = self.food_centroid(&st.food, c.x, c.y, range);
        let mut inputs = [0.0; N_IN];
        inputs[0] = fx * c.hx + fy * c.hy;
        inputs[1] = fx * lx + fy * ly;
        inputs[2] = st.food[self.cell_of(c.x, c.y)] / p.food_max_per_cell;
        if let Some(j) = other {
            let o = &st.creatures[j];
            let dx = torus_delta(o.x - c.x, p.world_width);
            let dy = torus_delta(o.y - c.y, p.world_height);
            let (size, other_size) = (c.gene(Trait::Size), o.gene(Trait::Size));
            inputs[3] = (dx * c.hx + dy * c.hy) / range;
            inputs[4] = (dx * lx + dy * ly) / range;
            inputs[5] = 1.0 - (dx * dx + dy * dy).sqrt() / range;
            inputs[6] = (other_size - size) / (other_size + size);
            inputs[7] = hue_diff(c.genome[Trait::Hue.gene()], o.genome[Trait::Hue.gene()]) as f64;
        }
        let tolerance = c.gene(Trait::TempTolerance);
        let here = self.temperature_at(t_global, c.y);
        let ahead = self.temperature_at(t_global, wrap(c.y + c.hy * range, p.world_height));
        inputs[8] = c.energy / self.max_energy(c);
        inputs[9] = ((here - c.gene(Trait::OptimalTemp)) / tolerance).clamp(-1.0, 1.0);
        inputs[10] = ((ahead - here) / tolerance).clamp(-1.0, 1.0);
        let mask = self.tuning.lesion_inputs as u32;
        if mask != 0 && lesioned(c) {
            for (k, v) in inputs.iter_mut().enumerate() {
                if mask >> k & 1 == 1 {
                    *v = 0.0;
                }
            }
        }
        inputs
    }

    fn brain(&self, c: &Creature, inputs: &[f64; N_IN]) -> ([f64; BRAIN_HIDDEN], [f64; N_OUT]) {
        let (hidden, outputs) = think(&c.genome, inputs);
        if self.tuning.lesion_outputs != 0.0 && lesioned(c) { (hidden, [0.0; N_OUT]) } else { (hidden, outputs) }
    }

    fn nearest_by_scan(&self, st: &State, i: usize) -> Option<usize> {
        let c = &st.creatures[i];
        let range = c.gene(Trait::SenseRange);
        let mut best: Option<(f64, usize)> = None;
        for (j, o) in st.creatures.iter().enumerate() {
            if j == i {
                continue;
            }
            let dx = torus_delta(o.x - c.x, self.params.world_width);
            let dy = torus_delta(o.y - c.y, self.params.world_height);
            let d2 = dx * dx + dy * dy;
            if d2 <= range * range && best.is_none_or(|b| (d2, j) < b) {
                best = Some((d2, j));
            }
        }
        best.map(|b| b.1)
    }

    fn distance(&self, a: &Genome, b: &Genome) -> f64 {
        let mut traits = 0.0;
        for t in Trait::ALL {
            let d = match t {
                Trait::Diet => continue,
                Trait::Hue => hue_diff(a[t.gene()], b[t.gene()]) as f64,
                _ => {
                    let (min, max) = t.range();
                    (a[t.gene()] - b[t.gene()]) as f64 / (max - min) as f64
                }
            };
            traits += d * d;
        }
        let span = 2.0 * self.tuning.brain_weight_limit;
        let mut brain = 0.0;
        for (x, y) in a[W1_OFFSET..].iter().zip(&b[W1_OFFSET..]) {
            let d = (*x - *y) as f64 / span;
            brain += d * d;
        }
        let brain_genes = (GENOME_LENGTH - W1_OFFSET) as f64;
        (self.tuning.dist_trait_weight * traits / N_SELECTED_TRAITS + self.tuning.dist_brain_weight * brain / brain_genes).sqrt()
    }

    fn random_genome(&self, rng: &mut Rng, local_temperature: f64) -> Genome {
        let mut g = [0f32; GENOME_LENGTH];
        for t in Trait::ALL {
            let (min, max) = (t.range().0 as f64, t.range().1 as f64);
            g[t.gene()] = match t {
                Trait::Diet => 0.0,
                Trait::OptimalTemp => {
                    reflect(local_temperature + rng.normal() * self.tuning.initial_temp_spread, min, max) as f32
                }
                Trait::MatePickiness => rng.range(min, self.tuning.initial_pickiness_max.clamp(min, max)) as f32,
                _ => rng.range(min, max) as f32,
            };
        }
        let scale = self.tuning.brain_init_scale.min(self.tuning.brain_weight_limit);
        for w in g.iter_mut().skip(W1_OFFSET) {
            *w = rng.range(-scale, scale) as f32;
        }
        g
    }

    fn child_genome(&self, rng: &mut Rng, a: &Genome, b: &Genome) -> Genome {
        let p = &self.params;
        let mut g = [0f32; GENOME_LENGTH];
        let limit = self.tuning.brain_weight_limit;
        for (i, gene) in g.iter_mut().enumerate() {
            if i == Trait::Diet.gene() {
                continue;
            }
            let mut v = (if rng.below(2) == 0 { a[i] } else { b[i] }) as f64;
            if rng.next_f64() < p.mutation_rate {
                let noise = rng.normal() * p.mutation_scale;
                v = if i == Trait::Hue.gene() {
                    let h = v + noise;
                    h - h.floor()
                } else if i < W1_OFFSET {
                    let (min, max) = (Trait::ALL[i].range().0 as f64, Trait::ALL[i].range().1 as f64);
                    reflect(v + noise * (max - min), min, max)
                } else {
                    reflect(v + noise * 2.0 * limit, -limit, limit)
                };
            }
            *gene = v as f32;
        }
        if g[Trait::Hue.gene()] >= 1.0 {
            g[Trait::Hue.gene()] = 0.0;
        }
        g
    }

    fn assign_species(
        &self,
        st: &mut State,
        genome: &Genome,
        parents: Option<(u32, u32)>,
        founder: u32,
        tick: u32,
        events: &mut Vec<SimEvent>,
    ) -> u32 {
        let mut best: Option<(f64, usize)> = None;
        for (index, s) in st.live.iter().enumerate() {
            if parents.is_some_and(|(a, b)| s.id != a && s.id != b) {
                continue;
            }
            let d = self.distance(genome, &s.representative);
            if best.is_none_or(|(bd, _)| d < bd) {
                best = Some((d, index));
            }
        }
        if let Some((d, index)) = best {
            if d <= self.params.species_threshold {
                st.live[index].count += 1;
                return st.live[index].id;
            }
        }
        let id = st.records.len() as u32 + 1;
        let parent_id = parents.and(best).map(|(_, index)| st.live[index].id);
        st.live.push(LiveSpecies { id, count: 1, representative: *genome });
        st.records.push(SpeciesRecord {
            id,
            parent_id,
            born_tick: tick,
            extinct_tick: None,
            hue: genome[Trait::Hue.gene()],
            founder_id: founder,
        });
        if tick > 0 {
            events.push(SimEvent::SpeciesBorn { tick, species_id: id, parent_species_id: parent_id });
        }
        id
    }

    fn spawn_random(&self, st: &mut State, tick: u32, events: &mut Vec<SimEvent>) {
        let p = &self.params;
        let x = st.rng.next_f64() * p.world_width;
        let y = st.rng.next_f64() * p.world_height;
        let (hx, hy) = random_heading(&mut st.rng);
        let local = self.temperature_at(self.temperature_global(tick), y);
        let genome = self.random_genome(&mut st.rng, local);
        let max_initial_age = (p.max_age as f64 * self.tuning.initial_age_spread.clamp(0.0, 1.0)) as u32;
        let age = if max_initial_age > 0 { st.rng.below(max_initial_age) } else { 0 };
        let id = st.next_id;
        st.next_id += 1;
        let species = self.assign_species(st, &genome, None, id, tick, events);
        let mut c = Creature { id, x, y, hx, hy, energy: 0.0, age, generation: 0, parent_a: 0, parent_b: 0, species, cooldown: 0, genome };
        c.energy = self.max_energy(&c) * self.tuning.initial_energy.clamp(0.01, 1.0);
        st.creatures.push(c);
    }

    fn can_mate(&self, c: &Creature) -> bool {
        let max_energy = self.max_energy(c);
        // Why not let the fee push energy below zero: the parent would linger for a tick with negative energy in stats and inspect.
        let affordable = c.energy * (1.0 - c.gene(Trait::OffspringInvestment)) > self.tuning.mate_cost * max_energy;
        self.mature(c) && c.cooldown == 0 && c.energy >= c.gene(Trait::ReproThreshold) * max_energy && affordable
    }
}

// Why not lesion a randomly drawn half: a per-creature flag would have to live in the snapshot, while id parity is fixed for life and unrelated to traits or place.
fn lesioned(c: &Creature) -> bool {
    c.id % 2 == 1
}

fn accepts(a: &Creature, b: &Creature) -> bool {
    let diff = hue_diff(a.genome[Trait::Hue.gene()], b.genome[Trait::Hue.gene()]) as f64;
    diff <= 1.0 - a.gene(Trait::MatePickiness) && diff <= 1.0 - b.gene(Trait::MatePickiness)
}

fn live_index(live: &[LiveSpecies], id: u32) -> usize {
    live.binary_search_by_key(&id, |s| s.id).expect("a living creature's species is alive")
}

impl Engine {
    pub fn population(&self) -> u32 {
        self.state.creatures.len() as u32
    }

    pub fn tuning(&self) -> &Tuning {
        &self.world.tuning
    }

    fn sense_and_think(&mut self) {
        let (w, st) = (&self.world, &self.state);
        self.grid.build(st.creatures.iter().map(|c| (c.x, c.y)));
        let t_global = w.temperature_global(st.tick);
        self.outputs.clear();
        for (i, c) in st.creatures.iter().enumerate() {
            let range = c.gene(Trait::SenseRange);
            let other = self.grid.nearest(i, range, |j| {
                let o = &st.creatures[j];
                let dx = torus_delta(o.x - c.x, w.params.world_width);
                let dy = torus_delta(o.y - c.y, w.params.world_height);
                dx * dx + dy * dy
            });
            self.outputs.push(w.brain(c, &w.inputs(st, i, other, t_global)).1);
        }
    }

    fn mate(&mut self, tick: u32, events: &mut Vec<SimEvent>) {
        let (w, st) = (&self.world, &mut self.state);
        let p = &w.params;
        let n = st.creatures.len();
        if n >= p.max_population as usize {
            return;
        }
        self.grid.build(st.creatures.iter().map(|c| (c.x, c.y)));
        self.mated.clear();
        self.mated.resize(n, false);
        for i in 0..n {
            if st.creatures.len() >= p.max_population as usize {
                break;
            }
            if self.mated[i] || !w.can_mate(&st.creatures[i]) {
                continue;
            }
            let a = &st.creatures[i];
            let radius_a = w.radius(a);
            let mut best: Option<(f64, usize)> = None;
            self.grid.for_each_near(i, 1, |j| {
                if j == i || j >= n || self.mated[j] {
                    return;
                }
                let b = &st.creatures[j];
                let dx = torus_delta(b.x - a.x, p.world_width);
                let dy = torus_delta(b.y - a.y, p.world_height);
                let d2 = dx * dx + dy * dy;
                let reach = radius_a + w.radius(b);
                if d2 < reach * reach && best.is_none_or(|x| (d2, j) < x) && w.can_mate(b) && accepts(a, b) {
                    best = Some((d2, j));
                }
            });
            let Some((_, j)) = best else { continue };
            self.mated[i] = true;
            self.mated[j] = true;

            let (a, b) = (&st.creatures[i], &st.creatures[j]);
            let genome = w.child_genome(&mut st.rng, &a.genome, &b.genome);
            let (hx, hy) = random_heading(&mut st.rng);
            let (a, b) = (&st.creatures[i], &st.creatures[j]);
            let id = st.next_id;
            let mut child = Creature {
                id,
                x: wrap(a.x + torus_delta(b.x - a.x, p.world_width) / 2.0, p.world_width),
                y: wrap(a.y + torus_delta(b.y - a.y, p.world_height) / 2.0, p.world_height),
                hx,
                hy,
                energy: 0.0,
                age: 0,
                generation: a.generation.max(b.generation) + 1,
                parent_a: a.id,
                parent_b: b.id,
                species: 0,
                cooldown: 0,
                genome,
            };
            let give_a = a.gene(Trait::OffspringInvestment) * a.energy;
            let give_b = b.gene(Trait::OffspringInvestment) * b.energy;
            // Why not let the surplus vanish: a child that cannot hold the gift would make generous parents pay for nothing.
            let fit = (w.max_energy(&child) / (give_a + give_b)).min(1.0);
            child.energy = (give_a + give_b) * fit;
            let parent_species = (a.species, b.species);
            st.next_id += 1;
            let cooldown = w.tuning.mate_cooldown.max(0.0) as u32;
            let fee = w.tuning.mate_cost.max(0.0);
            st.creatures[i].energy -= give_a * fit + fee * w.max_energy(&st.creatures[i]);
            st.creatures[i].cooldown = cooldown;
            st.creatures[j].energy -= give_b * fit + fee * w.max_energy(&st.creatures[j]);
            st.creatures[j].cooldown = cooldown;
            child.species = w.assign_species(st, &child.genome, Some(parent_species), id, tick, events);
            st.creatures.push(child);
            st.total_births += 1;
        }
    }
}

impl SimEngine for Engine {
    fn new(scenario: &Scenario) -> Result<Self, String> {
        let params = scenario.params.clone().unwrap_or_default().apply(default_params());
        let tuning = Tuning::from_map(scenario.tuning.as_ref())?;
        let positive = [
            ("worldWidth", params.world_width),
            ("worldHeight", params.world_height),
            ("foodCellSize", params.food_cell_size),
            ("foodMaxPerCell", params.food_max_per_cell),
            ("fertilityScale", params.fertility_scale),
            ("seasonPeriodTicks", params.season_period_ticks as f64),
            ("maturityAge", params.maturity_age as f64),
            ("maxAge", params.max_age as f64),
            ("tuning.energyPerSize2", tuning.energy_per_size2),
            ("tuning.brainWeightLimit", tuning.brain_weight_limit),
        ];
        for (name, value) in positive {
            if !(value.is_finite() && value > 0.0) {
                return Err(format!("{name} must be positive"));
            }
        }
        let cols = (params.world_width / params.food_cell_size).ceil() as usize;
        let rows = (params.world_height / params.food_cell_size).ceil() as usize;
        let fertility = world::fertility_map(scenario.seed, &params, &tuning, cols, rows);
        let capacity: Vec<f64> = fertility.iter().map(|f| f * params.food_max_per_cell).collect();
        let scheduled = world::schedule(
            scenario.seed,
            scenario.events.as_deref().unwrap_or(&[]),
            scenario.random_events.as_ref(),
            &params,
            &tuning,
        );
        let state = State {
            tick: 0,
            rng: Rng::new(scenario.seed),
            next_id: 1,
            creatures: Vec::new(),
            food: capacity.iter().map(|c| c * tuning.initial_food.clamp(0.0, 1.0)).collect(),
            live: Vec::new(),
            records: Vec::new(),
            total_births: 0,
            total_immigrants: 0,
            total_food_eaten: 0.0,
            total_distance: 0.0,
            deaths: DeathCounts::default(),
            extinct_announced: false,
            rescue_ended_announced: false,
        };
        let grid = Grid::new(params.world_width, params.world_height, GRID_TARGET);
        let world = World { params, tuning, cols, rows, capacity, scheduled };
        let mut engine = Engine { world, state, grid, outputs: Vec::new(), causes: Vec::new(), mated: Vec::new() };
        let mut unused = Vec::new();
        for _ in 0..engine.world.params.initial_population {
            engine.world.spawn_random(&mut engine.state, 0, &mut unused);
        }
        Ok(engine)
    }

    fn tick(&self) -> u32 {
        self.state.tick
    }

    fn params(&self) -> &SimParams {
        &self.world.params
    }

    fn scheduled_events(&self) -> &[ScheduledEvent] {
        &self.world.scheduled
    }

    fn step(&mut self) -> Vec<SimEvent> {
        let tick = self.state.tick + 1;
        let mut events = Vec::new();
        self.sense_and_think();

        let (w, st) = (&self.world, &mut self.state);
        let (p, t) = (&w.params, &w.tuning);

        let mut growth = p.food_growth_rate;
        let mut wipes: Vec<(f64, f64, f64)> = Vec::new();
        for e in &w.scheduled {
            if e.start_tick == tick {
                events.push(SimEvent::EnvEventStart { tick, event_index: e.index });
            }
            if e.end_tick == Some(tick) {
                events.push(SimEvent::EnvEventEnd { tick, event_index: e.index });
            }
            if !is_active(&e.spec, tick) {
                continue;
            }
            match e.spec {
                EnvEventSpec::Famine { food_growth_multiplier, .. } => growth *= food_growth_multiplier,
                EnvEventSpec::RegionWipe { x, y, radius, .. } if e.start_tick == tick => wipes.push((x, y, radius)),
                _ => {}
            }
        }

        for (food, cap) in st.food.iter_mut().zip(&w.capacity) {
            if *cap > 0.0 {
                let f = *food;
                *food = (f + growth * (f + t.food_seed * cap) * (1.0 - f / cap)).clamp(0.0, *cap);
            }
        }
        for &(x, y, r) in &wipes {
            for row in 0..w.rows {
                for col in 0..w.cols {
                    let dx = torus_delta((col as f64 + 0.5) * p.food_cell_size - x, p.world_width);
                    let dy = torus_delta((row as f64 + 0.5) * p.food_cell_size - y, p.world_height);
                    if dx * dx + dy * dy < r * r {
                        st.food[row * w.cols + col] = 0.0;
                    }
                }
            }
        }

        let t_global = w.temperature_global(tick);
        self.causes.clear();
        for (c, out) in st.creatures.iter_mut().zip(&self.outputs) {
            let turn = out[0] * p.max_turn_rate;
            let (hx, hy) = (c.hx + c.hy * turn, c.hy - c.hx * turn);
            let len = (hx * hx + hy * hy).sqrt();
            if len > 0.0 {
                c.hx = hx / len;
                c.hy = hy / len;
            }
            let speed = (out[1] + 1.0) / 2.0 * c.gene(Trait::MaxSpeed);
            c.x = wrap(c.x + c.hx * speed, p.world_width);
            c.y = wrap(c.y + c.hy * speed, p.world_height);
            st.total_distance += speed;

            let radius = w.radius(c);
            let max_energy = w.max_energy(c);
            let tolerance = c.gene(Trait::TempTolerance);
            let deviation = (w.temperature_at(t_global, c.y) - c.gene(Trait::OptimalTemp)).abs() / tolerance;
            let old = ((c.age as f64 / p.max_age as f64 - t.senescence_start) / (1.0 - t.senescence_start).max(1e-9)).max(0.0);
            let cost = radius * radius
                * (t.base_cost * (1.0 + t.senescence_cost * old) * (1.0 + t.temp_stress_cost * deviation * deviation)
                    + t.move_cost * speed * speed)
                + t.fixed_cost
                + t.sense_cost * c.gene(Trait::SenseRange)
                + t.tolerance_cost * tolerance;

            let cell = w.cell_of(c.x, c.y);
            let room = ((max_energy - c.energy + cost) / t.food_energy).max(0.0);
            let bite = (st.food[cell] * (t.eat_rate * radius).min(1.0)).min(room);
            st.food[cell] -= bite;
            st.total_food_eaten += bite;
            c.energy = (c.energy + bite * t.food_energy - cost).min(max_energy);
            c.age += 1;
            c.cooldown = c.cooldown.saturating_sub(1);

            let wiped = wipes.iter().any(|&(x, y, r)| {
                let dx = torus_delta(c.x - x, p.world_width);
                let dy = torus_delta(c.y - y, p.world_height);
                dx * dx + dy * dy < r * r
            });
            self.causes.push(if wiped {
                Some(DeathCause::Wipe)
            } else if deviation > t.temp_lethal {
                Some(DeathCause::Temperature)
            } else if c.energy <= 0.0 {
                Some(DeathCause::Starvation)
            } else if c.age >= p.max_age {
                Some(DeathCause::OldAge)
            } else {
                None
            });
        }

        let (causes, live, deaths) = (&self.causes, &mut st.live, &mut st.deaths);
        let mut index = 0;
        st.creatures.retain(|c| {
            let cause = causes[index];
            index += 1;
            if let Some(cause) = cause {
                deaths.add(cause);
                let slot = live_index(live, c.species);
                live[slot].count -= 1;
            }
            cause.is_none()
        });

        self.mate(tick, &mut events);

        let (w, st) = (&self.world, &mut self.state);
        let p = &w.params;
        if tick < p.rescue_until_tick {
            while st.creatures.len() < p.rescue_min_population as usize {
                w.spawn_random(st, tick, &mut events);
                st.total_immigrants += 1;
            }
        } else if !st.rescue_ended_announced {
            st.rescue_ended_announced = true;
            events.push(SimEvent::RescueEnded { tick });
        }

        for s in st.live.iter().filter(|s| s.count == 0) {
            st.records[s.id as usize - 1].extinct_tick = Some(tick);
            events.push(SimEvent::SpeciesExtinct { tick, species_id: s.id });
        }
        st.live.retain(|s| s.count > 0);

        if tick % p.species_refresh_ticks.max(1) == 0 {
            let picks: Vec<u32> = st.live.iter().map(|s| st.rng.below(s.count)).collect();
            let mut seen = vec![0u32; st.live.len()];
            for c in &st.creatures {
                let index = live_index(&st.live, c.species);
                if seen[index] == picks[index] {
                    st.live[index].representative = c.genome;
                }
                seen[index] += 1;
            }
        }

        st.tick = tick;
        if st.creatures.is_empty() && !st.extinct_announced {
            st.extinct_announced = true;
            events.push(SimEvent::PopulationExtinct { tick });
        }
        events
    }

    fn is_extinct(&self) -> bool {
        self.state.creatures.is_empty()
    }

    fn snapshot(&self) -> Vec<u8> {
        let s = &self.state;
        let mut w = ByteWriter::new();
        w.u32(s.tick);
        s.rng.state().iter().for_each(|v| w.u32(*v));
        w.u32(s.next_id);
        w.len(s.creatures.len());
        for c in &s.creatures {
            w.u32(c.id);
            [c.x, c.y, c.hx, c.hy, c.energy].iter().for_each(|v| w.f64(*v));
            [c.age, c.generation, c.parent_a, c.parent_b, c.species, c.cooldown].iter().for_each(|v| w.u32(*v));
            c.genome.iter().for_each(|v| w.f32(*v));
        }
        w.f64s(&s.food);
        w.len(s.live.len());
        for l in &s.live {
            w.u32(l.id);
            w.u32(l.count);
            l.representative.iter().for_each(|v| w.f32(*v));
        }
        w.len(s.records.len());
        for r in &s.records {
            w.u32(r.parent_id.unwrap_or(NONE));
            w.u32(r.born_tick);
            w.u32(r.extinct_tick.unwrap_or(NONE));
            w.f32(r.hue);
            w.u32(r.founder_id);
        }
        w.u32(s.total_births);
        w.u32(s.total_immigrants);
        w.f64(s.total_food_eaten);
        w.f64(s.total_distance);
        let d = &s.deaths;
        [d.starvation, d.old_age, d.temperature, d.wipe, d.predation].iter().for_each(|v| w.u32(*v));
        w.bool(s.extinct_announced);
        w.bool(s.rescue_ended_announced);
        w.finish()
    }

    fn restore(&mut self, snapshot: &[u8]) -> Result<(), String> {
        fn genome(r: &mut ByteReader) -> Result<Genome, String> {
            let mut g = [0f32; GENOME_LENGTH];
            for v in g.iter_mut() {
                *v = r.f32()?;
            }
            Ok(g)
        }
        fn optional(v: u32) -> Option<u32> {
            (v != NONE).then_some(v)
        }
        let mut r = ByteReader::new(snapshot);
        let tick = r.u32()?;
        let rng = Rng::from_state([r.u32()?, r.u32()?, r.u32()?, r.u32()?]);
        let next_id = r.u32()?;
        let n = r.len()?;
        let mut creatures = Vec::with_capacity(n);
        for _ in 0..n {
            let id = r.u32()?;
            let (x, y, hx, hy, energy) = (r.f64()?, r.f64()?, r.f64()?, r.f64()?, r.f64()?);
            let (age, generation, parent_a, parent_b, species, cooldown) = (r.u32()?, r.u32()?, r.u32()?, r.u32()?, r.u32()?, r.u32()?);
            let genome = genome(&mut r)?;
            creatures.push(Creature { id, x, y, hx, hy, energy, age, generation, parent_a, parent_b, species, cooldown, genome });
        }
        let food = r.f64s()?;
        if food.len() != self.world.cols * self.world.rows {
            return Err("snapshot food grid does not match this scenario".into());
        }
        let n = r.len()?;
        let mut live = Vec::with_capacity(n);
        for _ in 0..n {
            live.push(LiveSpecies { id: r.u32()?, count: r.u32()?, representative: genome(&mut r)? });
        }
        let n = r.len()?;
        let mut records = Vec::with_capacity(n);
        for i in 0..n {
            records.push(SpeciesRecord {
                id: i as u32 + 1,
                parent_id: optional(r.u32()?),
                born_tick: r.u32()?,
                extinct_tick: optional(r.u32()?),
                hue: r.f32()?,
                founder_id: r.u32()?,
            });
        }
        let total_births = r.u32()?;
        let total_immigrants = r.u32()?;
        let total_food_eaten = r.f64()?;
        let total_distance = r.f64()?;
        let deaths = DeathCounts { starvation: r.u32()?, old_age: r.u32()?, temperature: r.u32()?, wipe: r.u32()?, predation: r.u32()? };
        let extinct_announced = r.bool()?;
        let rescue_ended_announced = r.bool()?;
        r.finish()?;
        let (w, h) = (self.world.params.world_width, self.world.params.world_height);
        if creatures.iter().any(|c| !(c.x >= 0.0 && c.x < w && c.y >= 0.0 && c.y < h)) {
            return Err("snapshot has a creature outside the world".into());
        }
        if creatures.iter().any(|c| live.binary_search_by_key(&c.species, |s: &LiveSpecies| s.id).is_err()) {
            return Err("snapshot has a creature of a species that is not alive".into());
        }
        self.state = State {
            tick, rng, next_id, creatures, food, live, records, total_births, total_immigrants,
            total_food_eaten, total_distance, deaths, extinct_announced, rescue_ended_announced,
        };
        Ok(())
    }

    fn stats(&self) -> TickStats {
        let (w, s) = (&self.world, &self.state);
        let n = s.creatures.len();
        let nf = n.max(1) as f64;
        let mut traits = BTreeMap::new();
        for t in Trait::ALL {
            let (sum, sq) = s.creatures.iter().fold((0.0, 0.0), |(a, b), c| {
                let v = c.gene(t);
                (a + v, b + v * v)
            });
            let mean = sum / nf;
            traits.insert(t.name().to_string(), TraitSummary { mean, sd: (sq / nf - mean * mean).max(0.0).sqrt() });
        }
        // Why not random sampling: observers must not consume the simulation's random stream.
        let sample: Vec<&Genome> = if n <= DIVERSITY_SAMPLE {
            s.creatures.iter().map(|c| &c.genome).collect()
        } else {
            (0..DIVERSITY_SAMPLE).map(|k| &s.creatures[k * n / DIVERSITY_SAMPLE].genome).collect()
        };
        let mut distance_sum = 0.0;
        let mut pairs = 0u32;
        for (i, a) in sample.iter().enumerate() {
            for b in &sample[i + 1..] {
                distance_sum += w.distance(a, b);
                pairs += 1;
            }
        }
        TickStats {
            tick: s.tick,
            population: n as u32,
            species_alive: s.live.len() as u32,
            total_births: s.total_births,
            total_deaths: s.deaths.total(),
            deaths_by_cause: s.deaths.clone(),
            total_immigrants: s.total_immigrants,
            total_food_eaten: s.total_food_eaten,
            total_distance: s.total_distance,
            food_standing: s.food.iter().sum(),
            temperature_global: w.temperature_global(s.tick),
            mean_age: s.creatures.iter().map(|c| c.age as f64).sum::<f64>() / nf,
            mean_energy: s.creatures.iter().map(|c| c.energy / w.max_energy(c)).sum::<f64>() / nf,
            mean_generation: s.creatures.iter().map(|c| c.generation as f64).sum::<f64>() / nf,
            max_generation: s.creatures.iter().map(|c| c.generation).max().unwrap_or(0),
            diversity: if pairs > 0 { distance_sum / pairs as f64 } else { 0.0 },
            traits,
            species_counts: s.live.iter().map(|l| (l.id, l.count)).collect(),
        }
    }

    fn render_frame(&self) -> RenderFrame {
        let (w, s) = (&self.world, &self.state);
        let p = &w.params;
        let mut cs = CreatureColumns { count: s.creatures.len() as u32, ..Default::default() };
        for c in &s.creatures {
            cs.id.push(c.id as i32);
            cs.species_id.push(c.species as i32);
            cs.x.push(c.x as f32);
            cs.y.push(c.y as f32);
            cs.hx.push(c.hx as f32);
            cs.hy.push(c.hy as f32);
            cs.radius.push(w.radius(c) as f32);
            cs.hue.push(c.genome[Trait::Hue.gene()]);
            cs.energy.push((c.energy / w.max_energy(c)).clamp(0.0, 1.0) as f32);
            cs.age.push((c.age as f64 / p.max_age as f64).min(1.0) as f32);
            cs.mature.push(w.mature(c) as u8);
            cs.sense_range.push(c.genome[Trait::SenseRange.gene()]);
            cs.diet.push(c.genome[Trait::Diet.gene()]);
        }
        RenderFrame {
            tick: s.tick,
            temperature_global: w.temperature_global(s.tick),
            latitude_gradient: p.latitude_gradient,
            active_events: w.scheduled.iter().filter(|e| is_active(&e.spec, s.tick)).map(|e| e.index).collect(),
            food: FoodLayer {
                cols: w.cols as u32,
                rows: w.rows as u32,
                cell_size: p.food_cell_size,
                max_per_cell: p.food_max_per_cell,
                amount: s.food.iter().map(|v| *v as f32).collect(),
            },
            creatures: cs,
        }
    }

    fn inspect(&self, id: u32) -> Option<CreatureInspection> {
        let (w, s) = (&self.world, &self.state);
        let i = s.creatures.iter().position(|c| c.id == id)?;
        let c = &s.creatures[i];
        let t_global = w.temperature_global(s.tick);
        // Why not the step's spatial grid: it is scratch space that only step may rebuild, and observers take &self.
        let inputs = w.inputs(s, i, w.nearest_by_scan(s, i), t_global);
        let (hidden, outputs) = w.brain(c, &inputs);
        Some(CreatureInspection {
            tick: s.tick,
            id: c.id,
            species_id: c.species,
            parents: (c.parent_a != 0).then_some((c.parent_a, c.parent_b)),
            generation: c.generation,
            x: c.x,
            y: c.y,
            hx: c.hx,
            hy: c.hy,
            radius: w.radius(c),
            energy: c.energy,
            max_energy: w.max_energy(c),
            age: c.age,
            mature: w.mature(c),
            temperature_here: w.temperature_at(t_global, c.y),
            traits: Trait::ALL.iter().map(|t| (t.name().to_string(), c.genome[t.gene()])).collect(),
            genome: c.genome.to_vec(),
            brain: BrainActivity {
                inputs: inputs.iter().map(|v| *v as f32).collect(),
                hidden: hidden.iter().map(|v| *v as f32).collect(),
                outputs: outputs.iter().map(|v| *v as f32).collect(),
            },
        })
    }

    fn species(&self) -> Vec<SpeciesRecord> {
        self.state.records.clone()
    }
}
