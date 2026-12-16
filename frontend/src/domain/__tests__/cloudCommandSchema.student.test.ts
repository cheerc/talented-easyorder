import { Timestamp } from 'firebase/firestore';
import { describe, expect, it } from 'vitest';
import { decodeEnabledCommandDoc, fingerprintCommandInput, normalizeEnabledCommandInput } from '../cloudCommandSchema';

const commandId = '11111111-1111-4111-8111-111111111111';
const studentId = '22222222-2222-4222-8222-222222222222';

function createStudent(overrides: Record<string, unknown> = {}) {
  return {
    commandId,
    kind: 'CreateStudent',
    leaseEpoch: 1,
    targets: { studentId },
    expectedRevisions: { student: 0 },
    payload: {
      studentCode: '001',
      displayName: 'Synthetic Student',
      aliases: [],
      openingBalance: { amount: 0, asOfDate: '2026-10-15', note: '' },
      ...overrides,
    },
  };
}

function changeStudentCode(payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    commandId,
    kind: 'ChangeStudentCode',
    leaseEpoch: 1,
    targets: { studentId },
    expectedRevisions: { student: 1 },
    payload,
    ...overrides,
  };
}

function setStudentStatus(payload: Record<string, unknown>) {
  return {
    commandId,
    kind: 'SetStudentStatus',
    leaseEpoch: 1,
    targets: { studentId },
    expectedRevisions: { student: 1 },
    payload,
  };
}

function correctOpening(payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    commandId,
    kind: 'CorrectOpening',
    leaseEpoch: 1,
    targets: { studentId, dayId: '2026-10-12' },
    expectedRevisions: { student: 3, day: 4 },
    payload,
    ...overrides,
  };
}

