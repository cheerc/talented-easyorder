import { Timestamp } from 'firebase/firestore';
import { ALL_COMMAND_KINDS, type BusinessCommandKind, type CommandActor, type CommandCashEffect } from './cloudCommands';
import { normalizeStudentCodeOrThrow, STUDENT_CODE_REGEX } from './student';
import { expectedCashFromTotals, type DayTotalsContribution } from './cloudLedgerProjection';
import {
  TRANSACTION_MUTATION_KINDS,
  TransactionMutationRejected,
  UNDO_REASON,
  applyTransactionMutation,
  isTransactionMutationKind,
  mutationCashEffect,
  studentContribution,
  totalsContribution,
  type MutableTransaction,
  type TransactionMutationKind,
  type TransactionMutationPayload,
} from './cloudTransactionMutation';

export type RevisionExpectation = number;

export interface CommandTargetsByKind {
  CreateStudent: { studentId: string };
  ChangeStudentCode: { studentId: string };
  DeleteStudent: { studentId: string };
  EditStudent: { studentId: string };
  SetStudentStatus: { studentId: string };
  CorrectOpening: { studentId: string; dayId: string };
  SaveVendor: { vendorId: string };
  RemoveVendor: { vendorId: string };
  EnsureDay: { dayId: string };
  SetDayMenu: { dayId: string };
  SetOpeningCash: { dayId: string };
  CreateOrder: { transactionId: string; studentId: string; dayId: string };
  CreatePayment: { transactionId: string; studentId: string; dayId: string };
  CreateCashMovement: { transactionId: string; dayId: string };
  CreateRefund: { transactionId: string; studentId: string; dayId: string };
  CorrectTransaction: { transactionId: string; studentId: string; dayId: string };
  VoidTransaction: { transactionId: string; studentId: string; dayId: string };
  CancelKeepDeposit: { transactionId: string; studentId: string; dayId: string };
  CancelRefund: { transactionId: string; studentId: string; dayId: string };
  Undo: { transactionId: string; studentId: string; dayId: string };
  CloseDay: { dayId: string; settlementRevision: number };
  ReopenDay: { dayId: string; settlementRevision: number };
  BackfillOpeningCash: { dayId: string };
  StartBackfill: { dayId: string };
  RecordPostCloseEntry: { dayId: string };
  RecordExport: Record<string, never>;
  RecordPrint: Record<string, never>;
  RecordBackup: Record<string, never>;
}

export interface CommandPayloadByKind {
  CreateStudent: { studentCode: string; displayName: string; aliases: string[]; openingBalance: { amount: number; asOfDate: string; note: string } };
  ChangeStudentCode: { studentCode: string; reason: string };
  DeleteStudent: { reason: string };
  EditStudent: { displayName?: string; aliases?: string[] };
  SetStudentStatus: { status: 'active' | 'inactive'; reason: string };
  CorrectOpening: { amount: number; note: string; reason: string };
  /** P2: new commands always carry `menuItems`; only a legacy stored command (before the bento list) lacks it. */
  SaveVendor: { vendorId: string; name: string; phone: string; note: string; status: 'active' | 'inactive'; menuItems?: VendorMenuItem[] };
  /** P1: new commands send `{}`; `reason` exists only on legacy stored commands (before direct delete). */
  RemoveVendor: { reason?: string };
  EnsureDay: { businessDate: string };
  SetDayMenu: { selectionDate: string; itemName: string; price: number; vendorId: string; vendorNameSnapshot: string; inheritedFromDate: string | null };
  SetOpeningCash: { openingCash: number; reason?: string };
  CreateOrder: { mealPrice: number; paidAmount: number; mealKind: 'bento' | 'other'; menuRevision: number | null; otherItemName: string | null; note: string };
  CreatePayment: { paidAmount: number; note: string };
  CreateCashMovement: { mealPrice: number; paidAmount: number; reason: string };
  CreateRefund: { amount: number; reason: string };
  CorrectTransaction: { mealPrice: number; paidAmount: number; amount: number; note: string; reason: string };
  VoidTransaction: { reason: string };
  CancelKeepDeposit: { reason: string };
  CancelRefund: { reason: string };
  Undo: { targetCommandId: string; reason: string };
  /** P11c3: `alignWithDayId` exists only on back-filled days (marker present); absent on ordinary closes. */
  CloseDay: { countedCash: number; note: string; expectedCash: number; alignWithDayId?: string | null };
  ReopenDay: { reason: string };
  BackfillOpeningCash: { openingCash: number; reason: string };
  StartBackfill: { reason: string };
  RecordPostCloseEntry: { direction: 'income' | 'expense'; amount: number; reason: string };
  RecordExport: {
    exportType: 'transactions-original' | 'transactions-merged' | 'settlements' | 'post-close-entries' | 'audit';
    dateRange: { start: string; end: string };
    scope: { studentId: string | null };
    sourceSeq: number;
  };
  RecordPrint: {
    printType: 'ledger-original' | 'ledger-merged';
    businessDate: string;
    dateRange: { start: string; end: string };
    scope: { studentId: string | null };
    sourceSeq: number;
  };
  RecordBackup: { backupType: string; sourceSeq: number; fromSeq: number; toSeq: number; sha256: string };
}

export interface ExpectedRevisionsByKind {
  CreateStudent: { student: 0 };
  ChangeStudentCode: { student: RevisionExpectation };
  DeleteStudent: { student: RevisionExpectation };
  EditStudent: { student: RevisionExpectation };
  SetStudentStatus: { student: RevisionExpectation };
  CorrectOpening: { student: RevisionExpectation; day: RevisionExpectation };
  SaveVendor: { vendor: RevisionExpectation };
  RemoveVendor: { vendor: RevisionExpectation };
  EnsureDay: { day: 0 };
  SetDayMenu: { day: RevisionExpectation; headSeq: RevisionExpectation };
  SetOpeningCash: { day: RevisionExpectation };
  CreateOrder: { transaction: 0; student: RevisionExpectation; day: RevisionExpectation };
  CreatePayment: { transaction: 0; student: RevisionExpectation; day: RevisionExpectation };
  CreateCashMovement: { transaction: 0; day: RevisionExpectation };
  CreateRefund: { transaction: 0; student: RevisionExpectation; day: RevisionExpectation };
  // P10a：櫃台收支列（studentId `__cashier__`）沒有 student 版本。
  CorrectTransaction: { transaction: RevisionExpectation; student?: RevisionExpectation; day: RevisionExpectation };
  VoidTransaction: { transaction: RevisionExpectation; student?: RevisionExpectation; day: RevisionExpectation };
  CancelKeepDeposit: { transaction: RevisionExpectation; student?: RevisionExpectation; day: RevisionExpectation };
  CancelRefund: { transaction: RevisionExpectation; student?: RevisionExpectation; day: RevisionExpectation };
  Undo: { transaction: RevisionExpectation; student?: RevisionExpectation; day: RevisionExpectation };
  CloseDay: { day: RevisionExpectation; settlement: RevisionExpectation };
  ReopenDay: { day: RevisionExpectation; settlement: RevisionExpectation };
  BackfillOpeningCash: { day: RevisionExpectation };
  StartBackfill: { day: RevisionExpectation };
  RecordPostCloseEntry: { day: RevisionExpectation; settlement: RevisionExpectation };
  RecordExport: Record<string, never>;
  RecordPrint: Record<string, never>;
  RecordBackup: Record<string, never>;
}

export type FullCloudCommandInput = {
  [K in BusinessCommandKind]: {
    commandId: string;
    kind: K;
    leaseEpoch: number;
    targets: CommandTargetsByKind[K];
    expectedRevisions: ExpectedRevisionsByKind[K];
    payload: CommandPayloadByKind[K];
  }
}[BusinessCommandKind];

export type EnabledCommandKind =
  | 'EnsureDay'
  | 'CreateOrder'
  | 'CreatePayment'
  | 'CreateStudent'
  | 'ChangeStudentCode'
  | 'DeleteStudent'
  | 'EditStudent'
  | 'SetStudentStatus'
  | 'SaveVendor'
  | 'RemoveVendor'
  | 'SetDayMenu'
  | 'SetOpeningCash'
  | 'CreateCashMovement'
  | 'CreateRefund'
  | TransactionMutationKind
  | 'RecordBackup'
  | 'RecordExport'
  | 'RecordPrint'
  | 'CorrectOpening'
  | 'CloseDay'
  | 'ReopenDay'
  | 'BackfillOpeningCash'
  | 'StartBackfill'
  | 'RecordPostCloseEntry';
export type EnabledCloudCommandInput = Extract<FullCloudCommandInput, { kind: EnabledCommandKind }>;

export interface CommandDiagnosticIdentity {
  commandId: string | null;
  kind: BusinessCommandKind | null;
}

export type StoredCloudCommandDoc = {
  [K in BusinessCommandKind]: {
    commandId: string;
    kind: K;
    seq: number;
    leaseEpoch: number;
    actor: CommandActor;
    committedAt: Timestamp;
    businessDate: string | null;
    studentId: string | null;
    targets: CommandTargetsByKind[K];
    expectedRevisions: ExpectedRevisionsByKind[K];
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    reason: string | null;
    cashEffect: CommandCashEffect;
    payload: CommandPayloadByKind[K];
    inputFingerprint: string;
  }
}[BusinessCommandKind];

export type StoredEnabledCommandDoc = Extract<StoredCloudCommandDoc, { kind: EnabledCommandKind }>;

export type CanonicalEnabledInput =
  | (Extract<EnabledCloudCommandInput, { kind: EnabledCommandKind }>);

export class InvalidCloudCommandInput extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCloudCommandInput';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * 補記原因不能只有空白。只擋 ASCII 空白，與 Rules 的 `trim()` 一致：補記不可修改刪除，
 * 備份與讀取也走這個 normalizer，比 Rules 嚴格的檢查會讓一筆已寫入的補記永遠卡住匯出。
 */
const ASCII_BLANK = /^[ \t\r\n]+$/;

function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): void {
  const keys = Object.keys(value);
  if (keys.some(key => key === '__proto__' || key === 'constructor' || key === 'prototype')) {
    throw new InvalidCloudCommandInput('命令含不允許的物件欄位');
  }
  const allowed = new Set([...required, ...optional]);
  if (required.some(key => !Object.hasOwn(value, key)) || keys.some(key => !allowed.has(key))) {
    throw new InvalidCloudCommandInput('命令欄位與固定 schema 不符');
  }
}

/** P2 (plan R6): one bento of a vendor's list, exactly `{name, price}`. */
export interface VendorMenuItem { name: string; price: number }
/** P2: the most bentos a vendor may list (the Rules unroll the per-item check this many times, see firestore.rules). */
export const VENDOR_MENU_ITEM_LIMIT = 10;
export const VENDOR_MENU_ITEM_NAME_MAX = 100;
export const VENDOR_MENU_ITEM_PRICE_MAX = 1_000_000;

/** P2: a list of 0–10 bentos, each exactly `{name, price}`: name 1–100 characters, price an integer 1–1,000,000. */
export function isVendorMenuItems(value: unknown): value is VendorMenuItem[] {
  if (!Array.isArray(value) || value.length > VENDOR_MENU_ITEM_LIMIT) return false;
  return value.every(item => isPlainRecord(item)
    && Object.keys(item).length === 2 && Object.hasOwn(item, 'name') && Object.hasOwn(item, 'price')
    && typeof item.name === 'string' && item.name.length >= 1 && item.name.length <= VENDOR_MENU_ITEM_NAME_MAX
    && typeof item.price === 'number' && Number.isSafeInteger(item.price)
    && item.price >= 1 && item.price <= VENDOR_MENU_ITEM_PRICE_MAX);
}

function vendorMenuItemsValue(value: unknown): VendorMenuItem[] {
  if (!isVendorMenuItems(value)) throw new InvalidCloudCommandInput('便當清單不合法');
  return value.map(item => ({ name: item.name, price: item.price }));
}

function stringValue(value: unknown, label: string, max = 128): asserts value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max || value.includes('/')) {
    throw new InvalidCloudCommandInput(`${label} 不合法`);
  }
}

function dateValue(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new InvalidCloudCommandInput(`${label} 必須是 YYYY-MM-DD`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new InvalidCloudCommandInput(`${label} 不是有效日期`);
  }
}

function safeInteger(value: unknown, label: string, max = 1_000_000_000): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0) || value < 0 || value > max) {
    throw new InvalidCloudCommandInput(`${label} 必須是範圍內的非負整數`);
  }
}

function signedInteger(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0)
    || value < -1_000_000_000 || value > 1_000_000_000) {
    throw new InvalidCloudCommandInput(`${label} 必須是 -1,000,000,000 至 1,000,000,000 的整數`);
  }
}

function studentIdValue(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new InvalidCloudCommandInput(`${label} 必須是 UUID`);
  }
}

function studentCodeValue(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new InvalidCloudCommandInput(`${label} 必須是字串`);
  }
  try {
    return normalizeStudentCodeOrThrow(value);
  } catch {
    throw new InvalidCloudCommandInput(`${label} 必須是有效學生編號（001–999999）`);
  }
}

function vendorIdValue(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64 || value.includes('/')) {
    throw new InvalidCloudCommandInput(`${label} 不合法`);
  }
}

function aliasesValue(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.length > 10
    || !value.every(alias => typeof alias === 'string' && alias.length > 0 && alias.length <= 100)) {
    throw new InvalidCloudCommandInput(`${label} 最多 10 個，每個不得超過 100 字`);
  }
}

function validateRevisionMap(value: unknown, keys: string[], createKeys: string[] = []): Record<string, number> {
  if (!isPlainRecord(value)) throw new InvalidCloudCommandInput('expectedRevisions 必須是固定物件');
  exactKeys(value, keys);
  for (const key of keys) safeInteger(value[key], `expectedRevisions.${key}`);
  for (const key of createKeys) {
    if (value[key] !== 0) throw new InvalidCloudCommandInput(`expectedRevisions.${key} 必須為 0`);
  }
  return value as Record<string, number>;
}

