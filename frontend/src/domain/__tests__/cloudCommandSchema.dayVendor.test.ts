import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase/firestore';
import { ALL_COMMAND_KINDS } from '../cloudCommands';
import {
  decodeEnabledCommandDoc,
  fingerprintCommandInput,
  normalizeEnabledCommandInput,
  normalizeStoredCommandInput,
  sameCommandSemantics,
} from '../cloudCommandSchema';

const commandId = '11111111-1111-4111-8111-111111111111';
const priorCommandId = '22222222-2222-4222-8222-222222222222';

function timestamp(iso: string) {
  return Timestamp.fromDate(new Date(iso));
}

function receiptHead(seq: number, lastCommandId: string, updatedAt: Timestamp) {
  return {
    schemaVersion: 1,
    datasetId: 'synthetic-day-vendor-fixture',
    seq,
    lastCommandId,
    maintenance: false,
    goLiveDate: '2024-01-01',
    updatedAt,
  };
}

function daySnapshot(options: {
  revision: number;
  lastCommandId: string;
  updatedAt: Timestamp;
  menu?: Record<string, unknown> | null;
  openingCash?: number | null;
  openedBy?: string | null;
  openedAt?: Timestamp | null;
}) {
  return {
    status: 'open',
    revision: options.revision,
    menu: options.menu ?? null,
    openingCash: options.openingCash ?? null,
    openedBy: options.openedBy ?? null,
    openedAt: options.openedAt ?? null,
    totals: {
      activeTransactionCount: 0,
      bentoCount: 0,
      otherMealCount: 0,
      mealTotal: 0,
      retainedReceipts: 0,
      cashierIncome: 0,
      cashierExpense: 0, accountRefunds: 0,
    },
    lastSettlementRevision: 0,
    lastCommandId: options.lastCommandId,
    updatedAt: options.updatedAt,
  };
}

function commonReceipt(options: {
  kind: string;
  committedAt: Timestamp;
  businessDate: string | null;
  studentId?: string | null;
  targets: Record<string, unknown>;
  expectedRevisions: Record<string, number>;
  payload: Record<string, unknown>;
  reason?: string | null;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}) {
  return {
    commandId,
    kind: options.kind,
    seq: 51,
    leaseEpoch: 1,
    actor: { uid: 'operator-001', email: 'operator@example.test' },
    committedAt: options.committedAt,
    businessDate: options.businessDate,
    studentId: options.studentId ?? null,
    targets: options.targets,
    expectedRevisions: options.expectedRevisions,
    before: options.before,
    after: options.after,
    reason: options.reason ?? null,
    cashEffect: { before: 0, after: 0, delta: 0, reasonKind: 'none', refundAmount: 0 },
    payload: options.payload,
    inputFingerprint: 'a'.repeat(64),
  };
}

const historicalCommit = timestamp('2025-01-02T15:59:00.000Z');
const historicalPreviousUpdate = timestamp('2025-01-01T15:00:00.000Z');

function dayReceipt(kind: 'SetDayMenu' | 'SetOpeningCash') {
  const dayId = kind === 'SetDayMenu' ? '2025-01-03' : '2025-01-02';
  const selectionDate = '2025-01-02';
  const menu = {
    businessDate: dayId,
    itemName: '白菜豆腐鍋',
    price: 80,
    vendorId: 'vendor-001',
    vendorNameSnapshot: 'Fresh Produce',
    updatedAt: historicalCommit,
    revision: 1,
    inheritedFromDate: null,
  };
  const beforeDay = daySnapshot({ revision: 2, lastCommandId: priorCommandId, updatedAt: historicalPreviousUpdate });
  const afterDay = kind === 'SetDayMenu'
    ? daySnapshot({ revision: 3, lastCommandId: commandId, updatedAt: historicalCommit, menu })
    : daySnapshot({
      revision: 3, lastCommandId: commandId, updatedAt: historicalCommit,
      openingCash: 0, openedBy: 'operator-001', openedAt: historicalCommit,
    });
  return commonReceipt({
    kind,
    committedAt: historicalCommit,
    businessDate: dayId,
    targets: { dayId },
    expectedRevisions: kind === 'SetDayMenu' ? { day: 2, headSeq: 50 } : { day: 2 },
    payload: kind === 'SetDayMenu'
      ? { selectionDate, itemName: '白菜豆腐鍋', price: 80, vendorId: 'vendor-001', vendorNameSnapshot: 'Fresh Produce', inheritedFromDate: null }
      : { openingCash: 0 },
    before: {
      head: receiptHead(50, priorCommandId, historicalPreviousUpdate),
      day: beforeDay,
    },
    after: {
      head: receiptHead(51, commandId, historicalCommit),
      day: afterDay,
    },
  });
}

/**
 * P1 直接刪除：新的 RemoveVendor 沒有理由（payload `{}`、receipt reason null），使用中或已停用都可刪、狀態不變。
 * `legacy` 是升級前已存在資料與備份裡的舊形狀（payload `{reason}`、receipt reason 相同、刪除前已停用）。
 */
