import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const e2eWorkflow = readFileSync(new URL('../../.github/workflows/e2e-tests.yml', import.meta.url), 'utf8');
const ciSection = (name) => workflow.split(`\n  ${name}:\n`)[1]?.split(/\n  (?=[\w-]+:\n)/)[0] ?? '';
const jobSection = (name) => e2eWorkflow.split(`\n  ${name}:\n`)[1]?.split(/\n  (?=[\w-]+:\n)/)[0] ?? '';
const pkg = JSON.parse(readFileSync(new URL('../../frontend/package.json', import.meta.url), 'utf8'));
const gate = fileURLToPath(new URL('../e2e-ci-gate.mjs', import.meta.url));

test('the E2E workflow runs every existing Playwright configuration and Hosting smoke in isolated shards', () => {
  const script = pkg.scripts['test:e2e'];
  const expected = ['playwright.config.ts', ...script.matchAll(/--config\s+(playwright\.[\w-]+\.config\.ts)/g)].map(x => typeof x === 'string' ? x : x[1]).sort();
  const required = [
    'playwright.config.ts', 'playwright.p12c.config.ts',
    'playwright.p13a.config.ts', 'playwright.p13a-dev.config.ts', 'playwright.p13a-no-config.config.ts',
    'playwright.p13b1.config.ts', 'playwright.p13b2.config.ts', 'playwright.keyboard.config.ts',
  ].sort();
  const actual = [...e2eWorkflow.matchAll(/^\s+- config: (playwright(?:\.[\w-]+)?\.config\.ts)$/gm)].map(x => x[1]).sort();
  assert.deepEqual(expected, required);
  assert.deepEqual(actual, required);
  assert.match(e2eWorkflow, /- config: hosting\s*$/m);
  assert.match(e2eWorkflow, /fail-fast: false/);
  const shards = jobSection('e2e-shards');
  const aggregate = jobSection('e2e');
  assert.doesNotMatch(shards, /^    (needs|if):/m, 'the nightly shards always run');
  assert.match(shards, /firebase emulators:exec --project demo-easyorder --only auth,firestore/);
  assert.match(aggregate, /needs: \[e2e-shards\]/);
  assert.match(aggregate, /if: always\(\)/);
  assert.match(aggregate, /node --test scripts\/__tests__\/e2e-ci\.test\.mjs/);
  assert.match(aggregate, /node scripts\/e2e-ci-gate\.mjs "\$SHARDS_RESULT"/);
  assert.match(e2eWorkflow, /name: playwright-report-\$\{\{ matrix\.config \}\}/);
  assert.match(e2eWorkflow, /name: test-results-\$\{\{ matrix\.config \}\}/);
});

test('pull requests and main pushes no longer run browser suites', () => {
  assert.doesNotMatch(workflow, /^  e2e(-shards)?:$/m);
  assert.doesNotMatch(workflow, /playwright/i);
});

test('E2E runs only on the daily schedule or by hand, and a manual run never cancels the nightly one', () => {
  const on = /^on:\n((?:(?: {2}.*)?\n)+?)(?=\S)/m.exec(e2eWorkflow)?.[1] ?? '';
  assert.deepEqual([...on.matchAll(/^ {2}([\w_]+):/gm)].map(x => x[1]).sort(), ['schedule', 'workflow_dispatch']);
  const group = /^concurrency:\n  group: (.*)$/m.exec(e2eWorkflow)?.[1] ?? '';
  const resolve = (event) => group.replaceAll('${{ github.event_name }}', event).replaceAll('${{ github.ref }}', 'refs/heads/main');
  assert.notEqual(resolve('schedule'), resolve('workflow_dispatch'));
  assert.match(e2eWorkflow, /cancel-in-progress: \$\{\{ github\.event_name == 'workflow_dispatch' \}\}/);
});

test('a separate last job opens the nightly issue whenever the aggregate is not successful', () => {
  const notify = jobSection('notify-nightly-failure');
  assert.match(notify, /needs: \[e2e\]/);
  const condition = /^    if: (.*)$/m.exec(notify)?.[1] ?? '';
  // Without a status function GitHub adds success(), which would skip the job exactly when it is needed.
  assert.match(condition, /^always\(\) &&/);
  const runs = (result, event) => new Function('always', 'github', 'needs', `return (${condition});`)(
    () => true, { event_name: event }, { e2e: { result } });
  for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(runs(result, 'schedule'), true, result);
  assert.equal(runs('success', 'schedule'), false);
  for (const result of ['failure', 'cancelled', 'success']) assert.equal(runs(result, 'workflow_dispatch'), false, result);
  assert.match(notify, /issues: write/);
  assert.equal(e2eWorkflow.match(/issues: write/g)?.length, 1, 'only the notify job may write issues');
  for (const kept of [/likely-flaky/, /possible-regression/, /gh issue list --label nightly-e2e --state open/,
    /gh issue comment/, /gh issue create/]) assert.match(notify, kept);
});

