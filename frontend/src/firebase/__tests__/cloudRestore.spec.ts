// @ts-expect-error Node-only child process access is used to run the real launcher, as an operator would.
import { spawnSync } from 'node:child_process';
// @ts-expect-error Node-only file access is used to load the real Firestore Rules and to read the CLI output.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// @ts-expect-error Node-only OS access is used to place the generated fixture in a temporary directory.
import { tmpdir } from 'node:os';
// @ts-expect-error Node-only path access is used to locate the real Firestore Rules and the launcher.
import path from 'node:path';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Timestamp, collection, collectionGroup, deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc, type Firestore } from 'firebase/firestore';
import { decryptBackup, encryptBackup, recalculateBackupTotals, replayBackupProjections, sha256Hex, stableJson, type BackupCommandRecord } from '../cloudBackup';
import { createCloudBackupRepository } from '../cloudBackupRepository';
import { acquireLease } from '../activeAccountLease';
import { createCloudCommandRepository } from '../cloudCommandRepository';
import { createCloudDayCloseRepository } from '../cloudDayCloseRepository';
import { createCloudOrderRepository } from '../cloudOrderRepository';
import {
  R02_LEASE_EPOCH, R02_OPERATOR, generateOtherDatasetPackage, generateR02Fixture, operatorDb, operatorUser, seedEmptySource, taipeiToday, uuid,
  type R02Fixture, type R02Package,
} from './helpers/r02Scenario';

declare const process: { env: Record<string, string | undefined>; cwd: () => string; execPath: string };

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? process.env.FIREBASE_FIRESTORE_EMULATOR_ADDRESS;
const required = process.env.EASYORDER_REQUIRE_CLOUD_RESTORE === 'true';
if (required && !emulatorHost) throw new Error('P15 cloud restore Emulator gate requires FIRESTORE_EMULATOR_HOST; refusing to skip.');
const describeWithEmulator = emulatorHost ? describe : describe.skip;
const rulesPath = path.resolve(process.env.EASYORDER_TEST_RULES_PATH ?? path.resolve(process.cwd(), '../firestore.rules'));
const launcher = path.resolve(process.cwd(), '../scripts/easyorder-data-maintenance.mjs');
const PASSWORD = 'p15-fixture-password';

const TARGET_PROJECT = 'demo-easyorder-restore';

let env: RulesTestEnvironment;
let targetEnv: RulesTestEnvironment;
let fixture: R02Fixture;
let otherPackage: R02Package;
let scratch: string;

// Loading the Rules into a cold Emulator and writing the whole R02 scenario takes a while.
beforeAll(async () => {
  const firestore = { host: '127.0.0.1', port: 8080, rules: readFileSync(rulesPath, 'utf8') };
  env = await initializeTestEnvironment({ projectId: 'demo-easyorder', firestore });
  targetEnv = await initializeTestEnvironment({ projectId: TARGET_PROJECT, firestore });
  scratch = mkdtempSync(path.join(tmpdir(), 'p15-restore-'));
  // The other-dataset package reseeds the source, so it goes first: the R02 source must stay in the Emulator for the restore comparisons.
  otherPackage = await generateOtherDatasetPackage({ env, dir: path.join(scratch, 'source'), password: PASSWORD, datasetId: 'anonymous-p15-other' });
  // P2: the chain also holds a SaveVendor receipt of the shape before the bento list, so every restore and verify below covers both shapes.
  fixture = await generateR02Fixture({ env, dir: path.join(scratch, 'source'), password: PASSWORD, legacyVendorReceipt: true });
}, 180_000);
afterAll(async () => { await env.cleanup(); await targetEnv.cleanup(); });

interface CliRun { status: number | null; stdout: string; stderr: string }

