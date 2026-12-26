import { describe, expect, it } from 'vitest';
import {
  ALL_COMMAND_KINDS,
  COMMAND_ERROR_CODES,
} from '../cloudCommands';

describe('cloudCommands: 型別常數', () => {
  it('涵蓋 spec §6.1 規定的 28 種 command kinds（含 P09b CreateRefund、補開帳、開始回填、關帳後補記、刪除帳號）', () => {
    expect(ALL_COMMAND_KINDS).toHaveLength(28);
    expect(ALL_COMMAND_KINDS).toContain('CreateStudent');
    expect(ALL_COMMAND_KINDS).toContain('ChangeStudentCode');
    expect(ALL_COMMAND_KINDS).toContain('DeleteStudent');
    expect(ALL_COMMAND_KINDS).toContain('EditStudent');
    expect(ALL_COMMAND_KINDS).toContain('SetStudentStatus');
    expect(ALL_COMMAND_KINDS).toContain('CorrectOpening');
    expect(ALL_COMMAND_KINDS).toContain('SaveVendor');
    expect(ALL_COMMAND_KINDS).toContain('RemoveVendor');
    expect(ALL_COMMAND_KINDS).toContain('EnsureDay');
    expect(ALL_COMMAND_KINDS).toContain('SetDayMenu');
    expect(ALL_COMMAND_KINDS).toContain('SetOpeningCash');
    expect(ALL_COMMAND_KINDS).toContain('CreateOrder');
    expect(ALL_COMMAND_KINDS).toContain('CreatePayment');
    expect(ALL_COMMAND_KINDS).toContain('CreateCashMovement');
    expect(ALL_COMMAND_KINDS).toContain('CreateRefund');
    expect(ALL_COMMAND_KINDS).toContain('CorrectTransaction');
    expect(ALL_COMMAND_KINDS).toContain('VoidTransaction');
    expect(ALL_COMMAND_KINDS).toContain('CancelKeepDeposit');
    expect(ALL_COMMAND_KINDS).toContain('CancelRefund');
    expect(ALL_COMMAND_KINDS).toContain('Undo');
    expect(ALL_COMMAND_KINDS).toContain('CloseDay');
    expect(ALL_COMMAND_KINDS).toContain('ReopenDay');
    expect(ALL_COMMAND_KINDS).toContain('BackfillOpeningCash');
    expect(ALL_COMMAND_KINDS).toContain('StartBackfill');
    expect(ALL_COMMAND_KINDS).toContain('RecordPostCloseEntry');
    expect(ALL_COMMAND_KINDS).toContain('RecordExport');
    expect(ALL_COMMAND_KINDS).toContain('RecordPrint');
    expect(ALL_COMMAND_KINDS).toContain('RecordBackup');
  });

  it('涵蓋 spec §6.1 與 P13b2a 規定的 12 種錯誤碼', () => {
    expect(COMMAND_ERROR_CODES).toEqual([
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
    ]);
  });
});
