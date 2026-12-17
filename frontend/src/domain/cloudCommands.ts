/**
 * 零費用正式後端：Typed Business Command 型別系統
 * 規格來源：docs/superpowers/specs/2026-10-13-free-production-backend-spec.md §5–§6
 * 計畫來源（歷史）：https://github.com/cheerc/talented-easyorder/blob/d663ee71e1249737bc306738a53dadae34ed6d36/docs/superpowers/plans/2026-10-13-free-production-backend-plan.md §P02
 */

export const CLOUD_SCHEMA_VERSION = 1 as const;
export const schemaVersion = 1 as const;

export type CommandReasonKind =
  | 'collection'
  | 'payout'
  | 'refund'
  | 'correction'
  | 'reversal'
  | 'none';

export interface CommandCashEffect {
  before: number;
  after: number;
  delta: number;
  reasonKind: CommandReasonKind;
  refundAmount: number;
}

export type CommandErrorCode =
  | 'ACCESS_BUSY'
  | 'LEASE_LOST'
  | 'UNAUTHORIZED'
  | 'OFFLINE'
  | 'UNKNOWN_RESULT'
  | 'REVISION_CONFLICT'
  | 'DAY_CLOSED'
  | 'INVALID_INPUT'
  | 'QUOTA_EXCEEDED'
  | 'MAINTENANCE'
  | 'UNSUPPORTED_SCHEMA'
  | 'LOCAL_STORAGE_UNAVAILABLE';

export const COMMAND_ERROR_CODES: readonly CommandErrorCode[] = [
  'ACCESS_BUSY',
  'LEASE_LOST',
  'UNAUTHORIZED',
  'OFFLINE',
  'UNKNOWN_RESULT',
  'REVISION_CONFLICT',
  'DAY_CLOSED',
  'INVALID_INPUT',
  'QUOTA_EXCEEDED',
  'MAINTENANCE',
  'UNSUPPORTED_SCHEMA',
  'LOCAL_STORAGE_UNAVAILABLE',
] as const;

export interface CommandActor {
  uid: string;
  email: string;
}

export interface CommandReceipt<TTargets = Record<string, unknown>, TResult = Record<string, unknown>> {
  commandId: string;
  seq: number;
  committedAt: string;
  kind: BusinessCommandKind;
  targets: TTargets;
  result: TResult;
}

export type CommandResult<TTargets = Record<string, unknown>, TResult = Record<string, unknown>> =
  | {
      ok: true;
      receipt: CommandReceipt<TTargets, TResult>;
    }
  | {
      ok: false;
      error: {
        code: CommandErrorCode;
        message: string;
        details?: unknown;
      };
    };

export type BusinessCommandKind =
  | 'CreateStudent'
  | 'ChangeStudentCode'
  | 'EditStudent'
  | 'SetStudentStatus'
  | 'CorrectOpening'
  | 'SaveVendor'
  | 'RemoveVendor'
  | 'EnsureDay'
  | 'SetDayMenu'
  | 'SetOpeningCash'
  | 'CreateOrder'
  | 'CreatePayment'
  | 'CreateCashMovement'
  | 'CreateRefund'
  | 'CorrectTransaction'
  | 'VoidTransaction'
  | 'CancelKeepDeposit'
  | 'CancelRefund'
  | 'Undo'
  | 'CloseDay'
  | 'ReopenDay'
  | 'BackfillOpeningCash'
  | 'StartBackfill'
  | 'RecordPostCloseEntry'
  | 'RecordExport'
  | 'RecordPrint'
  | 'RecordBackup'
  | 'DeleteStudent';

export const ALL_COMMAND_KINDS: readonly BusinessCommandKind[] = [
  'CreateStudent',
  'ChangeStudentCode',
  'EditStudent',
  'SetStudentStatus',
  'CorrectOpening',
  'SaveVendor',
  'RemoveVendor',
  'EnsureDay',
  'SetDayMenu',
  'SetOpeningCash',
  'CreateOrder',
  'CreatePayment',
  'CreateCashMovement',
  'CreateRefund',
  'CorrectTransaction',
  'VoidTransaction',
  'CancelKeepDeposit',
  'CancelRefund',
  'Undo',
  'CloseDay',
  'ReopenDay',
  'BackfillOpeningCash',
  'StartBackfill',
  'RecordPostCloseEntry',
  'RecordExport',
  'RecordPrint',
  'RecordBackup',
  'DeleteStudent',
] as const;

export interface BaseCommand<TKind extends BusinessCommandKind, TPayload, TTargets> {
  commandId: string;
  kind: TKind;
  seq?: number | null;
  leaseEpoch: number;
  actor: CommandActor;
  committedAt?: string | unknown;
  businessDate: string | null;
  studentId: string | null;
  targets: TTargets;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  reason: string | null;
  cashEffect: CommandCashEffect;
  payload: TPayload;
  inputFingerprint: string;
  expectedRevision?: number | Record<string, number>;
}