/** Runs the real launcher in a child process with the password on stdin, the way an operator does. */
function runCli(args: string[], password: string | null = PASSWORD, extraEnv: Record<string, string> = {}): CliRun {
  const result = spawnSync(process.execPath, [launcher, ...args], {
    input: password === null ? '' : `${password}\n`, encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, FIRESTORE_EMULATOR_HOST: emulatorHost, ...extraEnv },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function writeChain(name: string, packages: Array<{ file: string; sha256?: string }>, datasetId = fixture.datasetId): string {
  const chainPath = path.join(fixture.dir, name);
  writeFileSync(chainPath, JSON.stringify({ format: 'easyorder-restore-chain', version: 1, datasetId, packages }));
  return chainPath;
}

interface ReportJson {
  datasetId: string;
  toSeq: number;
  commandSeq: { first: number | null; last: number; contiguous: boolean };
  packageBoundary: { atPackage: number | null; matchesPackageProjection: boolean | null };
  collections: Record<string, number>;
  days: Record<string, { totals: Record<string, number> }>;
  students: { count: number; balanceSum: number };
  timing: { totalMs: number };
  writes: { documents: number };
}
const report = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as ReportJson;
const reportPath = (name: string) => path.join(scratch, name);

async function sourceRecords(): Promise<BackupCommandRecord[]> {
  const records: BackupCommandRecord[] = [];
  for (const item of fixture.packages) {
    records.push(...(await decryptBackup(readFileSync(path.join(fixture.dir, item.file)), PASSWORD)).records);
  }
  return records;
}

/** A 64-hex SHA-256 can contain any short digit run by chance, so digests are removed first; the fixture's codes are six digits, which no count or timing reaches. */
function expectAnonymous(text: string): void {
  const everything = text.replace(/[a-f0-9]{64}/g, '');
  for (const value of fixture.known) expect(everything, value).not.toContain(value);
  expect(everything).not.toContain(PASSWORD);
}

describeWithEmulator('P15a offline validate of a real P14 chain', () => {
  it('A1: validates the R02 chain and reports the source H, every day total, the student count and the balance sum', () => {
    const out = reportPath('a1.json');
    const run = runCli(['validate', '--manifest', fixture.chainPath, '--report', out]);
    expect(run.status, run.stderr).toBe(0);
    const result = report(out);
    expect(result.datasetId).toBe(fixture.datasetId);
    expect(result.toSeq).toBe(fixture.source.headSeq);
    expect(result.commandSeq).toMatchObject({ first: 1, last: fixture.source.headSeq, contiguous: true });
    for (const [dayId, totals] of Object.entries(fixture.source.dayTotals)) expect(result.days[dayId].totals, dayId).toEqual(totals);
    expect(result.students).toEqual({ count: fixture.source.studentCount, balanceSum: fixture.source.balanceSum });
    expect(result.collections.commands).toBe(fixture.source.headSeq);
    expect(result.writes.documents).toBeGreaterThan(fixture.source.headSeq);
    expect(result.timing.totalMs).toBeGreaterThan(0);
  });

  it('A2: replays to any H, equal to an independent replay of the first H records, and matches the package projection at a package boundary', async () => {
    const records = await sourceRecords();
    const boundaries = fixture.packages.map(item => item.toSeq);
    for (const toSeq of [0, 12, 20, boundaries[0]!, boundaries[1]!, boundaries[2]!]) {
      const out = reportPath(`a2-${toSeq}.json`);
      const run = runCli(['validate', '--manifest', fixture.chainPath, '--to-seq', String(toSeq), '--report', out]);
      expect(run.status, `H=${toSeq}: ${run.stderr}`).toBe(0);
      const result = report(out);
      const expected = replayBackupProjections(records.slice(0, toSeq), {});
      const expectedTotals = recalculateBackupTotals(expected);
      expect(result.toSeq).toBe(toSeq);
      expect(Object.fromEntries(Object.entries(result.days).map(([dayId, value]) => [dayId, value.totals]))).toEqual(expectedTotals);
      expect(result.collections.students).toBe(Object.keys(expected).filter(key => key.startsWith('students/')).length);
      expect(result.collections.transactions).toBe(Object.keys(expected).filter(key => key.startsWith('transactions/')).length);
      expect(result.packageBoundary.matchesPackageProjection, `H=${toSeq}`).toBe(boundaries.includes(toSeq) && toSeq > 0 ? true : null);
    }
  }, 60_000);

  it('A2b (P2): the chain holds a SaveVendor without menuItems beside ones with bento lists, and replays them as stored', async () => {
    const records = await sourceRecords();
    const saves = records.filter(record => record.kind === 'SaveVendor');
    const legacy = saves.filter(record => !('menuItems' in record.payload));
    expect(legacy).toHaveLength(1);
    expect(Object.keys(legacy[0]!.after!.vendor as Record<string, unknown>)).toHaveLength(10);
    expect(saves.filter(record => 'menuItems' in record.payload).length).toBeGreaterThanOrEqual(2);
    const replayed = replayBackupProjections(records, {});
    const vendorId = (legacy[0]!.targets as { vendorId: string }).vendorId;
    expect(replayed[`vendors/${vendorId}`]).toMatchObject({ revision: 2, menuItems: [{ name: 'R02 排骨便當', price: 85 }] });
    const out = reportPath('a2b.json');
    const run = runCli(['validate', '--manifest', fixture.chainPath, '--report', out]);
    expect(run.status, run.stderr).toBe(0);
    expect(report(out).collections.vendors).toBe(Object.entries(replayed).filter(([key, value]) => key.startsWith('vendors/') && value !== null).length);
  }, 60_000);

  it('A3: a wrong password exits 2 with the fixed message and writes no report', () => {
    const out = reportPath('a3.json');
    const run = runCli(['validate', '--manifest', fixture.chainPath, '--report', out], 'not-the-password');
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('密碼錯誤或備份內容已損毀');
    expect(existsSync(out)).toBe(false);
  });

  it('A4: one flipped byte in a package exits 2', () => {
    const dir = mkdtempSync(path.join(scratch, 'a4-'));
    const bytes = new Uint8Array(readFileSync(path.join(fixture.dir, fixture.packages[1]!.file)));
    bytes[Math.floor(bytes.length / 2)] ^= 0x01;
    writeFileSync(path.join(dir, fixture.packages[1]!.file), bytes);
    for (const index of [0, 2]) copyFileSync(path.join(fixture.dir, fixture.packages[index]!.file), path.join(dir, fixture.packages[index]!.file));
    const chain = path.join(dir, 'chain.json');
    writeFileSync(chain, JSON.stringify({ format: 'easyorder-restore-chain', version: 1, datasetId: fixture.datasetId,
      packages: fixture.packages.map(item => ({ file: item.file })) }));
    expect(runCli(['validate', '--manifest', chain]).status).toBe(2);
  });

  it('A5: a chain with the middle package missing exits 2 and names the gap', () => {
    const chain = writeChain('a5.json', [fixture.packages[0]!, fixture.packages[2]!].map(item => ({ file: item.file })));
    const run = runCli(['validate', '--manifest', chain]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('fromSeq');
  });

  it('A6: a last package whose previousPackageSha256 is not the previous package exits 2', () => {
    const chain = writeChain('a6.json', [fixture.packages[0]!.file, fixture.packages[1]!.file, fixture.wrongPreviousFile].map(file => ({ file })));
    const run = runCli(['validate', '--manifest', chain]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('previousPackageSha256');
  });

  it('A7: a package of another dataset in the chain exits 2', () => {
    const chain = writeChain('a7.json', [fixture.packages[0]!.file, otherPackage.file].map(file => ({ file })));
    const run = runCli(['validate', '--manifest', chain]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('datasetId');
  });

  it('A8: a chain file SHA-256 that is not the package file exits 2', () => {
    const chain = writeChain('a8.json', fixture.packages.map((item, index) => ({ file: item.file, sha256: index === 1 ? '0'.repeat(64) : item.sha256 })));
    const run = runCli(['validate', '--manifest', chain]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('SHA-256');
  });

  it('A9: an H beyond the last package exits 2 and says so', () => {
    const run = runCli(['validate', '--manifest', fixture.chainPath, '--to-seq', String(fixture.source.headSeq + 1)]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('to-seq');
  });

  it('A10: a chain that starts from an incremental package exits 2', () => {
    const chain = writeChain('a10.json', fixture.packages.slice(1).map(item => ({ file: item.file })));
    const run = runCli(['validate', '--manifest', chain]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('第一包');
  });

  it('A11: neither the report nor the console output carries a name, code, UID, e-mail or remark of the source', () => {
    const out = reportPath('a11.json');
    const run = runCli(['validate', '--manifest', fixture.chainPath, '--report', out]);
    expect(run.status, run.stderr).toBe(0);
    expectAnonymous(`${readFileSync(out, 'utf8')}\n${run.stdout}\n${run.stderr}`);
  });

  it('A12: a password on the command line is refused with exit 64, before any package is read', () => {
    for (const args of [['--password', 'x'], ['--password=x']]) {
      const run = runCli(['validate', '--manifest', fixture.chainPath, ...args]);
      expect(run.status).toBe(64);
      expect(run.stderr).toContain('密碼');
    }
  });

  it('the launcher lists every subcommand and refuses an unknown one with exit 64', () => {
    const help = runCli(['--help'], null);
    expect(help.status).toBe(0);
    for (const name of ['validate', 'init', 'restore', 'resume', 'verify', 'finalize']) expect(help.stdout).toContain(name);
    expect(help.stdout).not.toContain('尚未提供');
    const unknown = runCli(['frobnicate'], null);
    expect(unknown.status).toBe(64);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// P15b: init, restore and resume into a second Emulator project.

const BUSINESS_COLLECTIONS = ['commands', 'days', 'students', 'studentCodes', 'transactions', 'vendors', 'backfillDays', 'postCloseEntries'] as const;

function plain(value: unknown): unknown {
  if (value instanceof Timestamp) return { _type: 'timestamp', seconds: value.seconds, nanoseconds: value.nanoseconds };
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, plain(nested)]));
  return value;
}

/** Every business document of a project as `path -> plain data`, read with the Rules off, and `system/dataHead` separately. */
async function snapshot(project: RulesTestEnvironment): Promise<{ docs: Record<string, unknown>; head: Record<string, unknown> | null }> {
  const docs: Record<string, unknown> = {};
  let head: Record<string, unknown> | null = null;
  await project.withSecurityRulesDisabled(async context => {
    const db = context.firestore() as unknown as Firestore;
    for (const name of BUSINESS_COLLECTIONS) {
      for (const item of (await getDocs(collection(db, name))).docs) docs[item.ref.path] = plain(item.data());
    }
    for (const item of (await getDocs(collectionGroup(db, 'settlements'))).docs) docs[item.ref.path] = plain(item.data());
    const headSnap = await getDocs(collection(db, 'system'));
    for (const item of headSnap.docs) if (item.id === 'dataHead') head = plain(item.data()) as Record<string, unknown>;
  });
  return { docs, head };
}

const sourceHeadSeq = () => fixture.source.headSeq;
const progressFile = (toSeq: number, project = TARGET_PROJECT) => path.join(fixture.dir, `.easyorder-restore-${project}-${fixture.datasetId}-${toSeq}.json`);
const initArgs = (extra: string[] = [], dataset = fixture.datasetId) =>
  ['init', '--project', TARGET_PROJECT, '--dataset', dataset, '--go-live-date', '2026-10-01', ...extra];
const restoreArgs = (mode: string[], extra: string[] = []) =>
  ['restore', '--project', TARGET_PROJECT, '--manifest', fixture.chainPath, ...mode, ...extra];
const resumeArgs = (extra: string[] = []) => ['resume', '--project', TARGET_PROJECT, '--manifest', fixture.chainPath, '--execute', ...extra];

interface ProgressJson { planDigest: string; project: string; datasetId: string; toSeq: number; completedBatches: number; totalBatches: number; writes: number }
const readProgress = (toSeq = sourceHeadSeq()) => JSON.parse(readFileSync(progressFile(toSeq), 'utf8')) as ProgressJson;
const writtenThisRun = (run: CliRun) => Number(/本次寫入 (\d+) 筆/.exec(run.stdout)?.[1] ?? Number.NaN);

function totalDocuments(): number {
  const out = reportPath(`total-${Date.now()}.json`);
  const run = runCli(['validate', '--manifest', fixture.chainPath, '--report', out]);
  expect(run.status, run.stderr).toBe(0);
  return report(out).writes.documents;
}

function initTarget(): void {
  const run = runCli(initArgs(['--execute']));
  expect(run.status, run.stderr).toBe(0);
}

async function expectRestoredLikeSource(): Promise<void> {
  const [source, target] = [await snapshot(env), await snapshot(targetEnv)];
  expect(Object.keys(source.docs).length).toBeGreaterThan(60);
  expect(Object.keys(target.docs).sort()).toEqual(Object.keys(source.docs).sort());
  for (const [docPath, value] of Object.entries(source.docs)) expect(stableJson(target.docs[docPath]), docPath).toBe(stableJson(value));
  expect(Object.keys(source.docs).some(key => key.startsWith('studentCodes/'))).toBe(true);
  expect(Object.keys(source.docs).some(key => key.includes('/settlements/'))).toBe(true);
  expect(target.head).toMatchObject({ maintenance: true, seq: sourceHeadSeq() });
  expect(stableJson({ ...target.head, maintenance: false })).toBe(stableJson(source.head));
}

// Every case starts several child processes, each decrypting the chain (600,000 PBKDF2 rounds a package).
describeWithEmulator('P15b init, restore and resume into a second project', { timeout: 120_000 }, () => {
  beforeEach(async () => {
    await targetEnv.clearFirestore();
    rmSync(progressFile(sourceHeadSeq()), { force: true });
    rmSync(progressFile(12), { force: true });
  });

  it('B1: a dry run (explicit or by default) prints the plan and writes nothing, not even a progress file', async () => {
    initTarget();
    const before = await snapshot(targetEnv);
    for (const mode of [['--dry-run'], []]) {
      const run = runCli(restoreArgs(mode));
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain(String(totalDocuments()));
      expect(run.stdout).toContain('試算');
    }
    expect(await snapshot(targetEnv)).toEqual(before);
    expect(Object.keys(before.docs)).toHaveLength(0);
    expect(existsSync(progressFile(sourceHeadSeq()))).toBe(false);
  });

  it('B2: init then restore --execute rebuilds every business document, studentCodes and settlements included, identical to the source', async () => {
    initTarget();
    const run = runCli(restoreArgs(['--execute']));
    expect(run.status, run.stderr).toBe(0);
    expect(writtenThisRun(run)).toBe(totalDocuments());
    await expectRestoredLikeSource();
    expect(readProgress()).toMatchObject({ project: TARGET_PROJECT, datasetId: fixture.datasetId, toSeq: sourceHeadSeq(), writes: totalDocuments() });
    expect(readProgress().completedBatches).toBe(readProgress().totalBatches);
  }, 120_000);

  it('B2b: restoring to an earlier H leaves exactly the first H commands and the dataHead at H', async () => {
    initTarget();
    const run = runCli(restoreArgs(['--execute', '--to-seq', '12']));
    expect(run.status, run.stderr).toBe(0);
    const target = await snapshot(targetEnv);
    expect(Object.keys(target.docs).filter(key => key.startsWith('commands/'))).toHaveLength(12);
    expect(target.head).toMatchObject({ seq: 12, maintenance: true });
  }, 120_000);

  it('B3: re-exporting the restored target gives the same records, projectionState and totals as the source', async () => {
    initTarget();
    expect(runCli(restoreArgs(['--execute'])).status).toBe(0);
    const exportOf = async (project: RulesTestEnvironment) => {
      let exported: Awaited<ReturnType<ReturnType<typeof createCloudBackupRepository>['exportRange']>> | null = null;
      await project.withSecurityRulesDisabled(async context => {
        exported = await createCloudBackupRepository(context.firestore() as unknown as Firestore, { currentUid: () => R02_OPERATOR.uid })
          .exportRange({ fromSeq: 0, generatedAt: '2026-10-23T06:00:00.000Z' });
      });
      return exported!;
    };
    const [source, target] = [await exportOf(env), await exportOf(targetEnv)];
    expect(target.toSeq).toBe(source.toSeq);
    for (const key of ['records', 'projectionState', 'totals'] as const) expect(stableJson(target.manifest[key]), key).toBe(stableJson(source.manifest[key]));
  }, 120_000);

  it('B4: a target that already holds a business document exits 2 and writes nothing', async () => {
    initTarget();
    await targetEnv.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore() as unknown as Firestore, 'students/stray'), { note: 'already here' });
    });
    const before = await snapshot(targetEnv);
    const run = runCli(restoreArgs(['--execute']));
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('students');
    expect(await snapshot(targetEnv)).toEqual(before);
    expect(existsSync(progressFile(sourceHeadSeq()))).toBe(false);
  });

  it('B5: a target whose dataHead is not in maintenance exits 2', async () => {
    initTarget();
    await targetEnv.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore() as unknown as Firestore, 'system/dataHead'), { maintenance: false });
    });
    const run = runCli(restoreArgs(['--execute']));
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('maintenance');
    expect((await snapshot(targetEnv)).docs).toEqual({});
  });

  it('B6: a target without a dataHead (never initialised) exits 2, for a dry run too', async () => {
    for (const mode of [['--execute'], ['--dry-run']]) {
      const run = runCli(restoreArgs(mode));
      expect(run.status, mode.join()).toBe(2);
      expect(run.stderr).toContain('init');
    }
    expect((await snapshot(targetEnv)).head).toBeNull();
  });

  it('B7: a target initialised for another dataset exits 2', async () => {
    expect(runCli(initArgs(['--execute'], 'anonymous-p15-other')).status).toBe(0);
    const run = runCli(restoreArgs(['--execute']));
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('datasetId');
    expect((await snapshot(targetEnv)).docs).toEqual({});
  });

  it('B8: a non-demo project with the Emulator host exits 64 before reading the chain', () => {
    const run = runCli(restoreArgs(['--execute'], []).map(arg => (arg === TARGET_PROJECT ? 'easyorder-prod' : arg)), null);
    expect(run.status).toBe(64);
    expect(run.stderr).toContain('demo-');
  });

  it('B9: --max-writes stops at a batch boundary with exit 75, and resume finishes with every document written exactly once', async () => {
    initTarget();
    const total = totalDocuments();
    const limit = Math.max(10, Math.floor(total / 20) * 10);
    const first = runCli(restoreArgs(['--execute'], ['--batch-size', '10', '--max-writes', String(limit)]));
    expect(first.status, first.stderr).toBe(75);
    expect(first.stderr).toContain('resume');
    const paused = readProgress();
    expect(paused.completedBatches).toBeGreaterThan(0);
    expect(paused.completedBatches).toBeLessThan(paused.totalBatches);
    expect(paused.writes).toBe(writtenThisRun(first));
    expect(paused.writes).toBeLessThanOrEqual(limit);
    expect(Object.keys((await snapshot(targetEnv)).docs).length).toBe(paused.writes);

    const second = runCli(resumeArgs(['--batch-size', '10']));
    expect(second.status, second.stderr).toBe(0);
    expect(writtenThisRun(first) + writtenThisRun(second)).toBe(total);
    expect(readProgress()).toMatchObject({ completedBatches: paused.totalBatches, writes: total });
    await expectRestoredLikeSource();
  }, 180_000);

  it('B9b: a limit smaller than one batch is refused up front with exit 64 and nothing written', async () => {
    initTarget();
    const run = runCli(restoreArgs(['--execute'], ['--batch-size', '10', '--max-writes', '5']));
    expect(run.status).toBe(64);
    expect((await snapshot(targetEnv)).docs).toEqual({});
    expect(existsSync(progressFile(sourceHeadSeq()))).toBe(false);
  });

  it('B10: a crash after a batch committed but before the progress file was written resumes without rewriting it', async () => {
    const total = totalDocuments();
    const batches = Math.ceil((total - 1) / 10) + 1;
    for (const crashAfter of [0, 1, batches - 1]) {
      await targetEnv.clearFirestore();
      rmSync(progressFile(sourceHeadSeq()), { force: true });
      initTarget();
      const crashed = runCli(restoreArgs(['--execute'], ['--batch-size', '10']), PASSWORD, { EASYORDER_EMULATOR_CRASH_AFTER_BATCH: String(crashAfter) });
      expect(crashed.status, `crash after ${crashAfter}`).toBe(1);
      expect(readProgress().completedBatches, `crash after ${crashAfter}`).toBe(crashAfter);
      const resumed = runCli(resumeArgs(['--batch-size', '10']));
      expect(resumed.status, `${crashAfter}: ${resumed.stderr}`).toBe(0);
      expect(readProgress(), `crash after ${crashAfter}`).toMatchObject({ completedBatches: batches, totalBatches: batches, writes: total });
      await expectRestoredLikeSource();
    }
  }, 300_000);

  it('B11: resuming with another --to-seq, another batch size or another chain exits 2 and writes nothing', async () => {
    initTarget();
    const total = totalDocuments();
    expect(runCli(restoreArgs(['--execute'], ['--batch-size', '10', '--max-writes', String(Math.max(10, Math.floor(total / 20) * 10))])).status).toBe(75);
    const before = await snapshot(targetEnv);
    const otherH = runCli(resumeArgs(['--batch-size', '10', '--to-seq', String(fixture.packages[0]!.toSeq)]));
    expect(otherH.status).toBe(2);
    const otherBatch = runCli(resumeArgs(['--batch-size', '20']));
    expect(otherBatch.status).toBe(2);
    expect(otherBatch.stderr).toContain('digest');
    const otherChain = writeChain('b11-chain.json', fixture.packages.slice(0, 2).map(item => ({ file: item.file })));
    const shorter = runCli(['resume', '--project', TARGET_PROJECT, '--manifest', otherChain, '--execute', '--batch-size', '10', '--to-seq', String(sourceHeadSeq() - 1)]);
    expect(shorter.status).toBe(2);
    expect(await snapshot(targetEnv)).toEqual(before);
  }, 120_000);

  it('B12: a progress file edited to claim more completed batches exits 2 and writes nothing', async () => {
    initTarget();
    const total = totalDocuments();
    expect(runCli(restoreArgs(['--execute'], ['--batch-size', '10', '--max-writes', String(Math.max(10, Math.floor(total / 20) * 10))])).status).toBe(75);
    const progress = readProgress();
    writeFileSync(progressFile(sourceHeadSeq()), JSON.stringify({ ...progress, completedBatches: progress.totalBatches, writes: total }));
    const before = await snapshot(targetEnv);
    const run = runCli(resumeArgs(['--batch-size', '10']));
    expect(run.status).toBe(2);
    expect(await snapshot(targetEnv)).toEqual(before);
    writeFileSync(progressFile(sourceHeadSeq()), '{"not":"a progress file"}');
    expect(runCli(resumeArgs(['--batch-size', '10'])).status).toBe(2);
  }, 120_000);

  it('B13: a restored target stays in maintenance, so the production writer is refused until the flag is cleared', async () => {
    initTarget();
    expect(runCli(restoreArgs(['--execute'])).status).toBe(0);
    await targetEnv.withSecurityRulesDisabled(async context => {
      const db = context.firestore() as unknown as Firestore;
      await setDoc(doc(db, 'operators', R02_OPERATOR.uid), { ...R02_OPERATOR });
      await setDoc(doc(db, 'system/accessLease'), { holderUid: R02_OPERATOR.uid, epoch: R02_LEASE_EPOCH, updatedAt: Timestamp.now() });
    });
    const writer = createCloudCommandRepository(operatorDb(targetEnv), { currentUser: () => operatorUser() });
    const newStudent = (index: number) => ({
      commandId: `00000000-0000-4000-8000-${(0xb13000 + index).toString(16).padStart(12, '0')}`, kind: 'CreateStudent' as const, leaseEpoch: R02_LEASE_EPOCH,
      targets: { studentId: `00000000-0000-4000-8000-${(0xb13100 + index).toString(16).padStart(12, '0')}` }, expectedRevisions: { student: 0 },
      payload: { studentCode: `73190${index}`, displayName: 'B13 Synthetic', aliases: [], openingBalance: { amount: 0, asOfDate: taipeiToday(), note: '' } },
    });
    const attempt = async (index: number) => { try { return (await writer.commitCommand(newStudent(index))).ok; } catch { return false; } };
    expect(await attempt(5)).toBe(false);
    await targetEnv.withSecurityRulesDisabled(async context => {
      await updateDoc(doc(context.firestore() as unknown as Firestore, 'system/dataHead'), { maintenance: false });
    });
    expect(await attempt(6)).toBe(true);
  }, 120_000);

  it('B14: init refuses a target that already has a dataHead or any business document, and writes nothing', async () => {
    initTarget();
    const again = runCli(initArgs(['--execute']));
    expect(again.status).toBe(2);
    expect(again.stderr).toContain('dataHead');
    await targetEnv.clearFirestore();
    await targetEnv.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore() as unknown as Firestore, 'vendors/stray'), { name: 'already here' });
    });
    const run = runCli(initArgs(['--execute']));
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('vendors');
    expect((await snapshot(targetEnv)).head).toBeNull();
  });

  it('init without --execute is a dry run: nothing is created, and --execute creates only the maintenance dataHead and prints the bootstrap manifest', async () => {
    const dry = runCli(initArgs());
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('試算');
    expect((await snapshot(targetEnv)).head).toBeNull();
    const out = reportPath('init-manifest.json');
    const run = runCli(initArgs(['--execute', '--out', out]));
    expect(run.status, run.stderr).toBe(0);
    const head = (await snapshot(targetEnv)).head!;
    expect(head).toMatchObject({ schemaVersion: 1, datasetId: fixture.datasetId, seq: 0, lastCommandId: null, maintenance: true, goLiveDate: '2026-10-01' });
    const manifest = JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(manifest).sort()).toEqual(['bootstrapMethod', 'createdAt', 'createdPaths', 'dataHead', 'financialDocumentsCreated', 'manifestVersion', 'projectId']);
    expect(manifest).toMatchObject({ manifestVersion: 1, projectId: TARGET_PROJECT, createdPaths: ['system/dataHead'], financialDocumentsCreated: false });
    expect((manifest.dataHead as Record<string, unknown>).maintenance).toBe(true);
    expect(Object.keys((await snapshot(targetEnv)).docs)).toHaveLength(0);
  });

  it('B2c: the output of init, restore and resume and the progress file carry no name, code, UID, e-mail or remark of the source', async () => {
    const outputs: string[] = [];
    const init = runCli(initArgs(['--execute']));
    const first = runCli(restoreArgs(['--execute'], ['--batch-size', '10', '--max-writes', '20']));
    const second = runCli(resumeArgs(['--batch-size', '10']));
    for (const run of [init, first, second]) outputs.push(run.stdout, run.stderr);
    outputs.push(readFileSync(progressFile(sourceHeadSeq()), 'utf8'));
    expect([init.status, first.status, second.status]).toEqual([0, 75, 0]);
    expectAnonymous(outputs.join('\n'));
  }, 180_000);
});

