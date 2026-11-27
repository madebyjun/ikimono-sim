import {
  BRAIN_HIDDEN,
  BRAIN_INPUTS,
  BRAIN_OUTPUTS,
  GENOME,
  SCHEMA_VERSION,
  TRAITS,
  TRAIT_RANGES,
  traitIndex,
  type CreatureInspection,
  type DeathCause,
  type RenderFrame,
  type Scenario,
  type ScheduledEvent,
  type Sim,
  type SimEvent,
  type SimFactory,
  type SimParams,
  type SimSnapshot,
  type SnapshotValue,
  type SpeciesRecord,
  type TickStats,
  type TraitName,
} from '../contract/sim.ts';
import { eventEndTick, latitudeOffset, seasonOffsetAt, temperatureOffsetAt } from '../contract/events.ts';

const DUMMY_PARAMS: SimParams = {
  worldWidth: 1200,
  worldHeight: 800,
  foodCellSize: 20,
  foodMaxPerCell: 10,
  foodGrowthRate: 0.01,
  fertilityScale: 300,
  initialPopulation: 200,
  maxPopulation: 1500,
  rescueUntilTick: 2000,
  rescueMinPopulation: 40,
  baseTemperature: 20,
  seasonAmplitude: 4,
  seasonPeriodTicks: 6000,
  latitudeGradient: 20,
  maturityAge: 200,
  maxAge: 1500,
  maxTurnRate: 0.3,
  mutationRate: 0.1,
  mutationScale: 0.05,
  speciesThreshold: 0.2,
  speciesRefreshTicks: 500,
  predationEnabled: false,
};

const SPECIES_BUCKETS = 4;
const DEATH_CAUSES: DeathCause[] = ['starvation', 'oldAge', 'temperature', 'wipe', 'predation'];

interface Creature {
  id: number;
  x: number;
  y: number;
  hx: number;
  hy: number;
  energy: number;
  age: number;
  generation: number;
  parent: number;
  genome: Float32Array;
}

interface State {
  tick: number;
  rng: Uint32Array;
  nextId: number;
  creatures: Creature[];
  food: Float64Array;
  speciesExtinctTick: Float64Array;
  totalBirths: number;
  totalImmigrants: number;
  totalFoodEaten: number;
  totalDistance: number;
  deaths: Float64Array;
  extinctAnnounced: boolean;
  rescueEndedAnnounced: boolean;
}

function nextU32(rng: Uint32Array): number {
  let a = rng[0]!, b = rng[1]!, c = rng[2]!, d = rng[3]!;
  const t = (((a + b) >>> 0) + d) >>> 0;
  d = (d + 1) >>> 0;
  a = b ^ (b >>> 9);
  b = (c + (c << 3)) >>> 0;
  c = ((c << 21) | (c >>> 11)) >>> 0;
  c = (c + t) >>> 0;
  rng[0] = a; rng[1] = b; rng[2] = c; rng[3] = d;
  return t;
}

function rand(rng: Uint32Array): number {
  return nextU32(rng) / 4294967296;
}

function seedRng(seed: number): Uint32Array {
  const rng = new Uint32Array([0x9e3779b9, 0x243f6a88, 0xb7e15162, seed >>> 0]);
  for (let i = 0; i < 16; i++) nextU32(rng);
  return rng;
}

function cloneCreature(c: Creature): Creature {
  return { ...c, genome: c.genome.slice() };
}

function speciesOf(c: Creature): number {
  return 1 + Math.min(SPECIES_BUCKETS - 1, Math.floor(c.genome[traitIndex('hue')]! * SPECIES_BUCKETS));
}

function maxEnergyOf(c: Creature): number {
  const size = c.genome[traitIndex('size')]!;
  return 4 * size * size;
}

function wrap(v: number, max: number): number {
  return v < 0 ? v + max : v >= max ? v - max : v;
}

function torusDelta(d: number, max: number): number {
  return d > max / 2 ? d - max : d < -max / 2 ? d + max : d;
}