describe('student command input contract', () => {
  it.each([-1_000_000_000, 0, 1_000_000_000])('accepts signed integer opening balance %s and preserves UUID and code', amount => {
    const normalized = normalizeEnabledCommandInput(createStudent({
      openingBalance: { amount, asOfDate: '2026-10-15', note: '' },
    }));
    expect(normalized).toMatchObject({
      kind: 'CreateStudent',
      targets: { studentId },
      payload: { studentCode: '001', openingBalance: { amount } },
    });
  });

  it.each([
    ['fractional amount', 1.5],
    ['negative zero', -0],
    ['amount above bound', 1_000_000_001],
    ['amount below bound', -1_000_000_001],
  ])('rejects %s', (_label, amount) => {
    expect(() => normalizeEnabledCommandInput(createStudent({
      openingBalance: { amount, asOfDate: '2026-10-15', note: '' },
    }))).toThrow();
  });

  it.each(['', '__cashier__', 'invalid/id', '001', 'x'.repeat(65)])('rejects non-UUID student ID %j', invalidStudentId => {
    const input = createStudent();
    input.targets = { studentId: invalidStudentId };
    expect(() => normalizeEnabledCommandInput(input)).toThrow();
  });

  it.each([
    ['5', '005'],
    ['05', '005'],
    ['0005', '005'],
    ['５', '005'],
    [' 099 ', '099'],
    ['1000', '1000'],
    ['001000', '1000'],
  ])('normalizes studentCode %j to canonical %j', (raw, expected) => {
    const normalized = normalizeEnabledCommandInput(createStudent({ studentCode: raw }));
    if (normalized.kind === 'CreateStudent') {
      expect(normalized.payload.studentCode).toBe(expected);
    }
  });

  it.each(['', '0', '00', '000', '-1', 'abc', '1000000'])('rejects invalid studentCode %j', invalidCode => {
    expect(() => normalizeEnabledCommandInput(createStudent({ studentCode: invalidCode }))).toThrow();
  });

  it('ChangeStudentCode normalizes new code and requires reason and revision >= 1', () => {
    const normalized = normalizeEnabledCommandInput(changeStudentCode({
      studentCode: ' 5 ',
      reason: '編號重新編定',
    }));
    expect(normalized).toMatchObject({
      kind: 'ChangeStudentCode',
      targets: { studentId },
      expectedRevisions: { student: 1 },
      payload: { studentCode: '005', reason: '編號重新編定' },
    });

    expect(() => normalizeEnabledCommandInput(changeStudentCode({ studentCode: '002' }))).toThrow();
    expect(() => normalizeEnabledCommandInput(changeStudentCode({ studentCode: '002', reason: '' }))).toThrow();
    expect(() => normalizeEnabledCommandInput(changeStudentCode({ studentCode: '002', reason: 'a'.repeat(501) }))).toThrow();
    expect(() => normalizeEnabledCommandInput(changeStudentCode({ studentCode: '002', reason: 'ok' }, { expectedRevisions: { student: 0 } }))).toThrow();
  });

  it('rejects empty aliases, too many aliases, oversized aliases, whitespace-only names, and unsupported edit fields', () => {
    expect(() => normalizeEnabledCommandInput(createStudent({ aliases: [''] }))).toThrow();
    expect(() => normalizeEnabledCommandInput(createStudent({ aliases: Array(11).fill('alias') }))).toThrow();
    expect(() => normalizeEnabledCommandInput(createStudent({ aliases: ['a'.repeat(101)] }))).toThrow();
    expect(() => normalizeEnabledCommandInput(createStudent({ displayName: '' }))).toThrow();
    expect(() => normalizeEnabledCommandInput({
      commandId,
      kind: 'EditStudent',
      leaseEpoch: 1,
      targets: { studentId: '001' },
      expectedRevisions: { student: 1 },
      payload: { note: 'not a student field' },
    })).toThrow();
  });

  it('keeps nonempty whitespace aliases consistent with Rules, receipt, and server-list schema', () => {
    const normalized = normalizeEnabledCommandInput(createStudent({ aliases: ['   '] }));
    expect(normalized.kind).toBe('CreateStudent');
    if (normalized.kind === 'CreateStudent') expect(normalized.payload.aliases).toEqual(['   ']);
  });

  it('requires a literal nonempty status reason before a command can reach Rules', () => {
    expect(normalizeEnabledCommandInput(setStudentStatus({ status: 'inactive', reason: '整理名單' }))).toMatchObject({
      kind: 'SetStudentStatus',
      payload: { status: 'inactive', reason: '整理名單' },
    });
    expect(() => normalizeEnabledCommandInput(setStudentStatus({ status: 'inactive' }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setStudentStatus({ status: 'inactive', reason: '' }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setStudentStatus({ status: 'inactive', reason: 'x'.repeat(501) }))).toThrow();
  });

  it.each([' ', '\t', '\u00a0', '\ufeff', 'name\ncontinued'])('accepts displayName with exact literal schema value %j', displayName => {
    const normalized = normalizeEnabledCommandInput(createStudent({ displayName }));
    if (normalized.kind === 'CreateStudent') expect(normalized.payload.displayName).toBe(displayName);
  });

  it('CorrectOpening keeps amount, note and reason and targets the student and the opening date', () => {
    expect(normalizeEnabledCommandInput(correctOpening({ amount: -40, note: '欠款補登', reason: '對帳更正' }))).toMatchObject({
      kind: 'CorrectOpening',
      targets: { studentId, dayId: '2026-10-12' },
      expectedRevisions: { student: 3, day: 4 },
      payload: { amount: -40, note: '欠款補登', reason: '對帳更正' },
    });
  });

  it.each([
    ['a missing reason', { amount: 80, note: '' }, {}],
    ['an empty reason', { amount: 80, note: '', reason: '' }, {}],
    ['a 501-char reason', { amount: 80, note: '', reason: 'x'.repeat(501) }, {}],
    ['a 501-char note', { amount: 80, note: 'x'.repeat(501), reason: '更正' }, {}],
    ['a fractional amount', { amount: 1.5, note: '', reason: '更正' }, {}],
    ['an amount above bound', { amount: 1_000_000_001, note: '', reason: '更正' }, {}],
    ['an extra asOfDate', { amount: 80, note: '', reason: '更正', asOfDate: '2026-10-13' }, {}],
    ['a missing day target', { amount: 80, note: '', reason: '更正' }, { targets: { studentId } }],
    ['a cashier target', { amount: 80, note: '', reason: '更正' }, { targets: { studentId: '__cashier__', dayId: '2026-10-12' } }],
    ['an invalid date', { amount: 80, note: '', reason: '更正' }, { targets: { studentId, dayId: '2026-02-30' } }],
    ['a zero day revision', { amount: 80, note: '', reason: '更正' }, { expectedRevisions: { student: 3, day: 0 } }],
    ['a missing day revision', { amount: 80, note: '', reason: '更正' }, { expectedRevisions: { student: 3 } }],
  ])('CorrectOpening rejects %s', (_label, payload, overrides) => {
    expect(() => normalizeEnabledCommandInput(correctOpening(payload, overrides))).toThrow();
  });
});

function deleteStudent(payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    commandId,
    kind: 'DeleteStudent',
    leaseEpoch: 1,
    targets: { studentId },
    expectedRevisions: { student: 4 },
    payload,
    ...overrides,
  };
}

/** A consistent DeleteStudent receipt (P1); `before` and `after` patch the student snapshots to break it in one place. */
async function deleteReceipt(options: { before?: Record<string, unknown>; after?: Record<string, unknown>; reason?: string } = {}) {
  const committedAt = Timestamp.fromDate(new Date('2026-12-16T04:00:00.000Z'));
  const earlier = Timestamp.fromDate(new Date('2026-12-15T01:00:00.000Z'));
  const payload = { reason: '已離校' };
  const fingerprint = await fingerprintCommandInput(normalizeEnabledCommandInput(deleteStudent(payload)));
  const priorId = '66666666-6666-4666-8666-666666666666';
  const head = (seq: number, last: string | null, at: Timestamp) => ({
    schemaVersion: 1, datasetId: 'synthetic', seq, lastCommandId: last, maintenance: false, goLiveDate: '2026-10-01', updatedAt: at,
  });
  const student = {
    studentId, studentCode: '042', displayName: 'Synthetic Student', aliases: ['syn'], status: 'active',
    openingBalance: { amount: 0, asOfDate: '2026-10-01', note: '', createdAt: earlier }, currentBalance: 0,
    createdAt: earlier, revision: 4, lastCommandId: priorId, updatedAt: earlier,
  };
  return {
    commandId, kind: 'DeleteStudent', seq: 9, leaseEpoch: 1,
    actor: { uid: 'synthetic-uid', email: 'synthetic@example.test' }, committedAt,
    businessDate: null, studentId, targets: { studentId }, expectedRevisions: { student: 4 },
    before: { head: head(8, priorId, earlier), student: { ...student, ...options.before } },
    after: {
      head: head(9, commandId, committedAt),
      student: { ...student, ...options.before, status: 'deleted', revision: 5, lastCommandId: commandId, updatedAt: committedAt, ...options.after },
    },
    reason: options.reason ?? payload.reason,
    cashEffect: { before: 0, after: 0, delta: 0, reasonKind: 'none', refundAmount: 0 },
    payload, inputFingerprint: fingerprint,
  };
}

describe('P1 DeleteStudent schema (mirror of the Rules)', () => {
  it('normalizes the student target, revision and a required 1–500 character reason', () => {
    expect(normalizeEnabledCommandInput(deleteStudent({ reason: '已離校' }))).toEqual(deleteStudent({ reason: '已離校' }));
    expect(normalizeEnabledCommandInput(deleteStudent({ reason: 'x'.repeat(500) })).kind).toBe('DeleteStudent');
  });

  it.each([
    ['a missing reason', {}, {}],
    ['an empty reason', { reason: '' }, {}],
    ['a 501-char reason', { reason: 'x'.repeat(501) }, {}],
    ['an extra payload field', { reason: 'ok', status: 'deleted' }, {}],
    ['a zero revision', { reason: 'ok' }, { expectedRevisions: { student: 0 } }],
    ['a day target', { reason: 'ok' }, { targets: { studentId, dayId: '2026-10-12' } }],
    ['a cashier target', { reason: 'ok' }, { targets: { studentId: '__cashier__' } }],
  ])('rejects %s', (_label, payload, overrides) => {
    expect(() => normalizeEnabledCommandInput(deleteStudent(payload, overrides))).toThrow();
  });

  it('decodes a consistent receipt from an active or an inactive zero-balance student', async () => {
    expect(decodeEnabledCommandDoc(await deleteReceipt()).kind).toBe('DeleteStudent');
    expect(decodeEnabledCommandDoc(await deleteReceipt({ before: { status: 'inactive' } })).kind).toBe('DeleteStudent');
  });

  it.each([
    ['a positive balance', { before: { currentBalance: 30 } }],
    ['a negative balance', { before: { currentBalance: -30 } }],
    ['an account already deleted', { before: { status: 'deleted' } }],
    ['an after that is still active', { after: { status: 'active' } }],
    ['an after that renames the student', { after: { displayName: 'Forged' } }],
    ['an after that changes the balance', { after: { currentBalance: 5 } }],
    ['an after that changes the code', { after: { studentCode: '043' } }],
    ['a reason that differs from the payload', { reason: '另一個理由' }],
  ])('rejects a receipt with %s', async (_label, options) => {
    await expect(deleteReceipt(options).then(raw => decodeEnabledCommandDoc(raw))).rejects.toThrow();
  });

  it('rejects any other student receipt whose student is deleted before or after', async () => {
    const committedAt = Timestamp.fromDate(new Date('2026-12-16T04:00:00.000Z'));
    const earlier = Timestamp.fromDate(new Date('2026-12-15T01:00:00.000Z'));
    const payload = { displayName: 'Renamed' };
    const input = { commandId, kind: 'EditStudent', leaseEpoch: 1, targets: { studentId }, expectedRevisions: { student: 4 }, payload };
    const fingerprint = await fingerprintCommandInput(normalizeEnabledCommandInput(input));
    const priorId = '66666666-6666-4666-8666-666666666666';
    const head = (seq: number, last: string | null, at: Timestamp) => ({
      schemaVersion: 1, datasetId: 'synthetic', seq, lastCommandId: last, maintenance: false, goLiveDate: '2026-10-01', updatedAt: at,
    });
    const student = (status: string) => ({
      studentId, studentCode: '042', displayName: 'Synthetic Student', aliases: [], status,
      openingBalance: { amount: 0, asOfDate: '2026-10-01', note: '', createdAt: earlier }, currentBalance: 0,
      createdAt: earlier, revision: 4, lastCommandId: priorId, updatedAt: earlier,
    });
    const edit = (status: string) => ({
      ...input, seq: 9, actor: { uid: 'synthetic-uid', email: 'synthetic@example.test' }, committedAt, businessDate: null, studentId,
      before: { head: head(8, priorId, earlier), student: student(status) },
      after: { head: head(9, commandId, committedAt),
        student: { ...student(status), displayName: 'Renamed', revision: 5, lastCommandId: commandId, updatedAt: committedAt } },
      reason: null, cashEffect: { before: 0, after: 0, delta: 0, reasonKind: 'none', refundAmount: 0 }, inputFingerprint: fingerprint,
    });
    expect(decodeEnabledCommandDoc(edit('active')).kind).toBe('EditStudent');
    expect(() => decodeEnabledCommandDoc(edit('deleted'))).toThrow();
  });
});