// ---------------------------------------------------------------------------------------------------------------
// P15c: verify and finalize.

interface VerifyJson {
  ok: boolean;
  datasetId: string;
  toSeq: number;
  collections: Record<string, { expected: number; actual: number; missing: number; extra: number; different: number }>;
  commandSeq: { contiguous: boolean; gaps: number };
  dataHead: { seqMatches: boolean; lastCommandMatches: boolean; maintenance: boolean };
  totals: { matches: boolean };
  balances: { checked: number; mismatches: number };
  settlements: { contiguous: boolean };
  reads: number;
}
const verifyReport = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as VerifyJson;
const verifyArgs = (out: string, extra: string[] = []) => ['verify', '--project', TARGET_PROJECT, '--manifest', fixture.chainPath, '--report', out, ...extra];
const operatorsFile = () => {
  const file = path.join(scratch, 'operators.json');
  writeFileSync(file, JSON.stringify([{ uid: R02_OPERATOR.uid, email: R02_OPERATOR.email }]));
  return file;
};
const finalizeArgs = (extra: string[] = []) =>
  ['finalize', '--project', TARGET_PROJECT, '--manifest', fixture.chainPath, '--operators', operatorsFile(), ...extra];

function restoreTarget(): void {
  initTarget();
  const run = runCli(restoreArgs(['--execute']));
  expect(run.status, run.stderr).toBe(0);
}

