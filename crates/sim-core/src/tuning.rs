use std::collections::BTreeMap;

macro_rules! tuning {
    ($($field:ident : $key:literal = $default:expr),* $(,)?) => {
        #[derive(Clone, Debug, PartialEq)]
        pub struct Tuning {
            $(pub $field: f64,)*
        }

        impl Tuning {
            pub const DEFAULTS: &'static [(&'static str, f64)] = &[$(($key, $default)),*];

            pub fn from_map(map: Option<&BTreeMap<String, f64>>) -> Result<Tuning, String> {
                let mut t = Tuning { $($field: $default,)* };
                for (key, value) in map.into_iter().flatten() {
                    if !value.is_finite() {
                        return Err(format!("tuning.{key} is not finite"));
                    }
                    match key.as_str() {
                        $($key => t.$field = *value,)*
                        // Why not ignore unknown keys: a misspelt key in a parameter sweep would silently run the defaults.
                        other => return Err(format!("unknown tuning key \"{other}\"")),
                    }
                }
                Ok(t)
            }
        }
    };
}

tuning! {
    energy_per_size2: "energyPerSize2" = 1.0,
    food_energy: "foodEnergy" = 4.0,
    eat_rate: "eatRate" = 0.008,
    base_cost: "baseCost" = 0.001,
    move_cost: "moveCost" = 0.001,
    fixed_cost: "fixedCost" = 0.06,
    sense_cost: "senseCost" = 0.0001,
    tolerance_cost: "toleranceCost" = 0.006,
    temp_stress_cost: "tempStressCost" = 1.0,
    temp_lethal: "tempLethal" = 2.5,
    senescence_start: "senescenceStart" = 0.7,
    senescence_cost: "senescenceCost" = 2.0,
    mate_cost: "mateCost" = 0.3,
    mate_cooldown: "mateCooldown" = 80.0,
    initial_energy: "initialEnergy" = 0.6,
    initial_food: "initialFood" = 0.5,
    initial_age_spread: "initialAgeSpread" = 0.5,
    initial_temp_spread: "initialTempSpread" = 5.0,
    initial_pickiness_max: "initialPickinessMax" = 0.3,
    food_seed: "foodSeed" = 0.2,
    fertility_floor: "fertilityFloor" = 0.05,
    fertility_low: "fertilityLow" = 0.35,
    fertility_high: "fertilityHigh" = 0.75,
    brain_weight_limit: "brainWeightLimit" = 3.0,
    brain_init_scale: "brainInitScale" = 0.1,
    dist_trait_weight: "distTraitWeight" = 0.2,
    dist_brain_weight: "distBrainWeight" = 0.8,
    event_temp_delta_max: "eventTempDeltaMax" = 12.0,
    event_cold_chance: "eventColdChance" = 0.7,
    event_temp_ramp: "eventTempRamp" = 300.0,
    event_temp_duration_min: "eventTempDurationMin" = 2000.0,
    event_temp_duration_max: "eventTempDurationMax" = 8000.0,
    event_famine_duration_min: "eventFamineDurationMin" = 500.0,
    event_famine_duration_max: "eventFamineDurationMax" = 2000.0,
    event_famine_depth: "eventFamineDepth" = 0.5,
    event_wipe_radius_max: "eventWipeRadiusMax" = 0.45,
    lesion_inputs: "lesionInputs" = 0.0,
    lesion_outputs: "lesionOutputs" = 0.0,
}