test('browser shard budget leaves execution time after observed slow dependency installation', () => {
  const shards = jobSection('e2e-shards');
  const jobMinutes = Number(shards.match(/^    timeout-minutes: (\d+)$/m)?.[1]);
  // run 42058577173: browser/dependency installation was cancelled after 559s.
  // run 42055665921: npm ci 53s, PDF tools 5s, longest browser suite 238s.
  // Installation is a censored lower bound, not a guarantee of mirror latency.
  const observedInstallSeconds = 559;
  const dependencySeconds = 53 + 5;
  const longestSuiteSeconds = 238;
  const setupAndArtifactReserveSeconds = 60;
  assert.ok(Number.isFinite(jobMinutes), 'browser shards require an explicit finite job timeout');
  assert.ok(jobMinutes * 60 >= observedInstallSeconds + dependencySeconds
    + longestSuiteSeconds + setupAndArtifactReserveSeconds,
  'job budget must leave room for browser execution and cleanup after observed slow installation');
  assert.ok(jobMinutes <= 20, 'bounded CI repair must not permit jobs longer than 20 minutes');
  assert.doesNotMatch(shards, /continue-on-error:/);
});

test('aggregate gate accepts only a fully successful shard matrix', () => {
  const run = (...args) => spawnSync(process.execPath, [gate, ...args], { cwd: repo }).status;
  assert.equal(run('success'), 0);
  for (const args of [[], [''], ['failure'], ['cancelled'], ['skipped'], ['success', 'success']]) {
    assert.notEqual(run(...args), 0, args.join(' '));
  }
});

test('change-scope classifies via the tested script with rename detection off', () => {
  const scope = ciSection('change-scope');
  assert.match(scope, /run: \|\n\s+set -o pipefail\n/);
  assert.match(scope, /git diff --name-only --no-renames /);
  assert.match(scope, /node scripts\/ci-change-scope\.mjs/);
  assert.doesNotMatch(scope, /grep -v '\^docs\/'/);
  assert.doesNotMatch(scope, /event_name }}" != "pull_request"/);
  assert.match(ciSection('static-and-unit'), /node --test \.\.\/scripts\/__tests__\/ci-change-scope\.test\.mjs/);
});

test('change-scope inherits the parent push result only on push, never on workflow_dispatch', () => {
  const scope = ciSection('change-scope');
  assert.match(scope, /permissions:\n\s+contents: read\n\s+actions: read\n/);
  assert.match(scope, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(scope, /node scripts\/ci-change-scope\.mjs --push --before "\$BEFORE" --parent-green /);
  assert.match(scope, /actions\/workflows\/ci\.yml\/runs\?head_sha=\$BEFORE&event=push&status=success/);
  assert.match(scope, /git diff --name-only --no-renames "\$BEFORE" "\$GITHUB_SHA"/);
  // gh/diff failure must fail closed to full CI
  assert.match(scope, /parent_green=false/);
  assert.match(scope, /workflow_dispatch\)[\s\S]*docs_only=false/);
  assert.doesNotMatch(workflow, /Docs-only PR detected/);
});

// Issue #674: browser/Hosting shards stalled 16-19 min in apt (`apt-get update`)
// during "Install Playwright Browsers" / "Install PDF inspection tools" until the
// 20-minute job timeout. Evidence: runs 42757108002, 42759804425, 42760681241.
// Contract: every install sub-step is its own named step, is bounded below the job
// budget, and may retry at most once (install commands only, never tests).
const shardsSection = () => jobSection('e2e-shards');
const shardSteps = () => shardsSection().split(/\n      - (?=\w+:)/).slice(1);
const stepName = (s) => s.match(/^name: (.*)$/m)?.[1] ?? '';
const stepNamed = (re) => shardSteps().find(s => re.test(stepName(s)));
const stepMinutes = (step) => Number(step?.match(/^ {8}timeout-minutes: (\d+)$/m)?.[1]);

