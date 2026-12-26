import { describe, expect, it } from 'vitest';
import { getCommandDiagnosticNextStep, getSystemDiagnosticNextStep } from '../errorCatalog';

// #684: 處理建議會顯示給操作員，不使用工程用語；命令編號統一稱「命令編號」。
const ENGINEERING_TERMS = /commandId|command ID|receipt|收據|schema|Rules|dataHead|Firestore|Gregorian|fingerprint|semantic|UUID|日結版號/i;
const COMMAND_CODES = ['ACCESS_BUSY', 'LEASE_LOST', 'UNAUTHORIZED', 'OFFLINE', 'UNKNOWN_RESULT', 'REVISION_CONFLICT', 'DAY_CLOSED', 'INVALID_INPUT', 'QUOTA_EXCEEDED', 'MAINTENANCE', 'UNSUPPORTED_SCHEMA', 'LOCAL_STORAGE_UNAVAILABLE', 'FUTURE_COMMAND_CODE'];
const SYSTEM_CODES = ['RENDER_CRASH', 'LOCAL_STORAGE_ERROR', 'SYNC_ERROR', 'FIREBASE_ERROR', 'AUTH_ERROR', 'SETTLEMENT_ERROR', 'FUTURE_SYSTEM_CODE'];

describe('error catalog', () => {
  it('does not claim an unknown command result failed and directs the operator to the original ID', () => {
    const nextStep = getCommandDiagnosticNextStep('UNKNOWN_RESULT');
    expect(nextStep).toContain('不要重新收款');
    expect(nextStep).toContain('原命令編號');
    expect(nextStep).not.toMatch(/已失敗|確定未入帳/);
  });

  it('says a command was not sent when its recovery ID could not be saved', () => {
    const nextStep = getCommandDiagnosticNextStep('LOCAL_STORAGE_UNAVAILABLE');
    expect(nextStep).toContain('尚未送出');
    expect(nextStep).toContain('紙本流程');
    expect(nextStep).not.toContain('不要重新收款');
  });

  it('uses the same conservative guidance for a command code unknown to this client', () => {
    const nextStep = getCommandDiagnosticNextStep('FUTURE_COMMAND_CODE');
    expect(nextStep).toContain('不要重新收款或建立新命令');
    expect(nextStep).toContain('原命令編號');
  });

  it.each(COMMAND_CODES)('command next step for %s uses no engineering term', code => {
    expect(getCommandDiagnosticNextStep(code)).not.toMatch(ENGINEERING_TERMS);
  });

  it.each(SYSTEM_CODES)('system next step for %s uses no engineering term', code => {
    expect(getSystemDiagnosticNextStep(code)).not.toMatch(ENGINEERING_TERMS);
  });

  it.each([...COMMAND_CODES, ...SYSTEM_CODES])('next step for %s has no stray space between Chinese characters and no bare ID', code => {
    const text = SYSTEM_CODES.includes(code) ? getSystemDiagnosticNextStep(code) : getCommandDiagnosticNextStep(code);
    expect(text).not.toMatch(/[一-鿿] [一-鿿]/);
    expect(text).not.toMatch(/\bID\b/);
  });

  it('keeps the original command number and never suggests a resend for the retained-ID codes', () => {
    for (const code of ['LEASE_LOST', 'UNAUTHORIZED', 'OFFLINE', 'UNKNOWN_RESULT', 'QUOTA_EXCEEDED', 'MAINTENANCE', 'UNSUPPORTED_SCHEMA']) {
      expect(getCommandDiagnosticNextStep(code), code).toContain('原命令編號');
    }
    expect(getCommandDiagnosticNextStep('UNSUPPORTED_SCHEMA')).toContain('停止操作並聯絡維護者');
  });
});
