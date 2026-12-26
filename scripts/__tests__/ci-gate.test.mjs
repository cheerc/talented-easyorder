import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../ci-gate.mjs', import.meta.url));
const jobs = ['static-and-unit', 'capacity', 'restore-and-matrix', 'emulator-commands', 'emulator-records'];

const needs = (docsOnly, result, override = {}) => ({
  'change-scope': { result: 'success', outputs: { docs_only: docsOnly } },
  ...Object.fromEntries(jobs.map(name => [name, { result }])),
  ...override,
});
const run = (value) => spawnSync(process.execPath, [script], {
  env: { ...process.env, NEEDS: typeof value === 'string' ? value : JSON.stringify(value) },
}).status;

test('full CI passes only when every job succeeded', () => {
  assert.equal(run(needs('false', 'success')), 0);
  for (const name of jobs) {
    for (const result of ['failure', 'cancelled', 'skipped', '']) {
      assert.notEqual(run(needs('false', 'success', { [name]: { result } })), 0, `${name} ${result}`);
    }
    assert.notEqual(run(needs('false', 'success', { [name]: undefined })), 0, `${name} missing`);
  }
});

test('a job added to needs without being listed in the gate still has to succeed', () => {
  assert.notEqual(run(needs('false', 'success', { extra: { result: 'failure' } })), 0);
});

test('docs-only passes only when the jobs were skipped', () => {
  assert.equal(run(needs('true', 'skipped')), 0);
  for (const result of ['failure', 'cancelled']) {
    assert.notEqual(run(needs('true', 'skipped', { capacity: { result } })), 0, result);
  }
  assert.notEqual(run(needs('true', 'skipped', { capacity: undefined })), 0);
});

test('a failed, missing or unclassified change-scope never passes', () => {
  for (const scope of [undefined, { result: 'failure', outputs: {} }, { result: 'cancelled', outputs: { docs_only: 'true' } },
    { result: 'success', outputs: {} }, { result: 'success', outputs: { docs_only: 'yes' } }]) {
    assert.notEqual(run(needs('false', 'success', { 'change-scope': scope })), 0, JSON.stringify(scope));
    assert.notEqual(run(needs('true', 'skipped', { 'change-scope': scope })), 0, JSON.stringify(scope));
  }
  for (const input of ['', '{}', 'null', 'not json']) assert.notEqual(run(input), 0, input);
});
