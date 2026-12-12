#!/usr/bin/env node

/**
 * Encore Full Verification Script
 * Cross-platform verification (macOS, Windows, Linux), after pruning target/debug if it is over
 * its size limit (scripts/prune-target.ts), validating:
 * 1. Rust workspace tests (including pitch golden test)
 * 2. Frontend desktop app build & production bundle leak check
 * 3. Dev harness self-test
 * 4. The app test suites in tests/ (input router, focus, shell, mic registry, screen rules, smoke walk, ...),
 *    in parallel
 */

import { execSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pruneTarget } from './prune-target.ts';

function releaseBinaryPath(): string {
  const binName = process.platform === 'win32' ? 'encore.exe' : 'encore';
  return path.resolve('target/release', binName);
}

function hasBinary(cmd: string): boolean {
  try {
    const checkCmd = process.platform === 'win32' ? `where ${cmd}` : `command -v ${cmd}`;
    execSync(checkCmd, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function checkFrontendBundleLeak(): void {
  const assetsDir = path.resolve('apps/desktop/dist/assets');
  if (!fs.existsSync(assetsDir)) {
    throw new Error(`Frontend dist assets directory not found at ${assetsDir}`);
  }

  const forbiddenRegex = /debug_inject_pitch|debug_state|Live Pitch Telemetry|Captured Twitches|Live Oscilloscope/;
  const files = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));

  for (const file of files) {
    const content = fs.readFileSync(path.join(assetsDir, file), 'utf8');
    if (forbiddenRegex.test(content)) {
      throw new Error(`ERROR: Debug tools leaked into production frontend bundle in ${file}!`);
    }
  }
}

function checkReleaseBinaryLeak(): void {
  const releaseBin = releaseBinaryPath();

  if (fs.existsSync(releaseBin)) {
    const buffer = fs.readFileSync(releaseBin);
    const content = buffer.toString('latin1');
    if (content.includes('debug_inject_pitch') || content.includes('debug_state')) {
      throw new Error('ERROR: Debug commands found in release binary!');
    }
    if (content.includes('encore-echo-plugin')) {
      throw new Error('ERROR: encore-echo-plugin found in release binary!');
    }
  }
}

function checkAudioEngineGuard(): void {
  const srcDir = path.resolve('apps/desktop/src');
  const files: string[] = [];

  function scanDir(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(fullPath);
      } else if (/\.(tsx?|jsx?|html)$/.test(entry.name)) {
        files.push(fullPath);
      }
    }
  }
  scanDir(srcDir);

  const forbiddenPatterns = [
    { regex: /new\s+Audio\s*\(/, name: 'new Audio()' },
    { regex: /\bAudioContext\b/, name: 'AudioContext' },
    { regex: /<audio\b/, name: '<audio> element' },
    { regex: /<video\b(?![^>]*\bmuted\b)/, name: 'unmuted <video> element' },
  ];

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    for (const { regex, name } of forbiddenPatterns) {
      if (regex.test(content)) {
        throw new Error(
          `Audio engine guard violation in ${path.relative(process.cwd(), file)}: forbidden ${name} found. Every sound must go through the Rust audio engine!`
        );
      }
    }
  }
}

/** Runs a command with its output buffered, so parallel runs don't interleave; prints it when done. */
function runBuffered(
  name: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ name: string; ok: boolean; ms: number }> {
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('close', (code) => {
      const ok = code === 0;
      const ms = Date.now() - start;
      console.log(`\n===> [${name}] ${ok ? 'PASSED' : 'FAILED'} in ${(ms / 1000).toFixed(1)}s`);
      if (!ok || process.env.VERIFY_VERBOSE) console.log(output);
      resolve({ name, ok, ms });
    });
  });
}

