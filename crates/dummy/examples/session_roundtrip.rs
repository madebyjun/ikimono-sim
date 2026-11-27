use contract::codec::TaggedBytes;
use contract::harness::state_hash;
use contract::session::{EndReason, ProgressInfo, SessionFile, SessionMeta, SimChoice, SimSnapshotJson, SESSION_KIND};
use contract::{Scenario, SimEngine, SCHEMA_VERSION};
use dummy::DummyEngine;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let scenario_path = args.first().expect("usage: session_roundtrip <scenario.json> [out.json]");
    let out = args.get(1).cloned().unwrap_or_else(|| "e2e/out/session-dummy-rust.json".into());
    let scenario = Scenario::from_json(&std::fs::read_to_string(scenario_path).expect("read scenario")).expect("parse scenario");
    let rec = &scenario.recording;

    let mut engine = DummyEngine::new(&scenario).expect("create engine");
    let snapshot = |e: &DummyEngine| SimSnapshotJson { schema_version: SCHEMA_VERSION, tick: e.tick(), state: TaggedBytes(e.snapshot()) };
    let mut keyframes = vec![snapshot(&engine)];
    let mut stats = vec![engine.stats()];
    let mut events = Vec::new();
    while engine.tick() < scenario.ticks && !engine.is_extinct() {
        events.extend(engine.step());
        let t = engine.tick();
        if t % rec.stats_interval == 0 || t == scenario.ticks || engine.is_extinct() {
            stats.push(engine.stats());
        }
        if t % rec.keyframe_interval == 0 {
            keyframes.push(snapshot(&engine));
        }
    }
    let file = SessionFile {
        schema_version: SCHEMA_VERSION,
        kind: SESSION_KIND.into(),
        meta: SessionMeta {
            scenario: scenario.clone(),
            params: engine.params().clone(),
            scheduled_events: engine.scheduled_events().to_vec(),
            sim: SimChoice::Dummy,
            engine: "dummy-session-roundtrip".into(),
        },
        progress: ProgressInfo {
            computed_tick: engine.tick(),
            end_tick: scenario.ticks,
            done: true,
            end_reason: Some(if engine.is_extinct() { EndReason::Extinct } else { EndReason::Completed }),
            error: None,
        },
        keyframes,
        stats,
        events,
        species: engine.species(),
    };

    let text = serde_json::to_string(&file).expect("serialize session");
    let back: SessionFile = serde_json::from_str(&text).expect("deserialize session");
    assert!(back == file, "SessionFile does not survive a Rust JSON round trip");
    for k in &back.keyframes {
        let mut probe = DummyEngine::new(&scenario).expect("create engine");
        probe.restore(&k.state.0).expect("restore keyframe");
        assert!(probe.snapshot() == k.state.0, "keyframe {} is not canonical after the round trip", k.tick);
    }
    if let Some(dir) = std::path::Path::new(&out).parent() {
        std::fs::create_dir_all(dir).expect("create output directory");
    }
    std::fs::write(&out, &text).expect("write session");
    let hashes: Vec<(u32, String)> = file.keyframes.iter().map(|k| (k.tick, state_hash(&k.state.0))).collect();
    std::fs::write(format!("{out}.hashes.json"), serde_json::to_string_pretty(&hashes).expect("serialize hashes")).expect("write hashes");
    println!("{} keyframes, {} stats, {} events, {} bytes -> {out}", file.keyframes.len(), file.stats.len(), file.events.len(), text.len());
}