async function targetDoc(docPath: string): Promise<Record<string, unknown> | null> {
  let data: Record<string, unknown> | null = null;
  await targetEnv.withSecurityRulesDisabled(async context => {
    const snap = await getDoc(doc(context.firestore() as unknown as Firestore, docPath));
    data = snap.exists() ? plain(snap.data()) as Record<string, unknown> : null;
  });
  return data;
}

async function onTarget(action: (db: Firestore) => Promise<void>): Promise<void> {
  await targetEnv.withSecurityRulesDisabled(async context => { await action(context.firestore() as unknown as Firestore); });
}

describeWithEmulator('P15c verify and finalize on a restored project', { timeout: 120_000 }, () => {
  beforeEach(async () => {
    await targetEnv.clearFirestore();
    rmSync(progressFile(sourceHeadSeq()), { force: true });
  });

  it('C1: verify of a restored target exits 0 and reports the same counts as the offline validate, with every difference zero', () => {
    restoreTarget();
    const validateOut = reportPath('c1-validate.json');
    expect(runCli(['validate', '--manifest', fixture.chainPath, '--report', validateOut]).status).toBe(0);
    const out = reportPath('c1-verify.json');
    const run = runCli(verifyArgs(out));
    expect(run.status, run.stderr).toBe(0);
    const verified = verifyReport(out);
    expect(verified.ok).toBe(true);
    expect(verified.toSeq).toBe(sourceHeadSeq());
    const expected = report(validateOut).collections;
    for (const [name, count] of Object.entries(expected)) {
      expect(verified.collections[name], name).toEqual({ expected: count, actual: count, missing: 0, extra: 0, different: 0 });
    }
    expect(verified).toMatchObject({
      commandSeq: { contiguous: true, gaps: 0 }, dataHead: { seqMatches: true, lastCommandMatches: true, maintenance: true },
      totals: { matches: true }, balances: { mismatches: 0 }, settlements: { contiguous: true },
    });
    expect(verified.balances.checked).toBe(fixture.source.studentCount);
    expect(verified.reads).toBeGreaterThan(sourceHeadSeq());
    expectAnonymous(`${readFileSync(out, 'utf8')}\n${run.stdout}\n${run.stderr}`);
  });

  it('C2: verify finds an extra transaction document, exits 2 and still writes the report', async () => {
    restoreTarget();
    await onTarget(async db => { await setDoc(doc(db, 'transactions/stray'), { note: 'extra' }); });
    const out = reportPath('c2.json');
    expect(runCli(verifyArgs(out)).status).toBe(2);
    const verified = verifyReport(out);
    expect(verified.ok).toBe(false);
    expect(verified.collections.transactions).toMatchObject({ extra: 1, missing: 0, different: 0 });
  });

  it('C3: verify finds a changed student balance as one different document and one balance mismatch', async () => {
    restoreTarget();
    await onTarget(async db => {
      const ref = doc(db, `students/${uuid(900_001)}`);
      await updateDoc(ref, { currentBalance: ((await getDoc(ref)).data() as { currentBalance: number }).currentBalance + 5 });
    });
    const out = reportPath('c3.json');
    expect(runCli(verifyArgs(out)).status).toBe(2);
    const verified = verifyReport(out);
    expect(verified.collections.students).toMatchObject({ different: 1, missing: 0, extra: 0 });
    expect(verified.balances.mismatches).toBe(1);
  });

  it('C4: verify finds a deleted command as a missing document and a gap in the command sequence', async () => {
    restoreTarget();
    await onTarget(async db => {
      const victim = (await getDocs(collection(db, 'commands'))).docs.find(item => item.data().seq === 5)!;
      await deleteDoc(victim.ref);
    });
    const out = reportPath('c4.json');
    expect(runCli(verifyArgs(out)).status).toBe(2);
    const verified = verifyReport(out);
    expect(verified.collections.commands).toMatchObject({ missing: 1, extra: 0, different: 0 });
    expect(verified.commandSeq).toMatchObject({ contiguous: false, gaps: 1 });
  });

  it('C5: finalize refuses an unfinished restore and a target that fails verify, and then writes no operator, no lease and keeps maintenance', async () => {
    initTarget();
    expect(runCli(restoreArgs(['--execute'], ['--batch-size', '10', '--max-writes', '20'])).status).toBe(75);
    const unfinished = runCli(finalizeArgs(['--execute', '--batch-size', '10']));
    expect(unfinished.status).toBe(2);
    expect(await targetDoc(`operators/${R02_OPERATOR.uid}`)).toBeNull();
    expect(await targetDoc('system/accessLease')).toBeNull();
    expect((await targetDoc('system/dataHead'))!.maintenance).toBe(true);

    expect(runCli(resumeArgs(['--batch-size', '10'])).status).toBe(0);
    await onTarget(async db => { await setDoc(doc(db, 'transactions/stray'), { note: 'extra' }); });
    const failing = runCli(finalizeArgs(['--execute', '--batch-size', '10']));
    expect(failing.status).toBe(2);
    expect(await targetDoc(`operators/${R02_OPERATOR.uid}`)).toBeNull();
    expect(await targetDoc('system/accessLease')).toBeNull();
    expect((await targetDoc('system/dataHead'))!.maintenance).toBe(true);
  });

  it('C6: finalize creates the operators and an empty lease at the highest command epoch, then clears maintenance; verify still passes', async () => {
    restoreTarget();
    const dry = runCli(finalizeArgs());
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('試算');
    expect(await targetDoc('system/accessLease')).toBeNull();
    expect((await targetDoc('system/dataHead'))!.maintenance).toBe(true);

    const run = runCli(finalizeArgs(['--execute']));
    expect(run.status, run.stderr).toBe(0);
    expect(await targetDoc(`operators/${R02_OPERATOR.uid}`)).toMatchObject({ uid: R02_OPERATOR.uid, email: R02_OPERATOR.email, active: true });
    expect(await targetDoc('system/accessLease')).toMatchObject({ holderUid: null, epoch: R02_LEASE_EPOCH });
    expect((await targetDoc('system/dataHead'))!).toMatchObject({ maintenance: false, seq: sourceHeadSeq() });
    const out = reportPath('c6.json');
    expect(runCli(verifyArgs(out)).status).toBe(0);
    expect(verifyReport(out).dataHead.maintenance).toBe(false);
    expectAnonymous(`${run.stdout}\n${run.stderr}`);
  });

  it('C7: the lease epoch is never below an existing accessEvents number, and the operator can then acquire with the production code', async () => {
    initTarget();
    await onTarget(async db => {
      await setDoc(doc(db, 'accessEvents/12'), {
        kind: 'acquire', holderUid: 'someone', previousHolderUid: null, actorUid: 'someone', actorEmail: 'old@example.test', at: Timestamp.now(),
      });
    });
    expect(runCli(restoreArgs(['--execute'])).status).toBe(0);
    expect(runCli(finalizeArgs(['--execute'])).status).toBe(0);
    expect(await targetDoc('system/accessLease')).toMatchObject({ holderUid: null, epoch: 12 });
    const result = await acquireLease(operatorDb(targetEnv), R02_OPERATOR.uid, 12, R02_OPERATOR.email);
    expect(result).toMatchObject({ status: 'acquired', epoch: 13 });
    expect(await targetDoc('accessEvents/13')).toMatchObject({ kind: 'acquire', holderUid: R02_OPERATOR.uid, previousHolderUid: null });
  });

  it('C8 and C9: after finalize the operator can sign in, work with the production writers, and the backup chain continues from the source', async () => {
    restoreTarget();
    expect(runCli(finalizeArgs(['--execute'])).status).toBe(0);
    const acquired = await acquireLease(operatorDb(targetEnv), R02_OPERATOR.uid, R02_LEASE_EPOCH, R02_OPERATOR.email);
    expect(acquired).toMatchObject({ status: 'acquired', epoch: R02_LEASE_EPOCH + 1 });
    const epoch = R02_LEASE_EPOCH + 1;

    const db = operatorDb(targetEnv);
    const user = operatorUser();
    const closing = createCloudDayCloseRepository(db, { currentUser: () => user });
    const orders = createCloudOrderRepository(db, { currentUser: () => user });
    const today = fixture.source.today;
    const alpha = uuid(900_001);
    const read = async (docPath: string) => (await getDoc(doc(db, docPath))).data() as Record<string, number & string>;
    const balanceBefore = (await read(`students/${alpha}`)).currentBalance as number;

    const day = await read(`days/${today}`);
    const reopened = await closing.reopenDay({ commandId: uuid(990_501), leaseEpoch: epoch, dayId: today, expectedDayRevision: day.revision,
      expectedSettlementRevision: day.lastSettlementRevision, reason: '復原後重新開帳' });
    expect(reopened.ok, JSON.stringify(reopened)).toBe(true);
    const payment = await orders.createPayment({ commandId: uuid(990_502), transactionId: uuid(990_503), leaseEpoch: epoch, studentId: alpha, dayId: today,
      expectedStudentRevision: (await read(`students/${alpha}`)).revision, expectedDayRevision: (await read(`days/${today}`)).revision,
      paidAmount: 40, note: '' });
    expect(payment.ok, JSON.stringify(payment)).toBe(true);
    expect((await read('system/dataHead')).seq).toBe(sourceHeadSeq() + 2);
    expect((await read(`students/${alpha}`)).currentBalance).toBe(balanceBefore + 40);

    const lastPackage = fixture.packages[fixture.packages.length - 1]!;
    const previousManifest = await decryptBackup(readFileSync(path.join(fixture.dir, lastPackage.file)), PASSWORD);
    let exported: Awaited<ReturnType<ReturnType<typeof createCloudBackupRepository>['exportRange']>> | null = null;
    await onTarget(async plainDb => {
      exported = await createCloudBackupRepository(plainDb, { currentUid: () => R02_OPERATOR.uid }).exportRange({
        fromSeq: sourceHeadSeq(), previousManifest, previousPackageSha256: lastPackage.sha256, generatedAt: '2026-10-24T01:00:00.000Z',
      });
    });
    expect(exported!.toSeq).toBe(sourceHeadSeq() + 2);
    expect(exported!.manifest.records.map(record => record.seq)).toEqual([sourceHeadSeq() + 1, sourceHeadSeq() + 2]);
    expect(exported!.manifest.previousPackageSha256).toBe(lastPackage.sha256);
  });

  it('C11: finalize resumes after a crash between its writes (operator and lease exist, maintenance still on), and refuses a held or mismatched lease', async () => {
    restoreTarget();
    await onTarget(async db => {
      await setDoc(doc(db, 'operators', R02_OPERATOR.uid), { ...R02_OPERATOR, displayName: R02_OPERATOR.email, createdAt: Timestamp.now(), updatedAt: Timestamp.now() });
      await setDoc(doc(db, 'system/accessLease'), { holderUid: 'someone-else', epoch: R02_LEASE_EPOCH, updatedAt: Timestamp.now() });
    });
    expect(runCli(finalizeArgs(['--execute'])).status).toBe(2);
    expect((await targetDoc('system/dataHead'))!.maintenance).toBe(true);
    await onTarget(async db => {
      await setDoc(doc(db, 'system/accessLease'), { holderUid: null, epoch: R02_LEASE_EPOCH, updatedAt: Timestamp.now() });
      await setDoc(doc(db, 'accessEvents/12'), {
        kind: 'acquire', holderUid: 'x', previousHolderUid: null, actorUid: 'x', actorEmail: 'x@example.test', at: Timestamp.now(),
      });
    });
    // An existing lease below an existing event number would make the next acquire fail, so it is refused rather than reused.
    expect(runCli(finalizeArgs(['--execute'])).status).toBe(2);
    await onTarget(async db => { await deleteDoc(doc(db, 'accessEvents/12')); });
    await onTarget(async db => { await setDoc(doc(db, 'system/accessLease'), { holderUid: null, epoch: R02_LEASE_EPOCH, updatedAt: Timestamp.now() }); });
    const run = runCli(finalizeArgs(['--execute']));
    expect(run.status, run.stderr).toBe(0);
    expect((await targetDoc('system/dataHead'))!.maintenance).toBe(false);
    expect(await targetDoc('system/accessLease')).toMatchObject({ holderUid: null, epoch: R02_LEASE_EPOCH });
  });

  it('C12: verify counts a settlements document whose day document does not exist (an orphan) as extra and exits 2', async () => {
    restoreTarget();
    await onTarget(async db => { await setDoc(doc(db, 'days/2099-01-01/settlements/1'), { note: 'orphan' }); });
    const out = reportPath('c12.json');
    expect(runCli(verifyArgs(out)).status).toBe(2);
    const verified = verifyReport(out);
    expect(verified.ok).toBe(false);
    expect(verified.collections.settlements).toMatchObject({ extra: 1, missing: 0, different: 0 });
  });

  it('C10: finalize a second time exits 2 (maintenance is already cleared) and changes nothing', async () => {
    restoreTarget();
    expect(runCli(finalizeArgs(['--execute'])).status).toBe(0);
    const before = [await targetDoc('system/accessLease'), await targetDoc(`operators/${R02_OPERATOR.uid}`), await targetDoc('system/dataHead')];
    const again = runCli(finalizeArgs(['--execute']));
    expect(again.status).toBe(2);
    expect(again.stderr).toContain('維護');
    expect([await targetDoc('system/accessLease'), await targetDoc(`operators/${R02_OPERATOR.uid}`), await targetDoc('system/dataHead')]).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// P1: a chain with a deleted account (tombstone) and a new account that took its code, in projects of its own.

describeWithEmulator('P1 restore of a chain with DeleteStudent and a reused code', { timeout: 180_000 }, () => {
  const P1_SOURCE = 'demo-easyorder-p1-source';
  const P1_TARGET = 'demo-easyorder-p1-target';
  const P1_DATASET = 'anonymous-p1-delete';
  const gone = uuid(960_001);
  const fresh = uuid(960_002);
  let p1Source: RulesTestEnvironment;
  let p1Target: RulesTestEnvironment;
  let p1Dir: string;
  let p1Chain: string;

  beforeAll(async () => {
    const firestore = { host: '127.0.0.1', port: 8080, rules: readFileSync(rulesPath, 'utf8') };
    p1Source = await initializeTestEnvironment({ projectId: P1_SOURCE, firestore });
    p1Target = await initializeTestEnvironment({ projectId: P1_TARGET, firestore });
    p1Dir = mkdtempSync(path.join(tmpdir(), 'p1-restore-'));
    await seedEmptySource(p1Source, P1_DATASET);
    const db = operatorDb(p1Source);
    const user = operatorUser();
    const writer = createCloudCommandRepository(db, { currentUser: () => user });
    const orders = createCloudOrderRepository(db, { currentUser: () => user });
    const today = taipeiToday();
    let next = 960_100;
    const id = () => uuid(++next);
    const read = async (docPath: string) => (await getDoc(doc(db, docPath))).data() as Record<string, number & string>;
    const ok = (result: { ok: boolean }, label: string) => {
      if (!result.ok) throw new Error(`P1 restore fixture: ${label} failed ${JSON.stringify(result)}`);
    };
    const meal = async (studentId: string, paidAmount: number) => {
      const student = await read(`students/${studentId}`); const day = await read(`days/${today}`);
      ok(await orders.createOrder({ commandId: id(), transactionId: id(), leaseEpoch: R02_LEASE_EPOCH, studentId, dayId: today,
        expectedStudentRevision: student.revision, expectedDayRevision: day.revision, mealKind: 'other', mealPrice: 80, paidAmount,
        menuRevision: null, otherItemName: 'P1 meal', note: '' }), 'order');
    };
    const create = async (studentId: string, displayName: string) => ok(await writer.commitCommand({ commandId: id(), kind: 'CreateStudent',
      leaseEpoch: R02_LEASE_EPOCH, targets: { studentId }, expectedRevisions: { student: 0 },
      payload: { studentCode: '731960', displayName, aliases: [], openingBalance: { amount: 0, asOfDate: '2026-10-01', note: '' } } }), displayName);
    ok(await writer.commitCommand({ commandId: id(), kind: 'EnsureDay', leaseEpoch: R02_LEASE_EPOCH,
      targets: { dayId: today }, expectedRevisions: { day: 0 }, payload: { businessDate: today } }), 'EnsureDay');
    await create(gone, 'P1 Synthetic Gone');
    await meal(gone, 80);
    ok(await writer.commitCommand({ commandId: id(), kind: 'DeleteStudent', leaseEpoch: R02_LEASE_EPOCH, targets: { studentId: gone },
      expectedRevisions: { student: (await read(`students/${gone}`)).revision }, payload: { reason: 'P1 left' } }), 'DeleteStudent');
    await create(fresh, 'P1 Synthetic Fresh');
    await meal(fresh, 0);
    const exported = await createCloudBackupRepository(db, { currentUid: () => R02_OPERATOR.uid })
      .exportRange({ fromSeq: 0, generatedAt: '2026-12-16T03:00:00.000Z' });
    expect(exported.manifest.records.map(record => record.kind)).toEqual(['EnsureDay', 'CreateStudent', 'CreateOrder', 'DeleteStudent', 'CreateStudent', 'CreateOrder']);
    const bytes = await encryptBackup(exported.manifest, PASSWORD);
    writeFileSync(path.join(p1Dir, 'p1-package-1.easyorder-backup'), bytes);
    p1Chain = path.join(p1Dir, 'chain.json');
    writeFileSync(p1Chain, JSON.stringify({ format: 'easyorder-restore-chain', version: 1, datasetId: P1_DATASET,
      packages: [{ file: 'p1-package-1.easyorder-backup', sha256: await sha256Hex(bytes) }] }));
  }, 180_000);
  afterAll(async () => { await p1Source?.cleanup(); await p1Target?.cleanup(); rmSync(p1Dir, { force: true, recursive: true }); });

  it('P1.R1: validate counts one code index (the new account) and plans the same writes it restores; restore rebuilds the source; verify passes', async () => {
    const validateOut = path.join(p1Dir, 'validate.json');
    const validated = runCli(['validate', '--manifest', p1Chain, '--report', validateOut]);
    expect(validated.status, validated.stderr).toBe(0);
    const planned = report(validateOut);
    expect(planned.collections.studentCodes).toBe(1);
    expect(planned.collections.students).toBe(2);
    expect(planned.students).toEqual({ count: 2, balanceSum: -80 });

    expect(runCli(['init', '--project', P1_TARGET, '--dataset', P1_DATASET, '--go-live-date', '2026-10-01', '--execute']).status).toBe(0);
    const restored = runCli(['restore', '--project', P1_TARGET, '--manifest', p1Chain, '--execute']);
    expect(restored.status, restored.stderr).toBe(0);
    expect(writtenThisRun(restored)).toBe(planned.writes.documents);
    const [source, target] = [await snapshot(p1Source), await snapshot(p1Target)];
    expect(Object.keys(target.docs).sort()).toEqual(Object.keys(source.docs).sort());
    for (const [docPath, value] of Object.entries(source.docs)) expect(stableJson(target.docs[docPath]), docPath).toBe(stableJson(value));
    expect(Object.keys(target.docs).filter(key => key.startsWith('studentCodes/'))).toEqual(['studentCodes/731960']);
    expect((target.docs['studentCodes/731960'] as Record<string, unknown>).studentId).toBe(fresh);
    expect(target.docs[`students/${gone}`]).toMatchObject({ status: 'deleted', studentCode: '731960', currentBalance: 0 });

    const verifyOut = path.join(p1Dir, 'verify.json');
    const verified = runCli(['verify', '--project', P1_TARGET, '--manifest', p1Chain, '--report', verifyOut]);
    expect(verified.status, verified.stderr).toBe(0);
    expect(verifyReport(verifyOut)).toMatchObject({ ok: true, balances: { checked: 2, mismatches: 0 } });
  });
});