export const createDummySim: SimFactory = (scenario: Scenario): Sim => {
  const params: SimParams = { ...DUMMY_PARAMS, ...scenario.params };
  const cols = Math.ceil(params.worldWidth / params.foodCellSize);
  const rows = Math.ceil(params.worldHeight / params.foodCellSize);

  const scheduled: ScheduledEvent[] = (scenario.events ?? []).map((spec, index) => ({
    index,
    startTick: spec.atTick,
    endTick: eventEndTick(spec),
    spec,
    random: false,
  }));
  scheduled.sort((p, q) => p.startTick - q.startTick || p.index - q.index);
  scheduled.forEach((e, i) => (e.index = i));

  const fertilityRng = seedRng(scenario.seed ^ 0x5bd1e995);
  const fertility = new Float64Array(cols * rows);
  for (let i = 0; i < fertility.length; i++) fertility[i] = rand(fertilityRng) < 0.3 ? 1 : 0.15;

  function randomGenome(rng: Uint32Array): Float32Array {
    const g = new Float32Array(GENOME.length);
    TRAITS.forEach((name, i) => {
      const [min, max] = TRAIT_RANGES[name];
      g[GENOME.traitOffset + i] = Math.fround(name === 'diet' ? 0 : min + (max - min) * rand(rng));
    });
    for (let i = GENOME.w1Offset; i < GENOME.length; i++) g[i] = Math.fround(rand(rng) * 2 - 1);
    return g;
  }

  function spawn(s: State, genome: Float32Array, x: number, y: number, generation: number, parent: number): Creature {
    const h = rand(s.rng) * 2 - 1;
    const len = Math.sqrt(1 + h * h);
    const c: Creature = { id: s.nextId++, x, y, hx: 1 / len, hy: h / len, energy: 0, age: 0, generation, parent, genome };
    c.energy = maxEnergyOf(c) * 0.5;
    s.creatures.push(c);
    return c;
  }

  function temperatureGlobal(tick: number): number {
    let t = params.baseTemperature + seasonOffsetAt(params.seasonAmplitude, params.seasonPeriodTicks, tick);
    for (const e of scheduled) t += temperatureOffsetAt(e.spec, tick);
    return t;
  }

  function initialState(): State {
    const s: State = {
      tick: 0,
      rng: seedRng(scenario.seed),
      nextId: 1,
      creatures: [],
      food: new Float64Array(cols * rows),
      speciesExtinctTick: new Float64Array(SPECIES_BUCKETS).fill(-1),
      totalBirths: 0,
      totalImmigrants: 0,
      totalFoodEaten: 0,
      totalDistance: 0,
      deaths: new Float64Array(DEATH_CAUSES.length),
      extinctAnnounced: false,
      rescueEndedAnnounced: false,
    };
    for (let i = 0; i < s.food.length; i++) s.food[i] = params.foodMaxPerCell * fertility[i]!;
    for (let i = 0; i < params.initialPopulation; i++) {
      spawn(s, randomGenome(s.rng), rand(s.rng) * params.worldWidth, rand(s.rng) * params.worldHeight, 0, 0);
    }
    return s;
  }

  let state = initialState();

  function speciesCounts(): Map<number, number> {
    const counts = new Map<number, number>();
    for (const c of state.creatures) counts.set(speciesOf(c), (counts.get(speciesOf(c)) ?? 0) + 1);
    return counts;
  }

  function step(): SimEvent[] {
    const s = state;
    const events: SimEvent[] = [];
    const tick = s.tick + 1;
    const before = speciesCounts();

    let growth = params.foodGrowthRate;
    const wipes: Array<{ x: number; y: number; radius: number }> = [];
    for (const e of scheduled) {
      if (e.startTick === tick) events.push({ tick, kind: 'envEventStart', eventIndex: e.index });
      if (e.endTick === tick) events.push({ tick, kind: 'envEventEnd', eventIndex: e.index });
      const active = tick >= e.startTick && (e.endTick === null || tick < e.endTick);
      if (!active) continue;
      if (e.spec.kind === 'famine') growth *= e.spec.foodGrowthMultiplier;
      if (e.spec.kind === 'regionWipe' && e.startTick === tick) wipes.push(e.spec);
    }

    for (let i = 0; i < s.food.length; i++) {
      s.food[i] = s.food[i]! + growth * fertility[i]! * (params.foodMaxPerCell - s.food[i]!);
    }

    const born: Creature[] = [];
    const tGlobal = temperatureGlobal(tick);
    for (const c of s.creatures) {
      const turn = (rand(s.rng) - 0.5) * 2 * params.maxTurnRate;
      let hx = c.hx - c.hy * turn;
      let hy = c.hy + c.hx * turn;
      const len = Math.sqrt(hx * hx + hy * hy);
      hx /= len;
      hy /= len;
      c.hx = hx;
      c.hy = hy;
      const speed = c.genome[traitIndex('maxSpeed')]! * 0.5;
      c.x = wrap(c.x + hx * speed, params.worldWidth);
      c.y = wrap(c.y + hy * speed, params.worldHeight);
      s.totalDistance += speed;

      const cell = Math.floor(c.y / params.foodCellSize) * cols + Math.floor(c.x / params.foodCellSize);
      const bite = Math.min(s.food[cell]!, 0.5);
      s.food[cell] = s.food[cell]! - bite;
      s.totalFoodEaten += bite;
      const size = c.genome[traitIndex('size')]!;
      const tempHere = tGlobal + latitudeOffset(params.latitudeGradient, c.y, params.worldHeight);
      const stress = Math.abs(tempHere - c.genome[traitIndex('optimalTemp')]!) / c.genome[traitIndex('tempTolerance')]!;
      c.energy = Math.min(maxEnergyOf(c), c.energy + bite * 4 - 0.01 * size * size * (1 + speed * speed) * 0.1 - 0.02 * stress);
      c.age += 1;

      if (c.age >= params.maturityAge && c.energy > 0.8 * maxEnergyOf(c) && s.creatures.length + born.length < params.maxPopulation) {
        const g = c.genome.slice();
        for (const name of ['hue', 'size', 'maxSpeed'] as const) {
          if (rand(s.rng) >= params.mutationRate * 5) continue;
          const [min, max] = TRAIT_RANGES[name];
          const noise = (rand(s.rng) + rand(s.rng) + rand(s.rng) + rand(s.rng) - 2) * 1.7320508075688772;
          let v = g[traitIndex(name)]! + noise * (max - min) * params.mutationScale;
          v = name === 'hue' ? v - Math.floor(v) : Math.min(max, Math.max(min, v));
          g[traitIndex(name)] = Math.fround(v);
        }
        c.energy *= 0.5;
        const child: Creature = { id: 0, x: c.x, y: c.y, hx: -c.hx, hy: -c.hy, energy: c.energy, age: 0, generation: c.generation + 1, parent: c.id, genome: g };
        born.push(child);
      }
    }

    let write = 0;
    for (const c of s.creatures) {
      let cause: DeathCause | null = null;
      for (const w of wipes) {
        const dx = torusDelta(c.x - w.x, params.worldWidth);
        const dy = torusDelta(c.y - w.y, params.worldHeight);
        if (dx * dx + dy * dy < w.radius * w.radius) cause = 'wipe';
      }
      if (cause === null && c.energy <= 0) cause = 'starvation';
      if (cause === null && c.age >= params.maxAge) cause = 'oldAge';
      if (cause === null) {
        s.creatures[write++] = c;
      } else {
        const k = DEATH_CAUSES.indexOf(cause);
        s.deaths[k] = s.deaths[k]! + 1;
      }
    }
    s.creatures.length = write;
    for (const w of wipes) {
      for (let r = 0; r < rows; r++) {
        for (let q = 0; q < cols; q++) {
          const dx = torusDelta((q + 0.5) * params.foodCellSize - w.x, params.worldWidth);
          const dy = torusDelta((r + 0.5) * params.foodCellSize - w.y, params.worldHeight);
          if (dx * dx + dy * dy < w.radius * w.radius) s.food[r * cols + q] = 0;
        }
      }
    }

    for (const child of born) {
      child.id = s.nextId++;
      s.creatures.push(child);
      s.totalBirths += 1;
    }
    if (tick < params.rescueUntilTick) {
      while (s.creatures.length < params.rescueMinPopulation) {
        spawn(s, randomGenome(s.rng), rand(s.rng) * params.worldWidth, rand(s.rng) * params.worldHeight, 0, 0);
        s.totalImmigrants += 1;
      }
    } else if (!s.rescueEndedAnnounced) {
      s.rescueEndedAnnounced = true;
      events.push({ tick, kind: 'rescueEnded' });
    }

    s.tick = tick;
    const after = speciesCounts();
    for (let id = 1; id <= SPECIES_BUCKETS; id++) {
      const was = before.get(id) ?? 0;
      const now = after.get(id) ?? 0;
      if (was === 0 && now > 0) {
        s.speciesExtinctTick[id - 1] = -1;
        events.push({ tick, kind: 'speciesBorn', speciesId: id, parentSpeciesId: null });
      }
      if (was > 0 && now === 0) {
        s.speciesExtinctTick[id - 1] = tick;
        events.push({ tick, kind: 'speciesExtinct', speciesId: id });
      }
    }
    if (s.creatures.length === 0 && !s.extinctAnnounced) {
      s.extinctAnnounced = true;
      events.push({ tick, kind: 'populationExtinct' });
    }
    return events;
  }

  function snapshot(): SimSnapshot {
    const s = state;
    const creatures: SnapshotValue[] = s.creatures.map((c) => ({
      id: c.id, x: c.x, y: c.y, hx: c.hx, hy: c.hy, energy: c.energy, age: c.age,
      generation: c.generation, parent: c.parent, genome: c.genome.slice(),
    }));
    return {
      schemaVersion: SCHEMA_VERSION,
      tick: s.tick,
      state: {
        tick: s.tick, rng: s.rng.slice(), nextId: s.nextId, creatures, food: s.food.slice(),
        speciesExtinctTick: s.speciesExtinctTick.slice(), totalBirths: s.totalBirths,
        totalImmigrants: s.totalImmigrants, totalFoodEaten: s.totalFoodEaten, totalDistance: s.totalDistance,
        deaths: s.deaths.slice(), extinctAnnounced: s.extinctAnnounced, rescueEndedAnnounced: s.rescueEndedAnnounced,
      },
    };
  }

  function restore(snap: SimSnapshot): void {
    const d = snap.state as unknown as State;
    state = {
      ...d,
      rng: d.rng.slice(),
      food: d.food.slice(),
      speciesExtinctTick: d.speciesExtinctTick.slice(),
      deaths: d.deaths.slice(),
      creatures: d.creatures.map(cloneCreature),
    };
  }

  function traitValues(c: Creature): Record<TraitName, number> {
    const out = {} as Record<TraitName, number>;
    TRAITS.forEach((name, i) => (out[name] = c.genome[GENOME.traitOffset + i]!));
    return out;
  }

  function stats(): TickStats {
    const s = state;
    const n = s.creatures.length;
    const traits = {} as TickStats['traits'];
    TRAITS.forEach((name, i) => {
      let sum = 0;
      let sq = 0;
      for (const c of s.creatures) {
        const v = c.genome[GENOME.traitOffset + i]!;
        sum += v;
        sq += v * v;
      }
      const mean = n > 0 ? sum / n : 0;
      traits[name] = { mean, sd: n > 0 ? Math.sqrt(Math.max(0, sq / n - mean * mean)) : 0 };
    });
    let diversity = 0;
    for (let i = 1; i < n; i++) {
      const a = s.creatures[i - 1]!.genome[traitIndex('hue')]!;
      const b = s.creatures[i]!.genome[traitIndex('hue')]!;
      const d = Math.abs(a - b);
      diversity += Math.min(d, 1 - d) * 2;
    }
    const counts = speciesCounts();
    const deathsByCause = {} as Record<DeathCause, number>;
    DEATH_CAUSES.forEach((cause, i) => (deathsByCause[cause] = s.deaths[i]!));
    let food = 0;
    for (let i = 0; i < s.food.length; i++) food += s.food[i]!;
    let age = 0, energy = 0, gen = 0, maxGen = 0;
    for (const c of s.creatures) {
      age += c.age;
      energy += c.energy / maxEnergyOf(c);
      gen += c.generation;
      maxGen = Math.max(maxGen, c.generation);
    }
    return {
      tick: s.tick,
      population: n,
      speciesAlive: counts.size,
      totalBirths: s.totalBirths,
      totalDeaths: s.deaths.reduce((p, q) => p + q, 0),
      deathsByCause,
      totalImmigrants: s.totalImmigrants,
      totalFoodEaten: s.totalFoodEaten,
      totalDistance: s.totalDistance,
      foodStanding: food,
      temperatureGlobal: temperatureGlobal(s.tick),
      meanAge: n > 0 ? age / n : 0,
      meanEnergy: n > 0 ? energy / n : 0,
      meanGeneration: n > 0 ? gen / n : 0,
      maxGeneration: maxGen,
      diversity: n > 1 ? diversity / (n - 1) : 0,
      traits,
      speciesCounts: [...counts.entries()].sort((p, q) => p[0] - q[0]),
    };
  }

  function renderFrame(): RenderFrame {
    const s = state;
    const n = s.creatures.length;
    const cs = {
      count: n,
      id: new Int32Array(n), speciesId: new Int32Array(n),
      x: new Float32Array(n), y: new Float32Array(n), hx: new Float32Array(n), hy: new Float32Array(n),
      radius: new Float32Array(n), hue: new Float32Array(n), energy: new Float32Array(n), age: new Float32Array(n),
      mature: new Uint8Array(n), senseRange: new Float32Array(n), diet: new Float32Array(n),
    };
    s.creatures.forEach((c, i) => {
      const size = c.genome[traitIndex('size')]!;
      const growth = Math.min(1, c.age / params.maturityAge);
      cs.id[i] = c.id;
      cs.speciesId[i] = speciesOf(c);
      cs.x[i] = c.x;
      cs.y[i] = c.y;
      cs.hx[i] = c.hx;
      cs.hy[i] = c.hy;
      cs.radius[i] = size * (0.5 + 0.5 * growth);
      cs.hue[i] = c.genome[traitIndex('hue')]!;
      cs.energy[i] = Math.max(0, c.energy / maxEnergyOf(c));
      cs.age[i] = c.age / params.maxAge;
      cs.mature[i] = c.age >= params.maturityAge ? 1 : 0;
      cs.senseRange[i] = c.genome[traitIndex('senseRange')]!;
      cs.diet[i] = c.genome[traitIndex('diet')]!;
    });
    return {
      tick: s.tick,
      temperatureGlobal: temperatureGlobal(s.tick),
      latitudeGradient: params.latitudeGradient,
      activeEvents: scheduled
        .filter((e) => s.tick >= e.startTick && (e.endTick === null || s.tick < e.endTick))
        .map((e) => e.index),
      food: { cols, rows, cellSize: params.foodCellSize, maxPerCell: params.foodMaxPerCell, amount: Float32Array.from(s.food) },
      creatures: cs,
    };
  }

  function inspect(id: number): CreatureInspection | null {
    const c = state.creatures.find((k) => k.id === id);
    if (!c) return null;
    const size = c.genome[traitIndex('size')]!;
    return {
      tick: state.tick,
      id: c.id,
      speciesId: speciesOf(c),
      parents: c.parent === 0 ? null : [c.parent, c.parent],
      generation: c.generation,
      x: c.x, y: c.y, hx: c.hx, hy: c.hy,
      radius: size * (0.5 + 0.5 * Math.min(1, c.age / params.maturityAge)),
      energy: c.energy,
      maxEnergy: maxEnergyOf(c),
      age: c.age,
      mature: c.age >= params.maturityAge,
      temperatureHere: temperatureGlobal(state.tick) + latitudeOffset(params.latitudeGradient, c.y, params.worldHeight),
      traits: traitValues(c),
      genome: c.genome.slice(),
      brain: {
        inputs: new Float32Array(BRAIN_INPUTS.length),
        hidden: new Float32Array(BRAIN_HIDDEN),
        outputs: new Float32Array(BRAIN_OUTPUTS.length),
      },
    };
  }

  function species(): readonly SpeciesRecord[] {
    const out: SpeciesRecord[] = [];
    for (let id = 1; id <= SPECIES_BUCKETS; id++) {
      const extinct = state.speciesExtinctTick[id - 1]!;
      out.push({ id, parentId: null, bornTick: 0, extinctTick: extinct < 0 ? null : extinct, hue: (id - 0.5) / SPECIES_BUCKETS, founderId: 0 });
    }
    return out;
  }

  return {
    get tick() {
      return state.tick;
    },
    params,
    scheduledEvents: () => scheduled,
    step,
    isExtinct: () => state.creatures.length === 0,
    snapshot,
    restore,
    stats,
    renderFrame,
    inspect,
    species,
  };
};
