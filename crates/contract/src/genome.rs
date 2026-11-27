pub const TRAITS: [&str; 10] = [
    "size",
    "maxSpeed",
    "senseRange",
    "optimalTemp",
    "tempTolerance",
    "reproThreshold",
    "offspringInvestment",
    "hue",
    "matePickiness",
    "diet",
];

pub const TRAIT_RANGES: [(f32, f32); 10] = [
    (3.0, 12.0),
    (0.3, 3.0),
    (15.0, 150.0),
    (-10.0, 40.0),
    (1.0, 15.0),
    (0.3, 0.95),
    (0.1, 0.6),
    (0.0, 1.0),
    (0.0, 1.0),
    (0.0, 1.0),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Trait {
    Size,
    MaxSpeed,
    SenseRange,
    OptimalTemp,
    TempTolerance,
    ReproThreshold,
    OffspringInvestment,
    Hue,
    MatePickiness,
    Diet,
}

impl Trait {
    pub const ALL: [Trait; 10] = [
        Trait::Size,
        Trait::MaxSpeed,
        Trait::SenseRange,
        Trait::OptimalTemp,
        Trait::TempTolerance,
        Trait::ReproThreshold,
        Trait::OffspringInvestment,
        Trait::Hue,
        Trait::MatePickiness,
        Trait::Diet,
    ];

    pub const fn name(self) -> &'static str {
        TRAITS[self as usize]
    }

    pub const fn range(self) -> (f32, f32) {
        TRAIT_RANGES[self as usize]
    }

    pub const fn gene(self) -> usize {
        TRAIT_OFFSET + self as usize
    }
}

pub const BRAIN_INPUTS: [&str; 11] = [
    "foodFwd",
    "foodLeft",
    "foodHere",
    "otherFwd",
    "otherLeft",
    "otherProximity",
    "otherSizeRatio",
    "otherHueDiff",
    "energy",
    "tempStress",
    "tempAhead",
];
pub const BRAIN_HIDDEN: usize = 8;
pub const BRAIN_OUTPUTS: [&str; 2] = ["turn", "throttle"];

pub const N_IN: usize = BRAIN_INPUTS.len();
pub const N_OUT: usize = BRAIN_OUTPUTS.len();

pub const TRAIT_OFFSET: usize = 0;
pub const W1_OFFSET: usize = TRAITS.len();
pub const B1_OFFSET: usize = W1_OFFSET + N_IN * BRAIN_HIDDEN;
pub const W2_OFFSET: usize = B1_OFFSET + BRAIN_HIDDEN;
pub const B2_OFFSET: usize = W2_OFFSET + BRAIN_HIDDEN * N_OUT;
pub const GENOME_LENGTH: usize = B2_OFFSET + N_OUT;

pub type Genome = [f32; GENOME_LENGTH];

pub fn softsign(x: f64) -> f64 {
    x / (1.0 + x.abs())
}

pub fn hue_diff(a: f32, b: f32) -> f32 {
    let d = (a - b).abs();
    d.min(1.0 - d) * 2.0
}