function vendorReceipt(kind: 'SaveVendor' | 'RemoveVendor', options: { legacy?: boolean; status?: 'active' | 'inactive' } = {}) {
  const createdAt = timestamp('2024-06-01T03:00:00.000Z');
  const legacy = options.legacy ?? false;
  const removeStatus = legacy ? 'inactive' : (options.status ?? 'active');
  const payload = kind === 'SaveVendor'
    ? { vendorId: 'vendor-001', name: 'Fresh Produce', phone: '', note: '', status: 'active' }
    : legacy ? { reason: '停止供貨' } : {};
  const beforeVendor = kind === 'SaveVendor' ? null : {
    vendorId: 'vendor-001', name: 'Fresh Produce', phone: '02-1234', note: '冷藏配送', status: removeStatus,
    deleted: false, createdAt, revision: 4, lastCommandId: priorCommandId, updatedAt: historicalPreviousUpdate,
  };
  const afterVendor = kind === 'SaveVendor'
    ? {
      vendorId: 'vendor-001', name: 'Fresh Produce', phone: '', note: '', status: 'active', deleted: false,
      createdAt: historicalCommit, revision: 1, lastCommandId: commandId, updatedAt: historicalCommit,
    }
    : {
      vendorId: 'vendor-001', name: 'Fresh Produce', phone: '02-1234', note: '冷藏配送', status: removeStatus,
      deleted: true, createdAt, revision: 5, lastCommandId: commandId, updatedAt: historicalCommit,
    };
  return commonReceipt({
    kind,
    committedAt: historicalCommit,
    businessDate: null,
    targets: { vendorId: 'vendor-001' },
    expectedRevisions: { vendor: kind === 'SaveVendor' ? 0 : 4 },
    payload,
    reason: kind === 'RemoveVendor' && legacy ? '停止供貨' : null,
    before: {
      head: receiptHead(50, priorCommandId, historicalPreviousUpdate),
      vendor: beforeVendor,
    },
    after: {
      head: receiptHead(51, commandId, historicalCommit),
      vendor: afterVendor,
    },
  });
}

function saveVendor(overrides: Record<string, unknown> = {}) {
  const vendorId = typeof overrides.vendorId === 'string' ? overrides.vendorId : 'vendor-001';
  return {
    commandId,
    kind: 'SaveVendor',
    leaseEpoch: 1,
    targets: { vendorId },
    expectedRevisions: { vendor: 0 },
    payload: {
      vendorId, name: 'Fresh Produce', phone: '', note: '', status: 'active', menuItems: [],
      ...overrides,
    },
  };
}

/** P2 (plan R6): one bento of a vendor's list; the name is exactly 100 characters. */
function bento(index: number, price = 90) {
  return { name: `${index}${'便'.repeat(99)}`, price };
}
const tenBentos = Array.from({ length: 10 }, (_item, index) => bento(index, index === 0 ? 1 : 1_000_000));

function removeVendor(overrides: {
  vendorId?: string;
  expectedRevision?: number;
  payload?: Record<string, unknown>;
  targetExtras?: Record<string, unknown>;
  revisionExtras?: Record<string, unknown>;
} = {}) {
  const { vendorId = 'vendor-001', expectedRevision = 4, payload = {}, targetExtras, revisionExtras } = overrides;
  return {
    commandId,
    kind: 'RemoveVendor',
    leaseEpoch: 1,
    targets: { vendorId, ...targetExtras },
    expectedRevisions: { vendor: expectedRevision, ...revisionExtras },
    payload,
  };
}

function setDayMenu(overrides: {
  dayId?: string;
  selectionDate?: string;
  expectedRevision?: number;
  expectedHeadSeq?: number;
  payload?: Record<string, unknown>;
  targetExtras?: Record<string, unknown>;
  revisionExtras?: Record<string, unknown>;
} = {}) {
  const {
    dayId = '2026-10-16', selectionDate = '2026-10-15', expectedRevision = 2,
    expectedHeadSeq = 38, payload, targetExtras, revisionExtras,
  } = overrides;
  return {
    commandId,
    kind: 'SetDayMenu',
    leaseEpoch: 1,
    targets: { dayId, ...targetExtras },
    expectedRevisions: { day: expectedRevision, headSeq: expectedHeadSeq, ...revisionExtras },
    payload: {
      selectionDate,
      itemName: '白菜豆腐鍋',
      price: 80,
      vendorId: 'vendor-001',
      vendorNameSnapshot: 'Fresh Produce',
      inheritedFromDate: null,
      ...payload,
    },
  };
}

function setOpeningCash(overrides: {
  dayId?: string;
  expectedRevision?: number;
  openingCash?: number;
  targetExtras?: Record<string, unknown>;
  revisionExtras?: Record<string, unknown>;
  payloadExtras?: Record<string, unknown>;
} = {}) {
  const {
    dayId = '2026-10-15', expectedRevision = 3, openingCash = 0,
    targetExtras, revisionExtras, payloadExtras,
  } = overrides;
  return {
    commandId,
    kind: 'SetOpeningCash',
    leaseEpoch: 1,
    targets: { dayId, ...targetExtras },
    expectedRevisions: { day: expectedRevision, ...revisionExtras },
    payload: { openingCash, ...payloadExtras },
  };
}

