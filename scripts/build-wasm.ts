import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const BINDGEN_VERSION = '0.2.128';
const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const unknown = args.filter((a) => a !== '--real' && a !== '--no-real');
if (unknown.length > 0) {
  console.error(`usage: node scripts/build-wasm.ts [--real | --no-real]   (unknown: ${unknown.join(' ')})`);
  process.exit(2);
}
const envReal = process.env['IKIMONO_REAL'];
const real = args.includes('--real') || (!args.includes('--no-real') && envReal !== undefined && envReal !== '' && envReal !== '0');
const targetDir = resolve(root, process.env['CARGO_TARGET_DIR'] ?? 'target');
const outDir = join(root, 'src/engine/pkg');

function findBindgen(): string {
  const candidates = [process.env['WASM_BINDGEN'], join(homedir(), '.cargo/bin/wasm-bindgen'), 'wasm-bindgen'].filter(
    (c): c is string => typeof c === 'string' && c !== '',
  );
  const seen: string[] = [];
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (probe.status !== 0) continue;
    const version = probe.stdout.trim().split(/\s+/)[1];
    if (version === BINDGEN_VERSION) return candidate;
    seen.push(`${candidate} is ${version}`);
  }
  console.error(
    `wasm-bindgen CLI ${BINDGEN_VERSION} not found (${seen.join(', ') || 'no wasm-bindgen on PATH or in ~/.cargo/bin'}). ` +
      `The CLI must match the crate version exactly: cargo install wasm-bindgen-cli --version ${BINDGEN_VERSION} --locked`,
  );
  process.exit(1);
}

const bindgen = findBindgen();
const cargoArgs = ['build', '--release', '-p', 'sim-wasm', '--lib', '--target', 'wasm32-unknown-unknown'];
if (real) cargoArgs.push('--features', 'real');
if (args.includes('--no-real')) cargoArgs.push('--no-default-features');
execFileSync('cargo', cargoArgs, { cwd: root, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: targetDir } });

const wasm = join(targetDir, 'wasm32-unknown-unknown/release/sim_wasm.wasm');
if (!existsSync(wasm)) {
  console.error(`cargo finished but ${wasm} does not exist`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
execFileSync(bindgen, [wasm, '--target', 'web', '--out-dir', outDir, '--out-name', 'sim_wasm'], { cwd: root, stdio: 'inherit' });

const size = statSync(join(outDir, 'sim_wasm_bg.wasm')).size;
console.log(`sim-wasm (${real ? 'real + dummy' : args.includes('--no-real') ? 'dummy only' : 'crate default features'}) -> src/engine/pkg, ${(size / 1024).toFixed(0)} KiB`);
