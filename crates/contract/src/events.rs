use crate::types::EnvEventSpec;

pub fn event_end_tick(spec: &EnvEventSpec) -> Option<u32> {
    match *spec {
        EnvEventSpec::TemperatureShift { at_tick, ramp_ticks, duration_ticks, .. } => {
            duration_ticks.map(|d| at_tick + 2 * ramp_ticks.max(1) + d)
        }
        EnvEventSpec::Famine { at_tick, duration_ticks, .. } => Some(at_tick + duration_ticks),
        EnvEventSpec::RegionWipe { at_tick, .. } => Some(at_tick + 1),
    }
}

pub fn is_active(spec: &EnvEventSpec, tick: u32) -> bool {
    tick >= spec.at_tick() && event_end_tick(spec).is_none_or(|end| tick < end)
}

pub fn temperature_offset_at(spec: &EnvEventSpec, tick: u32) -> f64 {
    let EnvEventSpec::TemperatureShift { at_tick, delta, ramp_ticks, duration_ticks } = *spec else {
        return 0.0;
    };
    if tick < at_tick {
        return 0.0;
    }
    let ramp = ramp_ticks.max(1) as f64;
    let since_start = (tick - at_tick) as f64;
    if since_start < ramp {
        return delta * since_start / ramp;
    }
    let Some(duration) = duration_ticks else {
        return delta;
    };
    let since_hold_end = since_start - ramp - duration as f64;
    if since_hold_end < 0.0 {
        delta
    } else if since_hold_end < ramp {
        delta - delta * since_hold_end / ramp
    } else {
        0.0
    }
}

pub fn season_offset_at(amplitude: f64, period_ticks: u32, tick: u32) -> f64 {
    let phase = (tick % period_ticks) as f64 / period_ticks as f64;
    amplitude * (1.0 - 4.0 * (phase - 0.5).abs())
}

pub fn latitude_offset(latitude_gradient: f64, y: f64, world_height: f64) -> f64 {
    latitude_gradient * (0.5 - (2.0 * y / world_height - 1.0).abs())
}