async function main() {
  const env: NodeJS.ProcessEnv = { ...process.env };

  if (process.env.RUSTC_WRAPPER !== undefined) {
    env.RUSTC_WRAPPER = process.env.RUSTC_WRAPPER;
  } else if (hasBinary('sccache')) {
    try {
      execSync('sccache --show-stats', { stdio: 'ignore' });
      env.RUSTC_WRAPPER = 'sccache';
      env.SCCACHE_CACHE_SIZE = env.SCCACHE_CACHE_SIZE || '30G';
    } catch {
      env.RUSTC_WRAPPER = '';
    }
  }

  // Keeps the build folders from growing without bound across builds (see scripts/prune-target.ts).
  pruneTarget();

  console.log('===> [1/4] Running Rust Workspace Tests...');
  execSync('cargo test --workspace', { stdio: 'inherit', env });

  console.log('===> [1.5/4] Checking IPC bindings freshness...');
  const bindingsPath = path.resolve('apps/desktop/src/ipc/bindings.ts');
  const debugBindingsPath = path.resolve('apps/desktop/src/ipc/debug_bindings.ts');
  const beforeBindings = fs.readFileSync(bindingsPath, 'utf8');
  const beforeDebugBindings = fs.readFileSync(debugBindingsPath, 'utf8');
  execSync('cargo run --bin export_bindings', { stdio: 'inherit', env });
  const afterBindings = fs.readFileSync(bindingsPath, 'utf8');
  const afterDebugBindings = fs.readFileSync(debugBindingsPath, 'utf8');
  if (beforeBindings !== afterBindings || beforeDebugBindings !== afterDebugBindings) {
    throw new Error('IPC bindings are stale. Run cargo run --bin export_bindings or just bindings.');
  }

  console.log('===> [1.6/4] Checking plugin protocol OpenRPC document freshness...');
  const openrpcPath = path.resolve('protocol/plugin-protocol.openrpc.json');
  const beforeOpenrpc = fs.existsSync(openrpcPath) ? fs.readFileSync(openrpcPath, 'utf8') : '';
  execSync('cargo run --bin export_plugin_protocol', { stdio: 'inherit', env });
  const afterOpenrpc = fs.existsSync(openrpcPath) ? fs.readFileSync(openrpcPath, 'utf8') : '';
  if (beforeOpenrpc !== afterOpenrpc) {
    fs.writeFileSync(openrpcPath, beforeOpenrpc);
    throw new Error(
      'protocol/plugin-protocol.openrpc.json is stale. Run cargo run --bin export_plugin_protocol or just plugin-protocol.'
    );
  }

  console.log('===> [2/4] Typechecking, Linting, Formatting, Unit Tests, Building & Checking Leaks...');
  execSync('just typecheck lint format-check-web test-frontend build-frontend', { stdio: 'inherit', env });
  checkAudioEngineGuard();
  checkFrontendBundleLeak();
  checkReleaseBinaryLeak();
  // Views draw from props and never reach IPC, services, shell or audio.
  execSync('node scripts/check-view-purity.ts', { stdio: 'inherit', env });

  // The self-test runs alone first: its app_start does the incremental build the other runs reuse.
  console.log('===> [3/4] Running Dev Harness Self-Test...');
  execSync('node tests/selftest.ts', { stdio: 'inherit', env });

  // Every suite launches their own headless app on a free port with their own
  // data dir, so they run in parallel. Output is shown for failures (or with VERIFY_VERBOSE=1).
  // Nothing may build here: every cargo build, even with nothing to compile, deletes and recreates
  // target/debug/encore, so a concurrent spawn can fail with ENOENT.
  console.log('===> [4/4] Running the app test suites in parallel...');
  const stageEnv: NodeJS.ProcessEnv = { ...env, ENCORE_SKIP_BUILD: '1' };
  const runs = [
    ...[
      'input-router',
      'focus-manager',
      'shell',
      'mic-registry',
      'library-mouse',
      'screen-rules',
      'smokewalk',
      'score',
      'plugins',
      'plugins-ui',
      'get-songs',
      'search-sources',
      'stems',
      'calibration',
      'vocal-splitting-ui',
      'video-shapes',
    ].map((suite) => runBuffered(suite, [`tests/${suite}.ts`], { ...stageEnv, ENCORE_HARNESS_INSTANCE: suite })),
  ];
  const failed = (await Promise.all(runs)).filter((r) => !r.ok);
  if (failed.length > 0) {
    throw new Error(`Failed: ${failed.map((r) => r.name).join(', ')}`);
  }

  console.log('===> All verification checks PASSED!');
}

main().catch((err: unknown) => {
  console.error('\nVerification failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
