import { decode, encode } from '../contract/codec.ts';
import type { SessionFile } from '../contract/replay.ts';
import { SCHEMA_VERSION } from '../contract/sim.ts';

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Why not `encode(file)` in one call: a long recording holds hundreds of megabytes of keyframes, and a single
// JSON string of that size sits close to the engine's string length limit and doubles the peak memory. The
// pieces below concatenate to exactly the text `encode(file)` would produce.
export async function encodeSessionFile(file: SessionFile, gzip: boolean): Promise<Uint8Array> {
  const utf8 = new TextEncoder();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const push = (text: string): void => {
    parts.push(utf8.encode(text));
  };
  push(`{"schemaVersion":${encode(file.schemaVersion)},"kind":${encode(file.kind)},"meta":${encode(file.meta)},"progress":${encode(file.progress)},"keyframes":[`);
  file.keyframes.forEach((keyframe, i) => push((i === 0 ? '' : ',') + encode(keyframe)));
  push(`],"stats":${encode(file.stats)},"events":${encode(file.events)},"species":${encode(file.species)}}`);
  const blob = new Blob(parts);
  return gzip ? collect(blob.stream().pipeThrough(new CompressionStream('gzip'))) : new Uint8Array(await blob.arrayBuffer());
}

export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function decodeSessionFile(bytes: Uint8Array): Promise<SessionFile> {
  const raw = isGzip(bytes)
    ? await collect(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip')))
    : bytes;
  let file: SessionFile;
  try {
    file = decode<SessionFile>(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch (error) {
    throw new Error(`not an ikimono session file: ${String(error)}`);
  }
  if (file === null || typeof file !== 'object' || file.kind !== 'ikimono-session' || file.schemaVersion !== SCHEMA_VERSION) {
    throw new Error('not an ikimono session file');
  }
  if (!Array.isArray(file.keyframes) || file.keyframes[0]?.tick !== 0 || file.keyframes.some((k) => !(k.state instanceof Uint8Array))) {
    throw new Error('ikimono session file has no usable keyframes (expected Uint8Array states starting at tick 0)');
  }
  return file;
}
