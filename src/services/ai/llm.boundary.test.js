/**
 * CI guard: nothing but src/services/ai/llm.js may call the Anthropic API (no raw URL, no SDK import), so every Claude call
 * is logged in llm_calls. Run: node --test src/services/ai/llm.boundary.test.js  (also: npm run check:llm-boundary)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCAN = ['src', 'scripts', 'server.js'];
const ALLOWED = new Set(['src/services/ai/llm.js']);
const FORBIDDEN = [/api\.anthropic\.com/, /from\s+['"]@anthropic-ai\//, /require\(\s*['"]@anthropic-ai\//];

function* files(path) {
  const st = statSync(path);
  if (st.isFile()) { if (/\.(m?js|cjs|ts)$/.test(path)) yield path; return; }
  for (const name of readdirSync(path)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    yield* files(join(path, name));
  }
}

test('only src/services/ai/llm.js calls the Anthropic API', () => {
  const offenders = [];
  for (const top of SCAN) {
    let it;
    try { it = files(join(ROOT, top)); } catch { continue; }
    for (const f of it) {
      const rel = relative(ROOT, f).split(sep).join('/');
      if (ALLOWED.has(rel) || /\.test\.(m?js|ts)$/.test(rel) || rel.includes('/testSupport/')) continue;
      const text = readFileSync(f, 'utf8');
      // comments that only mention the host are fine; code is what matters
      const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
      if (FORBIDDEN.some((rx) => rx.test(code))) offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, [], `call Claude through src/services/ai/llm.js (callClaude / streamClaude) instead: ${offenders.join(', ')}`);
});
