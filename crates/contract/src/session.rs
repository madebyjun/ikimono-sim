use crate::codec::TaggedBytes;
use crate::types::{
    EnvEventSpec, Scenario, ScheduledEvent, SimEvent, SimParams, SpeciesRecord, TickStats,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SimChoice {
    Real,
    Dummy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EndReason {
    Completed,
    Extinct,
    Error,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    pub scenario: Scenario,
    pub params: SimParams,
    pub scheduled_events: Vec<ScheduledEvent>,
    pub sim: SimChoice,
    pub engine: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressInfo {
    pub computed_tick: u32,
    pub end_tick: u32,
    pub done: bool,
    pub end_reason: Option<EndReason>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimSnapshotJson {
    pub schema_version: u32,
    pub tick: u32,
    pub state: TaggedBytes,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionFile {
    pub schema_version: u32,
    pub kind: String,
    pub meta: SessionMeta,
    pub progress: ProgressInfo,
    pub keyframes: Vec<SimSnapshotJson>,
    pub stats: Vec<TickStats>,
    pub events: Vec<SimEvent>,
    pub species: Vec<SpeciesRecord>,
}

pub const SESSION_KIND: &str = "ikimono-session";
pub const BATCH_KIND: &str = "ikimono-batch";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PopulationSnapshot {
    pub tick: u32,
    pub population: u32,
    pub species_alive: u32,
    pub diversity: f64,
    pub trait_sd: BTreeMap<String, f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchEventOutcome {
    pub index: u32,
    pub spec: EnvEventSpec,
    pub start_tick: u32,
    pub before: Option<PopulationSnapshot>,
    pub min_population_after: u32,
    pub min_population_tick: u32,
    pub survived: bool,
    pub recovered_tick: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRun {
    pub seed: u32,
    pub end_tick: u32,
    pub end_reason: EndReason,
    pub final_population: u32,
    pub events: Vec<BatchEventOutcome>,
    pub stats: Vec<TickStats>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchResult {
    pub schema_version: u32,
    pub kind: String,
    pub scenario: Scenario,
    pub created_at: String,
    pub engine: String,
    pub runs: Vec<BatchRun>,
}
