use contract::bytes::{ByteReader, ByteWriter};
use contract::events::{event_end_tick, is_active, latitude_offset, season_offset_at, temperature_offset_at};
use contract::genome::{hue_diff, Genome, Trait, BRAIN_HIDDEN, GENOME_LENGTH, N_IN, N_OUT, W1_OFFSET};
use contract::rng::Rng;
use contract::{
    BrainActivity, CreatureColumns, CreatureInspection, DeathCause, DeathCounts, EnvEventSpec, FoodLayer, RenderFrame,
    Scenario, ScheduledEvent, SimEngine, SimEvent, SimParams, SpeciesRecord, TickStats, TraitSummary,
};
use std::collections::BTreeMap;

const SPECIES_BUCKETS: usize = 4;
const NO_TICK: u32 = u32::MAX;

pub fn dummy_params() -> SimParams {
    SimParams {
        world_width: 1200.0,
        world_height: 800.0,
        food_cell_size: 20.0,
        food_max_per_cell: 10.0,
        food_growth_rate: 0.01,
        fertility_scale: 300.0,
        initial_population: 200,
        max_population: 1500,
        rescue_until_tick: 2000,
        rescue_min_population: 40,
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
    parent: u32,
    genome: Genome,
}

impl Creature {
    fn size(&self) -> f64 {
        self.genome[Trait::Size.gene()] as f64
    }
    fn max_energy(&self) -> f64 {
        4.0 * self.size() * self.size()
    }
    fn species(&self) -> u32 {
        1 + ((self.genome[Trait::Hue.gene()] * SPECIES_BUCKETS as f32) as u32).min(SPECIES_BUCKETS as u32 - 1)
    }
}

#[derive(Clone)]
struct State {
    tick: u32,
    rng: Rng,
    next_id: u32,
    creatures: Vec<Creature>,
    food: Vec<f64>,
    species_extinct: [u32; SPECIES_BUCKETS],
    total_births: u32,
    total_immigrants: u32,
    total_food_eaten: f64,
    total_distance: f64,
    deaths: DeathCounts,
    extinct_announced: bool,
    rescue_ended_announced: bool,
}

pub struct DummyEngine {
    params: SimParams,
    cols: usize,
    rows: usize,
    fertility: Vec<f64>,
    scheduled: Vec<ScheduledEvent>,
    state: State,
}

fn wrap(v: f64, max: f64) -> f64 {
    if v < 0.0 {
        v + max
    } else if v >= max {
        v - max
    } else {
        v
    }
}

fn torus_delta(d: f64, max: f64) -> f64 {
    if d > max / 2.0 {
        d - max
    } else if d < -max / 2.0 {
        d + max
    } else {
        d
    }
}

fn random_genome(rng: &mut Rng) -> Genome {
    let mut g = [0f32; GENOME_LENGTH];
    for t in Trait::ALL {
        let (min, max) = t.range();
        g[t.gene()] = if t == Trait::Diet { 0.0 } else { rng.range(min as f64, max as f64) as f32 };
    }
    for w in g.iter_mut().skip(W1_OFFSET) {
        *w = rng.range(-1.0, 1.0) as f32;
    }
    g
}

impl DummyEngine {
    fn spawn(state: &mut State, params: &SimParams, genome: Genome, generation: u32, parent: u32) {
        let x = state.rng.next_f64() * params.world_width;
        let y = state.rng.next_f64() * params.world_height;
        let h = state.rng.range(-1.0, 1.0);
        let len = (1.0 + h * h).sqrt();
        let mut c = Creature { id: state.next_id, x, y, hx: 1.0 / len, hy: h / len, energy: 0.0, age: 0, generation, parent, genome };
        c.energy = c.max_energy() * 0.5;
        state.next_id += 1;
        state.creatures.push(c);
    }

    fn temperature_global(&self, tick: u32) -> f64 {
        let p = &self.params;
        let mut t = p.base_temperature + season_offset_at(p.season_amplitude, p.season_period_ticks, tick);
        for e in &self.scheduled {
            t += temperature_offset_at(&e.spec, tick);
        }
        t
    }

    fn species_counts(&self) -> BTreeMap<u32, u32> {
        let mut counts = BTreeMap::new();
        for c in &self.state.creatures {
            *counts.entry(c.species()).or_insert(0) += 1;
        }
        counts
    }

    fn radius(&self, c: &Creature) -> f64 {
        c.size() * (0.5 + 0.5 * (c.age as f64 / self.params.maturity_age as f64).min(1.0))
    }
}

impl SimEngine for DummyEngine {
    fn new(scenario: &Scenario) -> Result<Self, String> {
        let params = scenario.params.clone().unwrap_or_default().apply(dummy_params());
        let cols = (params.world_width / params.food_cell_size).ceil() as usize;
        let rows = (params.world_height / params.food_cell_size).ceil() as usize;
        let mut fertility_rng = Rng::new(scenario.seed ^ 0x5bd1_e995);
        let fertility: Vec<f64> = (0..cols * rows).map(|_| if fertility_rng.next_f64() < 0.3 { 1.0 } else { 0.15 }).collect();

        let mut specs: Vec<EnvEventSpec> = scenario.events.clone().unwrap_or_default();
        specs.sort_by_key(|s| s.at_tick());
        let scheduled = specs
            .into_iter()
            .enumerate()
            .map(|(i, spec)| ScheduledEvent { index: i as u32, start_tick: spec.at_tick(), end_tick: event_end_tick(&spec), spec, random: false })
            .collect();

        let mut state = State {
            tick: 0,
            rng: Rng::new(scenario.seed),
            next_id: 1,
            creatures: Vec::new(),
            food: fertility.iter().map(|f| params.food_max_per_cell * f).collect(),
            species_extinct: [NO_TICK; SPECIES_BUCKETS],
            total_births: 0,
            total_immigrants: 0,
            total_food_eaten: 0.0,
            total_distance: 0.0,
            deaths: DeathCounts::default(),
            extinct_announced: false,
            rescue_ended_announced: false,
        };
        for _ in 0..params.initial_population {
            let g = random_genome(&mut state.rng);
            Self::spawn(&mut state, &params, g, 0, 0);
        }
        Ok(DummyEngine { params, cols, rows, fertility, scheduled, state })
    }

    fn tick(&self) -> u32 {
        self.state.tick
    }

    fn params(&self) -> &SimParams {
        &self.params
    }

    fn scheduled_events(&self) -> &[ScheduledEvent] {
        &self.scheduled
    }

    fn step(&mut self) -> Vec<SimEvent> {
        let tick = self.state.tick + 1;
        let before = self.species_counts();
        let mut events = Vec::new();
        let mut growth = self.params.food_growth_rate;
        let mut wipes = Vec::new();
        for e in &self.scheduled {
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
        let t_global = self.temperature_global(tick);
        let p = self.params.clone();
        let cols = self.cols;
        let s = &mut self.state;

        for (food, fertility) in s.food.iter_mut().zip(&self.fertility) {
            *food += growth * fertility * (p.food_max_per_cell - *food);
        }

        let mut born = Vec::new();
        let population = s.creatures.len();
        for c in s.creatures.iter_mut() {
            let turn = (s.rng.next_f64() - 0.5) * 2.0 * p.max_turn_rate;
            let (hx, hy) = (c.hx - c.hy * turn, c.hy + c.hx * turn);
            let len = (hx * hx + hy * hy).sqrt();
            c.hx = hx / len;
            c.hy = hy / len;
            let speed = c.genome[Trait::MaxSpeed.gene()] as f64 * 0.5;
            c.x = wrap(c.x + c.hx * speed, p.world_width);
            c.y = wrap(c.y + c.hy * speed, p.world_height);
            s.total_distance += speed;

            let cell = (c.y / p.food_cell_size) as usize * cols + (c.x / p.food_cell_size) as usize;
            let bite = s.food[cell].min(0.5);
            s.food[cell] -= bite;
            s.total_food_eaten += bite;
            let temp_here = t_global + latitude_offset(p.latitude_gradient, c.y, p.world_height);
            let stress = (temp_here - c.genome[Trait::OptimalTemp.gene()] as f64).abs() / c.genome[Trait::TempTolerance.gene()] as f64;
            let size = c.size();
            c.energy = c.max_energy().min(c.energy + bite * 4.0 - 0.01 * size * size * (1.0 + speed * speed) * 0.1 - 0.02 * stress);
            c.age += 1;

            if c.age >= p.maturity_age && c.energy > 0.8 * c.max_energy() && population + born.len() < p.max_population as usize {
                let mut g = c.genome;
                for t in [Trait::Hue, Trait::Size, Trait::MaxSpeed] {
                    if s.rng.next_f64() >= p.mutation_rate * 5.0 {
                        continue;
                    }
                    let (min, max) = t.range();
                    let v = g[t.gene()] as f64 + s.rng.normal() * (max - min) as f64 * p.mutation_scale;
                    g[t.gene()] = if t == Trait::Hue { (v - v.floor()) as f32 } else { v.clamp(min as f64, max as f64) as f32 };
                }
                c.energy *= 0.5;
                born.push(Creature { id: 0, hx: -c.hx, hy: -c.hy, age: 0, generation: c.generation + 1, parent: c.id, genome: g, ..c.clone() });
            }
        }

        let deaths = &mut s.deaths;
        s.creatures.retain(|c| {
            let wiped = wipes.iter().any(|&(x, y, r)| {
                let dx = torus_delta(c.x - x, p.world_width);
                let dy = torus_delta(c.y - y, p.world_height);
                dx * dx + dy * dy < r * r
            });
            let cause = if wiped {
                Some(DeathCause::Wipe)
            } else if c.energy <= 0.0 {
                Some(DeathCause::Starvation)
            } else if c.age >= p.max_age {
                Some(DeathCause::OldAge)
            } else {
                None
            };
            if let Some(cause) = cause {
                deaths.add(cause);
            }
            cause.is_none()
        });
        for &(x, y, r) in &wipes {
            for row in 0..self.rows {
                for col in 0..cols {
                    let dx = torus_delta((col as f64 + 0.5) * p.food_cell_size - x, p.world_width);
                    let dy = torus_delta((row as f64 + 0.5) * p.food_cell_size - y, p.world_height);
                    if dx * dx + dy * dy < r * r {
                        s.food[row * cols + col] = 0.0;
                    }
                }
            }
        }

        for mut child in born {
            child.id = s.next_id;
            s.next_id += 1;
            s.creatures.push(child);
            s.total_births += 1;
        }
        if tick < p.rescue_until_tick {
            while s.creatures.len() < p.rescue_min_population as usize {
                let g = random_genome(&mut s.rng);
                Self::spawn(s, &p, g, 0, 0);
                s.total_immigrants += 1;
            }
        } else if !s.rescue_ended_announced {
            s.rescue_ended_announced = true;
            events.push(SimEvent::RescueEnded { tick });
        }
        s.tick = tick;

        let after = self.species_counts();
        let s = &mut self.state;
        for id in 1..=SPECIES_BUCKETS as u32 {
            let was = before.get(&id).copied().unwrap_or(0);
            let now = after.get(&id).copied().unwrap_or(0);
            if was == 0 && now > 0 {
                s.species_extinct[id as usize - 1] = NO_TICK;
                events.push(SimEvent::SpeciesBorn { tick, species_id: id, parent_species_id: None });
            }
            if was > 0 && now == 0 {
                s.species_extinct[id as usize - 1] = tick;
                events.push(SimEvent::SpeciesExtinct { tick, species_id: id });
            }
        }
        if s.creatures.is_empty() && !s.extinct_announced {
            s.extinct_announced = true;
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
            w.u32(c.age);
            w.u32(c.generation);
            w.u32(c.parent);
            c.genome.iter().for_each(|v| w.f32(*v));
        }
        w.f64s(&s.food);
        s.species_extinct.iter().for_each(|v| w.u32(*v));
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
        let mut r = ByteReader::new(snapshot);
        let tick = r.u32()?;
        let rng = Rng::from_state([r.u32()?, r.u32()?, r.u32()?, r.u32()?]);
        let next_id = r.u32()?;
        let n = r.len()?;
        let mut creatures = Vec::with_capacity(n);
        for _ in 0..n {
            let id = r.u32()?;
            let (x, y, hx, hy, energy) = (r.f64()?, r.f64()?, r.f64()?, r.f64()?, r.f64()?);
            let (age, generation, parent) = (r.u32()?, r.u32()?, r.u32()?);
            let mut genome = [0f32; GENOME_LENGTH];
            for g in genome.iter_mut() {
                *g = r.f32()?;
            }
            creatures.push(Creature { id, x, y, hx, hy, energy, age, generation, parent, genome });
        }
        let food = r.f64s()?;
        if food.len() != self.cols * self.rows {
            return Err("snapshot food grid does not match this scenario".into());
        }
        let mut species_extinct = [NO_TICK; SPECIES_BUCKETS];
        for v in species_extinct.iter_mut() {
            *v = r.u32()?;
        }
        let total_births = r.u32()?;
        let total_immigrants = r.u32()?;
        let total_food_eaten = r.f64()?;
        let total_distance = r.f64()?;
        let deaths = DeathCounts { starvation: r.u32()?, old_age: r.u32()?, temperature: r.u32()?, wipe: r.u32()?, predation: r.u32()? };
        let extinct_announced = r.bool()?;
        let rescue_ended_announced = r.bool()?;
        r.finish()?;
        self.state = State {
            tick, rng, next_id, creatures, food, species_extinct, total_births, total_immigrants,
            total_food_eaten, total_distance, deaths, extinct_announced, rescue_ended_announced,
        };
        Ok(())
    }

    fn stats(&self) -> TickStats {
        let s = &self.state;
        let n = s.creatures.len();
        let nf = n.max(1) as f64;
        let mut traits = BTreeMap::new();
        for t in Trait::ALL {
            let (sum, sq) = s.creatures.iter().fold((0.0, 0.0), |(a, b), c| {
                let v = c.genome[t.gene()] as f64;
                (a + v, b + v * v)
            });
            let mean = sum / nf;
            let sd = if n > 0 { (sq / nf - mean * mean).max(0.0).sqrt() } else { 0.0 };
            traits.insert(t.name().to_string(), TraitSummary { mean, sd });
        }
        let diversity = s
            .creatures
            .windows(2)
            .map(|w| hue_diff(w[0].genome[Trait::Hue.gene()], w[1].genome[Trait::Hue.gene()]) as f64)
            .sum::<f64>()
            / (n.max(2) - 1) as f64;
        let counts = self.species_counts();
        TickStats {
            tick: s.tick,
            population: n as u32,
            species_alive: counts.len() as u32,
            total_births: s.total_births,
            total_deaths: s.deaths.total(),
            deaths_by_cause: s.deaths.clone(),
            total_immigrants: s.total_immigrants,
            total_food_eaten: s.total_food_eaten,
            total_distance: s.total_distance,
            food_standing: s.food.iter().sum(),
            temperature_global: self.temperature_global(s.tick),
            mean_age: s.creatures.iter().map(|c| c.age as f64).sum::<f64>() / nf,
            mean_energy: s.creatures.iter().map(|c| c.energy / c.max_energy()).sum::<f64>() / nf,
            mean_generation: s.creatures.iter().map(|c| c.generation as f64).sum::<f64>() / nf,
            max_generation: s.creatures.iter().map(|c| c.generation).max().unwrap_or(0),
            diversity: if n > 1 { diversity } else { 0.0 },
            traits,
            species_counts: counts.into_iter().collect(),
        }
    }

    fn render_frame(&self) -> RenderFrame {
        let s = &self.state;
        let mut cs = CreatureColumns { count: s.creatures.len() as u32, ..Default::default() };
        for c in &s.creatures {
            cs.id.push(c.id as i32);
            cs.species_id.push(c.species() as i32);
            cs.x.push(c.x as f32);
            cs.y.push(c.y as f32);
            cs.hx.push(c.hx as f32);
            cs.hy.push(c.hy as f32);
            cs.radius.push(self.radius(c) as f32);
            cs.hue.push(c.genome[Trait::Hue.gene()]);
            cs.energy.push((c.energy / c.max_energy()).max(0.0) as f32);
            cs.age.push((c.age as f64 / self.params.max_age as f64) as f32);
            cs.mature.push((c.age >= self.params.maturity_age) as u8);
            cs.sense_range.push(c.genome[Trait::SenseRange.gene()]);
            cs.diet.push(c.genome[Trait::Diet.gene()]);
        }
        RenderFrame {
            tick: s.tick,
            temperature_global: self.temperature_global(s.tick),
            latitude_gradient: self.params.latitude_gradient,
            active_events: self.scheduled.iter().filter(|e| is_active(&e.spec, s.tick)).map(|e| e.index).collect(),
            food: FoodLayer {
                cols: self.cols as u32,
                rows: self.rows as u32,
                cell_size: self.params.food_cell_size,
                max_per_cell: self.params.food_max_per_cell,
                amount: s.food.iter().map(|v| *v as f32).collect(),
            },
            creatures: cs,
        }
    }

    fn inspect(&self, id: u32) -> Option<CreatureInspection> {
        let c = self.state.creatures.iter().find(|c| c.id == id)?;
        Some(CreatureInspection {
            tick: self.state.tick,
            id: c.id,
            species_id: c.species(),
            parents: if c.parent == 0 { None } else { Some((c.parent, c.parent)) },
            generation: c.generation,
            x: c.x,
            y: c.y,
            hx: c.hx,
            hy: c.hy,
            radius: self.radius(c),
            energy: c.energy,
            max_energy: c.max_energy(),
            age: c.age,
            mature: c.age >= self.params.maturity_age,
            temperature_here: self.temperature_global(self.state.tick)
                + latitude_offset(self.params.latitude_gradient, c.y, self.params.world_height),
            traits: Trait::ALL.iter().map(|t| (t.name().to_string(), c.genome[t.gene()])).collect(),
            genome: c.genome.to_vec(),
            brain: BrainActivity { inputs: vec![0.0; N_IN], hidden: vec![0.0; BRAIN_HIDDEN], outputs: vec![0.0; N_OUT] },
        })
    }

    fn species(&self) -> Vec<SpeciesRecord> {
        (1..=SPECIES_BUCKETS as u32)
            .map(|id| {
                let extinct = self.state.species_extinct[id as usize - 1];
                SpeciesRecord {
                    id,
                    parent_id: None,
                    born_tick: 0,
                    extinct_tick: (extinct != NO_TICK).then_some(extinct),
                    hue: (id as f32 - 0.5) / SPECIES_BUCKETS as f32,
                    founder_id: 0,
                }
            })
            .collect()
    }
}
