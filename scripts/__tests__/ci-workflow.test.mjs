import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const workflow = read('.github/workflows/ci.yml');

const jobs = Object.fromEntries(workflow.split('\njobs:\n')[1].split(/^ {2}(?=[\w-]+:$)/m).filter(Boolean)
  .map(section => [section.slice(0, section.indexOf(':')), section]));
const stepsOf = (job) => job.split(/^ {6}- /m).slice(1);
const allSteps = Object.values(jobs).flatMap(stepsOf);
const workers = Object.keys(jobs).filter(name => name !== 'change-scope' && name !== 'build-and-test');
const line = (job, key) => new RegExp(`^ {4}${key}: (.*)$`, 'm').exec(job)?.[1];

test('build-and-test waits for every other job, always reports, and judges them with the gate script', () => {
  const gate = jobs['build-and-test'];
  assert.deepEqual(line(gate, 'needs').slice(1, -1).split(', ').sort(), ['change-scope', ...workers].sort());
  // A skipped required check counts as passed on GitHub, so this job may never be skipped.
  assert.equal(line(gate, 'if'), 'always()');
  const step = stepsOf(gate).find(s => s.includes('run: node scripts/ci-gate.mjs'));
  assert.ok(step);
  assert.match(step, /NEEDS: \$\{\{ toJSON\(needs\) \}\}/);
  assert.doesNotMatch(step, /^ {8}(if|continue-on-error):/m);
  for (const name of workers) assert.match(read('scripts/ci-gate.mjs'), new RegExp(`'${name}'`));
});

test('the split jobs run for every code change and stop when a newer push cancels the run', () => {
  assert.equal(workers.length, 5);
  for (const name of workers) {
    assert.equal(line(jobs[name], 'needs'), 'change-scope', name);
    // always() here would keep a superseded run going and make the next push wait for it.
    assert.equal(line(jobs[name], 'if'), "needs.change-scope.outputs.docs_only == 'false'", name);
    assert.doesNotMatch(jobs[name], /continue-on-error:/, name);
  }
});

test('no step in a split job can be switched off, which would leave the job successful', () => {
  for (const name of workers) {
    for (const step of stepsOf(jobs[name]).filter(s => !s.startsWith('name: Upload P05 cloud command Emulator diagnostics'))) {
      assert.doesNotMatch(step, /(^|\n {8})if:/, `${name}: ${step.split('\n')[0]}`);
    }
  }
});

test('a hung job or test step ends by a timeout', () => {
  for (const [name, job] of Object.entries(jobs)) {
    const jobMinutes = Number(line(job, 'timeout-minutes'));
    assert.ok(jobMinutes > 0 && jobMinutes <= 20, `${name} needs a job timeout`);
    for (const step of stepsOf(job).filter(s => /emulators:exec|vitest run|npm ci|npx tsc|npm run lint|node --test/.test(s))) {
      const minutes = Number(/^ {8}timeout-minutes: (\d+)$/m.exec(step)?.[1]);
      assert.ok(minutes > 0 && minutes < jobMinutes, `${name}: ${step.split('\n')[0]} needs a step timeout`);
    }
  }
});

// Every Emulator proof the required check ran before the split, with everything it demanded of its report.
const proofs = [
  { label: 'P14 cloud backup proof', env: ['CLOUD_BACKUP'], specs: ['cloudBackup'] },
  { label: 'P15 cloud restore proof', env: ['CLOUD_RESTORE', 'EMPTY_ACTIVATION'], specs: ['cloudRestore', 'cloudEmptyActivation', 'activateEmpty.emulator'] },
  { label: 'P16b Rules matrix proof', env: ['CLOUD_RULES_MATRIX'], specs: ['cloudRulesMatrix', 'operatorAccounts'], required: true },
  { label: 'FaceOrder bridge Rules, repository & consumer proof', env: ['FACE_BRIDGE'], specs: ['faceBridgeRules', 'faceBridgeRepository', 'faceOrderConsumer'], required: true, min: 38 },
  { label: 'P16d/P16e capacity proof', env: ['CLOUD_CAPACITY'], specs: ['cloudCapacity', 'cloudCapacityStorage', 'cloudCapacityPeak', 'cloudReadReduction', 'cloudPageReduction'] },
  { label: 'P05 cloud command proof', env: ['CLOUD_COMMANDS'], specs: ['cloudCommands', 'cloudCommandRepository.failure', 'cloudPendingJournal'],
    cases: ['cloudCommands=P06.3:', 'cloudCommands=P06.5:', 'cloudCommands=P06.12:', 'cloudCommands=P07.'] },
  { label: 'P06 student list proof', env: ['CLOUD_STUDENTS'], specs: ['cloudStudentRepository'], required: true, cases: ['cloudStudentRepository=P06'] },
  { label: 'P07 day/vendor read proof', env: ['CLOUD_DAY_VENDORS'], specs: ['cloudDayVendorRepository'], required: true },
  { label: 'P08 cloud order proof', env: ['CLOUD_ORDERS'], specs: ['cloudOrderRepository'], required: true },
  { label: 'P09a cloud cash proof', env: ['CLOUD_CASH'], specs: ['cloudCashMovement'], required: true },
  { label: 'P09b cloud refund proof', env: ['CLOUD_REFUND'], specs: ['cloudRefund'], required: true },
  { label: 'P10a cloud mutation proof', env: ['CLOUD_MUTATIONS'], specs: ['cloudTransactionMutation'], required: true },
  { label: 'P10b cloud opening proof', env: ['CLOUD_OPENING'], specs: ['cloudOpeningCorrection'], required: true },
  { label: 'P11 cloud day close proof', env: ['CLOUD_DAY_CLOSE'], specs: ['cloudDayClose'], required: true },
  { label: 'P12a cloud reports proof', env: ['CLOUD_REPORTS'], specs: ['cloudReadRepository'], required: true },
  { label: 'P12b report action proof', env: ['CLOUD_REPORT_ACTIONS'], specs: ['cloudReportActions'], required: true },
  { label: 'P04 active lease proof', env: ['ACTIVE_ACCOUNT_LEASE_PROOF'], specs: ['activeAccountLease'] },
];

