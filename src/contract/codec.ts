type TypedArrayTag = 'f64' | 'f32' | 'i32' | 'u32' | 'u8';
type AnyTypedArray = Float64Array | Float32Array | Int32Array | Uint32Array | Uint8Array;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_INDEX[B64.charCodeAt(i)] = i;

function tagOf(value: unknown): TypedArrayTag | null {
  if (value instanceof Float64Array) return 'f64';
  if (value instanceof Float32Array) return 'f32';
  if (value instanceof Int32Array) return 'i32';
  if (value instanceof Uint32Array) return 'u32';
  if (value instanceof Uint8Array) return 'u8';
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  const codes = new Uint8Array(Math.ceil(bytes.length / 3) * 4);
  let o = 0;
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    codes[o++] = B64.charCodeAt(n >> 18);
    codes[o++] = B64.charCodeAt((n >> 12) & 63);
    codes[o++] = B64.charCodeAt((n >> 6) & 63);
    codes[o++] = B64.charCodeAt(n & 63);
  }
  const rest = bytes.length - i;
  if (rest > 0) {
    const n = (bytes[i]! << 16) | (rest === 2 ? bytes[i + 1]! << 8 : 0);
    codes[o++] = B64.charCodeAt(n >> 18);
    codes[o++] = B64.charCodeAt((n >> 12) & 63);
    codes[o++] = rest === 2 ? B64.charCodeAt((n >> 6) & 63) : 61;
    codes[o++] = 61;
  }
  let out = '';
  for (let c = 0; c < codes.length; c += 0x8000) {
    out += String.fromCharCode.apply(null, Array.from(codes.subarray(c, c + 0x8000)));
  }
  return out;
}

function base64ToBytes(text: string): Uint8Array {
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const a = B64_INDEX[text.charCodeAt(i)]!;
    const b = B64_INDEX[text.charCodeAt(i + 1)]!;
    const c = text[i + 2] === '=' ? 0 : B64_INDEX[text.charCodeAt(i + 2)]!;
    const d = text[i + 3] === '=' ? 0 : B64_INDEX[text.charCodeAt(i + 3)]!;
    if (a < 0 || b < 0 || c < 0 || d < 0) throw new Error('codec: invalid base64');
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (o < bytes.length) bytes[o++] = (n >> 16) & 255;
    if (o < bytes.length) bytes[o++] = (n >> 8) & 255;
    if (o < bytes.length) bytes[o++] = n & 255;
  }
  return bytes;
}

// Why not DataView: every engine we target is little-endian, and per-element DataView access is far slower on keyframe-sized arrays.
function typedToBytes(value: AnyTypedArray): Uint8Array {
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function bytesToTyped(tag: TypedArrayTag, bytes: Uint8Array): AnyTypedArray {
  const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
  switch (tag) {
    case 'f64':
      return new Float64Array(buffer);
    case 'f32':
      return new Float32Array(buffer);
    case 'i32':
      return new Int32Array(buffer);
    case 'u32':
      return new Uint32Array(buffer);
    case 'u8':
      return new Uint8Array(buffer);
  }
}

function toJsonSafe(value: unknown, path: string): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { $num: 'NaN' };
    if (value === Infinity) return { $num: 'Infinity' };
    if (value === -Infinity) return { $num: '-Infinity' };
    if (Object.is(value, -0)) return { $num: '-0' };
    return value;
  }
  const tag = tagOf(value);
  if (tag !== null) return { $ta: tag, b64: bytesToBase64(typedToBytes(value as AnyTypedArray)) };
  if (Array.isArray(value)) return value.map((item, i) => toJsonSafe(item, `${path}[${i}]`));
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key.startsWith('$')) throw new Error(`codec: key starting with "$" at ${path}.${key}`);
      out[key] = toJsonSafe(item, `${path}.${key}`);
    }
    return out;
  }
  throw new Error(`codec: unsupported value at ${path} (${Object.prototype.toString.call(value)})`);
}

export function encode(value: unknown): string {
  return JSON.stringify(toJsonSafe(value, '$'));
}

export function decode<T = unknown>(text: string): T {
  return JSON.parse(text, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    if (typeof record['$num'] === 'string') return Number(record['$num'] === '-0' ? -0 : record['$num']);
    if (typeof record['$ta'] === 'string' && typeof record['b64'] === 'string') {
      return bytesToTyped(record['$ta'] as TypedArrayTag, base64ToBytes(record['b64']));
    }
    return value;
  }) as T;
}
