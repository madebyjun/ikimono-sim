use crate::types::{
    CreatureInspection, RenderFrame, Scenario, ScheduledEvent, SimEvent, SimParams, SpeciesRecord, TickStats,
};

pub trait SimEngine: Sized {
    fn new(scenario: &Scenario) -> Result<Self, String>;
    fn tick(&self) -> u32;
    fn params(&self) -> &SimParams;
    fn scheduled_events(&self) -> &[ScheduledEvent];
    fn step(&mut self) -> Vec<SimEvent>;
    fn is_extinct(&self) -> bool;
    fn snapshot(&self) -> Vec<u8>;
    fn restore(&mut self, snapshot: &[u8]) -> Result<(), String>;
    fn stats(&self) -> TickStats;
    fn render_frame(&self) -> RenderFrame;
    fn inspect(&self, id: u32) -> Option<CreatureInspection>;
    fn species(&self) -> Vec<SpeciesRecord>;
}
