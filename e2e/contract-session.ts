import { readFileSync } from 'node:fs';
import { decode } from '../src/contract/codec.ts';
import type { SessionFile } from '../src/contract/replay.ts';

const path = process.argv[2] ?? 'e2e/out/session-dummy-rust.json';
const file = decode<SessionFile>(readFileSync(path, 'utf8'));
const expected = JSON.parse(readFileSync(`${path}.hashes.json`, 'utf8')) as Array<[number, string]>;

function fnv1a64(bytes: Uint8Array): string {
  let h = 0xcbf29ce484222325n;
  for (const b of bytes) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h.toString(16).padStart(16, '0');
}

const failures: string[] = [];
if (file.kind !== 'ikimono-session') failures.push(`kind is ${file.kind}`);
if (file.keyframes.length !== expected.length) failures.push(`keyframe count ${file.keyframes.length} != ${expected.length}`);
file.keyframes.forEach((k, i) => {
  if (!(k.state instanceof Uint8Array)) failures.push(`keyframe ${k.tick} state is not a Uint8Array`);
  else if (k.tick !== expected[i]?.[0] || fnv1a64(k.state) !== expected[i]?.[1]) failures.push(`keyframe ${k.tick} hash differs`);
});
if (file.stats.some((s) => typeof s.traits.size?.mean !== 'number')) failures.push('stats.traits.size.mean missing');
if (!Array.isArray(file.stats[0]?.speciesCounts)) failures.push('stats.speciesCounts is not an array');
if (file.events.some((e) => typeof e.kind !== 'string' || typeof e.tick !== 'number')) failures.push('event without kind/tick');

console.log(`${file.keyframes.length} keyframes, ${file.stats.length} stats, ${file.events.length} events read by the TS codec`);
if (failures.length > 0) {
  console.log(`FAIL ${failures.join('; ')}`);
  process.exit(1);
}
console.log('PASS Rust SessionFile decodes in TS with byte-identical keyframes');
