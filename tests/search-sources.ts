#!/usr/bin/env node

/**
 * Search asks the song sources again when one comes up while a query shows.
 *
 * A source drops out of the ready sources while its process starts: on the app's start, and whenever it comes back
 * from its idle stop (which a search itself triggers). A query typed meanwhile skipped the sources, and nothing asked
 * them again once the source was back, so search showed only your own songs until the query changed (GitHub issue
 * #3). Turning the source off and on gives the same change of ready sources on purpose:
 * 1. With fake-source off, a query shows your songs and no sources' part.
 * 2. Turning fake-source on, with the query untouched, brings in its songs.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as tools from '../tools/dev-harness/tools.ts';

async function waitFor(fn: () => Promise<boolean>, what: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (await fn()) return;
    } catch {
      // retry until the timeout
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timeout waiting for ${what} after ${timeoutMs} ms`);
}

const setEnabled = (on: boolean) =>
  tools.evalJs(
    `return await window.__TAURI_INTERNALS__.invoke("plugins_set_enabled", { id: "fake-source", on: ${on} });`
  );
const readySources = async () =>
  ((await tools.evalJs(`return await window.__TAURI_INTERNALS__.invoke("store_sources");`)) as { id: string }[]).map(
    (s) => s.id
  );
/** The count in the search field ("3 yours · 30+ to get") and whether the sources' part shows. */
const searchState = async () =>
  (await tools.evalJs(`
    const count = document.querySelector('.encl-res-count')?.textContent ?? '';
    const group = [...document.querySelectorAll('.encl-overline')].some((e) => e.textContent.includes('song sources'));
    return { count, group };
  `)) as { count: string; group: boolean };

async function run() {
  console.log('===> [Search sources] Starting...');
  const dataDir = path.resolve('target/dev-harness/data-dirs/test-search-sources');
  const libDir = path.resolve('target/dev-harness/lib-dirs/test-search-sources');
  for (const d of [dataDir, libDir]) {
    fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(d, { recursive: true });
  }

  try {
    await tools.appStart({
      headless: true,
      muted: true,
      data_dir: dataDir,
      library_dir: libDir,
      fake_sources: true,
      rebuild: false,
    });
    await waitFor(async () => (await readySources()).includes('fake-source'), 'fake-source to be ready');

    // 1. Source off, then search.
    await setEnabled(false);
    await waitFor(async () => !(await readySources()).includes('fake-source'), 'fake-source to be off');
    await tools.evalJs("window.__shell.openTab('library')");
    await tools.settle(600);
    await tools.press({ keys: ['/'], delay_ms: 120 });
    await tools.settle(400);
    await tools.evalJs(`
      const inp = document.querySelector('input.encl-query-input');
      if (!inp) throw new Error('no search field');
      inp.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Bohemian');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await tools.settle(1000);
    const before = await searchState();
    if (before.group || before.count.includes('to get')) {
      throw new Error(`With the source off, search showed a sources' part: ${JSON.stringify(before)}`);
    }
    console.log(`  ✓ Source off: "${before.count}", no sources' part`);

    // 2. Source back on, query untouched: its songs come in.
    await setEnabled(true);
    await waitFor(async () => {
      const s = await searchState();
      return s.group && /[1-9]\d*\+? to get/.test(s.count);
    }, "the sources' part to come in once fake-source is back");
    console.log(`  ✓ Source back: "${(await searchState()).count}" without a new query`);

    const errors = tools.getLogs({ source: 'webview', level: 'error' }).lines;
    if (errors.length) throw new Error(`Console errors: ${errors.map((l) => l.message).join(' | ')}`);
    console.log('===> [Search sources] PASSED');
  } finally {
    await tools.appStop().catch(() => {});
  }
}

run().catch((e) => {
  console.error('===> [Search sources] FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
