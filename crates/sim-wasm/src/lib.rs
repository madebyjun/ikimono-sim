use contract::{RenderFrame, Scenario, SimEngine};
use dummy::DummyEngine;
use js_sys::{Array, Float32Array, Int32Array, Object, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;

enum Engine {
    Dummy(DummyEngine),
    #[cfg(feature = "real")]
    Real(sim_core::Engine),
}

macro_rules! with_engine {
    ($engine:expr, $e:ident => $body:expr) => {
        match $engine {
            Engine::Dummy($e) => $body,
            #[cfg(feature = "real")]
            Engine::Real($e) => $body,
        }
    };
}

fn json<T: serde::Serialize>(value: &T) -> Result<String, JsError> {
    serde_json::to_string(value).map_err(|e| JsError::new(&format!("cannot serialize engine output: {e}")))
}

fn set(target: &Object, key: &str, value: impl Into<JsValue>) {
    Reflect::set(target, &JsValue::from_str(key), &value.into()).expect("plain objects accept any key");
}

// Why not serde JSON like the other observers: a frame is read every displayed tick, and number arrays in JSON
// would cost a parse plus a conversion per column. Why not views onto wasm memory: they cannot be transferred
// between workers and are detached as soon as the memory grows.
fn frame_to_js(frame: &RenderFrame) -> Object {
    let food = Object::new();
    set(&food, "cols", frame.food.cols);
    set(&food, "rows", frame.food.rows);
    set(&food, "cellSize", frame.food.cell_size);
    set(&food, "maxPerCell", frame.food.max_per_cell);
    set(&food, "amount", Float32Array::from(frame.food.amount.as_slice()));

    let c = &frame.creatures;
    let creatures = Object::new();
    set(&creatures, "count", c.count);
    set(&creatures, "id", Int32Array::from(c.id.as_slice()));
    set(&creatures, "speciesId", Int32Array::from(c.species_id.as_slice()));
    set(&creatures, "x", Float32Array::from(c.x.as_slice()));
    set(&creatures, "y", Float32Array::from(c.y.as_slice()));
    set(&creatures, "hx", Float32Array::from(c.hx.as_slice()));
    set(&creatures, "hy", Float32Array::from(c.hy.as_slice()));
    set(&creatures, "radius", Float32Array::from(c.radius.as_slice()));
    set(&creatures, "hue", Float32Array::from(c.hue.as_slice()));
    set(&creatures, "energy", Float32Array::from(c.energy.as_slice()));
    set(&creatures, "age", Float32Array::from(c.age.as_slice()));
    set(&creatures, "mature", Uint8Array::from(c.mature.as_slice()));
    set(&creatures, "senseRange", Float32Array::from(c.sense_range.as_slice()));
    set(&creatures, "diet", Float32Array::from(c.diet.as_slice()));

    let active = Array::new();
    for index in &frame.active_events {
        active.push(&JsValue::from(*index));
    }

    let out = Object::new();
    set(&out, "tick", frame.tick);
    set(&out, "temperatureGlobal", frame.temperature_global);
    set(&out, "latitudeGradient", frame.latitude_gradient);
    set(&out, "activeEvents", active);
    set(&out, "food", food);
    set(&out, "creatures", creatures);
    out
}

#[wasm_bindgen(js_name = hasReal)]
pub fn has_real() -> bool {
    cfg!(feature = "real")
}

#[wasm_bindgen(js_name = engineLabel)]
pub fn engine_label(choice: &str) -> String {
    format!("sim-wasm {} ({choice})", env!("CARGO_PKG_VERSION"))
}

#[wasm_bindgen]
pub struct WasmSim {
    engine: Engine,
}

#[wasm_bindgen]
impl WasmSim {
    #[wasm_bindgen(constructor)]
    pub fn new(choice: &str, scenario_json: &str) -> Result<WasmSim, JsError> {
        let scenario = Scenario::from_json(scenario_json).map_err(|e| JsError::new(&e))?;
        let engine = match choice {
            "dummy" => Engine::Dummy(DummyEngine::new(&scenario).map_err(|e| JsError::new(&format!("dummy engine: {e}")))?),
            #[cfg(feature = "real")]
            "real" => Engine::Real(sim_core::Engine::new(&scenario).map_err(|e| JsError::new(&format!("real engine: {e}")))?),
            #[cfg(not(feature = "real"))]
            "real" => {
                return Err(JsError::new(
                    "this WASM build does not contain the real engine (sim-core); rebuild with `npm run build:wasm -- --real` (or IKIMONO_REAL=1) or pick the dummy sim",
                ));
            }
            other => return Err(JsError::new(&format!("unknown sim choice {other:?} (expected \"real\" or \"dummy\")"))),
        };
        Ok(WasmSim { engine })
    }

    pub fn tick(&self) -> u32 {
        with_engine!(&self.engine, e => e.tick())
    }

    #[wasm_bindgen(js_name = paramsJson)]
    pub fn params_json(&self) -> Result<String, JsError> {
        with_engine!(&self.engine, e => json(e.params()))
    }

    #[wasm_bindgen(js_name = scheduledEventsJson)]
    pub fn scheduled_events_json(&self) -> Result<String, JsError> {
        with_engine!(&self.engine, e => json(&e.scheduled_events()))
    }

    // Why not always a JSON array: the head sim calls this once per tick at full speed and almost every tick has
    // no events, so "[]" would be allocated, copied across the boundary and parsed for nothing.
    pub fn step(&mut self) -> Result<Option<String>, JsError> {
        let events = with_engine!(&mut self.engine, e => e.step());
        if events.is_empty() { Ok(None) } else { json(&events).map(Some) }
    }

    #[wasm_bindgen(js_name = isExtinct)]
    pub fn is_extinct(&self) -> bool {
        with_engine!(&self.engine, e => e.is_extinct())
    }

    pub fn snapshot(&self) -> Vec<u8> {
        with_engine!(&self.engine, e => e.snapshot())
    }

    pub fn restore(&mut self, state: &[u8]) -> Result<(), JsError> {
        with_engine!(&mut self.engine, e => e.restore(state)).map_err(|e| JsError::new(&format!("restore failed: {e}")))
    }

    #[wasm_bindgen(js_name = statsJson)]
    pub fn stats_json(&self) -> Result<String, JsError> {
        with_engine!(&self.engine, e => json(&e.stats()))
    }

    #[wasm_bindgen(js_name = renderFrame)]
    pub fn render_frame(&self) -> Object {
        frame_to_js(&with_engine!(&self.engine, e => e.render_frame()))
    }

    #[wasm_bindgen(js_name = inspectJson)]
    pub fn inspect_json(&self, id: u32) -> Result<Option<String>, JsError> {
        with_engine!(&self.engine, e => e.inspect(id)).map(|inspection| json(&inspection)).transpose()
    }

    #[wasm_bindgen(js_name = speciesJson)]
    pub fn species_json(&self) -> Result<String, JsError> {
        with_engine!(&self.engine, e => json(&e.species()))
    }
}