function reportDateRangeValue(value: unknown): { start: string; end: string } {
  if (!isPlainRecord(value)) throw new InvalidCloudCommandInput('dateRange 必須是固定物件');
  exactKeys(value, ['start', 'end']);
  dateValue(value.start, 'dateRange.start');
  dateValue(value.end, 'dateRange.end');
  const start = value.start;
  const end = value.end;
  if (start > end) throw new InvalidCloudCommandInput('dateRange.start 不得晚於 dateRange.end');
  const inclusiveDays = Math.floor((Date.parse(`${end}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) / 86_400_000) + 1;
  if (inclusiveDays > 31) throw new InvalidCloudCommandInput('dateRange 不得超過 31 個日曆日');
  return { start, end };
}

function reportScopeValue(value: unknown): { studentId: string | null } {
  if (!isPlainRecord(value)) throw new InvalidCloudCommandInput('scope 必須是固定物件');
  exactKeys(value, ['studentId']);
  if (value.studentId !== null) studentIdValue(value.studentId, 'scope.studentId');
  return { studentId: value.studentId as string | null };
}

/**
 * `new` is what a writer may send now; `stored` also reads command documents that were committed under an
 * older contract (P1: a RemoveVendor with a `{reason}` payload). It only widens what is accepted and never
 * changes a value, so a stored command is compared and replayed exactly as it was written.
 */
type NormalizeMode = 'new' | 'stored';

function normalizePayload(kind: EnabledCommandKind, value: unknown, mode: NormalizeMode = 'new'): CommandPayloadByKind[EnabledCommandKind] {
  if (!isPlainRecord(value)) throw new InvalidCloudCommandInput('payload 必須是固定物件');
  if (kind === 'RecordExport') {
    exactKeys(value, ['exportType', 'dateRange', 'scope', 'sourceSeq']);
    if (!['transactions-original', 'transactions-merged', 'settlements', 'post-close-entries', 'audit'].includes(String(value.exportType))) {
      throw new InvalidCloudCommandInput('exportType 不支援');
    }
    const dateRange = reportDateRangeValue(value.dateRange);
    const scope = reportScopeValue(value.scope);
    safeInteger(value.sourceSeq, 'sourceSeq', Number.MAX_SAFE_INTEGER);
    if ((value.exportType === 'settlements' || value.exportType === 'post-close-entries') && scope.studentId !== null) {
      throw new InvalidCloudCommandInput(`${String(value.exportType)} 不接受單一帳戶 scope`);
    }
    return { exportType: value.exportType as CommandPayloadByKind['RecordExport']['exportType'], dateRange, scope,
      sourceSeq: value.sourceSeq } as CommandPayloadByKind['RecordExport'];
  }
  if (kind === 'RecordPrint') {
    exactKeys(value, ['printType', 'businessDate', 'dateRange', 'scope', 'sourceSeq']);
    if (value.printType !== 'ledger-original' && value.printType !== 'ledger-merged') {
      throw new InvalidCloudCommandInput('printType 不支援');
    }
    dateValue(value.businessDate, 'businessDate');
    const dateRange = reportDateRangeValue(value.dateRange);
    const scope = reportScopeValue(value.scope);
    safeInteger(value.sourceSeq, 'sourceSeq', Number.MAX_SAFE_INTEGER);
    if (value.businessDate < dateRange.start || value.businessDate > dateRange.end) {
      throw new InvalidCloudCommandInput('businessDate 必須位於 dateRange 範圍內');
    }
    return { printType: value.printType, businessDate: value.businessDate, dateRange, scope,
      sourceSeq: value.sourceSeq } as CommandPayloadByKind['RecordPrint'];
  }
  if (kind === 'SaveVendor') {
    // P2 (plan R9, R12): a new command always carries menuItems; only a stored legacy command may lack it, and is then
    // returned without one (stored mode widens what is accepted and never changes a value).
    exactKeys(value, ['vendorId', 'name', 'phone', 'note', 'status', ...(mode === 'stored' ? [] : ['menuItems'])],
      mode === 'stored' ? ['menuItems'] : []);
    vendorIdValue(value.vendorId, 'vendorId');
    if (typeof value.name !== 'string' || value.name.length < 1 || value.name.length > 100
      || typeof value.phone !== 'string' || value.phone.length > 100
      || typeof value.note !== 'string' || value.note.length > 500
      || (value.status !== 'active' && value.status !== 'inactive')) {
      throw new InvalidCloudCommandInput('供應商欄位不合法');
    }
    return {
      vendorId: value.vendorId, name: value.name, phone: value.phone,
      note: value.note, status: value.status,
      ...(Object.hasOwn(value, 'menuItems') ? { menuItems: vendorMenuItemsValue(value.menuItems) } : {}),
    } as CommandPayloadByKind['SaveVendor'];
  }
  if (kind === 'RemoveVendor') {
    // P1: deleted directly, with no reason. Only a stored legacy command still carries `{reason}`.
    if (mode === 'stored' && Object.keys(value).length > 0) {
      exactKeys(value, ['reason']);
      if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
        throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
      }
      return { reason: value.reason } as CommandPayloadByKind['RemoveVendor'];
    }
    exactKeys(value, []);
    return {} as CommandPayloadByKind['RemoveVendor'];
  }
  if (kind === 'SetDayMenu') {
    exactKeys(value, ['selectionDate', 'itemName', 'price', 'vendorId', 'vendorNameSnapshot', 'inheritedFromDate']);
    dateValue(value.selectionDate, 'selectionDate');
    if (typeof value.itemName !== 'string' || value.itemName.length < 1 || value.itemName.length > 100
      || typeof value.vendorNameSnapshot !== 'string' || value.vendorNameSnapshot.length < 1 || value.vendorNameSnapshot.length > 100) {
      throw new InvalidCloudCommandInput('菜單品名或供應商快照不合法');
    }
    safeInteger(value.price, 'price', 1_000_000);
    if (value.price < 1) throw new InvalidCloudCommandInput('price 必須大於零');
    vendorIdValue(value.vendorId, 'vendorId');
    if (value.inheritedFromDate !== null) dateValue(value.inheritedFromDate, 'inheritedFromDate');
    return {
      selectionDate: value.selectionDate, itemName: value.itemName, price: value.price,
      vendorId: value.vendorId, vendorNameSnapshot: value.vendorNameSnapshot,
      inheritedFromDate: value.inheritedFromDate,
    } as CommandPayloadByKind['SetDayMenu'];
  }
  if (kind === 'CloseDay') {
    exactKeys(value, ['countedCash', 'note', 'expectedCash'], ['alignWithDayId']);
    safeInteger(value.countedCash, 'countedCash');
    signedInteger(value.expectedCash, 'expectedCash');
    if (typeof value.note !== 'string' || value.note.length > 500) {
      throw new InvalidCloudCommandInput('關帳備註不得超過 500 字');
    }
    if (value.countedCash !== value.expectedCash && value.note.length < 1) {
      throw new InvalidCloudCommandInput('實點與應有現金不同時必須填寫差額原因');
    }
    const base = { countedCash: value.countedCash, note: value.note, expectedCash: value.expectedCash };
    if (!Object.hasOwn(value, 'alignWithDayId')) return base as CommandPayloadByKind['CloseDay'];
    // Back-filled day: no difference is accepted, the alignment day is a date or null.
    if (value.countedCash !== value.expectedCash) {
      throw new InvalidCloudCommandInput('補登日關帳不得有差額');
    }
    if (value.alignWithDayId !== null) dateValue(value.alignWithDayId, 'alignWithDayId');
    return { ...base, alignWithDayId: value.alignWithDayId } as CommandPayloadByKind['CloseDay'];
  }
  if (kind === 'ReopenDay') {
    exactKeys(value, ['reason']);
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { reason: value.reason } as CommandPayloadByKind['ReopenDay'];
  }
  if (kind === 'SetOpeningCash') {
    exactKeys(value, ['openingCash'], ['reason']);
    safeInteger(value.openingCash, 'openingCash', 20_000);
    if (!Object.hasOwn(value, 'reason')) return { openingCash: value.openingCash };
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { openingCash: value.openingCash, reason: value.reason };
  }
  if (kind === 'BackfillOpeningCash') {
    exactKeys(value, ['openingCash', 'reason']);
    safeInteger(value.openingCash, 'openingCash', 20_000);
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { openingCash: value.openingCash, reason: value.reason } as CommandPayloadByKind['BackfillOpeningCash'];
  }
  if (kind === 'StartBackfill') {
    exactKeys(value, ['reason']);
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { reason: value.reason } as CommandPayloadByKind['StartBackfill'];
  }
  if (kind === 'RecordPostCloseEntry') {
    exactKeys(value, ['direction', 'amount', 'reason']);
    if (value.direction !== 'income' && value.direction !== 'expense') {
      throw new InvalidCloudCommandInput('補記方向必須是 income 或 expense');
    }
    if (typeof value.amount !== 'number' || !Number.isSafeInteger(value.amount) || value.amount < 1 || value.amount > 20_000) {
      throw new InvalidCloudCommandInput('補記金額必須是 1 至 20,000 的整數');
    }
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500 || ASCII_BLANK.test(value.reason)) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字，且不能只有空白');
    }
    return { direction: value.direction, amount: value.amount, reason: value.reason } as CommandPayloadByKind['RecordPostCloseEntry'];
  }
  if (kind === 'CreateStudent') {
    exactKeys(value, ['studentCode', 'displayName', 'aliases', 'openingBalance']);
    const studentCode = studentCodeValue(value.studentCode, 'studentCode');
    if (typeof value.displayName !== 'string' || value.displayName.length < 1 || value.displayName.length > 100) {
      throw new InvalidCloudCommandInput('displayName 必須是 1 至 100 字');
    }
    aliasesValue(value.aliases, 'aliases');
    if (!isPlainRecord(value.openingBalance)) throw new InvalidCloudCommandInput('openingBalance 必須是固定物件');
    exactKeys(value.openingBalance, ['amount', 'asOfDate', 'note']);
    signedInteger(value.openingBalance.amount, 'openingBalance.amount');
    dateValue(value.openingBalance.asOfDate, 'openingBalance.asOfDate');
    if (typeof value.openingBalance.note !== 'string' || value.openingBalance.note.length > 500) {
      throw new InvalidCloudCommandInput('openingBalance.note 不合法');
    }
    return {
      studentCode,
      displayName: value.displayName,
      aliases: [...value.aliases],
      openingBalance: {
        amount: value.openingBalance.amount,
        asOfDate: value.openingBalance.asOfDate,
        note: value.openingBalance.note,
      },
    } as CommandPayloadByKind['CreateStudent'];
  }
  if (kind === 'ChangeStudentCode') {
    exactKeys(value, ['studentCode', 'reason']);
    const studentCode = studentCodeValue(value.studentCode, 'studentCode');
    const reason = value.reason;
    if (typeof reason !== 'string' || reason.length < 1 || reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { studentCode, reason } as CommandPayloadByKind['ChangeStudentCode'];
  }
  if (kind === 'DeleteStudent') {
    exactKeys(value, ['reason']);
    const reason = value.reason;
    if (typeof reason !== 'string' || reason.length < 1 || reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { reason } as CommandPayloadByKind['DeleteStudent'];
  }
  if (kind === 'EditStudent') {
    exactKeys(value, [], ['displayName', 'aliases']);
    if (!Object.hasOwn(value, 'displayName') && !Object.hasOwn(value, 'aliases')) {
      throw new InvalidCloudCommandInput('EditStudent 至少須修改姓名或別名');
    }
    if (Object.hasOwn(value, 'displayName')
      && (typeof value.displayName !== 'string' || value.displayName.length < 1 || value.displayName.length > 100)) {
      throw new InvalidCloudCommandInput('displayName 必須是 1 至 100 字');
    }
    if (Object.hasOwn(value, 'aliases')) aliasesValue(value.aliases, 'aliases');
    return {
      ...(Object.hasOwn(value, 'displayName') ? { displayName: value.displayName as string } : {}),
      ...(Object.hasOwn(value, 'aliases') ? { aliases: [...value.aliases as string[]] } : {}),
    } as CommandPayloadByKind['EditStudent'];
  }
  if (kind === 'CorrectOpening') {
    exactKeys(value, ['amount', 'note', 'reason']);
    signedInteger(value.amount, 'amount');
    if (typeof value.note !== 'string' || value.note.length > 500) {
      throw new InvalidCloudCommandInput('期初備註不得超過 500 字');
    }
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { amount: value.amount, note: value.note, reason: value.reason } as CommandPayloadByKind['CorrectOpening'];
  }
  if (kind === 'SetStudentStatus') {
    exactKeys(value, ['status', 'reason']);
    if (value.status !== 'active' && value.status !== 'inactive') {
      throw new InvalidCloudCommandInput('status 必須是 active 或 inactive');
    }
    const reason = value.reason;
    if (typeof reason !== 'string' || reason.length < 1 || reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { status: value.status, reason } as CommandPayloadByKind['SetStudentStatus'];
  }
  if (kind === 'EnsureDay') {
    exactKeys(value, ['businessDate']);
    dateValue(value.businessDate, 'businessDate');
    return { businessDate: value.businessDate };
  }
  if (kind === 'CreateCashMovement') {
    exactKeys(value, ['mealPrice', 'paidAmount', 'reason']);
    safeInteger(value.mealPrice, 'mealPrice', 1_000_000);
    safeInteger(value.paidAmount, 'paidAmount', 1_000_000);
    if (!((value.mealPrice === 0 && value.paidAmount > 0) || (value.paidAmount === 0 && value.mealPrice > 0))) {
      throw new InvalidCloudCommandInput('櫃台收支必須是收入或支出其中一方大於零');
    }
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { mealPrice: value.mealPrice, paidAmount: value.paidAmount, reason: value.reason };
  }
  if (kind === 'CreateRefund') {
    exactKeys(value, ['amount', 'reason']);
    safeInteger(value.amount, 'amount', 1_000_000);
    if (value.amount <= 0) throw new InvalidCloudCommandInput('退款金額必須大於零');
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
      throw new InvalidCloudCommandInput('reason 必須為 1 至 500 字');
    }
    return { amount: value.amount, reason: value.reason };
  }
  if (kind === 'CorrectTransaction') {
    exactKeys(value, ['mealPrice', 'paidAmount', 'amount', 'note', 'reason']);
    safeInteger(value.mealPrice, 'mealPrice', 1_000_000);
    safeInteger(value.paidAmount, 'paidAmount', 1_000_000);
    if (typeof value.amount !== 'number' || !Number.isSafeInteger(value.amount) || Object.is(value.amount, -0)
      || value.amount < -1_000_000 || value.amount > 1_000_000) {
      throw new InvalidCloudCommandInput('amount 必須是 -1,000,000 至 1,000,000 的整數');
    }
    if (typeof value.note !== 'string' || value.note.length > 500) throw new InvalidCloudCommandInput('note 不合法');
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
      throw new InvalidCloudCommandInput('更正理由必須為 1 至 500 字');
    }
    return { mealPrice: value.mealPrice, paidAmount: value.paidAmount, amount: value.amount, note: value.note, reason: value.reason };
  }
  if (kind === 'Undo') {
    exactKeys(value, ['targetCommandId', 'reason']);
    if (typeof value.targetCommandId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.targetCommandId)) {
      throw new InvalidCloudCommandInput('targetCommandId 必須是 UUID');
    }
    if (value.reason !== UNDO_REASON) throw new InvalidCloudCommandInput(`撤回理由固定為「${UNDO_REASON}」`);
    return { targetCommandId: value.targetCommandId, reason: UNDO_REASON };
  }
  if (kind === 'VoidTransaction' || kind === 'CancelKeepDeposit' || kind === 'CancelRefund') {
    exactKeys(value, ['reason']);
    if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
      throw new InvalidCloudCommandInput('理由必須為 1 至 500 字');
    }
    return { reason: value.reason };
  }
  if (kind === 'CreatePayment') {
    exactKeys(value, ['paidAmount'], ['note']);
    safeInteger(value.paidAmount, 'paidAmount', 1_000_000);
    if (value.paidAmount <= 0) throw new InvalidCloudCommandInput('繳費金額必須大於零');
    const note = value.note ?? '';
    if (typeof note !== 'string' || note.length > 500) throw new InvalidCloudCommandInput('note 不合法');
    return { paidAmount: value.paidAmount, note };
  }
  if (kind === 'RecordBackup') {
    exactKeys(value, ['backupType', 'sourceSeq', 'fromSeq', 'toSeq', 'sha256']);
    if (value.backupType !== 'command-incremental') throw new InvalidCloudCommandInput('backupType 不支援');
    safeInteger(value.sourceSeq, 'sourceSeq');
    safeInteger(value.fromSeq, 'fromSeq');
    safeInteger(value.toSeq, 'toSeq');
    if (value.sourceSeq !== value.toSeq || value.fromSeq > value.toSeq
      || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) {
      throw new InvalidCloudCommandInput('備份範圍或 SHA-256 不合法');
    }
    return { backupType: value.backupType, sourceSeq: value.sourceSeq, fromSeq: value.fromSeq,
      toSeq: value.toSeq, sha256: value.sha256 };
  }

  exactKeys(value, ['mealPrice', 'paidAmount', 'mealKind'], ['menuRevision', 'otherItemName', 'note']);
  safeInteger(value.mealPrice, 'mealPrice', 1_000_000);
  safeInteger(value.paidAmount, 'paidAmount', 1_000_000);
  if (value.mealKind !== 'bento' && value.mealKind !== 'other') {
    throw new InvalidCloudCommandInput('mealKind 必須是 bento 或 other');
  }
  const menuRevision = value.menuRevision ?? null;
  if (value.mealKind === 'bento') {
    safeInteger(menuRevision, 'menuRevision');
    if (menuRevision < 1) throw new InvalidCloudCommandInput('menuRevision 必須大於零');
  } else if (menuRevision !== null) {
    throw new InvalidCloudCommandInput('其他餐點不接受今日餐點菜單版次');
  }
  const otherItemName: string | null = value.otherItemName === undefined ? null : value.otherItemName as string | null;
  if (otherItemName !== null && (typeof otherItemName !== 'string' || otherItemName.length > 100)) {
    throw new InvalidCloudCommandInput('otherItemName 不合法');
  }
  if (value.mealKind === 'other' && !otherItemName?.trim()) throw new InvalidCloudCommandInput('其他餐點必須提供品名');
  if (value.mealKind === 'bento' && otherItemName !== null) throw new InvalidCloudCommandInput('今日餐點不能帶 otherItemName');
  const note = value.note ?? '';
  if (typeof note !== 'string' || note.length > 500) throw new InvalidCloudCommandInput('note 不合法');
  return {
    mealPrice: value.mealPrice,
    paidAmount: value.paidAmount,
    mealKind: value.mealKind,
    menuRevision,
    otherItemName,
    note,
  };
}

function hasValidCommandIdForNormalization(
  input: Record<string, unknown>,
  kind: EnabledCommandKind,
  onDiagnosticIdentity?: (identity: CommandDiagnosticIdentity) => void,
): input is Record<string, unknown> & { commandId: string } {
  const firstCommandIdRead = input.commandId;
  const commandIdForValidation = typeof firstCommandIdRead === 'string' ? input.commandId : firstCommandIdRead;
  const validCommandId = typeof firstCommandIdRead === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(commandIdForValidation as string);
  try {
    onDiagnosticIdentity?.({
      commandId: validCommandId && typeof commandIdForValidation === 'string' ? commandIdForValidation : null,
      kind: ALL_COMMAND_KINDS.includes(kind as BusinessCommandKind) ? kind as BusinessCommandKind : null,
    });
  } catch {
    // Diagnostic observation is optional and must not change command normalization.
  }
  return validCommandId;
}

export function normalizeEnabledCommandInput(
  input: unknown,
  onDiagnosticIdentity?: (identity: CommandDiagnosticIdentity) => void,
): CanonicalEnabledInput {
  return normalizeCommandInput(input, onDiagnosticIdentity, 'new');
}

/**
 * Normalizes a command read back from a stored command document or a backup. It accepts everything
 * `normalizeEnabledCommandInput` accepts plus the shapes of older contracts (P1: the legacy RemoveVendor
 * `{reason}`), without changing any value. Never use it for a command that is about to be written.
 */
export function normalizeStoredCommandInput(
  input: unknown,
  onDiagnosticIdentity?: (identity: CommandDiagnosticIdentity) => void,
): CanonicalEnabledInput {
  return normalizeCommandInput(input, onDiagnosticIdentity, 'stored');
}

function normalizeCommandInput(
  input: unknown,
  onDiagnosticIdentity: ((identity: CommandDiagnosticIdentity) => void) | undefined,
  mode: NormalizeMode,
): CanonicalEnabledInput {
  if (!isPlainRecord(input)) throw new InvalidCloudCommandInput('命令必須是固定物件');
  exactKeys(input, ['commandId', 'kind', 'leaseEpoch', 'targets', 'expectedRevisions', 'payload']);
  if (typeof input.kind !== 'string' || ![
    'EnsureDay', 'CreateOrder', 'CreatePayment', 'CreateStudent', 'ChangeStudentCode', 'EditStudent', 'SetStudentStatus',
    'SaveVendor', 'RemoveVendor', 'SetDayMenu', 'SetOpeningCash', 'CreateCashMovement', 'CreateRefund', 'RecordBackup',
    'RecordExport', 'RecordPrint',
    'CorrectOpening', 'CloseDay', 'ReopenDay', 'BackfillOpeningCash', 'StartBackfill', 'RecordPostCloseEntry', ...TRANSACTION_MUTATION_KINDS,
    'DeleteStudent',
  ].includes(input.kind)) {
    throw new InvalidCloudCommandInput('此命令種類尚未啟用');
  }
  const kind = input.kind as EnabledCommandKind;
  if (!hasValidCommandIdForNormalization(input, kind, onDiagnosticIdentity)) {
    throw new InvalidCloudCommandInput('commandId 必須是 UUID');
  }
  safeInteger(input.leaseEpoch, 'leaseEpoch');
  if (kind === 'RecordBackup' || kind === 'RecordExport' || kind === 'RecordPrint') {
    if (!isPlainRecord(input.targets) || !isPlainRecord(input.expectedRevisions)) {
      throw new InvalidCloudCommandInput('targets 與 expectedRevisions 必須是固定物件');
    }
    exactKeys(input.targets, []);
    exactKeys(input.expectedRevisions, []);
    return { commandId: input.commandId, kind, leaseEpoch: input.leaseEpoch, targets: {}, expectedRevisions: {},
      payload: normalizePayload(kind, input.payload) as CommandPayloadByKind[typeof kind] } as CanonicalEnabledInput;
  }
  if (kind === 'EnsureDay') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['dayId']);
    dateValue(input.targets.dayId, 'targets.dayId');
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['day'], ['day']);
    const payload = normalizePayload(kind, input.payload) as CommandPayloadByKind['EnsureDay'];
    if (input.targets.dayId !== payload.businessDate) throw new InvalidCloudCommandInput('dayId 必須等於 businessDate');
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { dayId: input.targets.dayId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind['EnsureDay'],
      payload,
    };
  }

  if (kind === 'SaveVendor' || kind === 'RemoveVendor') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['vendorId']);
    vendorIdValue(input.targets.vendorId, 'targets.vendorId');
    const isCreate = kind === 'SaveVendor' && isPlainRecord(input.expectedRevisions)
      && input.expectedRevisions.vendor === 0;
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['vendor'], isCreate ? ['vendor'] : []);
    if (kind === 'RemoveVendor' && expectedRevisions.vendor < 1) {
      throw new InvalidCloudCommandInput('RemoveVendor 須指定既有供應商版本');
    }
    const payload = normalizePayload(kind, input.payload, mode);
    if (kind === 'SaveVendor') {
      const vendorPayload = payload as CommandPayloadByKind['SaveVendor'];
      if (vendorPayload.vendorId !== input.targets.vendorId) throw new InvalidCloudCommandInput('vendorId 必須與 target 相同');
      if (isCreate && vendorPayload.status !== 'active') throw new InvalidCloudCommandInput('新供應商必須以 active 狀態建立');
    }
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { vendorId: input.targets.vendorId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind[typeof kind],
      payload,
    } as CanonicalEnabledInput;
  }

  if (kind === 'SetDayMenu') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['dayId']);
    dateValue(input.targets.dayId, 'targets.dayId');
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['day', 'headSeq']);
    const payload = normalizePayload(kind, input.payload) as CommandPayloadByKind['SetDayMenu'];
    if (payload.inheritedFromDate !== null
      && (payload.inheritedFromDate >= input.targets.dayId || payload.inheritedFromDate > payload.selectionDate)) {
      throw new InvalidCloudCommandInput('繼承來源必須早於目標日且不晚於 selectionDate');
    }
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { dayId: input.targets.dayId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind['SetDayMenu'],
      payload,
    };
  }

  if (kind === 'SetOpeningCash') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['dayId']);
    dateValue(input.targets.dayId, 'targets.dayId');
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['day']);
    const payload = normalizePayload(kind, input.payload) as CommandPayloadByKind['SetOpeningCash'];
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { dayId: input.targets.dayId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind['SetOpeningCash'],
      payload,
    };
  }

  if (kind === 'BackfillOpeningCash') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['dayId']);
    dateValue(input.targets.dayId, 'targets.dayId');
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['day']);
    if (expectedRevisions.day < 1) throw new InvalidCloudCommandInput('BackfillOpeningCash 須指定既有營業日版本');
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { dayId: input.targets.dayId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind['BackfillOpeningCash'],
      payload: normalizePayload(kind, input.payload) as CommandPayloadByKind['BackfillOpeningCash'],
    } as CanonicalEnabledInput;
  }

  if (kind === 'StartBackfill') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['dayId']);
    dateValue(input.targets.dayId, 'targets.dayId');
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['day']);
    if (expectedRevisions.day < 1) throw new InvalidCloudCommandInput('StartBackfill 須指定既有營業日版本');
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { dayId: input.targets.dayId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind['StartBackfill'],
      payload: normalizePayload(kind, input.payload) as CommandPayloadByKind['StartBackfill'],
    } as CanonicalEnabledInput;
  }

  if (kind === 'RecordPostCloseEntry') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['dayId']);
    dateValue(input.targets.dayId, 'targets.dayId');
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['day', 'settlement']);
    if (expectedRevisions.day < 1) throw new InvalidCloudCommandInput('RecordPostCloseEntry 須指定既有營業日版本');
    if (expectedRevisions.settlement < 1) throw new InvalidCloudCommandInput('RecordPostCloseEntry 只能補記在已關帳的日子');
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { dayId: input.targets.dayId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind['RecordPostCloseEntry'],
      payload: normalizePayload(kind, input.payload) as CommandPayloadByKind['RecordPostCloseEntry'],
    } as CanonicalEnabledInput;
  }

  if (kind === 'CorrectOpening') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['studentId', 'dayId']);
    studentIdValue(input.targets.studentId, 'targets.studentId');
    dateValue(input.targets.dayId, 'targets.dayId');
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['student', 'day']);
    if (expectedRevisions.student < 1 || expectedRevisions.day < 1) {
      throw new InvalidCloudCommandInput('CorrectOpening 須指定既有學生與期初日的版本');
    }
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { studentId: input.targets.studentId, dayId: input.targets.dayId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind['CorrectOpening'],
      payload: normalizePayload(kind, input.payload) as CommandPayloadByKind['CorrectOpening'],
    } as CanonicalEnabledInput;
  }

  if (kind === 'CloseDay' || kind === 'ReopenDay') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['dayId', 'settlementRevision']);
    dateValue(input.targets.dayId, 'targets.dayId');
    safeInteger(input.targets.settlementRevision, 'targets.settlementRevision');
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['day', 'settlement']);
    if (expectedRevisions.day < 1 || input.targets.settlementRevision !== expectedRevisions.settlement + 1) {
      throw new InvalidCloudCommandInput(`${kind} 須指定既有營業日版本，且新日結版號為目前版號加一`);
    }
    const payload = normalizePayload(kind, input.payload);
    const align = kind === 'CloseDay' ? (payload as CommandPayloadByKind['CloseDay']).alignWithDayId : undefined;
    if (typeof align === 'string' && align <= input.targets.dayId) {
      throw new InvalidCloudCommandInput('對齊日必須晚於補登日');
    }
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { dayId: input.targets.dayId, settlementRevision: input.targets.settlementRevision },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind[typeof kind],
      payload,
    } as CanonicalEnabledInput;
  }

  if (kind === 'CreateStudent' || kind === 'ChangeStudentCode' || kind === 'EditStudent' || kind === 'SetStudentStatus'
    || kind === 'DeleteStudent') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['studentId']);
    studentIdValue(input.targets.studentId, 'targets.studentId');
    const isCreate = kind === 'CreateStudent';
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['student'], isCreate ? ['student'] : []);
    if (!isCreate && expectedRevisions.student < 1) {
      throw new InvalidCloudCommandInput(`${kind} 須指定既有學生版本`);
    }
    const payload = normalizePayload(kind, input.payload);
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { studentId: input.targets.studentId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind[typeof kind],
      payload,
    } as CanonicalEnabledInput;
  }

  if (kind === 'CreateCashMovement') {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['transactionId', 'dayId']);
    stringValue(input.targets.transactionId, 'transactionId', 64);
    dateValue(input.targets.dayId, 'targets.dayId');
    const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['transaction', 'day'], ['transaction']);
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: { transactionId: input.targets.transactionId, dayId: input.targets.dayId },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind['CreateCashMovement'],
      payload: normalizePayload(kind, input.payload) as CommandPayloadByKind['CreateCashMovement'],
    };
  }

  if (isTransactionMutationKind(kind)) {
    if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
    exactKeys(input.targets, ['transactionId', 'studentId', 'dayId']);
    stringValue(input.targets.transactionId, 'transactionId', 64);
    const cashier = input.targets.studentId === CASHIER_STUDENT_ID;
    if (!cashier) studentIdValue(input.targets.studentId, 'studentId');
    dateValue(input.targets.dayId, 'targets.dayId');
    const expectedRevisions = validateRevisionMap(
      input.expectedRevisions,
      cashier ? ['transaction', 'day'] : ['transaction', 'student', 'day'],
    );
    if (Object.values(expectedRevisions).some(revision => revision < 1)) {
      throw new InvalidCloudCommandInput(`${kind} 須指定既有交易、學生與營業日版本`);
    }
    return {
      commandId: input.commandId,
      kind,
      leaseEpoch: input.leaseEpoch,
      targets: {
        transactionId: input.targets.transactionId,
        studentId: input.targets.studentId as string,
        dayId: input.targets.dayId,
      },
      expectedRevisions: expectedRevisions as ExpectedRevisionsByKind[typeof kind],
      payload: normalizePayload(kind, input.payload),
    } as CanonicalEnabledInput;
  }

  if (!isPlainRecord(input.targets)) throw new InvalidCloudCommandInput('targets 必須是固定物件');
  exactKeys(input.targets, ['transactionId', 'studentId', 'dayId']);
  stringValue(input.targets.transactionId, 'transactionId', 64);
  studentIdValue(input.targets.studentId, 'studentId');
  dateValue(input.targets.dayId, 'targets.dayId');
  const expectedRevisions = validateRevisionMap(input.expectedRevisions, ['transaction', 'student', 'day'], ['transaction']);
  const payload = normalizePayload(kind, input.payload);
  return {
    commandId: input.commandId,
    kind,
    leaseEpoch: input.leaseEpoch,
    targets: {
      transactionId: input.targets.transactionId,
      studentId: input.targets.studentId,
      dayId: input.targets.dayId,
    },
    expectedRevisions: expectedRevisions as ExpectedRevisionsByKind[typeof kind],
    payload,
  } as CanonicalEnabledInput;
}

function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`;
  if (isPlainRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalValue(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function receiptRecord(value: unknown, label: string, keys: string[]): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new InvalidCloudCommandInput(`${label} 必須是固定物件`);
  exactKeys(value, keys);
  return value;
}

function receiptTimestamp(value: unknown, label: string): asserts value is Timestamp {
  if (!(value instanceof Timestamp)) throw new InvalidCloudCommandInput(`${label} 必須是 Firestore Timestamp`);
}

function receiptInteger(
  value: unknown,
  label: string,
  minimum = 0,
  maximum = Number.MAX_SAFE_INTEGER,
): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0)
    || value < minimum || value > maximum) {
    throw new InvalidCloudCommandInput(`${label} 必須是整數`);
  }
}

function validateReceiptHead(value: unknown, label: string): Record<string, unknown> {
  const head = receiptRecord(value, label, ['schemaVersion', 'datasetId', 'seq', 'lastCommandId', 'maintenance', 'goLiveDate', 'updatedAt']);
  if (head.schemaVersion !== 1 || typeof head.datasetId !== 'string' || !head.datasetId
    || (head.lastCommandId !== null && typeof head.lastCommandId !== 'string')
    || typeof head.maintenance !== 'boolean') {
    throw new InvalidCloudCommandInput(`${label} schema 不支援`);
  }
  receiptInteger(head.seq, `${label}.seq`);
  dateValue(head.goLiveDate, `${label}.goLiveDate`);
  receiptTimestamp(head.updatedAt, `${label}.updatedAt`);
  return head;
}

function validateReceiptStudent(value: unknown, label: string): Record<string, unknown> {
  const student = receiptRecord(value, label, [
    'studentId', 'studentCode', 'displayName', 'aliases', 'status', 'openingBalance', 'currentBalance', 'createdAt', 'revision', 'lastCommandId', 'updatedAt',
  ]);
  if (typeof student.studentId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(student.studentId)
    || typeof student.studentCode !== 'string' || !STUDENT_CODE_REGEX.test(student.studentCode)
    || typeof student.displayName !== 'string' || student.displayName.length < 1 || student.displayName.length > 100
    || !Array.isArray(student.aliases) || student.aliases.length > 10
    || !student.aliases.every(alias => typeof alias === 'string' && alias.length > 0 && alias.length <= 100)
    || (student.status !== 'active' && student.status !== 'inactive' && student.status !== 'deleted')
    || typeof student.lastCommandId !== 'string') {
    throw new InvalidCloudCommandInput(`${label} schema 不支援`);
  }
  const opening = receiptRecord(student.openingBalance, `${label}.openingBalance`, ['amount', 'asOfDate', 'note', 'createdAt']);
  receiptInteger(opening.amount, `${label}.openingBalance.amount`, -1_000_000_000, 1_000_000_000);
  dateValue(opening.asOfDate, `${label}.openingBalance.asOfDate`);
  if (typeof opening.note !== 'string' || opening.note.length > 500) {
    throw new InvalidCloudCommandInput(`${label}.openingBalance.note 不合法`);
  }
  receiptTimestamp(opening.createdAt, `${label}.openingBalance.createdAt`);
  receiptInteger(student.currentBalance, `${label}.currentBalance`, -1_000_000_000);
  if (Math.abs(student.currentBalance) > 1_000_000_000) throw new InvalidCloudCommandInput(`${label}.currentBalance 超出範圍`);
  receiptInteger(student.revision, `${label}.revision`, 1);
  receiptTimestamp(student.createdAt, `${label}.createdAt`);
  receiptTimestamp(student.updatedAt, `${label}.updatedAt`);
  return student;
}

function validateReceiptDay(value: unknown, dayId: string, label: string): Record<string, unknown> {
  const day = receiptRecord(value, label, [
    'status', 'revision', 'menu', 'openingCash', 'openedBy', 'openedAt', 'totals', 'lastSettlementRevision', 'lastCommandId', 'updatedAt',
  ]);
  if (!['open', 'closed', 'reopened'].includes(String(day.status))
    || (day.openingCash !== null && (typeof day.openingCash !== 'number' || !Number.isSafeInteger(day.openingCash) || day.openingCash < 0 || day.openingCash > 20_000))
    || (day.openedBy !== null && (typeof day.openedBy !== 'string' || !day.openedBy))
    || (day.openedAt !== null && !(day.openedAt instanceof Timestamp))
    || ((day.openingCash === null) !== (day.openedBy === null))
    || ((day.openingCash === null) !== (day.openedAt === null))
    || typeof day.lastCommandId !== 'string') {
    throw new InvalidCloudCommandInput(`${label} schema 不支援`);
  }
  receiptInteger(day.revision, `${label}.revision`, 1);
  receiptInteger(day.lastSettlementRevision, `${label}.lastSettlementRevision`);
  receiptTimestamp(day.updatedAt, `${label}.updatedAt`);
  const totals = receiptRecord(day.totals, `${label}.totals`, [
    'activeTransactionCount', 'bentoCount', 'otherMealCount', 'mealTotal', 'retainedReceipts', 'cashierIncome', 'cashierExpense',
    'accountRefunds',
  ]);
  for (const [key, amount] of Object.entries(totals)) {
    receiptInteger(amount, `${label}.totals.${key}`, 0, 1_000_000_000);
  }
  if (day.menu !== null) {
    const menu = receiptRecord(day.menu, `${label}.menu`, [
      'businessDate', 'itemName', 'price', 'vendorId', 'vendorNameSnapshot', 'updatedAt', 'revision', 'inheritedFromDate',
    ]);
    if (menu.businessDate !== dayId || typeof menu.itemName !== 'string' || menu.itemName.length < 1 || menu.itemName.length > 100
      || typeof menu.vendorId !== 'string' || menu.vendorId.length < 1 || menu.vendorId.length > 64 || menu.vendorId.includes('/')
      || typeof menu.vendorNameSnapshot !== 'string' || menu.vendorNameSnapshot.length < 1 || menu.vendorNameSnapshot.length > 100
      || (menu.inheritedFromDate !== null && typeof menu.inheritedFromDate !== 'string')) {
      throw new InvalidCloudCommandInput(`${label}.menu schema 不支援`);
    }
    receiptInteger(menu.price, `${label}.menu.price`, 1, 1_000_000);
    receiptInteger(menu.revision, `${label}.menu.revision`, 1);
    dateValue(menu.businessDate, `${label}.menu.businessDate`);
    if (menu.inheritedFromDate !== null) dateValue(menu.inheritedFromDate, `${label}.menu.inheritedFromDate`);
    receiptTimestamp(menu.updatedAt, `${label}.menu.updatedAt`);
  }
  return day;
}

function validateReceiptVendor(value: unknown, vendorId: string, label: string): Record<string, unknown> {
  // P2 (plan R8): an older vendor has the 10 fields; one saved since the bento list also has a legal `menuItems`.
  if (!isPlainRecord(value)) throw new InvalidCloudCommandInput(`${label} 必須是固定物件`);
  exactKeys(value, [
    'vendorId', 'name', 'phone', 'note', 'status', 'deleted', 'createdAt', 'revision', 'lastCommandId', 'updatedAt',
  ], ['menuItems']);
  const vendor = value;
  if (Object.hasOwn(vendor, 'menuItems') && !isVendorMenuItems(vendor.menuItems)) {
    throw new InvalidCloudCommandInput(`${label}.menuItems 不合法`);
  }
  if (vendor.vendorId !== vendorId || typeof vendor.name !== 'string' || vendor.name.length < 1 || vendor.name.length > 100
    || typeof vendor.phone !== 'string' || vendor.phone.length > 100
    || typeof vendor.note !== 'string' || vendor.note.length > 500
    || (vendor.status !== 'active' && vendor.status !== 'inactive') || typeof vendor.deleted !== 'boolean'
    || typeof vendor.lastCommandId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(vendor.lastCommandId)) {
    throw new InvalidCloudCommandInput(`${label} schema 不支援`);
  }
  receiptInteger(vendor.revision, `${label}.revision`, 1);
  receiptTimestamp(vendor.createdAt, `${label}.createdAt`);
  receiptTimestamp(vendor.updatedAt, `${label}.updatedAt`);
  return vendor;
}

function validateReceiptTransaction(value: unknown, label: string): Record<string, unknown> {
  const transaction = receiptRecord(value, label, [
    'transactionId', 'studentId', 'businessDate', 'type', 'mealKind', 'mealPrice', 'paidAmount', 'amount',
    'studentNameSnapshot', 'menuNameSnapshot', 'menuPriceSnapshot', 'vendorIdSnapshot', 'vendorNameSnapshot',
    'otherItemName', 'status', 'revision', 'createdAt', 'createdSeq', 'operatorUid', 'operatorEmail',
    'sourceDevice', 'note', 'lastCommandId', 'updatedAt',
  ]);
  for (const key of ['transactionId', 'studentId', 'studentNameSnapshot', 'menuNameSnapshot', 'vendorIdSnapshot', 'vendorNameSnapshot', 'operatorUid', 'operatorEmail', 'sourceDevice', 'note', 'lastCommandId']) {
    if (typeof transaction[key] !== 'string') throw new InvalidCloudCommandInput(`${label}.${key} 不合法`);
  }
  dateValue(transaction.businessDate, `${label}.businessDate`);
  if ((transaction.type !== 'order' && transaction.type !== 'payment' && transaction.type !== 'expense' && transaction.type !== 'refund')
    || (transaction.mealKind !== null && transaction.mealKind !== 'bento' && transaction.mealKind !== 'other')
    || (transaction.status !== 'active' && transaction.status !== 'voided')
    || (transaction.otherItemName !== null && typeof transaction.otherItemName !== 'string')) {
    throw new InvalidCloudCommandInput(`${label} schema 不支援`);
  }
  receiptInteger(transaction.mealPrice, `${label}.mealPrice`);
  receiptInteger(transaction.paidAmount, `${label}.paidAmount`);
  receiptInteger(transaction.menuPriceSnapshot, `${label}.menuPriceSnapshot`);
  receiptInteger(transaction.revision, `${label}.revision`, 1);
  receiptInteger(transaction.createdSeq, `${label}.createdSeq`, 1);
  if (typeof transaction.amount !== 'number' || !Number.isSafeInteger(transaction.amount)) {
    throw new InvalidCloudCommandInput(`${label}.amount 不合法`);
  }
  receiptTimestamp(transaction.createdAt, `${label}.createdAt`);
  receiptTimestamp(transaction.updatedAt, `${label}.updatedAt`);
  return transaction;
}

function timestampMatches(actual: unknown, expected: Timestamp): boolean {
  return actual instanceof Timestamp && actual.isEqual(expected);
}

function taipeiCalendarDate(timestamp: Timestamp): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(timestamp.toDate());
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function equalExcept(before: Record<string, unknown>, after: Record<string, unknown>, mutableKeys: string[]): boolean {
  const mutable = new Set(mutableKeys);
  return Object.keys(before).every(key => mutable.has(key) || canonicalJson(before[key]) === canonicalJson(after[key]));
}

/** Fixed sentinel `studentId` for counter cash rows (spec §5); never a real student UUID. */
export const CASHIER_STUDENT_ID = '__cashier__';
/** Fixed name snapshot on counter cash rows; same literal as the prototype's expense rows. */
export const CASHIER_NAME_SNAPSHOT = '櫃台';

/** Spec §7.1 cash effect: income 0→+paidAmount (collection), expense 0→−mealPrice (payout). */
export function cashMovementEffect(payload: { mealPrice: number; paidAmount: number }): CommandCashEffect {
  return payload.paidAmount > 0
    ? { before: 0, after: payload.paidAmount, delta: payload.paidAmount, reasonKind: 'collection', refundAmount: 0 }
    : { before: 0, after: -payload.mealPrice, delta: -payload.mealPrice, reasonKind: 'payout', refundAmount: 0 };
}

function validateCashMovementReceipt(
  receipt: Record<string, unknown>,
  normalized: Extract<CanonicalEnabledInput, { kind: 'CreateCashMovement' }>,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  headBefore: Record<string, unknown>,
  committedAt: Timestamp,
): void {
  const commandId = normalized.commandId;
  const dayId = normalized.targets.dayId;
  const payload = normalized.payload;
  if (receipt.businessDate !== dayId || receipt.studentId !== CASHIER_STUDENT_ID || before.transaction !== null
    || receipt.reason !== payload.reason) {
    throw new InvalidCloudCommandInput('櫃台收支 receipt common/before 欄位不一致');
  }
  const dayBefore = validateReceiptDay(before.day, dayId, 'receipt.before.day');
  const dayAfter = validateReceiptDay(after.day, dayId, 'receipt.after.day');
  const transactionAfter = validateReceiptTransaction(after.transaction, 'receipt.after.transaction');
  if (dayId < String(headBefore.goLiveDate) || !transactionDayAllowed(dayId, committedAt) || dayBefore.status === 'closed') {
    throw new InvalidCloudCommandInput('櫃台收支 receipt 日期或營業日狀態不一致');
  }
  const totalsBefore = dayBefore.totals as Record<string, unknown>;
  const totalsAfter = dayAfter.totals as Record<string, unknown>;
  const expectedTotals: Record<string, number> = {
    activeTransactionCount: Number(totalsBefore.activeTransactionCount) + 1,
    bentoCount: Number(totalsBefore.bentoCount),
    otherMealCount: Number(totalsBefore.otherMealCount),
    mealTotal: Number(totalsBefore.mealTotal),
    retainedReceipts: Number(totalsBefore.retainedReceipts),
    cashierIncome: Number(totalsBefore.cashierIncome) + payload.paidAmount,
    cashierExpense: Number(totalsBefore.cashierExpense) + payload.mealPrice,
    accountRefunds: Number(totalsBefore.accountRefunds),
  };
  if (dayBefore.revision !== normalized.expectedRevisions.day || dayAfter.revision !== Number(dayBefore.revision) + 1
    || dayAfter.lastCommandId !== commandId || !timestampMatches(dayAfter.updatedAt, committedAt)
    || !equalExcept(dayBefore, dayAfter, ['revision', 'totals', 'lastCommandId', 'updatedAt'])
    || Object.entries(expectedTotals).some(([key, value]) => totalsAfter[key] !== value)) {
    throw new InvalidCloudCommandInput('櫃台收支 receipt day snapshots 不一致');
  }
  const actor = receipt.actor as Record<string, unknown>;
  const expectedTransaction: Record<string, unknown> = {
    transactionId: normalized.targets.transactionId,
    studentId: CASHIER_STUDENT_ID,
    businessDate: dayId,
    type: 'expense',
    mealKind: null,
    mealPrice: payload.mealPrice,
    paidAmount: payload.paidAmount,
    amount: payload.paidAmount - payload.mealPrice,
    studentNameSnapshot: CASHIER_NAME_SNAPSHOT,
    menuNameSnapshot: '',
    menuPriceSnapshot: 0,
    vendorIdSnapshot: '',
    vendorNameSnapshot: '',
    otherItemName: null,
    status: 'active',
    revision: 1,
    createdSeq: receipt.seq,
    operatorUid: actor.uid,
    operatorEmail: actor.email,
    sourceDevice: 'pc',
    note: payload.reason,
    lastCommandId: commandId,
  };
  const cash = receipt.cashEffect as Record<string, unknown>;
  const expectedCash = cashMovementEffect(payload);
  if (Object.entries(expectedTransaction).some(([key, value]) => transactionAfter[key] !== value)
    || !timestampMatches(transactionAfter.createdAt, committedAt)
    || !timestampMatches(transactionAfter.updatedAt, committedAt)
    || canonicalJson(cash) !== canonicalJson(expectedCash)) {
    throw new InvalidCloudCommandInput('櫃台收支 receipt transaction 或 cashEffect 不一致');
  }
}

/** Spec §7.1 refund cash effect: 0→−amount, reasonKind refund. Expected cash subtracts it once, via day.totals.accountRefunds. */
export function refundCashEffect(amount: number): CommandCashEffect {
  return { before: 0, after: -amount, delta: -amount, reasonKind: 'refund', refundAmount: amount };
}

function validateRefundReceipt(
  receipt: Record<string, unknown>,
  normalized: Extract<CanonicalEnabledInput, { kind: 'CreateRefund' }>,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  headBefore: Record<string, unknown>,
  committedAt: Timestamp,
): void {
  const commandId = normalized.commandId;
  const { dayId, studentId, transactionId } = normalized.targets;
  const payload = normalized.payload;
  if (receipt.businessDate !== dayId || receipt.studentId !== studentId || before.transaction !== null
    || receipt.reason !== payload.reason) {
    throw new InvalidCloudCommandInput('退款 receipt common/before 欄位不一致');
  }
  const studentBefore = validateReceiptStudent(before.student, 'receipt.before.student');
  const studentAfter = validateReceiptStudent(after.student, 'receipt.after.student');
  const dayBefore = validateReceiptDay(before.day, dayId, 'receipt.before.day');
  const dayAfter = validateReceiptDay(after.day, dayId, 'receipt.after.day');
  const transactionAfter = validateReceiptTransaction(after.transaction, 'receipt.after.transaction');
  if (dayId < String(headBefore.goLiveDate) || dayId !== taipeiCalendarDate(committedAt) || dayBefore.status === 'closed'
    || dayId < String((studentBefore.openingBalance as Record<string, unknown>).asOfDate)) {
    throw new InvalidCloudCommandInput('退款 receipt 日期或營業日狀態不一致');
  }
  if (studentBefore.studentId !== studentId || studentAfter.studentId !== studentId
    || studentBefore.revision !== normalized.expectedRevisions.student
    || studentAfter.revision !== Number(studentBefore.revision) + 1
    || payload.amount > Number(studentBefore.currentBalance)
    || studentAfter.currentBalance !== Number(studentBefore.currentBalance) - payload.amount
    || studentAfter.lastCommandId !== commandId || !timestampMatches(studentAfter.updatedAt, committedAt)
    || !equalExcept(studentBefore, studentAfter, ['currentBalance', 'revision', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('退款 receipt student snapshots 不一致');
  }
  const totalsBefore = dayBefore.totals as Record<string, unknown>;
  const totalsAfter = dayAfter.totals as Record<string, unknown>;
  const expectedTotals: Record<string, number> = {
    activeTransactionCount: Number(totalsBefore.activeTransactionCount) + 1,
    bentoCount: Number(totalsBefore.bentoCount),
    otherMealCount: Number(totalsBefore.otherMealCount),
    mealTotal: Number(totalsBefore.mealTotal),
    retainedReceipts: Number(totalsBefore.retainedReceipts),
    cashierIncome: Number(totalsBefore.cashierIncome),
    cashierExpense: Number(totalsBefore.cashierExpense),
    accountRefunds: Number(totalsBefore.accountRefunds) + payload.amount,
  };
  if (dayBefore.revision !== normalized.expectedRevisions.day || dayAfter.revision !== Number(dayBefore.revision) + 1
    || dayAfter.lastCommandId !== commandId || !timestampMatches(dayAfter.updatedAt, committedAt)
    || !equalExcept(dayBefore, dayAfter, ['revision', 'totals', 'lastCommandId', 'updatedAt'])
    || Object.entries(expectedTotals).some(([key, value]) => totalsAfter[key] !== value)) {
    throw new InvalidCloudCommandInput('退款 receipt day snapshots 不一致');
  }
  const actor = receipt.actor as Record<string, unknown>;
  const expectedTransaction: Record<string, unknown> = {
    transactionId,
    studentId,
    businessDate: dayId,
    type: 'refund',
    mealKind: null,
    mealPrice: 0,
    paidAmount: 0,
    amount: payload.amount,
    studentNameSnapshot: studentBefore.displayName,
    menuNameSnapshot: '',
    menuPriceSnapshot: 0,
    vendorIdSnapshot: '',
    vendorNameSnapshot: '',
    otherItemName: null,
    status: 'active',
    revision: 1,
    createdSeq: receipt.seq,
    operatorUid: actor.uid,
    operatorEmail: actor.email,
    sourceDevice: 'pc',
    note: payload.reason,
    lastCommandId: commandId,
  };
  if (Object.entries(expectedTransaction).some(([key, value]) => transactionAfter[key] !== value)
    || !timestampMatches(transactionAfter.createdAt, committedAt)
    || !timestampMatches(transactionAfter.updatedAt, committedAt)
    || canonicalJson(receipt.cashEffect) !== canonicalJson(refundCashEffect(payload.amount))) {
    throw new InvalidCloudCommandInput('退款 receipt transaction 或 cashEffect 不一致');
  }
}

type MutationInput = Extract<CanonicalEnabledInput, { kind: TransactionMutationKind }>;

function mutationPayload(normalized: MutationInput): TransactionMutationPayload {
  return { kind: normalized.kind, payload: normalized.payload } as TransactionMutationPayload;
}

/** P10a receipt: the transaction, day totals, student balance and cashEffect all follow the shared mutation math. */
function validateMutationReceipt(
  receipt: Record<string, unknown>,
  normalized: MutationInput,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  headBefore: Record<string, unknown>,
  committedAt: Timestamp,
): void {
  const commandId = normalized.commandId;
  const { dayId, studentId, transactionId } = normalized.targets;
  const cashier = studentId === CASHIER_STUDENT_ID;
  if (receipt.businessDate !== dayId || receipt.studentId !== studentId
    || receipt.reason !== (normalized.payload as { reason: string }).reason) {
    throw new InvalidCloudCommandInput('更正 receipt 共用欄位不一致');
  }
  const txBefore = validateReceiptTransaction(before.transaction, 'receipt.before.transaction');
  const txAfter = validateReceiptTransaction(after.transaction, 'receipt.after.transaction');
  const dayBefore = validateReceiptDay(before.day, dayId, 'receipt.before.day');
  const dayAfter = validateReceiptDay(after.day, dayId, 'receipt.after.day');
  const actor = receipt.actor as Record<string, unknown>;
  const today = taipeiCalendarDate(committedAt);
  if (txBefore.transactionId !== transactionId || txBefore.studentId !== studentId || txBefore.businessDate !== dayId
    || txBefore.status !== 'active' || txBefore.revision !== normalized.expectedRevisions.transaction
    || cashier !== (txBefore.type === 'expense')
    || dayId < String(headBefore.goLiveDate) || dayBefore.status === 'closed'
    || ((normalized.kind === 'CancelRefund' || normalized.kind === 'Undo') && dayId !== today)) {
    throw new InvalidCloudCommandInput('更正 receipt 原交易、日期或營業日狀態不一致');
  }
  if (normalized.kind === 'Undo' && (txBefore.revision !== 1 || txBefore.operatorUid !== actor.uid
    || txBefore.lastCommandId !== normalized.payload.targetCommandId)) {
    throw new InvalidCloudCommandInput('撤回 receipt 只能指向本人剛建立且未更動的交易');
  }
  let applied: Record<string, unknown>;
  try {
    applied = applyTransactionMutation(txBefore as unknown as MutableTransaction, mutationPayload(normalized)) as unknown as Record<string, unknown>;
  } catch (error) {
    if (error instanceof TransactionMutationRejected) throw new InvalidCloudCommandInput(`更正 receipt 不合法：${error.message}`);
    throw error;
  }
  const expectedTransaction: Record<string, unknown> = { ...applied, revision: Number(txBefore.revision) + 1, lastCommandId: commandId };
  if (Object.keys(txBefore).some(key => key !== 'updatedAt' && canonicalJson(expectedTransaction[key]) !== canonicalJson(txAfter[key]))
    || !timestampMatches(txAfter.updatedAt, committedAt)) {
    throw new InvalidCloudCommandInput('更正 receipt transaction snapshots 不一致');
  }
  const contributionBefore = totalsContribution(txBefore as unknown as MutableTransaction);
  const contributionAfter = totalsContribution(txAfter as unknown as MutableTransaction);
  const totalsBefore = dayBefore.totals as Record<string, number>;
  const totalsAfter = dayAfter.totals as Record<string, unknown>;
  if (dayBefore.revision !== normalized.expectedRevisions.day || dayAfter.revision !== Number(dayBefore.revision) + 1
    || dayAfter.lastCommandId !== commandId || !timestampMatches(dayAfter.updatedAt, committedAt)
    || !equalExcept(dayBefore, dayAfter, ['revision', 'totals', 'lastCommandId', 'updatedAt'])
    || (Object.keys(contributionBefore) as Array<keyof typeof contributionBefore>).some(key =>
      totalsAfter[key] !== totalsBefore[key] - contributionBefore[key] + contributionAfter[key])) {
    throw new InvalidCloudCommandInput('更正 receipt day snapshots 不一致');
  }
  if (!cashier) {
    const studentBefore = validateReceiptStudent(before.student, 'receipt.before.student');
    const studentAfter = validateReceiptStudent(after.student, 'receipt.after.student');
    const expectedBalance = Number(studentBefore.currentBalance)
      - studentContribution(txBefore as unknown as MutableTransaction)
      + studentContribution(txAfter as unknown as MutableTransaction);
    if (studentBefore.studentId !== studentId || studentAfter.studentId !== studentId
      || studentBefore.revision !== normalized.expectedRevisions.student
      || studentAfter.revision !== Number(studentBefore.revision) + 1
      || studentAfter.currentBalance !== expectedBalance
      || (normalized.kind === 'CorrectTransaction' && txBefore.type === 'refund'
        && Number(txAfter.amount) > Number(txBefore.amount) && expectedBalance < 0)
      || studentAfter.lastCommandId !== commandId || !timestampMatches(studentAfter.updatedAt, committedAt)
      || !equalExcept(studentBefore, studentAfter, ['currentBalance', 'revision', 'lastCommandId', 'updatedAt'])) {
      throw new InvalidCloudCommandInput('更正 receipt student snapshots 不一致');
    }
  }
  const expectedCash = mutationCashEffect(
    normalized.kind,
    txBefore as unknown as MutableTransaction,
    txAfter as unknown as MutableTransaction,
  );
  if (canonicalJson(receipt.cashEffect) !== canonicalJson(expectedCash)) {
    throw new InvalidCloudCommandInput('更正 receipt cashEffect 不一致');
  }
}

/** P10b receipt: only the opening amount and note change, the balance moves by the same difference, no cash. */
function validateCorrectOpeningReceipt(
  receipt: Record<string, unknown>,
  normalized: Extract<CanonicalEnabledInput, { kind: 'CorrectOpening' }>,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  committedAt: Timestamp,
): void {
  const commandId = normalized.commandId;
  const { studentId, dayId } = normalized.targets;
  const payload = normalized.payload;
  const cash = receipt.cashEffect as Record<string, unknown>;
  if (receipt.businessDate !== dayId || receipt.studentId !== studentId || receipt.reason !== payload.reason
    || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0 || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
    throw new InvalidCloudCommandInput('期初更正 receipt 共用欄位或 cashEffect 不一致');
  }
  const studentBefore = validateReceiptStudent(before.student, 'receipt.before.student');
  const studentAfter = validateReceiptStudent(after.student, 'receipt.after.student');
  const openingBefore = studentBefore.openingBalance as Record<string, unknown>;
  const openingAfter = studentAfter.openingBalance as Record<string, unknown>;
  if (studentBefore.studentId !== studentId || studentAfter.studentId !== studentId
    || studentBefore.revision !== normalized.expectedRevisions.student
    || studentAfter.revision !== Number(studentBefore.revision) + 1
    || openingBefore.asOfDate !== dayId
    || canonicalJson(openingAfter) !== canonicalJson({
      amount: payload.amount, asOfDate: openingBefore.asOfDate, note: payload.note, createdAt: openingBefore.createdAt,
    })
    || canonicalJson(openingAfter) === canonicalJson(openingBefore)
    || studentAfter.currentBalance !== Number(studentBefore.currentBalance) - Number(openingBefore.amount) + payload.amount
    || studentAfter.lastCommandId !== commandId || !timestampMatches(studentAfter.updatedAt, committedAt)
    || !equalExcept(studentBefore, studentAfter, ['openingBalance', 'currentBalance', 'revision', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('期初更正 receipt student snapshots 不一致');
  }
  const dayBefore = validateReceiptDay(before.day, dayId, 'receipt.before.day');
  const dayAfter = validateReceiptDay(after.day, dayId, 'receipt.after.day');
  if (dayBefore.revision !== normalized.expectedRevisions.day || dayAfter.revision !== Number(dayBefore.revision) + 1
    || dayBefore.status === 'closed' || dayAfter.lastCommandId !== commandId || !timestampMatches(dayAfter.updatedAt, committedAt)
    || !equalExcept(dayBefore, dayAfter, ['revision', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('期初更正 receipt day snapshots 不一致');
  }
}

/** Spec §7.1 expected cash of a stored day, for the settlement writer, its receipt and the day-close page. */
export function settlementExpectedCash(day: Record<string, unknown>): number {
  // A number goes in, so a number comes out; `null` only answers an unconfirmed (`null`) opening cash.
  return expectedCashFromTotals(Number(day.openingCash), day.totals as DayTotalsContribution).expectedCash as number;
}

export const SETTLEMENT_KEYS = [
  'dayId', 'revision', 'status', 'totals', 'openingCash', 'expectedCash', 'countedCash', 'difference', 'note',
  'actorUid', 'actorEmail', 'sourceSeq', 'committedAt', 'previousRevision', 'lastCommandId',
] as const;

function validateReceiptSettlement(value: unknown, dayId: string, label: string): Record<string, unknown> {
  const settlement = receiptRecord(value, label, [...SETTLEMENT_KEYS]);
  if (settlement.dayId !== dayId || (settlement.status !== 'closed' && settlement.status !== 'reopened')
    || typeof settlement.note !== 'string' || settlement.note.length > 500
    || typeof settlement.actorUid !== 'string' || !settlement.actorUid
    || typeof settlement.actorEmail !== 'string' || !settlement.actorEmail
    || typeof settlement.lastCommandId !== 'string') {
    throw new InvalidCloudCommandInput(`${label} schema 不支援`);
  }
  receiptInteger(settlement.revision, `${label}.revision`, 1);
  receiptInteger(settlement.previousRevision, `${label}.previousRevision`);
  receiptInteger(settlement.sourceSeq, `${label}.sourceSeq`, 1);
  receiptInteger(settlement.openingCash, `${label}.openingCash`, 0, 20_000);
  receiptInteger(settlement.expectedCash, `${label}.expectedCash`, -1_000_000_000, 1_000_000_000);
  if (settlement.status === 'closed') {
    receiptInteger(settlement.countedCash, `${label}.countedCash`, 0, 1_000_000_000);
    receiptInteger(settlement.difference, `${label}.difference`, -2_000_000_000, 2_000_000_000);
  } else if (settlement.countedCash !== null || settlement.difference !== null) {
    throw new InvalidCloudCommandInput(`${label} 重開版不應有實點金額`);
  }
  const totals = receiptRecord(settlement.totals, `${label}.totals`, [
    'activeTransactionCount', 'bentoCount', 'otherMealCount', 'mealTotal', 'retainedReceipts', 'cashierIncome', 'cashierExpense',
    'accountRefunds',
  ]);
  for (const [key, amount] of Object.entries(totals)) receiptInteger(amount, `${label}.totals.${key}`, 0, 1_000_000_000);
  receiptTimestamp(settlement.committedAt, `${label}.committedAt`);
  return settlement;
}

/** Strict decoder for one stored settlement version (`days/{dayId}/settlements/{revision}`). */
export function decodeSettlementDoc(value: unknown, dayId: string, revision: number): Record<string, unknown> {
  const settlement = validateReceiptSettlement(value, dayId, `settlement ${dayId}#${revision}`);
  if (settlement.revision !== revision || settlement.previousRevision !== revision - 1) {
    throw new InvalidCloudCommandInput(`settlement ${dayId}#${revision} 版號與路徑不一致`);
  }
  return settlement;
}

/** P11 receipt: the day changes only status／settlement pointer／revision and one immutable version is added. */
function validateDaySettlementReceipt(
  receipt: Record<string, unknown>,
  normalized: Extract<CanonicalEnabledInput, { kind: 'CloseDay' | 'ReopenDay' }>,
  committedAt: Timestamp,
): void {
  const commandId = normalized.commandId;
  const { dayId, settlementRevision } = normalized.targets;
  const close = normalized.kind === 'CloseDay';
  const before = receiptRecord(receipt.before, 'receipt.before', ['head', 'day', 'previousSettlement']);
  const after = receiptRecord(receipt.after, 'receipt.after', ['head', 'day', 'settlement']);
  const headBefore = validateReceiptHead(before.head, 'receipt.before.head');
  const headAfter = validateReceiptHead(after.head, 'receipt.after.head');
  if (Number(headBefore.seq) + 1 !== receipt.seq || headAfter.seq !== receipt.seq
    || headBefore.maintenance !== false || headAfter.maintenance !== false
    || headAfter.lastCommandId !== commandId || !timestampMatches(headAfter.updatedAt, committedAt)
    || !equalExcept(headBefore, headAfter, ['seq', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('receipt dataHead snapshots 不一致');
  }
  const cash = receipt.cashEffect as Record<string, unknown>;
  const expectedReason = close ? null : (normalized.payload as CommandPayloadByKind['ReopenDay']).reason;
  if (receipt.businessDate !== dayId || receipt.studentId !== null || receipt.reason !== expectedReason
    || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0 || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
    throw new InvalidCloudCommandInput('日結 receipt 共用欄位或 cashEffect 不一致');
  }
  const dayBefore = validateReceiptDay(before.day, dayId, 'receipt.before.day');
  const dayAfter = validateReceiptDay(after.day, dayId, 'receipt.after.day');
  if (dayBefore.revision !== normalized.expectedRevisions.day || dayAfter.revision !== Number(dayBefore.revision) + 1
    || dayBefore.lastSettlementRevision !== normalized.expectedRevisions.settlement
    || dayAfter.lastSettlementRevision !== settlementRevision
    || (close ? dayBefore.status === 'closed' || dayBefore.openingCash === null : dayBefore.status !== 'closed')
    || dayAfter.status !== (close ? 'closed' : 'reopened')
    || dayAfter.lastCommandId !== commandId || !timestampMatches(dayAfter.updatedAt, committedAt)
    || !equalExcept(dayBefore, dayAfter, ['status', 'lastSettlementRevision', 'revision', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('日結 receipt day snapshots 不一致');
  }
  if (settlementRevision === 1 ? before.previousSettlement !== null
    : validateReceiptSettlement(before.previousSettlement, dayId, 'receipt.before.previousSettlement').revision !== settlementRevision - 1) {
    throw new InvalidCloudCommandInput('日結 receipt 前一版不一致');
  }
  const settlement = validateReceiptSettlement(after.settlement, dayId, 'receipt.after.settlement');
  const expectedCash = settlementExpectedCash(dayBefore);
  const payload = normalized.payload as Partial<CommandPayloadByKind['CloseDay'] & CommandPayloadByKind['ReopenDay']>;
  const actor = receipt.actor as Record<string, unknown>;
  if (close && payload.expectedCash !== expectedCash) {
    throw new InvalidCloudCommandInput('關帳 receipt 應有現金與營業日統計不一致');
  }
  const expectedSettlement = {
    dayId, revision: settlementRevision, status: close ? 'closed' : 'reopened', totals: dayBefore.totals,
    openingCash: dayBefore.openingCash, expectedCash,
    countedCash: close ? payload.countedCash : null,
    difference: close ? Number(payload.countedCash) - expectedCash : null,
    note: close ? payload.note : payload.reason,
    actorUid: actor.uid, actorEmail: actor.email, sourceSeq: receipt.seq,
    previousRevision: settlementRevision - 1, lastCommandId: commandId,
  };
  if (!timestampMatches(settlement.committedAt, committedAt)
    || Object.entries(expectedSettlement).some(([key, value]) => canonicalJson(settlement[key]) !== canonicalJson(value))) {
    throw new InvalidCloudCommandInput('日結 receipt settlement snapshot 不一致');
  }
}

/** 補開帳 receipt：過去、未開帳的營業日只補上第一次開帳現金與開帳人／時間。 */
/**
 * CreateOrder／CreatePayment／CreateCashMovement 的營業日：committedAt 的台北今天，或過去日（契約 §12：回填）。
 * 過去日是否有回填標記不在 receipt 內，由 Rules 與 P14 replay 證明；關帳狀態由呼叫端的 `status === 'closed'` 拒絕。
 * 有標記的日子關帳後重開可以繼續補登（#601，CheerC 2026-11-03）。
 */
function transactionDayAllowed(dayId: string, committedAt: Timestamp): boolean {
  const today = taipeiCalendarDate(committedAt);
  return dayId <= today;
}

function validateBackfillOpeningReceipt(
  receipt: Record<string, unknown>,
  normalized: Extract<CanonicalEnabledInput, { kind: 'BackfillOpeningCash' }>,
  committedAt: Timestamp,
): void {
  const commandId = normalized.commandId;
  const { dayId } = normalized.targets;
  const before = receiptRecord(receipt.before, 'receipt.before', ['head', 'day']);
  const after = receiptRecord(receipt.after, 'receipt.after', ['head', 'day']);
  const headBefore = validateReceiptHead(before.head, 'receipt.before.head');
  const headAfter = validateReceiptHead(after.head, 'receipt.after.head');
  if (Number(headBefore.seq) + 1 !== receipt.seq || headAfter.seq !== receipt.seq
    || headBefore.maintenance !== false || headAfter.maintenance !== false
    || headAfter.lastCommandId !== commandId || !timestampMatches(headAfter.updatedAt, committedAt)
    || !equalExcept(headBefore, headAfter, ['seq', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('receipt dataHead snapshots 不一致');
  }
  const cash = receipt.cashEffect as Record<string, unknown>;
  const payload = normalized.payload;
  if (receipt.businessDate !== dayId || receipt.studentId !== null || receipt.reason !== payload.reason
    || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0 || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
    throw new InvalidCloudCommandInput('補開帳 receipt 共用欄位或 cashEffect 不一致');
  }
  const dayBefore = validateReceiptDay(before.day, dayId, 'receipt.before.day');
  const dayAfter = validateReceiptDay(after.day, dayId, 'receipt.after.day');
  const actorUid = (receipt.actor as Record<string, unknown>).uid;
  if (dayId >= taipeiCalendarDate(committedAt) || dayId < String(headBefore.goLiveDate)
    || dayBefore.revision !== normalized.expectedRevisions.day || dayAfter.revision !== Number(dayBefore.revision) + 1
    || (dayBefore.status !== 'open' && dayBefore.status !== 'reopened') || dayAfter.status !== dayBefore.status
    || dayBefore.openingCash !== null || dayBefore.openedBy !== null || dayBefore.openedAt !== null
    || dayAfter.openingCash !== payload.openingCash || dayAfter.openedBy !== actorUid
    || !timestampMatches(dayAfter.openedAt, committedAt)
    || dayAfter.lastCommandId !== commandId || !timestampMatches(dayAfter.updatedAt, committedAt)
    || !equalExcept(dayBefore, dayAfter, ['openingCash', 'openedBy', 'openedAt', 'revision', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('補開帳 receipt day snapshots 不一致');
  }
}

/** `backfillDays/{dayId}`（契約 §12）：回填標記，建立後不可改也不可刪。 */
export function decodeBackfillDoc(value: unknown, dayId: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new InvalidCloudCommandInput('補登標記不是物件');
  exactKeys(value, ['dayId', 'reason', 'startedBy', 'startedAt', 'commandId']);
  if (value.dayId !== dayId) throw new InvalidCloudCommandInput('補登標記日期與路徑不一致');
  if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
    throw new InvalidCloudCommandInput('補登標記原因不合法');
  }
  stringValue(value.startedBy, '補登標記 startedBy');
  if (!(value.startedAt instanceof Timestamp)) throw new InvalidCloudCommandInput('補登標記 startedAt 必須是 Firestore Timestamp');
  stringValue(value.commandId, '補登標記 commandId', 36);
  return value;
}

/** 開始回填 receipt：營業日文件不變，只多一份回填標記。 */
function validateStartBackfillReceipt(
  receipt: Record<string, unknown>,
  normalized: Extract<CanonicalEnabledInput, { kind: 'StartBackfill' }>,
  committedAt: Timestamp,
): void {
  const commandId = normalized.commandId;
  const { dayId } = normalized.targets;
  const before = receiptRecord(receipt.before, 'receipt.before', ['head', 'day', 'backfill']);
  const after = receiptRecord(receipt.after, 'receipt.after', ['head', 'day', 'backfill']);
  const headBefore = validateReceiptHead(before.head, 'receipt.before.head');
  const headAfter = validateReceiptHead(after.head, 'receipt.after.head');
  if (Number(headBefore.seq) + 1 !== receipt.seq || headAfter.seq !== receipt.seq
    || headBefore.maintenance !== false || headAfter.maintenance !== false
    || headAfter.lastCommandId !== commandId || !timestampMatches(headAfter.updatedAt, committedAt)
    || !equalExcept(headBefore, headAfter, ['seq', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('receipt dataHead snapshots 不一致');
  }
  const cash = receipt.cashEffect as Record<string, unknown>;
  const payload = normalized.payload;
  if (receipt.businessDate !== dayId || receipt.studentId !== null || receipt.reason !== payload.reason
    || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0 || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
    throw new InvalidCloudCommandInput('開始補登 receipt 共用欄位或 cashEffect 不一致');
  }
  const dayBefore = validateReceiptDay(before.day, dayId, 'receipt.before.day');
  const dayAfter = validateReceiptDay(after.day, dayId, 'receipt.after.day');
  if (dayId >= taipeiCalendarDate(committedAt) || dayId < String(headBefore.goLiveDate)
    || dayBefore.revision !== normalized.expectedRevisions.day
    || (dayBefore.status !== 'open' && dayBefore.status !== 'reopened')
    || dayBefore.lastSettlementRevision !== 0
    || canonicalJson(dayBefore) !== canonicalJson(dayAfter)) {
    throw new InvalidCloudCommandInput('開始補登 receipt day snapshots 不一致');
  }
  if (before.backfill !== null) throw new InvalidCloudCommandInput('開始補登 receipt 不應有舊標記');
  const marker = decodeBackfillDoc(after.backfill, dayId);
  const actorUid = (receipt.actor as Record<string, unknown>).uid;
  if (marker.reason !== payload.reason || marker.startedBy !== actorUid
    || !timestampMatches(marker.startedAt, committedAt) || marker.commandId !== commandId) {
    throw new InvalidCloudCommandInput('開始補登 receipt 標記不一致');
  }
}

/** `postCloseEntries/{entryId}`（契約 §15）：關帳後補記，建立後不可改也不可刪；文件 ID 就是 command ID。 */
export function decodePostCloseEntryDoc(value: unknown, entryId: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new InvalidCloudCommandInput('關帳後補記不是物件');
  exactKeys(value, [
    'entryId', 'dayId', 'settlementRevision', 'direction', 'amount', 'reason', 'createdBy', 'createdAt', 'commandId',
  ]);
  if (value.entryId !== entryId || value.commandId !== entryId) throw new InvalidCloudCommandInput('關帳後補記 ID 與路徑不一致');
  dateValue(value.dayId, '關帳後補記 dayId');
  safeInteger(value.settlementRevision, '關帳後補記 settlementRevision');
  if (value.settlementRevision < 1) throw new InvalidCloudCommandInput('關帳後補記 settlementRevision 必須大於零');
  if (value.direction !== 'income' && value.direction !== 'expense') throw new InvalidCloudCommandInput('關帳後補記方向不合法');
  if (typeof value.amount !== 'number' || !Number.isSafeInteger(value.amount) || value.amount < 1 || value.amount > 20_000) {
    throw new InvalidCloudCommandInput('關帳後補記金額不合法');
  }
  if (typeof value.reason !== 'string' || value.reason.length < 1 || value.reason.length > 500) {
    throw new InvalidCloudCommandInput('關帳後補記原因不合法');
  }
  stringValue(value.createdBy, '關帳後補記 createdBy');
  if (!(value.createdAt instanceof Timestamp)) throw new InvalidCloudCommandInput('關帳後補記 createdAt 必須是 Firestore Timestamp');
  return value;
}

/** 關帳後補記 receipt：營業日文件不變，只多一份補記文件。 */
function validatePostCloseEntryReceipt(
  receipt: Record<string, unknown>,
  normalized: Extract<CanonicalEnabledInput, { kind: 'RecordPostCloseEntry' }>,
  committedAt: Timestamp,
): void {
  const commandId = normalized.commandId;
  const { dayId } = normalized.targets;
  const before = receiptRecord(receipt.before, 'receipt.before', ['head', 'day', 'postCloseEntry']);
  const after = receiptRecord(receipt.after, 'receipt.after', ['head', 'day', 'postCloseEntry']);
  const headBefore = validateReceiptHead(before.head, 'receipt.before.head');
  const headAfter = validateReceiptHead(after.head, 'receipt.after.head');
  if (Number(headBefore.seq) + 1 !== receipt.seq || headAfter.seq !== receipt.seq
    || headBefore.maintenance !== false || headAfter.maintenance !== false
    || headAfter.lastCommandId !== commandId || !timestampMatches(headAfter.updatedAt, committedAt)
    || !equalExcept(headBefore, headAfter, ['seq', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('receipt dataHead snapshots 不一致');
  }
  const cash = receipt.cashEffect as Record<string, unknown>;
  const payload = normalized.payload;
  if (receipt.businessDate !== dayId || receipt.studentId !== null || receipt.reason !== payload.reason
    || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0 || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
    throw new InvalidCloudCommandInput('關帳後補記 receipt 共用欄位或 cashEffect 不一致');
  }
  const dayBefore = validateReceiptDay(before.day, dayId, 'receipt.before.day');
  const dayAfter = validateReceiptDay(after.day, dayId, 'receipt.after.day');
  if (dayId < String(headBefore.goLiveDate)
    || dayBefore.revision !== normalized.expectedRevisions.day
    || dayBefore.lastSettlementRevision !== normalized.expectedRevisions.settlement
    || dayBefore.status !== 'closed'
    || canonicalJson(dayBefore) !== canonicalJson(dayAfter)) {
    throw new InvalidCloudCommandInput('關帳後補記 receipt day snapshots 不一致');
  }
  if (before.postCloseEntry !== null) throw new InvalidCloudCommandInput('關帳後補記 receipt 不應有舊補記');
  const entry = decodePostCloseEntryDoc(after.postCloseEntry, commandId);
  const actorUid = (receipt.actor as Record<string, unknown>).uid;
  if (entry.dayId !== dayId || entry.settlementRevision !== dayBefore.lastSettlementRevision
    || entry.direction !== payload.direction || entry.amount !== payload.amount || entry.reason !== payload.reason
    || entry.createdBy !== actorUid || !timestampMatches(entry.createdAt, committedAt)) {
    throw new InvalidCloudCommandInput('關帳後補記 receipt 補記文件不一致');
  }
}

/**
 * P1: a deleted account is a terminal tombstone. No command may start from one, and only
 * DeleteStudent may produce one (mirrors `studentWriteCommand`'s `before.status != 'deleted'`).
 */
function assertNoDeletedStudentSnapshot(receipt: Record<string, unknown>, kind: EnabledCommandKind): void {
  const studentStatus = (side: unknown): unknown => {
    if (!isPlainRecord(side) || !isPlainRecord(side.student)) return undefined;
    return side.student.status;
  };
  if (studentStatus(receipt.before) === 'deleted') {
    throw new InvalidCloudCommandInput('已刪除的帳號不能再有任何異動');
  }
  if (studentStatus(receipt.after) === 'deleted' && kind !== 'DeleteStudent') {
    throw new InvalidCloudCommandInput('只有刪除帳號命令可以把帳號改為已刪除');
  }
}

function validateReceiptSnapshots(
  receipt: Record<string, unknown>,
  normalized: CanonicalEnabledInput,
): void {
  const committedAt = receipt.committedAt as Timestamp;
  const commandId = normalized.commandId;
  assertNoDeletedStudentSnapshot(receipt, normalized.kind);
  if (normalized.kind === 'CloseDay' || normalized.kind === 'ReopenDay') {
    validateDaySettlementReceipt(receipt, normalized, committedAt);
    return;
  }
  if (normalized.kind === 'BackfillOpeningCash') {
    validateBackfillOpeningReceipt(receipt, normalized, committedAt);
    return;
  }
  if (normalized.kind === 'StartBackfill') {
    validateStartBackfillReceipt(receipt, normalized, committedAt);
    return;
  }
  if (normalized.kind === 'RecordPostCloseEntry') {
    validatePostCloseEntryReceipt(receipt, normalized, committedAt);
    return;
  }
  const backupKind = normalized.kind === 'RecordBackup';
  const reportActionKind = normalized.kind === 'RecordExport' || normalized.kind === 'RecordPrint';
  const studentKind = normalized.kind === 'CreateStudent' || normalized.kind === 'ChangeStudentCode' || normalized.kind === 'EditStudent' || normalized.kind === 'SetStudentStatus'
    || normalized.kind === 'DeleteStudent';
  const vendorKind = normalized.kind === 'SaveVendor' || normalized.kind === 'RemoveVendor';
  const dayCommandKind = normalized.kind === 'SetDayMenu' || normalized.kind === 'SetOpeningCash';
  const snapshotKeys = backupKind || reportActionKind ? ['head'] : normalized.kind === 'EnsureDay' || dayCommandKind
    ? ['head', 'day']
    : vendorKind ? ['head', 'vendor'] : studentKind ? ['head', 'student']
      : normalized.kind === 'CreateCashMovement' ? ['head', 'day', 'transaction']
        : normalized.kind === 'CorrectOpening' ? ['head', 'student', 'day']
        : isTransactionMutationKind(normalized.kind) && normalized.targets.studentId === CASHIER_STUDENT_ID
          ? ['head', 'day', 'transaction']
          : ['head', 'student', 'day', 'transaction'];
  const before = receiptRecord(receipt.before, 'receipt.before', snapshotKeys);
  const after = receiptRecord(receipt.after, 'receipt.after', snapshotKeys);
  const headBefore = validateReceiptHead(before.head, 'receipt.before.head');
  const headAfter = validateReceiptHead(after.head, 'receipt.after.head');
  if (Number(headBefore.seq) + 1 !== receipt.seq || headAfter.seq !== receipt.seq
    || headBefore.maintenance !== false || headAfter.maintenance !== false
    || headAfter.lastCommandId !== commandId || !timestampMatches(headAfter.updatedAt, committedAt)
    || !equalExcept(headBefore, headAfter, ['seq', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('receipt dataHead snapshots 不一致');
  }

  const cash = receipt.cashEffect as Record<string, unknown>;
  if (backupKind) {
    if (receipt.businessDate !== null || receipt.studentId !== null || before.head === null
      || after.head === null || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0
      || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
      throw new InvalidCloudCommandInput('RecordBackup receipt snapshot 不一致');
    }
    return;
  }
  if (reportActionKind) {
    const payload = normalized.payload as CommandPayloadByKind['RecordExport' | 'RecordPrint'];
    const expectedBusinessDate = normalized.kind === 'RecordPrint'
      ? (normalized.payload as CommandPayloadByKind['RecordPrint']).businessDate : null;
    if (before.head === null || after.head === null || receipt.businessDate !== expectedBusinessDate
      || receipt.studentId !== payload.scope.studentId || receipt.reason !== null
      || payload.sourceSeq > Number(headBefore.seq)
      || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0
      || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
      throw new InvalidCloudCommandInput(`${normalized.kind} receipt 共用欄位或 head snapshots 不一致`);
    }
    return;
  }
  if (normalized.kind === 'CorrectOpening') {
    validateCorrectOpeningReceipt(receipt, normalized, before, after, committedAt);
    return;
  }
  if (normalized.kind === 'EnsureDay') {
    if (before.day !== null || receipt.businessDate !== normalized.payload.businessDate || receipt.studentId !== null
      || normalized.targets.dayId < String(headBefore.goLiveDate)) {
      throw new InvalidCloudCommandInput('EnsureDay receipt before/common 欄位不一致');
    }
    const dayAfter = validateReceiptDay(after.day, normalized.targets.dayId, 'receipt.after.day');
    const totals = dayAfter.totals as Record<string, unknown>;
    if (dayAfter.status !== 'open' || dayAfter.revision !== 1 || dayAfter.menu !== null || dayAfter.openingCash !== null
      || dayAfter.openedBy !== null || dayAfter.openedAt !== null || dayAfter.lastSettlementRevision !== 0
      || dayAfter.lastCommandId !== commandId || !timestampMatches(dayAfter.updatedAt, committedAt)
      || Object.values(totals).some(value => value !== 0)
      || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0 || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
      throw new InvalidCloudCommandInput('EnsureDay receipt after snapshot 不一致');
    }
    return;
  }

  if (studentKind) {
    const studentId = normalized.targets.studentId;
    const payload = normalized.payload;
    if (receipt.businessDate !== null || receipt.studentId !== studentId
      || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0
      || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
      throw new InvalidCloudCommandInput('學生 receipt 共用欄位或 cashEffect 不一致');
    }

    const studentAfter = validateReceiptStudent(after.student, 'receipt.after.student');
    if (studentAfter.studentId !== studentId || studentAfter.lastCommandId !== commandId
      || studentAfter.revision !== (normalized.kind === 'CreateStudent' ? 1 : normalized.expectedRevisions.student + 1)
      || !timestampMatches(studentAfter.updatedAt, committedAt)) {
      throw new InvalidCloudCommandInput('學生 receipt after snapshot 不一致');
    }

    if (normalized.kind === 'CreateStudent') {
      const studentPayload = payload as CommandPayloadByKind['CreateStudent'];
      if (before.student !== null || receipt.reason !== null
        || studentAfter.status !== 'active' || studentAfter.currentBalance !== studentPayload.openingBalance.amount
        || studentAfter.studentCode !== studentPayload.studentCode
        || studentAfter.displayName !== studentPayload.displayName
        || canonicalJson(studentAfter.aliases) !== canonicalJson(studentPayload.aliases)
        || !timestampMatches(studentAfter.createdAt, committedAt)) {
        throw new InvalidCloudCommandInput('CreateStudent receipt 欄位不一致');
      }
      const opening = studentAfter.openingBalance as Record<string, unknown>;
      if (opening.amount !== studentPayload.openingBalance.amount
        || opening.asOfDate !== studentPayload.openingBalance.asOfDate
        || opening.note !== studentPayload.openingBalance.note
        || !timestampMatches(opening.createdAt, committedAt)) {
        throw new InvalidCloudCommandInput('CreateStudent opening snapshot 不一致');
      }
      const goLiveDate = String(headBefore.goLiveDate);
      const committedTaipeiDate = taipeiCalendarDate(committedAt);
      if (goLiveDate > committedTaipeiDate
        || (opening.asOfDate !== goLiveDate && opening.asOfDate !== committedTaipeiDate)) {
        throw new InvalidCloudCommandInput('CreateStudent opening 日期必須是系統 goLive 日期或提交當下的台北日期');
      }
      return;
    }

    const studentBefore = validateReceiptStudent(before.student, 'receipt.before.student');
    if (studentBefore.studentId !== studentId || studentBefore.revision !== normalized.expectedRevisions.student
      || studentAfter.revision !== studentBefore.revision + 1) {
      throw new InvalidCloudCommandInput('學生 receipt revision 不一致');
    }
    if (normalized.kind === 'ChangeStudentCode') {
      const codePayload = payload as CommandPayloadByKind['ChangeStudentCode'];
      if (studentAfter.studentCode !== codePayload.studentCode
        || studentAfter.studentCode === studentBefore.studentCode
        || !equalExcept(studentBefore, studentAfter, ['studentCode', 'revision', 'lastCommandId', 'updatedAt'])
        || receipt.reason !== codePayload.reason) {
        throw new InvalidCloudCommandInput('ChangeStudentCode receipt 欄位不一致');
      }
      return;
    }
    if (normalized.kind === 'DeleteStudent') {
      const deletePayload = payload as CommandPayloadByKind['DeleteStudent'];
      if ((studentBefore.status !== 'active' && studentBefore.status !== 'inactive')
        || studentBefore.currentBalance !== 0
        || studentAfter.status !== 'deleted'
        || !equalExcept(studentBefore, studentAfter, ['status', 'revision', 'lastCommandId', 'updatedAt'])
        || receipt.reason !== deletePayload.reason) {
        throw new InvalidCloudCommandInput('DeleteStudent receipt 欄位不一致');
      }
      return;
    }
    if (!equalExcept(studentBefore, studentAfter, ['displayName', 'aliases', 'status', 'revision', 'lastCommandId', 'updatedAt'])
      || studentAfter.studentCode !== studentBefore.studentCode) {
      throw new InvalidCloudCommandInput('學生 receipt revision 或欄位差異不一致');
    }
    if (normalized.kind === 'EditStudent') {
      const edit = payload as CommandPayloadByKind['EditStudent'];
      if (receipt.reason !== null
        || (edit.displayName !== undefined && studentAfter.displayName !== edit.displayName)
        || (edit.aliases !== undefined && canonicalJson(studentAfter.aliases) !== canonicalJson(edit.aliases))
        || (edit.displayName === undefined && studentAfter.displayName !== studentBefore.displayName)
        || (edit.aliases === undefined && canonicalJson(studentAfter.aliases) !== canonicalJson(studentBefore.aliases))
        || (studentAfter.displayName === studentBefore.displayName
          && canonicalJson(studentAfter.aliases) === canonicalJson(studentBefore.aliases))
        || studentAfter.status !== studentBefore.status) {
        throw new InvalidCloudCommandInput('EditStudent receipt 欄位不一致');
      }
    } else {
      const status = payload as CommandPayloadByKind['SetStudentStatus'];
      if (studentAfter.status !== status.status || studentAfter.displayName !== studentBefore.displayName
        || canonicalJson(studentAfter.aliases) !== canonicalJson(studentBefore.aliases)
        || studentAfter.status === studentBefore.status
        || receipt.reason !== (status.reason || null)) {
        throw new InvalidCloudCommandInput('SetStudentStatus receipt 欄位不一致');
      }
    }
    return;
  }

  if (vendorKind) {
    const vendorId = normalized.targets.vendorId;
    const payload = normalized.payload as CommandPayloadByKind['SaveVendor' | 'RemoveVendor'];
    // P1: a new RemoveVendor has no reason (null); a legacy stored one mirrors its payload reason.
    const expectedReason = normalized.kind === 'RemoveVendor'
      ? ((payload as CommandPayloadByKind['RemoveVendor']).reason ?? null) : null;
    if (receipt.businessDate !== null || receipt.studentId !== null || receipt.reason !== expectedReason
      || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0
      || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
      throw new InvalidCloudCommandInput('供應商 receipt 共用欄位或 cashEffect 不一致');
    }
    const vendorAfter = validateReceiptVendor(after.vendor, vendorId, 'receipt.after.vendor');
    if (vendorAfter.lastCommandId !== commandId || !timestampMatches(vendorAfter.updatedAt, committedAt)) {
      throw new InvalidCloudCommandInput('供應商 receipt after metadata 不一致');
    }
    if (normalized.kind === 'SaveVendor') {
      const save = payload as CommandPayloadByKind['SaveVendor'];
      if (save.vendorId !== vendorId || vendorAfter.name !== save.name || vendorAfter.phone !== save.phone
        || vendorAfter.note !== save.note || vendorAfter.status !== save.status || vendorAfter.deleted !== false) {
        throw new InvalidCloudCommandInput('SaveVendor receipt after 欄位不一致');
      }
      // P2: a new command writes its list to the vendor; a legacy command (no list) wrote a vendor without one, over a
      // vendor without one (older Rules allowed exactly 10 fields).
      if (save.menuItems !== undefined
        ? !Object.hasOwn(vendorAfter, 'menuItems') || canonicalJson(vendorAfter.menuItems) !== canonicalJson(save.menuItems)
        : Object.hasOwn(vendorAfter, 'menuItems')
          || (isPlainRecord(before.vendor) && Object.hasOwn(before.vendor, 'menuItems'))) {
        throw new InvalidCloudCommandInput('SaveVendor receipt 便當清單不一致');
      }
      if (normalized.expectedRevisions.vendor === 0) {
        if (before.vendor !== null || vendorAfter.revision !== 1 || !timestampMatches(vendorAfter.createdAt, committedAt)) {
          throw new InvalidCloudCommandInput('SaveVendor create receipt 不一致');
        }
      } else {
        const vendorBefore = validateReceiptVendor(before.vendor, vendorId, 'receipt.before.vendor');
        if (vendorBefore.revision !== normalized.expectedRevisions.vendor || vendorBefore.deleted
          || vendorAfter.revision !== vendorBefore.revision + 1
          || !timestampMatches(vendorAfter.createdAt, vendorBefore.createdAt as Timestamp)
          || !equalExcept(vendorBefore, vendorAfter, ['name', 'phone', 'note', 'status', 'menuItems', 'revision', 'lastCommandId', 'updatedAt'])) {
          throw new InvalidCloudCommandInput('SaveVendor update receipt revisions/snapshot 不一致');
        }
      }
    } else {
      const remove = payload as CommandPayloadByKind['RemoveVendor'];
      const vendorBefore = validateReceiptVendor(before.vendor, vendorId, 'receipt.before.vendor');
      // P1: a vendor in use or inactive is deleted directly and keeps its status. A legacy command
      // (payload `{reason}`) could only delete an inactive vendor, so its receipt must still show one.
      const legacy = remove.reason !== undefined;
      if (vendorBefore.revision !== normalized.expectedRevisions.vendor || vendorBefore.deleted
        || (legacy && vendorBefore.status !== 'inactive')
        || vendorAfter.revision !== vendorBefore.revision + 1
        || vendorAfter.deleted !== true || vendorAfter.status !== vendorBefore.status
        || !timestampMatches(vendorAfter.createdAt, vendorBefore.createdAt as Timestamp)
        || !equalExcept(vendorBefore, vendorAfter, ['deleted', 'revision', 'lastCommandId', 'updatedAt'])
        // P2: the bento list is neither added nor dropped (equalExcept only walks the keys of before).
        || Object.keys(vendorBefore).length !== Object.keys(vendorAfter).length) {
        throw new InvalidCloudCommandInput('RemoveVendor receipt snapshot 不一致');
      }
    }
    return;
  }

  if (dayCommandKind) {
    const dayId = normalized.targets.dayId;
    // SetOpeningCash may carry an optional reason (opening differs from the last close, contract §11);
    // the command-level reason mirrors it, and is null otherwise.
    const expectedReason = normalized.kind === 'SetOpeningCash' ? (normalized.payload.reason ?? null) : null;
    if (receipt.businessDate !== dayId || receipt.studentId !== null || receipt.reason !== expectedReason
      || cash.before !== 0 || cash.after !== 0 || cash.delta !== 0
      || cash.reasonKind !== 'none' || cash.refundAmount !== 0) {
      throw new InvalidCloudCommandInput('營業日命令 receipt 共用欄位或 cashEffect 不一致');
    }
    const dayBefore = validateReceiptDay(before.day, dayId, 'receipt.before.day');
    const dayAfter = validateReceiptDay(after.day, dayId, 'receipt.after.day');
    const committedTaipeiDate = taipeiCalendarDate(committedAt);
    if (dayBefore.revision !== normalized.expectedRevisions.day
      || dayAfter.revision !== Number(dayBefore.revision) + 1
      || dayAfter.lastCommandId !== commandId || !timestampMatches(dayAfter.updatedAt, committedAt)
      || dayBefore.status === 'closed' || dayAfter.status !== dayBefore.status) {
      throw new InvalidCloudCommandInput('營業日命令 receipt revision/status 不一致');
    }
    if (normalized.kind === 'SetDayMenu') {
      const payload = normalized.payload as CommandPayloadByKind['SetDayMenu'];
      const beforeMenu = dayBefore.menu as Record<string, unknown> | null;
      const afterMenu = dayAfter.menu as Record<string, unknown> | null;
      if (dayId < String(headBefore.goLiveDate)
        || normalized.expectedRevisions.headSeq !== headBefore.seq
        || payload.selectionDate !== committedTaipeiDate
        || !afterMenu || afterMenu.businessDate !== dayId || afterMenu.itemName !== payload.itemName
        || afterMenu.price !== payload.price || afterMenu.vendorId !== payload.vendorId
        || afterMenu.vendorNameSnapshot !== payload.vendorNameSnapshot
        || afterMenu.inheritedFromDate !== payload.inheritedFromDate
        || afterMenu.revision !== (beforeMenu === null ? 1 : Number(beforeMenu.revision) + 1)
        || !timestampMatches(afterMenu.updatedAt, committedAt)
        || !equalExcept(dayBefore, dayAfter, ['menu', 'revision', 'lastCommandId', 'updatedAt'])) {
        throw new InvalidCloudCommandInput('SetDayMenu receipt snapshot/date 不一致');
      }
    } else {
      const payload = normalized.payload as CommandPayloadByKind['SetOpeningCash'];
      if (dayId !== committedTaipeiDate || dayId < String(headBefore.goLiveDate)
        || dayAfter.openingCash !== payload.openingCash
        || !equalExcept(dayBefore, dayAfter, ['openingCash', 'openedBy', 'openedAt', 'revision', 'lastCommandId', 'updatedAt'])) {
        throw new InvalidCloudCommandInput('SetOpeningCash receipt date/snapshot 不一致');
      }
      const actorUid = (receipt.actor as Record<string, unknown>).uid;
      if (dayBefore.openingCash === null) {
        if (dayAfter.openedBy !== actorUid || !timestampMatches(dayAfter.openedAt, committedAt)) {
          throw new InvalidCloudCommandInput('首次 SetOpeningCash receipt actor/time 不一致');
        }
      } else if (dayAfter.openedBy !== dayBefore.openedBy
        || !(dayAfter.openedAt as Timestamp).isEqual(dayBefore.openedAt as Timestamp)) {
        throw new InvalidCloudCommandInput('SetOpeningCash receipt 不可更改首次開帳資訊');
      }
    }
    return;
  }

  if (normalized.kind === 'CreateCashMovement') {
    validateCashMovementReceipt(receipt, normalized, before, after, headBefore, committedAt);
    return;
  }

  if (normalized.kind === 'CreateRefund') {
    validateRefundReceipt(receipt, normalized, before, after, headBefore, committedAt);
    return;
  }

  if (isTransactionMutationKind(normalized.kind)) {
    validateMutationReceipt(receipt, normalized as MutationInput, before, after, headBefore, committedAt);
    return;
  }

  if (normalized.kind !== 'CreateOrder' && normalized.kind !== 'CreatePayment') {
    throw new InvalidCloudCommandInput('command receipt kind 不支援');
  }

  if (receipt.businessDate !== normalized.targets.dayId || receipt.studentId !== normalized.targets.studentId || before.transaction !== null) {
    throw new InvalidCloudCommandInput('交易 receipt common/before 欄位不一致');
  }
  const studentBefore = validateReceiptStudent(before.student, 'receipt.before.student');
  const studentAfter = validateReceiptStudent(after.student, 'receipt.after.student');
  const dayBefore = validateReceiptDay(before.day, normalized.targets.dayId, 'receipt.before.day');
  const dayAfter = validateReceiptDay(after.day, normalized.targets.dayId, 'receipt.after.day');
  const transactionAfter = validateReceiptTransaction(after.transaction, 'receipt.after.transaction');
  const paidAmount = normalized.payload.paidAmount;
  const order = normalized.kind === 'CreateOrder';
  const orderPayload = order ? normalized.payload as CommandPayloadByKind['CreateOrder'] : null;
  const mealPrice = orderPayload?.mealPrice ?? 0;
  const mealKind = orderPayload?.mealKind ?? null;
  const menu = dayBefore.menu as Record<string, unknown> | null;
  if (orderPayload?.mealKind === 'bento' && menu === null) {
    throw new InvalidCloudCommandInput('CreateOrder receipt 缺少今日餐點菜單 snapshot');
  }
  if (normalized.targets.dayId < String(headBefore.goLiveDate)
    || !transactionDayAllowed(normalized.targets.dayId, committedAt)
    || dayBefore.status === 'closed'
    || (order && studentBefore.status !== 'active')
    || normalized.targets.dayId < String((studentBefore.openingBalance as Record<string, unknown>).asOfDate)
    || (orderPayload?.mealKind === 'bento'
      && (menu?.revision !== orderPayload.menuRevision || menu?.price !== orderPayload.mealPrice))) {
    throw new InvalidCloudCommandInput('交易 receipt 日期、營業日或菜單快照不一致');
  }
  const expectedStudentBalance = Number(studentBefore.currentBalance) + paidAmount - mealPrice;
  if (studentBefore.studentId !== normalized.targets.studentId || studentAfter.studentId !== normalized.targets.studentId
    || studentBefore.revision !== normalized.expectedRevisions.student
    || studentAfter.revision !== Number(studentBefore.revision) + 1
    || studentAfter.currentBalance !== expectedStudentBalance
    || studentAfter.lastCommandId !== commandId || !timestampMatches(studentAfter.updatedAt, committedAt)
    || !equalExcept(studentBefore, studentAfter, ['currentBalance', 'revision', 'lastCommandId', 'updatedAt'])) {
    throw new InvalidCloudCommandInput('receipt student snapshots 不一致');
  }
  const totalsBefore = dayBefore.totals as Record<string, unknown>;
  const totalsAfter = dayAfter.totals as Record<string, unknown>;
  const expectedTotals = {
    activeTransactionCount: Number(totalsBefore.activeTransactionCount) + 1,
    bentoCount: Number(totalsBefore.bentoCount) + (order && mealKind === 'bento' ? 1 : 0),
    otherMealCount: Number(totalsBefore.otherMealCount) + (order && mealKind === 'other' ? 1 : 0),
    mealTotal: Number(totalsBefore.mealTotal) + mealPrice,
    retainedReceipts: Number(totalsBefore.retainedReceipts) + paidAmount,
  };
  if (dayBefore.revision !== normalized.expectedRevisions.day || dayAfter.revision !== Number(dayBefore.revision) + 1
    || dayAfter.lastCommandId !== commandId || !timestampMatches(dayAfter.updatedAt, committedAt)
    || !equalExcept(dayBefore, dayAfter, ['revision', 'totals', 'lastCommandId', 'updatedAt'])
    || Object.entries(expectedTotals).some(([key, value]) => totalsAfter[key] !== value)
    || totalsAfter.cashierIncome !== totalsBefore.cashierIncome || totalsAfter.cashierExpense !== totalsBefore.cashierExpense
    || totalsAfter.accountRefunds !== totalsBefore.accountRefunds) {
    throw new InvalidCloudCommandInput('receipt day snapshots 不一致');
  }
  const payload = normalized.payload;
  const expectedTransaction = {
    transactionId: normalized.targets.transactionId,
    studentId: normalized.targets.studentId,
    businessDate: normalized.targets.dayId,
    type: order ? 'order' : 'payment',
    mealKind,
    mealPrice,
    paidAmount,
    amount: paidAmount - mealPrice,
    studentNameSnapshot: studentBefore.displayName,
    menuNameSnapshot: orderPayload?.mealKind === 'bento' ? menu?.itemName : '',
    menuPriceSnapshot: orderPayload?.mealKind === 'bento' ? menu?.price : 0,
    vendorIdSnapshot: orderPayload?.mealKind === 'bento' ? menu?.vendorId : '',
    vendorNameSnapshot: orderPayload?.mealKind === 'bento' ? menu?.vendorNameSnapshot : '',
    otherItemName: orderPayload?.otherItemName ?? null,
    status: 'active',
    revision: 1,
    createdSeq: receipt.seq,
    operatorUid: (receipt.actor as Record<string, unknown>).uid,
    operatorEmail: (receipt.actor as Record<string, unknown>).email,
    sourceDevice: 'pc',
    note: payload.note,
    lastCommandId: commandId,
  };
  if (Object.entries(expectedTransaction).some(([key, value]) => transactionAfter[key] !== value)
    || !timestampMatches(transactionAfter.createdAt, committedAt)
    || !timestampMatches(transactionAfter.updatedAt, committedAt)
    || cash.before !== 0 || cash.after !== paidAmount || cash.delta !== paidAmount
    || cash.reasonKind !== (paidAmount > 0 ? 'collection' : 'none') || cash.refundAmount !== 0) {
    throw new InvalidCloudCommandInput('transaction receipt snapshot 或 cashEffect 不一致');
  }
}

export function canonicalJson(value: unknown): string {
  return canonicalValue(value);
}

function commandSemanticInput(input: CanonicalEnabledInput) {
  return {
    commandId: input.commandId,
    kind: input.kind,
    targets: input.targets,
    expectedRevisions: input.expectedRevisions,
    payload: input.payload,
  };
}

export async function fingerprintCommandInput(input: CanonicalEnabledInput): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('Web Crypto SHA-256 is unavailable');
  const bytes = new TextEncoder().encode(canonicalJson(commandSemanticInput(input)));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function sameCommandSemantics(left: CanonicalEnabledInput, right: unknown): boolean {
  try {
    const normalized = normalizeStoredCommandInput(right);
    return canonicalJson(commandSemanticInput(left)) === canonicalJson(commandSemanticInput(normalized));
  } catch {
    return false;
  }
}

export function decodeEnabledCommandDoc(raw: unknown): StoredEnabledCommandDoc {
  if (!isPlainRecord(raw)) throw new InvalidCloudCommandInput('command receipt 不是物件');
  exactKeys(raw, [
    'commandId', 'kind', 'seq', 'leaseEpoch', 'actor', 'committedAt', 'businessDate', 'studentId',
    'targets', 'expectedRevisions', 'before', 'after', 'reason', 'cashEffect', 'payload', 'inputFingerprint',
  ]);
  if (typeof raw.kind !== 'string' || !ALL_COMMAND_KINDS.includes(raw.kind as BusinessCommandKind)) {
    throw new InvalidCloudCommandInput('command receipt kind 不支援');
  }
  if (![
    'EnsureDay', 'CreateOrder', 'CreatePayment', 'CreateStudent', 'ChangeStudentCode', 'EditStudent', 'SetStudentStatus',
    'SaveVendor', 'RemoveVendor', 'SetDayMenu', 'SetOpeningCash', 'CreateCashMovement', 'CreateRefund', 'RecordBackup',
    'RecordExport', 'RecordPrint',
    'CorrectOpening', 'CloseDay', 'ReopenDay', 'BackfillOpeningCash', 'StartBackfill', 'RecordPostCloseEntry', ...TRANSACTION_MUTATION_KINDS,
    'DeleteStudent',
  ].includes(raw.kind)) {
    throw new InvalidCloudCommandInput('此 command kind 尚未啟用');
  }
  safeInteger(raw.seq, 'receipt.seq');
  if (raw.seq < 1) throw new InvalidCloudCommandInput('receipt.seq 必須大於零');
  safeInteger(raw.leaseEpoch, 'receipt.leaseEpoch');
  stringValue(raw.commandId, 'receipt.commandId', 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw.commandId)) {
    throw new InvalidCloudCommandInput('receipt.commandId 必須是 UUID');
  }
  if (!(raw.committedAt instanceof Timestamp)) throw new InvalidCloudCommandInput('receipt.committedAt 必須是 Firestore Timestamp');
  if (raw.businessDate !== null) dateValue(raw.businessDate, 'receipt.businessDate');
  if (raw.studentId !== null && typeof raw.studentId !== 'string') throw new InvalidCloudCommandInput('receipt.studentId 不合法');
  if (raw.kind === 'SetStudentStatus' || raw.kind === 'ChangeStudentCode'
    || raw.kind === 'DeleteStudent' || raw.kind === 'CreateCashMovement' || raw.kind === 'CreateRefund' || raw.kind === 'CorrectOpening'
    || raw.kind === 'ReopenDay' || raw.kind === 'BackfillOpeningCash' || raw.kind === 'StartBackfill' || raw.kind === 'RecordPostCloseEntry'
    || isTransactionMutationKind(raw.kind)) {
    if (typeof raw.reason !== 'string' || raw.reason.length < 1 || raw.reason.length > 500) {
      throw new InvalidCloudCommandInput('command receipt.reason 不合法');
    }
  } else if (raw.kind === 'SetOpeningCash' || raw.kind === 'RemoveVendor') {
    // Optional reason (SetOpeningCash: contract §11; RemoveVendor: only a legacy command from before P1 has one).
    // The equality with payload.reason is checked after normalization below.
    if (raw.reason !== null && (typeof raw.reason !== 'string' || raw.reason.length < 1 || raw.reason.length > 500)) {
      throw new InvalidCloudCommandInput('command receipt.reason 不合法');
    }
  } else if (raw.reason !== null) {
    throw new InvalidCloudCommandInput('command receipt.reason 不合法');
  }
  if (typeof raw.inputFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(raw.inputFingerprint)) {
    throw new InvalidCloudCommandInput('receipt.inputFingerprint 不合法');
  }
  if (!isPlainRecord(raw.actor)) throw new InvalidCloudCommandInput('receipt.actor 不合法');
  exactKeys(raw.actor, ['uid', 'email']);
  stringValue(raw.actor.uid, 'receipt.actor.uid');
  if (typeof raw.actor.email !== 'string' || raw.actor.email.length < 3 || raw.actor.email.length > 254) {
    throw new InvalidCloudCommandInput('receipt.actor.email 不合法');
  }
  if (!isPlainRecord(raw.cashEffect)) throw new InvalidCloudCommandInput('receipt.cashEffect 不合法');
  exactKeys(raw.cashEffect, ['before', 'after', 'delta', 'reasonKind', 'refundAmount']);
  for (const key of ['before', 'after', 'delta', 'refundAmount']) {
    if (typeof raw.cashEffect[key] !== 'number' || !Number.isSafeInteger(raw.cashEffect[key])) {
      throw new InvalidCloudCommandInput(`receipt.cashEffect.${key} 不合法`);
    }
  }
  if (!['collection', 'payout', 'refund', 'correction', 'reversal', 'none'].includes(String(raw.cashEffect.reasonKind))) {
    throw new InvalidCloudCommandInput('receipt.cashEffect.reasonKind 不合法');
  }

  // A stored command may predate the current contract (P1: legacy RemoveVendor `{reason}`).
  const normalized = normalizeStoredCommandInput({
    commandId: raw.commandId,
    kind: raw.kind,
    leaseEpoch: raw.leaseEpoch,
    targets: raw.targets,
    expectedRevisions: raw.expectedRevisions,
    payload: raw.payload,
  });
  if ((normalized.kind === 'ChangeStudentCode' || normalized.kind === 'DeleteStudent'
    || normalized.kind === 'CreateCashMovement'
    || normalized.kind === 'CreateRefund' || normalized.kind === 'CorrectOpening' || normalized.kind === 'ReopenDay'
    || normalized.kind === 'BackfillOpeningCash' || normalized.kind === 'StartBackfill' || normalized.kind === 'RecordPostCloseEntry'
    || isTransactionMutationKind(normalized.kind))
    && raw.reason !== (normalized.payload as { reason: string }).reason) {
    throw new InvalidCloudCommandInput(`${normalized.kind} receipt reason 必須與 payload.reason 相同`);
  }
  if (normalized.kind === 'SetOpeningCash' && raw.reason !== (normalized.payload.reason ?? null)) {
    throw new InvalidCloudCommandInput('SetOpeningCash receipt reason 必須與 payload.reason 相同');
  }
  if (normalized.kind === 'RemoveVendor' && raw.reason !== (normalized.payload.reason ?? null)) {
    throw new InvalidCloudCommandInput('RemoveVendor receipt reason 必須與 payload.reason 相同（新命令為 null）');
  }
  if (normalized.kind === 'EnsureDay') {
    if (raw.businessDate !== normalized.payload.businessDate || raw.studentId !== null) {
      throw new InvalidCloudCommandInput('EnsureDay receipt 共用欄位不一致');
    }
  } else if (normalized.kind === 'CreateStudent' || normalized.kind === 'ChangeStudentCode' || normalized.kind === 'EditStudent' || normalized.kind === 'SetStudentStatus'
    || normalized.kind === 'DeleteStudent') {
    if (raw.businessDate !== null || raw.studentId !== normalized.targets.studentId) {
      throw new InvalidCloudCommandInput('學生 receipt 共用欄位不一致');
    }
  } else if ((normalized.kind === 'CreateOrder' || normalized.kind === 'CreatePayment' || normalized.kind === 'CreateRefund')
    && (raw.businessDate !== normalized.targets.dayId || raw.studentId !== normalized.targets.studentId)) {
    throw new InvalidCloudCommandInput('交易 receipt 共用欄位不一致');
  } else if (normalized.kind === 'CreateCashMovement'
    && (raw.businessDate !== normalized.targets.dayId || raw.studentId !== CASHIER_STUDENT_ID)) {
    throw new InvalidCloudCommandInput('櫃台收支 receipt 共用欄位不一致');
  } else if (isTransactionMutationKind(normalized.kind)
    && (raw.businessDate !== (normalized as MutationInput).targets.dayId
      || raw.studentId !== (normalized as MutationInput).targets.studentId)) {
    throw new InvalidCloudCommandInput('更正 receipt 共用欄位不一致');
  } else if (normalized.kind === 'CorrectOpening'
    && (raw.businessDate !== normalized.targets.dayId || raw.studentId !== normalized.targets.studentId)) {
    throw new InvalidCloudCommandInput('期初更正 receipt 共用欄位不一致');
  } else if ((normalized.kind === 'CloseDay' || normalized.kind === 'ReopenDay' || normalized.kind === 'BackfillOpeningCash' || normalized.kind === 'StartBackfill'
    || normalized.kind === 'RecordPostCloseEntry')
    && (raw.businessDate !== normalized.targets.dayId || raw.studentId !== null)) {
    throw new InvalidCloudCommandInput('日結 receipt 共用欄位不一致');
  } else if (normalized.kind === 'RecordBackup' && (raw.businessDate !== null || raw.studentId !== null)) {
    throw new InvalidCloudCommandInput('RecordBackup receipt 共用欄位不一致');
  } else if (normalized.kind === 'RecordExport' || normalized.kind === 'RecordPrint') {
    const payload = normalized.payload as CommandPayloadByKind['RecordExport' | 'RecordPrint'];
    const expectedBusinessDate = normalized.kind === 'RecordPrint'
      ? (normalized.payload as CommandPayloadByKind['RecordPrint']).businessDate : null;
    if (raw.businessDate !== expectedBusinessDate
      || raw.studentId !== payload.scope.studentId) {
      throw new InvalidCloudCommandInput(`${normalized.kind} receipt 共用欄位不一致`);
    }
  }
  validateReceiptSnapshots(raw, normalized);
  return raw as unknown as StoredEnabledCommandDoc;
}
