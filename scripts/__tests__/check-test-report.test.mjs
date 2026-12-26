import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../check-test-report.mjs', import.meta.url));

const passing = () => ({
  numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0,
  testResults: [
    { name: '/repo/frontend/src/a.spec.ts', assertionResults: [{ fullName: 'suite P06.3: creates', status: 'passed' }] },
    { name: '/repo/frontend/src/b.spec.ts', assertionResults: [{ title: 'P07.1: reads', status: 'passed' }] },
  ],
});

function run(report, ...args) {
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  try {
    const path = join(dir, 'report.json');
    if (report !== undefined) writeFileSync(path, typeof report === 'string' ? report : JSON.stringify(report));
    return spawnSync(process.execPath, [script, path, '--label', 'proof', ...args], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fails = (report, args, message) => {
  const result = run(report, ...args);
  assert.notEqual(result.status, 0, `expected a failure: ${message}`);
  assert.match(result.stderr, message);
};

test('a fully passing report satisfies every requirement and prints its counts', () => {
  const result = run(passing(), '--min', '2', '--file', 'a.spec.ts', '--file', 'b.spec.ts',
    '--case', 'a.spec.ts=P06.3:', '--case', 'b.spec.ts=P07.');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /proof: total=2, passed=2, failed=0, skipped=0, files=2/);
});

test('a missing or unreadable report fails', () => {
  fails(undefined, [], /report is missing or unreadable/);
  fails('not json', [], /report is missing or unreadable/);
  fails('{}', [], /no test counts/);
  fails('null', [], /no test counts/);
});

test('zero, failed, skipped or not-run tests fail', () => {
  fails({ ...passing(), numTotalTests: 0, numPassedTests: 0 }, [], /at least 1/);
  fails({ ...passing(), numPassedTests: 1, numFailedTests: 1 }, [], /1 failed/);
  fails({ ...passing(), numPassedTests: 1, numPendingTests: 1 }, [], /1 skipped/);
  fails({ ...passing(), numPassedTests: 1 }, [], /1 of 2 passed/);
});

test('fewer tests than the minimum fails', () => {
  fails(passing(), ['--min', '3'], /at least 3/);
});

test('a required test file that did not run fails, and a suffix of another name does not count', () => {
  fails(passing(), ['--file', 'c.spec.ts'], /c\.spec\.ts did not run/);
  fails(passing(), ['--file', 'spec.ts'], /spec\.ts did not run/);
});

test('a required case must exist in that file and pass', () => {
  fails(passing(), ['--case', 'a.spec.ts=P06.5:'], /a\.spec\.ts has no case "P06\.5:"/);
  fails(passing(), ['--case', 'b.spec.ts=P06.3:'], /b\.spec\.ts has no case "P06\.3:"/);
  const todo = passing();
  todo.testResults[0].assertionResults.push({ fullName: 'P06.3: later', status: 'todo' });
  fails(todo, ['--case', 'a.spec.ts=P06.3:'], /a\.spec\.ts case "P06\.3:" did not pass/);
});

test('a mistyped requirement fails instead of being ignored', () => {
  fails(passing(), ['--minimum', '3'], /minimum/);
  fails(passing(), ['--min', 'three'], /--min/);
  fails(passing(), ['--case', 'a.spec.ts'], /--case/);
});