// 1. CreateStudent
export type CreateStudentCommand = BaseCommand<
  'CreateStudent',
  {
    studentCode: string;
    displayName: string;
    aliases: string[];
    openingBalance: {
      amount: number;
      asOfDate: string;
      note?: string;
    };
  },
  { studentId: string }
>;

// 1b. ChangeStudentCode (P06b)
export type ChangeStudentCodeCommand = BaseCommand<
  'ChangeStudentCode',
  {
    studentCode: string;
    reason: string;
  },
  { studentId: string }
>;

// 1c. DeleteStudent (P1)：餘額 0 的帳號改為已刪除墓碑，舊代號索引刪除、代號可重用。
export type DeleteStudentCommand = BaseCommand<
  'DeleteStudent',
  { reason: string },
  { studentId: string }
>;

// 2. EditStudent
export type EditStudentCommand = BaseCommand<
  'EditStudent',
  {
    displayName?: string;
    aliases?: string[];
  },
  { studentId: string }
>;

// 3. SetStudentStatus
export type SetStudentStatusCommand = BaseCommand<
  'SetStudentStatus',
  { status: 'active' | 'inactive'; reason: string },
  { studentId: string }
>;

// 4. CorrectOpening
export type CorrectOpeningCommand = BaseCommand<
  'CorrectOpening',
  {
    amount: number;
    note: string;
    reason: string;
  },
  { studentId: string; dayId: string }
>;

// 5. SaveVendor
export type SaveVendorCommand = BaseCommand<
  'SaveVendor',
  {
    vendorId: string;
    name: string;
    phone: string;
    note: string;
    status: 'active' | 'inactive';
    /** P2：便當清單（0–10 道 `{name, price}`），新命令必帶；只有 P2 之前的舊命令沒有這個鍵。 */
    menuItems: Array<{ name: string; price: number }>;
  },
  { vendorId: string }
>;

// 6. RemoveVendor（P1：直接刪除，不需理由；新命令 payload 為 {}。`reason` 只出現在 P1 之前的舊命令）
export type RemoveVendorCommand = BaseCommand<
  'RemoveVendor',
  { reason?: string },
  { vendorId: string }
>;

// 7. EnsureDay
export type EnsureDayCommand = BaseCommand<
  'EnsureDay',
  { businessDate: string },
  { dayId: string }
>;

// 8. SetDayMenu
export type SetDayMenuCommand = BaseCommand<
  'SetDayMenu',
  {
    selectionDate: string;
    itemName: string;
    price: number;
    vendorId: string;
    vendorNameSnapshot: string;
    inheritedFromDate: string | null;
  },
  { dayId: string }
>;

// 9. SetOpeningCash
export type SetOpeningCashCommand = BaseCommand<
  'SetOpeningCash',
  { openingCash: number; reason?: string },
  { dayId: string }
>;

// 10. CreateOrder
export type CreateOrderCommand = BaseCommand<
  'CreateOrder',
  {
    mealPrice: number;
    paidAmount: number;
    mealKind: 'bento' | 'other' | null;
    menuRevision?: number;
    otherItemName?: string;
  },
  { transactionId: string; studentId: string; dayId: string }
>;

// 11. CreatePayment
export type CreatePaymentCommand = BaseCommand<
  'CreatePayment',
  {
    paidAmount: number;
    note?: string;
  },
  { transactionId: string; studentId: string; dayId: string }
>;

// 12. CreateCashMovement
export type CreateCashMovementCommand = BaseCommand<
  'CreateCashMovement',
  {
    mealPrice: number;
    paidAmount: number;
    reason: string;
  },
  { transactionId: string; dayId: string }
>;

// 12b. CreateRefund（P09b）：把學生帳戶的正餘額退成現金，帳戶與櫃台現金各減 amount。
export type CreateRefundCommand = BaseCommand<
  'CreateRefund',
  {
    amount: number;
    reason: string;
  },
  { transactionId: string; studentId: string; dayId: string }
>;

// 13. CorrectTransaction（P10a）：只改 mealPrice／paidAmount／amount／note，不改帳戶、日期、類型或建立時間。
// 櫃台收支列的 studentId 為 `__cashier__`；退款列 mealPrice／paidAmount 為 0、amount 為正整數。
export type CorrectTransactionCommand = BaseCommand<
  'CorrectTransaction',
  {
    mealPrice: number;
    paidAmount: number;
    amount: number;
    note: string;
    reason: string;
  },
  { transactionId: string; studentId: string; dayId: string }
>;