test('apt and browser download are separate named install steps, each bounded by a step timeout', () => {
  const apt = stepNamed(/apt/i);
  const browser = stepNamed(/^Install Playwright (?:Chromium|Browsers)/i);
  assert.ok(apt, 'an apt install step must be named so a stall identifies apt, not the browser download');
  assert.ok(browser, 'the browser download must be its own named step');
  assert.notEqual(apt, browser);
  assert.doesNotMatch(shardsSection(), /playwright install [^\n]*--with-deps/,
    '--with-deps hides apt inside the browser step; use install-deps in the apt step');
  assert.match(apt, /playwright install-deps chromium/);
  assert.match(apt, /apt-get install --no-install-recommends -y poppler-utils/);
  assert.match(browser, /run: npx playwright install chromium\s*$/m);
  const jobMinutes = Number(shardsSection().match(/^    timeout-minutes: (\d+)$/m)?.[1]);
  for (const [name, step] of [['apt', apt], ['browser', browser]]) {
    const minutes = stepMinutes(step);
    assert.ok(Number.isFinite(minutes), `${name} install step needs an explicit timeout-minutes`);
    assert.ok(minutes < jobMinutes / 2, `${name} install step timeout must stay well below the job timeout`);
  }
});

test('apt is bounded by short timeouts and at most one bounded retry of the install command', () => {
  const apt = stepNamed(/apt/i) ?? '';
  assert.match(apt, /Acquire::Retries/);
  assert.match(apt, /Acquire::http::Timeout/);
  assert.match(apt, /Acquire::https::Timeout/);
  const attempts = apt.match(/for attempt in ([\d ]+); do/)?.[1].trim().split(/\s+/).length;
  assert.equal(attempts, 2, 'exactly one retry (two attempts) of the install command');
  const perAttempt = Number(apt.match(/timeout (\d+) bash -c/)?.[1]);
  assert.ok(Number.isFinite(perAttempt), 'each attempt must run under `timeout <seconds>`');
  assert.ok(attempts * perAttempt < stepMinutes(apt) * 60, 'step timeout must cover all attempts');
  assert.match(apt, /::error::/, 'a stalled attempt must name the failing sub-step in the log');
});

// Observed on PR #680 run 42806819173 (prototype shard): attempt 1 hit `timeout 240` while the
// root apt-get child was still downloading; `timeout` only signals our own process group, so the
// orphan kept /var/lib/dpkg/lock-frontend and attempt 2 died with "Unable to acquire the dpkg
// frontend lock". A retry is only meaningful if the orphan is reaped first.
test('a timed-out apt attempt reaps the orphaned root apt-get before the retry starts', () => {
  const apt = stepNamed(/apt/i) ?? '';
  const loop = apt.slice(apt.indexOf('for attempt in'));
  const reap = loop.match(/sudo pkill [^\n]*apt-get[^\n]*/)?.[0];
  assert.ok(reap, 'failed attempts must kill the leftover apt-get that still holds the dpkg lock');
  assert.ok(loop.indexOf(reap) > loop.indexOf('timeout 240 bash -c'), 'reaping happens after the attempt');
  assert.ok(loop.indexOf(reap) < loop.indexOf('done'), 'reaping happens inside the retry loop, before the next attempt');
  assert.match(loop, /sudo dpkg --configure -a/, 'repair an interrupted dpkg state before retrying');
});