const specName = (path) => path.split('/').pop().replace(/\.(spec|test)\.ts$/, '');

test('each Emulator proof keeps its own Emulator, its Emulator-required flags and its report requirements', () => {
  const steps = allSteps.filter(s => s.includes('check-test-report.mjs'));
  assert.equal(steps.length, proofs.length);
  for (const proof of proofs) {
    const step = steps.find(s => s.includes(`--label "${proof.label}"`));
    assert.ok(step, proof.label);
    assert.equal(step.match(/emulators:exec --project demo-easyorder /g)?.length, 1, proof.label);
    assert.deepEqual([...step.matchAll(/src\/[\w/.]+\.(?:spec|test)\.ts/g)].map(x => specName(x[0])), proof.specs, proof.label);
    for (const flag of proof.env) assert.match(step, new RegExp(`EASYORDER_REQUIRE_${flag}(: 'true'|=true)`), proof.label);
    const report = /--outputFile=(\S+?\.json)/.exec(step)?.[1];
    assert.ok(report, proof.label);
    assert.match(step, new RegExp(`rm -f ${report}\\n`), `${proof.label}: a stale report must be removed first`);
    assert.match(step, new RegExp(`check-test-report\\.mjs ${report} --label`), proof.label);
    const check = step.slice(step.indexOf('check-test-report.mjs'));
    assert.deepEqual([...check.matchAll(/--file (\S+)\.spec\.ts/g)].map(x => x[1]), proof.required ? proof.specs : [], proof.label);
    assert.equal(Number(/--min (\d+)/.exec(check)?.[1] ?? 1), proof.min ?? 1, proof.label);
    assert.deepEqual([...check.matchAll(/--case "(\S+)\.spec\.ts=([^"]+)"/g)].map(x => `${x[1]}=${x[2]}`), proof.cases ?? [], proof.label);
    // The Emulator's own exit code and the report check both fail the step.
    assert.match(step, /\|\| status=\$\?\n/, proof.label);
    assert.match(check, /\|\| exit "\$\(\( status > 0 \? status : 1 \)\)"\n/, proof.label);
    assert.match(step, /\n {10}exit "\$status"/, proof.label);
    assert.doesNotMatch(step, /continue-on-error:/, proof.label);
  }
});

test('the checks without a report are still there', () => {
  for (const command of [
    'node --test ../scripts/__tests__/release.test.mjs', 'node --test ../scripts/__tests__/check-docs.test.mjs',
    'node --test ../scripts/__tests__/ci-change-scope.test.mjs', 'node --test ../scripts/__tests__/e2e-ci.test.mjs',
    'node --test ../scripts/__tests__/check-test-report.test.mjs', 'node --test ../scripts/__tests__/ci-gate.test.mjs',
    'node --test ../scripts/__tests__/ci-workflow.test.mjs', 'npx tsc -b', 'npm run lint', 'npx knip --production',
    'npx vitest run\n', 'node ../scripts/easyorder-data-maintenance.mjs --help',
    'npx firebase emulators:exec --project demo-easyorder --only firestore "npx vitest run src/firebase/__tests__/firestoreRules.spec.ts"',
  ]) assert.ok(allSteps.some(step => step.includes(command)), command);
});