// 14. VoidTransaction
export type VoidTransactionCommand = BaseCommand<
  'VoidTransaction',
  { reason: string },
  { transactionId: string; studentId: string; dayId: string }
>;

// 15. CancelKeepDeposit
export type CancelKeepDepositCommand = BaseCommand<
  'CancelKeepDeposit',
  { reason: string },
  { transactionId: string; studentId: string; dayId: string }
>;

// 16. CancelRefund
export type CancelRefundCommand = BaseCommand<
  'CancelRefund',
  { reason: string },
  { transactionId: string; studentId: string; dayId: string }
>;

// 17. Undo
export type UndoCommand = BaseCommand<
  'Undo',
  {
    targetCommandId: string;
    reason: string;
  },
  { transactionId: string; studentId: string; dayId: string }
>;

// 18. CloseDay
export type CloseDayCommand = BaseCommand<
  'CloseDay',
  {
    countedCash: number;
    note?: string;
    expectedCash?: number;
  },
  { dayId: string; settlementRevision: number }
>;

// 19. ReopenDay
export type ReopenDayCommand = BaseCommand<
  'ReopenDay',
  { reason: string },
  { dayId: string; settlementRevision: number }
>;

// 19b. BackfillOpeningCash：過去日期補開帳（須填原因）
export type BackfillOpeningCashCommand = BaseCommand<
  'BackfillOpeningCash',
  { openingCash: number; reason: string },
  { dayId: string }
>;

// 19c. StartBackfill：把過去、從未關帳的營業日標成「回填中」（須填原因），之後可補登訂餐、繳費與櫃台收支
export type StartBackfillCommand = BaseCommand<
  'StartBackfill',
  { reason: string },
  { dayId: string }
>;

// 19d. RecordPostCloseEntry：在已關帳的日子補記一筆有標記、原因必填的櫃台收支（契約 §15）
export type RecordPostCloseEntryCommand = BaseCommand<
  'RecordPostCloseEntry',
  { direction: 'income' | 'expense'; amount: number; reason: string },
  { dayId: string }
>;

// 20. RecordExport
export type RecordExportCommand = BaseCommand<
  'RecordExport',
  {
    exportType: 'transactions-original' | 'transactions-merged' | 'settlements' | 'post-close-entries' | 'audit';
    dateRange: { start: string; end: string };
    scope: { studentId: string | null };
    sourceSeq: number;
  },
  Record<string, never>
>;

// 21. RecordPrint
export type RecordPrintCommand = BaseCommand<
  'RecordPrint',
  {
    printType: 'ledger-original' | 'ledger-merged';
    businessDate: string;
    dateRange: { start: string; end: string };
    scope: { studentId: string | null };
    sourceSeq: number;
  },
  Record<string, never>
>;

// 22. RecordBackup
export type RecordBackupCommand = BaseCommand<
  'RecordBackup',
  {
    backupType: string;
    sourceSeq: number;
    fromSeq: number;
    toSeq: number;
    sha256: string;
  },
  Record<string, unknown>
>;

/** Spec §6.1 完整 BusinessCommand discriminated union */
export type BusinessCommand =
  | CreateStudentCommand
  | ChangeStudentCodeCommand
  | DeleteStudentCommand
  | EditStudentCommand
  | SetStudentStatusCommand
  | CorrectOpeningCommand
  | SaveVendorCommand
  | RemoveVendorCommand
  | EnsureDayCommand
  | SetDayMenuCommand
  | SetOpeningCashCommand
  | CreateOrderCommand
  | CreatePaymentCommand
  | CreateCashMovementCommand
  | CreateRefundCommand
  | CorrectTransactionCommand
  | VoidTransactionCommand
  | CancelKeepDepositCommand
  | CancelRefundCommand
  | UndoCommand
  | CloseDayCommand
  | ReopenDayCommand
  | BackfillOpeningCashCommand
  | StartBackfillCommand
  | RecordPostCloseEntryCommand
  | RecordExportCommand
  | RecordPrintCommand
  | RecordBackupCommand;

/** 依 spec §7.1 計算 command 的 cashEffect */
export function buildCashEffect(params: {
  beforeContribution: number;
  afterContribution: number;
  reasonKind: CommandReasonKind;
  refundAmount?: number;
}): CommandCashEffect {
  const delta = params.afterContribution - params.beforeContribution;
  return {
    before: params.beforeContribution,
    after: params.afterContribution,
    delta,
    reasonKind: params.reasonKind,
    refundAmount: params.refundAmount ?? (params.reasonKind === 'refund' ? Math.max(0, -delta) : 0),
  };
}

/** 依 spec §6.1 commit 與 read 介面型別 */
export type CommitCommandFn = (input: BusinessCommand) => Promise<CommandResult>;
export type ReadCommandFn = (commandId: string) => Promise<CommandReceipt | null>;