describe('day and vendor command input contract', () => {
  it('normalizes all four frozen command shapes without changing literal field values', () => {
    expect(normalizeEnabledCommandInput(saveVendor({ name: ' ', phone: '  ', note: '\t' }))).toMatchObject({
      kind: 'SaveVendor',
      targets: { vendorId: 'vendor-001' },
      expectedRevisions: { vendor: 0 },
      payload: { vendorId: 'vendor-001', name: ' ', phone: '  ', note: '\t', status: 'active', menuItems: [] },
    });
    expect(normalizeEnabledCommandInput(removeVendor())).toMatchObject({
      kind: 'RemoveVendor',
      expectedRevisions: { vendor: 4 },
      payload: {},
    });
    expect(normalizeEnabledCommandInput(setDayMenu())).toMatchObject({
      kind: 'SetDayMenu',
      targets: { dayId: '2026-10-16' },
      expectedRevisions: { day: 2, headSeq: 38 },
      payload: { selectionDate: '2026-10-15', inheritedFromDate: null, price: 80 },
    });
    expect(normalizeEnabledCommandInput(setOpeningCash({ openingCash: 20_000 }))).toMatchObject({
      kind: 'SetOpeningCash',
      expectedRevisions: { day: 3 },
      payload: { openingCash: 20_000 },
    });
  });

  it('keeps the enabled business kinds through P12 plus DeleteStudent and rejects the remaining twelve', () => {
    const enabled = new Set([
      'EnsureDay', 'CreateOrder', 'CreatePayment', 'CreateStudent', 'ChangeStudentCode', 'DeleteStudent', 'EditStudent', 'SetStudentStatus',
      'SaveVendor', 'RemoveVendor', 'SetDayMenu', 'SetOpeningCash', 'CreateCashMovement', 'CreateRefund', 'RecordExport', 'RecordPrint',
    ]);
    const disabled = ALL_COMMAND_KINDS.filter(kind => !enabled.has(kind));
    expect(ALL_COMMAND_KINDS).toHaveLength(28);
    expect(disabled).toHaveLength(12);
    for (const kind of disabled) {
      expect(() => normalizeEnabledCommandInput({
        commandId, kind, leaseEpoch: 1, targets: {}, expectedRevisions: {}, payload: {},
      }), `${kind} remains disabled`).toThrow();
    }
  });

  it('accepts vendor IDs up to 64 literal characters, including the student-reserved-looking value', () => {
    expect(normalizeEnabledCommandInput(saveVendor({ vendorId: '__cashier__' }))).toMatchObject({
      targets: { vendorId: '__cashier__' },
      payload: { vendorId: '__cashier__' },
    });
    expect(normalizeEnabledCommandInput(saveVendor({ vendorId: 'v'.repeat(64) }))).toMatchObject({
      targets: { vendorId: 'v'.repeat(64) },
    });
  });

  it.each(['', 'v'.repeat(65), 'vendor/001'])('rejects invalid vendor ID %j for vendor and menu inputs', vendorId => {
    expect(() => normalizeEnabledCommandInput(saveVendor({ vendorId }))).toThrow();
    expect(() => normalizeEnabledCommandInput({
      ...setDayMenu(), payload: { ...setDayMenu().payload, vendorId },
    })).toThrow();
  });

  it.each([
    ['empty name', ''],
    ['name longer than 100 characters', 'n'.repeat(101)],
  ])('rejects SaveVendor %s', (_label, name) => {
    expect(() => normalizeEnabledCommandInput(saveVendor({ name }))).toThrow();
  });

  it('enforces the literal phone and note bounds while permitting empty strings for clearing', () => {
    expect(normalizeEnabledCommandInput(saveVendor({ phone: '', note: '' }))).toMatchObject({
      payload: { phone: '', note: '' },
    });
    expect(() => normalizeEnabledCommandInput(saveVendor({ phone: 'p'.repeat(101) }))).toThrow();
    expect(() => normalizeEnabledCommandInput(saveVendor({ note: 'n'.repeat(501) }))).toThrow();
    expect(normalizeEnabledCommandInput(saveVendor({ phone: 'p'.repeat(100), note: 'n'.repeat(500) }))).toMatchObject({
      payload: { phone: 'p'.repeat(100), note: 'n'.repeat(500) },
    });
  });

  it('requires active status for vendor creation and positive exact revision for edits', () => {
    expect(() => normalizeEnabledCommandInput(saveVendor({ status: 'inactive' }))).toThrow();
    expect(normalizeEnabledCommandInput({
      ...saveVendor({ status: 'inactive' }), expectedRevisions: { vendor: 1 },
    })).toMatchObject({ expectedRevisions: { vendor: 1 }, payload: { status: 'inactive' } });
    expect(() => normalizeEnabledCommandInput({
      ...saveVendor(), expectedRevisions: { vendor: 1.5 },
    })).toThrow();
    expect(() => normalizeEnabledCommandInput({
      ...saveVendor(), expectedRevisions: { vendor: -1 },
    })).toThrow();
  });

  it('P1: new RemoveVendor input has no reason (payload {}) and needs an existing vendor revision', () => {
    expect(normalizeEnabledCommandInput(removeVendor()).payload).toEqual({});
    // The old shape `{reason}` is refused before any transaction (plan R12, acceptance 5).
    for (const payload of [{ reason: '停止供貨' }, { reason: '' }, { reason: 'r'.repeat(500) }, { note: 'x' }]) {
      expect(() => normalizeEnabledCommandInput(removeVendor({ payload })), JSON.stringify(payload)).toThrow();
    }
    expect(() => normalizeEnabledCommandInput(removeVendor({ expectedRevision: 0 }))).toThrow();
    expect(() => normalizeEnabledCommandInput(removeVendor({ expectedRevision: -1 }))).toThrow();
    expect(() => normalizeEnabledCommandInput(removeVendor({ expectedRevision: 1.5 }))).toThrow();
  });

  it('P1: stored-command normalization also accepts the legacy RemoveVendor reason without changing the payload', () => {
    expect(normalizeStoredCommandInput(removeVendor()).payload).toEqual({});
    expect(normalizeStoredCommandInput(removeVendor({ payload: { reason: '停止供貨' } })).payload).toEqual({ reason: '停止供貨' });
    expect(normalizeStoredCommandInput(removeVendor({ payload: { reason: 'r'.repeat(500) } })).payload).toEqual({ reason: 'r'.repeat(500) });
    for (const payload of [{ reason: '' }, { reason: 'r'.repeat(501) }, { reason: 1 }, { reason: 'ok', extra: true }, { note: 'x' }]) {
      expect(() => normalizeStoredCommandInput(removeVendor({ payload })), JSON.stringify(payload)).toThrow();
    }
    expect(() => normalizeStoredCommandInput(removeVendor({ expectedRevision: 0 }))).toThrow();
    // Every other kind is normalized exactly as a new input.
    expect(normalizeStoredCommandInput(setDayMenu())).toEqual(normalizeEnabledCommandInput(setDayMenu()));
    expect(() => normalizeStoredCommandInput(saveVendor({ unexpected: true }))).toThrow();
  });

  it('P1: a new RemoveVendor and a legacy one with the same target are different commands', async () => {
    const fresh = normalizeEnabledCommandInput(removeVendor());
    const legacy = normalizeStoredCommandInput(removeVendor({ payload: { reason: '停止供貨' } }));
    expect(sameCommandSemantics(fresh, removeVendor())).toBe(true);
    expect(sameCommandSemantics(fresh, removeVendor({ payload: { reason: '停止供貨' } }))).toBe(false);
    expect(await fingerprintCommandInput(fresh)).not.toBe(await fingerprintCommandInput(legacy));
  });

  it('rejects target, revision, and payload keys outside each frozen shape', () => {
    expect(() => normalizeEnabledCommandInput({ ...saveVendor(), targets: { vendorId: 'vendor-001', dayId: '2026-10-15' } })).toThrow();
    expect(() => normalizeEnabledCommandInput({ ...saveVendor(), expectedRevisions: { vendor: 0, day: 0 } })).toThrow();
    expect(() => normalizeEnabledCommandInput(saveVendor({ unexpected: true }))).toThrow();
    expect(() => normalizeEnabledCommandInput(removeVendor({ targetExtras: { dayId: '2026-10-15' } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(removeVendor({ payload: { extra: true } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(removeVendor({ revisionExtras: { headSeq: 38 } }))).toThrow();
    expect(() => normalizeEnabledCommandInput({ ...setDayMenu(), targets: { dayId: '2026-10-16', vendorId: 'vendor-001' } })).toThrow();
    expect(() => normalizeEnabledCommandInput(setDayMenu({ revisionExtras: { vendor: 2 } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setDayMenu({ payload: { extra: true } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setOpeningCash({ targetExtras: { vendorId: 'vendor-001' } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setOpeningCash({ revisionExtras: { headSeq: 38 } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setOpeningCash({ payloadExtras: { clear: true } }))).toThrow();
  });

  it('validates canonical calendar dates and inheritance source ordering', () => {
    expect(() => normalizeEnabledCommandInput(setDayMenu({ dayId: '2026-02-30' }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setDayMenu({ selectionDate: '2026-02-30' }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setDayMenu({ payload: { inheritedFromDate: '2026-02-30' } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setDayMenu({ payload: { inheritedFromDate: '2026-10-16' } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setDayMenu({
      selectionDate: '2026-10-15', payload: { inheritedFromDate: '2026-10-16' },
    }))).toThrow();
    expect(normalizeEnabledCommandInput(setDayMenu({
      payload: { inheritedFromDate: '2026-10-14' },
    }))).toMatchObject({ payload: { inheritedFromDate: '2026-10-14' } });
  });

  it.each([0, 1.5, 1_000_001, -0])('rejects menu price %s outside 1..1,000,000 safe integers', price => {
    expect(() => normalizeEnabledCommandInput(setDayMenu({ payload: { price } }))).toThrow();
  });

  it('accepts menu field bounds and rejects empty or oversized literal names', () => {
    expect(normalizeEnabledCommandInput(setDayMenu({ payload: {
      itemName: 'i'.repeat(100), vendorNameSnapshot: 'v'.repeat(100), price: 1_000_000,
    } }))).toMatchObject({ payload: { itemName: 'i'.repeat(100), vendorNameSnapshot: 'v'.repeat(100) } });
    expect(() => normalizeEnabledCommandInput(setDayMenu({ payload: { itemName: '' } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setDayMenu({ payload: { itemName: 'i'.repeat(101) } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setDayMenu({ payload: { vendorNameSnapshot: '' } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setDayMenu({ payload: { vendorNameSnapshot: 'v'.repeat(101) } }))).toThrow();
  });

  it('accepts explicit zero opening cash and rejects invalid, negative-zero, and over-limit values', () => {
    expect(normalizeEnabledCommandInput(setOpeningCash({ openingCash: 0 }))).toMatchObject({ payload: { openingCash: 0 } });
    expect(normalizeEnabledCommandInput(setOpeningCash({ openingCash: 20_000 }))).toMatchObject({ payload: { openingCash: 20_000 } });
    for (const openingCash of [-1, 20_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY, -0]) {
      expect(() => normalizeEnabledCommandInput(setOpeningCash({ openingCash }))).toThrow();
    }
  });

  it('includes SetDayMenu selectionDate and headSeq in canonical identity and replay semantics', async () => {
    const canonical = normalizeEnabledCommandInput(setDayMenu());
    const differentHead = normalizeEnabledCommandInput(setDayMenu({ expectedHeadSeq: 39 }));
    const differentSelectionDate = normalizeEnabledCommandInput(setDayMenu({ selectionDate: '2026-10-14' }));
    expect(sameCommandSemantics(canonical, setDayMenu())).toBe(true);
    expect(sameCommandSemantics(canonical, setDayMenu({ expectedHeadSeq: 39 }))).toBe(false);
    expect(sameCommandSemantics(canonical, setDayMenu({ selectionDate: '2026-10-14' }))).toBe(false);
    expect(await fingerprintCommandInput(canonical)).not.toBe(await fingerprintCommandInput(differentHead));
    expect(await fingerprintCommandInput(canonical)).not.toBe(await fingerprintCommandInput(differentSelectionDate));
    expect(sameCommandSemantics(canonical, setDayMenu({ dayId: '2026-10-17' }))).toBe(false);
    expect(sameCommandSemantics(canonical, setDayMenu({ payload: { price: 81 } }))).toBe(false);
    expect(sameCommandSemantics(canonical, saveVendor())).toBe(false);
  });

  it('decodes historical receipts for each new kind from committedAt Taipei date', () => {
    for (const receipt of [
      vendorReceipt('SaveVendor'),
      vendorReceipt('RemoveVendor'),
      vendorReceipt('RemoveVendor', { status: 'inactive' }),
      vendorReceipt('RemoveVendor', { legacy: true }),
      dayReceipt('SetDayMenu'),
      dayReceipt('SetOpeningCash'),
    ]) {
      expect(decodeEnabledCommandDoc(receipt).kind).toBe(receipt.kind);
    }
  });

  it('rejects a historical SetDayMenu receipt whose frozen selectionDate differs from committedAt Taipei date', () => {
    const receipt = dayReceipt('SetDayMenu');
    const invalid = {
      ...receipt,
      payload: { ...receipt.payload, selectionDate: '2025-01-01' },
    };
    expect(() => decodeEnabledCommandDoc(invalid)).toThrow();
  });

  it('rejects a SetDayMenu receipt whose stored headSeq differs from before.head.seq even with a matching recomputed fingerprint', async () => {
    const receipt = dayReceipt('SetDayMenu');
    const storedInput = normalizeEnabledCommandInput({
      commandId: receipt.commandId,
      kind: receipt.kind,
      leaseEpoch: receipt.leaseEpoch,
      targets: receipt.targets,
      expectedRevisions: { ...receipt.expectedRevisions, headSeq: 49 },
      payload: receipt.payload,
    });
    const tamperedReceipt = {
      ...receipt,
      expectedRevisions: storedInput.expectedRevisions,
      inputFingerprint: await fingerprintCommandInput(storedInput),
    };

    expect(tamperedReceipt.expectedRevisions).toMatchObject({ day: 2, headSeq: 49 });
    expect((tamperedReceipt.before.head as Record<string, unknown>).seq).toBe(50);
    expect(() => decodeEnabledCommandDoc(tamperedReceipt)).toThrow();
  });

  it('P1: a legacy RemoveVendor receipt still needs its envelope reason to match the payload reason', () => {
    const receipt = vendorReceipt('RemoveVendor', { legacy: true });
    expect(receipt.reason).toBe((receipt.payload as { reason: string }).reason);
    for (const reason of [null, '', '不同原因', 'r'.repeat(501)]) {
      expect(() => decodeEnabledCommandDoc({ ...receipt, reason }), String(reason)).toThrow();
    }
  });

  it('P1: a new RemoveVendor receipt has a null envelope reason and keeps every vendor field but deleted', () => {
    for (const status of ['active', 'inactive'] as const) {
      const receipt = vendorReceipt('RemoveVendor', { status });
      expect(decodeEnabledCommandDoc(receipt).kind).toBe('RemoveVendor');
      for (const reason of ['停止供貨', '']) {
        expect(() => decodeEnabledCommandDoc({ ...receipt, reason }), `${status} reason ${reason}`).toThrow();
      }
      const after = receipt.after.vendor as Record<string, unknown>;
      const forged = (patch: Record<string, unknown>) => ({ ...receipt, after: { ...receipt.after, vendor: { ...after, ...patch } } });
      for (const patch of [
        { name: 'Renamed' }, { phone: '09' }, { note: '改' }, { deleted: false },
        { status: status === 'active' ? 'inactive' : 'active' }, { revision: 6 },
      ]) {
        expect(() => decodeEnabledCommandDoc(forged(patch)), `${status} ${JSON.stringify(patch)}`).toThrow();
      }
      const before = receipt.before.vendor as Record<string, unknown>;
      expect(() => decodeEnabledCommandDoc({ ...receipt, before: { ...receipt.before, vendor: { ...before, deleted: true } } })).toThrow();
    }
    // A legacy receipt removed an inactive vendor; a legacy reason on an active vendor is not a stored shape.
    const legacy = vendorReceipt('RemoveVendor', { legacy: true });
    const legacyBefore = legacy.before.vendor as Record<string, unknown>;
    const legacyAfter = legacy.after.vendor as Record<string, unknown>;
    expect(() => decodeEnabledCommandDoc({ ...legacy, after: { ...legacy.after, vendor: { ...legacyAfter, name: 'Renamed' } } })).toThrow();
    expect(() => decodeEnabledCommandDoc({ ...legacy,
      before: { ...legacy.before, vendor: { ...legacyBefore, status: 'active' } },
      after: { ...legacy.after, vendor: { ...legacyAfter, status: 'active' } } })).toThrow();
    // New shape with a payload reason but a null envelope reason.
    expect(() => decodeEnabledCommandDoc({ ...vendorReceipt('RemoveVendor'), payload: { reason: '停止供貨' } })).toThrow();
  });
});

type Bento = { name: string; price: number };

/**
 * P2 便當清單（plan R6、R8、R9、R12）：新的 SaveVendor 一定帶 `menuItems`（0–10 道 `{name, price}`），寫進供應商文件；
 * 舊命令與舊文件沒有這個鍵，讀回時照原樣接受、不補值。RemoveVendor 不能改動清單。
 */
describe('P2 vendor bento list (menuItems)', () => {
  const createdAt = timestamp('2024-06-01T03:00:00.000Z');
  const withItems = (record: Record<string, unknown>, items: Bento[] | null) => (items === null ? record : { ...record, menuItems: items });
  const legacyPayload = () => {
    const payload: Record<string, unknown> = { ...saveVendor().payload };
    delete payload.menuItems;
    return payload;
  };

  /** `beforeItems` undefined = a create receipt; null = an update of a vendor document without a list (older data). */
  function saveReceipt(options: { payloadItems: Bento[] | null; afterItems: Bento[] | null; beforeItems?: Bento[] | null }) {
    const update = options.beforeItems !== undefined;
    const beforeVendor = update ? withItems({
      vendorId: 'vendor-001', name: 'Old Name', phone: '02-1234', note: '', status: 'active', deleted: false,
      createdAt, revision: 4, lastCommandId: priorCommandId, updatedAt: historicalPreviousUpdate,
    }, options.beforeItems ?? null) : null;
    return commonReceipt({
      kind: 'SaveVendor',
      committedAt: historicalCommit,
      businessDate: null,
      targets: { vendorId: 'vendor-001' },
      expectedRevisions: { vendor: update ? 4 : 0 },
      payload: withItems({ vendorId: 'vendor-001', name: 'Fresh Produce', phone: '', note: '', status: 'active' }, options.payloadItems),
      before: { head: receiptHead(50, priorCommandId, historicalPreviousUpdate), vendor: beforeVendor },
      after: {
        head: receiptHead(51, commandId, historicalCommit),
        vendor: withItems({
          vendorId: 'vendor-001', name: 'Fresh Produce', phone: '', note: '', status: 'active', deleted: false,
          createdAt: update ? createdAt : historicalCommit, revision: update ? 5 : 1, lastCommandId: commandId, updatedAt: historicalCommit,
        }, options.afterItems),
      },
    });
  }

  function removeReceipt(beforeItems: Bento[] | null, afterItems: Bento[] | null) {
    const receipt = vendorReceipt('RemoveVendor');
    return {
      ...receipt,
      before: { ...receipt.before, vendor: withItems(receipt.before.vendor as Record<string, unknown>, beforeItems) },
      after: { ...receipt.after, vendor: withItems(receipt.after.vendor as Record<string, unknown>, afterItems) },
    };
  }

  it('P2: a new SaveVendor carries 0 to 10 bentos and keeps them literally, on create and on edit', () => {
    expect(normalizeEnabledCommandInput(saveVendor()).payload).toEqual({
      vendorId: 'vendor-001', name: 'Fresh Produce', phone: '', note: '', status: 'active', menuItems: [],
    });
    for (const menuItems of [[], [bento(0)], [{ name: ' 雞腿便當 ', price: 90 }], tenBentos]) {
      expect(normalizeEnabledCommandInput(saveVendor({ menuItems })).payload, JSON.stringify(menuItems)).toMatchObject({ menuItems });
      expect(normalizeEnabledCommandInput({ ...saveVendor({ menuItems, status: 'inactive' }), expectedRevisions: { vendor: 3 } }).payload)
        .toMatchObject({ menuItems, status: 'inactive' });
    }
  });

  it('P2: a new SaveVendor without the list, with an eleventh bento or with a malformed bento is refused before any transaction', () => {
    expect(() => normalizeEnabledCommandInput({ ...saveVendor(), payload: legacyPayload() })).toThrow();
    expect(() => normalizeEnabledCommandInput({ ...saveVendor(), payload: legacyPayload(), expectedRevisions: { vendor: 2 } })).toThrow();
    const bad: unknown[] = [
      [...tenBentos, bento(0)],
      'x', null, {}, [null], [['雞腿', 90]],
      [{ name: '', price: 90 }],
      [{ name: 'n'.repeat(101), price: 90 }],
      [{ name: 5, price: 90 }],
      [{ name: '雞腿', price: 0 }],
      [{ name: '雞腿', price: 1_000_001 }],
      [{ name: '雞腿', price: 1.5 }],
      [{ name: '雞腿', price: '90' }],
      [{ name: '雞腿', price: Number.NaN }],
      [{ name: '雞腿' }],
      [{ price: 90 }],
      [{ name: '雞腿', price: 90, note: '' }],
    ];
    for (const menuItems of bad) {
      expect(() => normalizeEnabledCommandInput(saveVendor({ menuItems })), JSON.stringify(menuItems)).toThrow();
      expect(() => normalizeStoredCommandInput(saveVendor({ menuItems })), `stored ${JSON.stringify(menuItems)}`).toThrow();
    }
  });

  it('P2: stored normalization reads a legacy SaveVendor without a list exactly as written (no list is added)', () => {
    const stored = normalizeStoredCommandInput({ ...saveVendor(), payload: legacyPayload() });
    expect(stored.payload).toEqual(legacyPayload());
    expect('menuItems' in stored.payload).toBe(false);
    expect(normalizeStoredCommandInput(saveVendor({ menuItems: tenBentos }))).toEqual(normalizeEnabledCommandInput(saveVendor({ menuItems: tenBentos })));
  });

  it('P2: the list, its order and its absence are part of the command identity', async () => {
    const two = normalizeEnabledCommandInput(saveVendor({ menuItems: [bento(0), bento(1)] }));
    expect(sameCommandSemantics(two, saveVendor({ menuItems: [bento(0), bento(1)] }))).toBe(true);
    expect(sameCommandSemantics(two, saveVendor({ menuItems: [bento(1), bento(0)] }))).toBe(false);
    expect(sameCommandSemantics(two, saveVendor({ menuItems: [bento(0), bento(1, 91)] }))).toBe(false);
    const empty = normalizeEnabledCommandInput(saveVendor());
    expect(sameCommandSemantics(empty, { ...saveVendor(), payload: legacyPayload() })).toBe(false);
    const legacy = normalizeStoredCommandInput({ ...saveVendor(), payload: legacyPayload() });
    expect(await fingerprintCommandInput(empty)).not.toBe(await fingerprintCommandInput(legacy));
    expect(await fingerprintCommandInput(two)).not.toBe(await fingerprintCommandInput(empty));
  });

  it('P2: decodes SaveVendor receipts whose vendor carries the same list as the payload, and legacy ones without any list', () => {
    for (const receipt of [
      saveReceipt({ payloadItems: [], afterItems: [] }),
      saveReceipt({ payloadItems: tenBentos, afterItems: tenBentos }),
      saveReceipt({ payloadItems: null, afterItems: null }),
      // an older 10-field vendor document becomes 11 fields on its first save
      saveReceipt({ payloadItems: [bento(0)], afterItems: [bento(0)], beforeItems: null }),
      saveReceipt({ payloadItems: [], afterItems: [], beforeItems: tenBentos }),
      saveReceipt({ payloadItems: null, afterItems: null, beforeItems: null }),
    ]) {
      expect(decodeEnabledCommandDoc(receipt).kind).toBe('SaveVendor');
    }
  });

  it.each([
    ['an after list different from the payload', { payloadItems: [bento(0)], afterItems: [bento(1)] }],
    ['an after list in another order', { payloadItems: [bento(0), bento(1)], afterItems: [bento(1), bento(0)] }],
    ['a payload list but no list on the vendor', { payloadItems: [], afterItems: null }],
    ['a legacy payload but a list on the vendor', { payloadItems: null, afterItems: [] }],
    ['a malformed bento on the vendor', { payloadItems: [bento(0)], afterItems: [{ ...bento(0), note: '' }] }],
    ['an update that drops the list', { payloadItems: [], afterItems: null, beforeItems: [bento(0)] }],
    ['a legacy update over a vendor that has a list', { payloadItems: null, afterItems: null, beforeItems: [bento(0)] }],
  ] as const)('P2: rejects a SaveVendor receipt with %s', (_label, options) => {
    expect(() => decodeEnabledCommandDoc(saveReceipt(options as unknown as Parameters<typeof saveReceipt>[0]))).toThrow();
  });

  it('P2: a vendor snapshot with any other eleventh field is not a vendor', () => {
    const receipt = saveReceipt({ payloadItems: [], afterItems: [] });
    const after = receipt.after.vendor as Record<string, unknown>;
    expect(() => decodeEnabledCommandDoc({ ...receipt, after: { ...receipt.after, vendor: { ...after, extra: true } } })).toThrow();
    const withoutList: Record<string, unknown> = { ...after };
    delete withoutList.menuItems;
    expect(() => decodeEnabledCommandDoc({ ...receipt, after: { ...receipt.after, vendor: { ...withoutList, menuItems2: [] } } })).toThrow();
  });

  it('P2: RemoveVendor keeps the list exactly as it was (or keeps a vendor without one)', () => {
    expect(decodeEnabledCommandDoc(removeReceipt(tenBentos, tenBentos)).kind).toBe('RemoveVendor');
    expect(decodeEnabledCommandDoc(removeReceipt(null, null)).kind).toBe('RemoveVendor');
    for (const [label, before, after] of [
      ['changed', [bento(0)], [bento(1)]],
      ['dropped', [bento(0)], null],
      ['added', null, [bento(0)]],
      ['emptied', [bento(0)], []],
    ] as const) {
      expect(() => decodeEnabledCommandDoc(removeReceipt(before as Bento[] | null, after as Bento[] | null)), label).toThrow();
    }
  });
});

describe('SetOpeningCash optional difference reason (contract §11)', () => {
  const reason = '前一天實點與開帳不同';

  it('normalizes a payload with or without a reason and keeps the two forms distinct', async () => {
    expect(normalizeEnabledCommandInput(setOpeningCash({ payloadExtras: { reason } }))).toMatchObject({
      kind: 'SetOpeningCash', payload: { openingCash: 0, reason },
    });
    expect(normalizeEnabledCommandInput(setOpeningCash())).toMatchObject({ payload: { openingCash: 0 } });
    expect('reason' in normalizeEnabledCommandInput(setOpeningCash()).payload).toBe(false);
    expect(sameCommandSemantics(normalizeEnabledCommandInput(setOpeningCash({ payloadExtras: { reason } })), setOpeningCash())).toBe(false);
    expect(await fingerprintCommandInput(normalizeEnabledCommandInput(setOpeningCash({ payloadExtras: { reason } }))))
      .not.toBe(await fingerprintCommandInput(normalizeEnabledCommandInput(setOpeningCash())));
  });

  it.each([
    ['empty', ''],
    ['501 characters', 'x'.repeat(501)],
    ['a number', 5],
    ['null', null],
  ])('rejects a reason that is %s, and any extra payload key', (_label, bad) => {
    expect(() => normalizeEnabledCommandInput(setOpeningCash({ payloadExtras: { reason: bad } }))).toThrow();
    expect(() => normalizeEnabledCommandInput(setOpeningCash({ payloadExtras: { reason, note: '' } }))).toThrow();
  });

  it('accepts exactly 500 characters', () => {
    expect(normalizeEnabledCommandInput(setOpeningCash({ payloadExtras: { reason: 'x'.repeat(500) } }))).toMatchObject({ kind: 'SetOpeningCash' });
  });

  it('decodes a receipt whose command reason mirrors the payload reason, and rejects mismatches', () => {
    const base = dayReceipt('SetOpeningCash');
    expect(decodeEnabledCommandDoc({ ...base, payload: { openingCash: 0, reason }, reason }).kind).toBe('SetOpeningCash');
    expect(() => decodeEnabledCommandDoc({ ...base, payload: { openingCash: 0, reason }, reason: null })).toThrow();
    expect(() => decodeEnabledCommandDoc({ ...base, payload: { openingCash: 0, reason }, reason: 'other' })).toThrow();
    expect(() => decodeEnabledCommandDoc({ ...base, reason })).toThrow();
    expect(() => decodeEnabledCommandDoc({ ...base, payload: { openingCash: 0, reason: '' }, reason: '' })).toThrow();
  });
});
