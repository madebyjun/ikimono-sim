use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

macro_rules! sim_params {
    ($($field:ident : $ty:ty),* $(,)?) => {
        #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        pub struct SimParams {
            $(pub $field: $ty,)*
        }

        #[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        pub struct SimParamsPatch {
            $(
                #[serde(default, skip_serializing_if = "Option::is_none")]
                pub $field: Option<$ty>,
            )*
        }

        impl SimParamsPatch {
            pub fn apply(&self, mut base: SimParams) -> SimParams {
                $(if let Some(v) = &self.$field { base.$field = v.clone(); })*
                base
            }
        }
    };
}

sim_params! {
    world_width: f64,
    world_height: f64,
    food_cell_size: f64,
    food_max_per_cell: f64,
    food_growth_rate: f64,
    fertility_scale: f64,
    initial_population: u32,
    max_population: u32,
    rescue_until_tick: u32,
    rescue_min_population: u32,
    base_temperature: f64,
    season_amplitude: f64,
    season_period_ticks: u32,
    latitude_gradient: f64,
    maturity_age: u32,
    max_age: u32,
    max_turn_rate: f64,
    mutation_rate: f64,
    mutation_scale: f64,
    species_threshold: f64,
    species_refresh_ticks: u32,
    predation_enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum EnvEventSpec {
    TemperatureShift { at_tick: u32, delta: f64, ramp_ticks: u32, duration_ticks: Option<u32> },
    Famine { at_tick: u32, duration_ticks: u32, food_growth_multiplier: f64 },
    RegionWipe { at_tick: u32, x: f64, y: f64, radius: f64 },
}

impl EnvEventSpec {
    pub fn at_tick(&self) -> u32 {
        match self {
            EnvEventSpec::TemperatureShift { at_tick, .. }
            | EnvEventSpec::Famine { at_tick, .. }
            | EnvEventSpec::RegionWipe { at_tick, .. } => *at_tick,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EnvEventKind {
    TemperatureShift,
    Famine,
    RegionWipe,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RandomEventsConfig {
    pub start_tick: u32,
    pub end_tick: u32,
    pub mean_interval_ticks: u32,
    pub kinds: Vec<EnvEventKind>,
    pub severity: (f64, f64),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordingConfig {
    pub keyframe_interval: u32,
    pub stats_interval: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Scenario {
    pub schema_version: u32,
    pub name: String,
    pub seed: u32,
    pub ticks: u32,
    pub recording: RecordingConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<SimParamsPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tuning: Option<BTreeMap<String, f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<EnvEventSpec>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub random_events: Option<RandomEventsConfig>,
}

impl Scenario {
    pub fn from_json(text: &str) -> Result<Scenario, String> {
        let scenario: Scenario = serde_json::from_str(text).map_err(|e| format!("invalid scenario: {e}"))?;
        if scenario.schema_version != crate::SCHEMA_VERSION {
            return Err(format!("unsupported scenario schemaVersion {}", scenario.schema_version));
        }
        Ok(scenario)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledEvent {
    pub index: u32,
    pub start_tick: u32,
    pub end_tick: Option<u32>,
    pub spec: EnvEventSpec,
    pub random: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeathCause {
    Starvation,
    OldAge,
    Temperature,
    Wipe,
    Predation,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeathCounts {
    pub starvation: u32,
    pub old_age: u32,
    pub temperature: u32,
    pub wipe: u32,
    pub predation: u32,
}

impl DeathCounts {
    pub fn add(&mut self, cause: DeathCause) {
        match cause {
            DeathCause::Starvation => self.starvation += 1,
            DeathCause::OldAge => self.old_age += 1,
            DeathCause::Temperature => self.temperature += 1,
            DeathCause::Wipe => self.wipe += 1,
            DeathCause::Predation => self.predation += 1,
        }
    }

    pub fn total(&self) -> u32 {
        self.starvation + self.old_age + self.temperature + self.wipe + self.predation
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SimEvent {
    EnvEventStart { tick: u32, event_index: u32 },
    EnvEventEnd { tick: u32, event_index: u32 },
    SpeciesBorn { tick: u32, species_id: u32, parent_species_id: Option<u32> },
    SpeciesExtinct { tick: u32, species_id: u32 },
    RescueEnded { tick: u32 },
    PopulationExtinct { tick: u32 },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TraitSummary {
    pub mean: f64,
    pub sd: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TickStats {
    pub tick: u32,
    pub population: u32,
    pub species_alive: u32,
    pub total_births: u32,
    pub total_deaths: u32,
    pub deaths_by_cause: DeathCounts,
    pub total_immigrants: u32,
    pub total_food_eaten: f64,
    pub total_distance: f64,
    pub food_standing: f64,
    pub temperature_global: f64,
    pub mean_age: f64,
    pub mean_energy: f64,
    pub mean_generation: f64,
    pub max_generation: u32,
    pub diversity: f64,
    pub traits: BTreeMap<String, TraitSummary>,
    pub species_counts: Vec<(u32, u32)>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeciesRecord {
    pub id: u32,
    pub parent_id: Option<u32>,
    pub born_tick: u32,
    pub extinct_tick: Option<u32>,
    pub hue: f32,
    pub founder_id: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoodLayer {
    pub cols: u32,
    pub rows: u32,
    pub cell_size: f64,
    pub max_per_cell: f64,
    pub amount: Vec<f32>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatureColumns {
    pub count: u32,
    pub id: Vec<i32>,
    pub species_id: Vec<i32>,
    pub x: Vec<f32>,
    pub y: Vec<f32>,
    pub hx: Vec<f32>,
    pub hy: Vec<f32>,
    pub radius: Vec<f32>,
    pub hue: Vec<f32>,
    pub energy: Vec<f32>,
    pub age: Vec<f32>,
    pub mature: Vec<u8>,
    pub sense_range: Vec<f32>,
    pub diet: Vec<f32>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderFrame {
    pub tick: u32,
    pub temperature_global: f64,
    pub latitude_gradient: f64,
    pub active_events: Vec<u32>,
    pub food: FoodLayer,
    pub creatures: CreatureColumns,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct BrainActivity {
    pub inputs: Vec<f32>,
    pub hidden: Vec<f32>,
    pub outputs: Vec<f32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatureInspection {
    pub tick: u32,
    pub id: u32,
    pub species_id: u32,
    pub parents: Option<(u32, u32)>,
    pub generation: u32,
    pub x: f64,
    pub y: f64,
    pub hx: f64,
    pub hy: f64,
    pub radius: f64,
    pub energy: f64,
    pub max_energy: f64,
    pub age: u32,
    pub mature: bool,
    pub temperature_here: f64,
    pub traits: BTreeMap<String, f32>,
    pub genome: Vec<f32>,
    pub brain: BrainActivity,
}