// Issue #822, run 52631519338: one runner reached the Azure mirror at 165 kB/s and slower while the
// other eight shards got 10+ MB/s from the same mirror. apt only leaves the priority:1 mirror when it
// fails, not when it is slow, so both 240s attempts ran out on the same link.
// Runs the step's real script with /etc/apt redirected to a sandbox and system commands stubbed.
const AZURE = 'http://azure.archive.ubuntu.com/ubuntu/';
const runAptStep = (attemptExitCodes) => {
  const root = mkdtempSync(join(tmpdir(), 'e2e-apt-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(join(root, 'apt.conf.d'));
    const mirrors = join(root, 'apt-mirrors.txt');
    const initial = `${AZURE}\tpriority:1\nhttps://archive.ubuntu.com/ubuntu/\tpriority:2\nhttps://security.ubuntu.com/ubuntu/\tpriority:3\n`;
    writeFileSync(mirrors, initial);
    const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    stub('sudo', 'exec "$@"');
    for (const name of ['pkill', 'dpkg', 'sleep']) stub(name, 'exit 0');
    // Stands in for one install attempt: records the mirror list apt would use, then exits as scripted.
    stub('timeout', `n=$(cat "${root}/count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${root}/count"
cp "${mirrors}" "${root}/mirrors-$n"
codes=(${attemptExitCodes.join(' ')}); exit "\${codes[$((n - 1))]}"`);
    const script = (stepNamed(/apt/i)?.split(/\n {8}run: \|\n/)[1] ?? '')
      .replace(/^ {10}/gm, '').replaceAll('/etc/apt/', `${root}/`);
    const result = spawnSync('bash', ['-e', '-c', script], {
      encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    const attempts = Number(readFileSync(join(root, 'count'), 'utf8'));
    return {
      status: result.status, output: result.stdout + result.stderr, initial,
      mirrors: Array.from({ length: attempts }, (_, i) => readFileSync(join(root, `mirrors-${i + 1}`), 'utf8')),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test('the apt retry leaves the mirror that just timed out instead of repeating the same slow link', () => {
  const { status, mirrors, initial, output } = runAptStep([124, 0]);
  assert.equal(status, 0, output);
  assert.equal(mirrors.length, 2);
  assert.equal(mirrors[0], initial, 'the first attempt keeps the runner default');
  assert.doesNotMatch(mirrors[1], /azure\.archive\.ubuntu\.com/, 'the retry must not use the Azure mirror again');
  assert.match(mirrors[1], /^https:\/\/archive\.ubuntu\.com\/ubuntu\/(\s|$)/m, 'the retry needs a usable mirror');
});

test('the apt step still installs once on success and still fails after two failed attempts', () => {
  const ok = runAptStep([0]);
  assert.equal(ok.status, 0, ok.output);
  assert.equal(ok.mirrors.length, 1);
  const failed = runAptStep([124, 124]);
  assert.equal(failed.status, 1);
  assert.equal(failed.mirrors.length, 2);
  assert.match(failed.output, /::error::apt install/);
});

test('install steps plus observed suite budget still fit inside the job timeout', () => {
  const jobMinutes = Number(shardsSection().match(/^    timeout-minutes: (\d+)$/m)?.[1]);
  const installMinutes = stepMinutes(stepNamed(/apt/i)) + stepMinutes(stepNamed(/^Install Playwright (?:Chromium|Browsers)/i));
  const npmCiSeconds = 53;
  const longestSuiteSeconds = 238;
  const setupAndArtifactReserveSeconds = 60;
  assert.ok(installMinutes * 60 + npmCiSeconds + longestSuiteSeconds + setupAndArtifactReserveSeconds <= jobMinutes * 60,
    'worst-case bounded install must still leave room for the longest suite');
  assert.ok(jobMinutes <= 20, 'job limit must not be raised for #674');
});

test('test steps are never retried; retries are limited to the apt install command', () => {
  const shards = shardsSection();
  const suite = stepNamed(/Run isolated browser suite/) ?? '';
  assert.match(suite, /npx playwright test/);
  assert.doesNotMatch(suite, /for attempt|retry|timeout \d+ bash/i);
  assert.doesNotMatch(shards, /--retries|nick-fields\/retry/);
});

test('FaceOrder E2E spec is matched by the existing main Playwright shard and guarded by a --list discovery step', () => {
  const mainConfig = readFileSync(new URL('../../frontend/playwright.config.ts', import.meta.url), 'utf8');
  assert.match(mainConfig, /'\*\*\/cloud-face-bridge\.spec\.ts'/, 'playwright.config.ts testMatch must explicitly include **/cloud-face-bridge.spec.ts');
  const specSource = readFileSync(new URL('../../frontend/e2e/cloud-face-bridge.spec.ts', import.meta.url), 'utf8');
  assert.match(specSource, /\btest\(/, 'e2e/cloud-face-bridge.spec.ts must define at least one Playwright test');

  const discoveryStep = stepNamed(/FaceOrder E2E/i);
  assert.ok(discoveryStep, 'e2e-shards must include a named discovery guard step for cloud-face-bridge.spec.ts');
  assert.match(discoveryStep, /if:\s*matrix\.config == 'playwright\.config\.ts'/);
  assert.match(discoveryStep, /npx playwright test --config playwright\.config\.ts e2e\/cloud-face-bridge\.spec\.ts --list/);
  assert.match(discoveryStep, /cloud-face-bridge\\\.spec\\\.ts/);
  assert.match(discoveryStep, /process\.exit\(1\)/);
  assert.doesNotMatch(discoveryStep, /continue-on-error:/);
});
