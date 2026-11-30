import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkToolsCheckSafety, readToolCalls } from './agentToolsCheck.js';
import { TOOL_DEFINITIONS } from '../src/modules/agent/tools/definitions/index.js';

// Importing the script does not run it (main() runs only when it is the entry point); only its pure parts are tested.
const ID = '64b00000000000000000000a';

test('refuses production, an oditoai.com database or page, and a missing or invalid project id', () => {
  assert.equal(checkToolsCheckSafety({ NODE_ENV: 'production', AGENT_TOOLS_CHECK_PROJECT_ID: ID }).ok, false);
  assert.equal(checkToolsCheckSafety({ NODE_ENV: 'Production', AGENT_TOOLS_CHECK_PROJECT_ID: ID }).ok, false);
  assert.equal(checkToolsCheckSafety({ MONGO_URI: 'mongodb+srv://u:p@db.oditoai.com/x', AGENT_TOOLS_CHECK_PROJECT_ID: ID }).ok, false);
  assert.equal(checkToolsCheckSafety({}).ok, false);
  assert.equal(checkToolsCheckSafety({ AGENT_TOOLS_CHECK_PROJECT_ID: '123456789012' }).ok, false);
  assert.equal(checkToolsCheckSafety({ AGENT_TOOLS_CHECK_PROJECT_ID: ID, AGENT_TOOLS_CHECK_PAGE_URL: 'ftp://x' }).ok, false);
  assert.equal(checkToolsCheckSafety({ AGENT_TOOLS_CHECK_PROJECT_ID: ID, AGENT_TOOLS_CHECK_PAGE_URL: 'https://app.oditoai.com/p' }).ok, false);
  const ok = checkToolsCheckSafety({ NODE_ENV: 'development', MONGO_URI: 'mongodb://127.0.0.1:27017', AGENT_TOOLS_CHECK_PROJECT_ID: ID, AGENT_TOOLS_CHECK_PAGE_URL: 'https://shop.example/a' });
  assert.deepEqual(ok, { ok: true, projectId: ID, pageUrl: 'https://shop.example/a' });
});

test('a refusal message never echoes the database connection string', () => {
  const r = checkToolsCheckSafety({ MONGO_URI: 'mongodb+srv://user:secretpw@db.oditoai.com/x', AGENT_TOOLS_CHECK_PROJECT_ID: ID });
  assert.doesNotMatch(r.reason, /secretpw|user:/);
});

test('it only ever calls READ tools, each one at least once with a page URL, and every input is valid for its tool', async () => {
  const kinds = new Map(TOOL_DEFINITIONS.map((d) => [d.name, d.kind]));
  const withPage = readToolCalls('https://shop.example/a');
  assert.ok(withPage.every((c) => kinds.get(c.tool) === 'read'), 'no propose or draft tool');
  assert.deepEqual([...new Set(withPage.map((c) => c.tool))].sort(), TOOL_DEFINITIONS.filter((d) => d.kind === 'read').map((d) => d.name).sort());
  assert.ok(readToolCalls(null).every((c) => !c.input.pageUrl));
  const { createSchemaCheck } = await import('../src/modules/agent/tools/validation.js');
  const check = createSchemaCheck();
  for (const c of withPage) assert.doesNotThrow(() => check({}, TOOL_DEFINITIONS.find((d) => d.name === c.tool), c.input), c.tool);
});
