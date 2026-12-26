import type { CommandErrorCode } from '../domain/cloudCommands';

const commandDiagnosticNextSteps: Record<CommandErrorCode, string> = {
  ACCESS_BUSY: '目前有人正在使用；請稍後再試，或在登入畫面確認後讓對方登出。不要重送命令。',
  LEASE_LOST: '其他人可能已登入；先用原命令編號查詢伺服器結果，重新登入後再處理。',
  UNAUTHORIZED: '請聯絡維護者確認帳號權限；保留原命令編號並先查詢結果。',
  OFFLINE: '網路恢復後用原命令編號查詢；不要建立新的命令，也不會背景補送。',
  UNKNOWN_RESULT: '結果尚未確認；不要重新收款或建立新命令。請保留原命令編號，先用該命令編號查詢伺服器結果。',
  REVISION_CONFLICT: '伺服器資料已變更；重新載入後確認目前狀態。若結果不明，先用原命令編號查詢。',
  DAY_CLOSED: '營業日已關閉；重新載入日期狀態，確認後再依流程處理。',
  INVALID_INPUT: '伺服器拒絕目前資料；重新載入並核對欄位與營業日狀態後再操作。',
  QUOTA_EXCEEDED: '暫停操作並聯絡維護者確認額度；保留原命令編號，不要改用新命令編號重送。',
  MAINTENANCE: '系統維護中；等待維護者解除後用原命令編號確認結果。',
  UNSUPPORTED_SCHEMA: '資料格式異常；停止操作並聯絡維護者，保留原命令編號。',
  LOCAL_STORAGE_UNAVAILABLE: '尚未送出，無法安全保存確認編號；重試本機儲存檢查，或改用紙本流程。',
};

export function getCommandDiagnosticNextStep(code: unknown): string {
  if (typeof code === 'string' && Object.hasOwn(commandDiagnosticNextSteps, code)) {
    return commandDiagnosticNextSteps[code as CommandErrorCode];
  }
  return '結果尚未確認；不要重新收款或建立新命令。若有原命令編號，先用該命令編號查詢伺服器結果。';
}

export function getSystemDiagnosticNextStep(code: unknown): string {
  switch (code) {
    case 'RENDER_CRASH':
      return '重新載入後確認頁面；若剛送出命令，先用原命令編號查詢結果。';
    case 'LOCAL_STORAGE_ERROR':
      return '本機診斷可能無法保存；不要因此重送業務命令，請先確認原命令編號的伺服器結果。';
    case 'SYNC_ERROR':
    case 'FIREBASE_ERROR':
      return '確認連線與登入狀態；若涉及送出，先用原命令編號查詢結果，不要建立新命令。';
    case 'AUTH_ERROR':
      return '重新登入；如有送出中的命令，先查原命令編號。';
    case 'SETTLEMENT_ERROR':
      return '重新載入日結狀態；如有送出中的命令，先查原命令編號，不要另建命令。';
    default:
      return '不要重新收款或建立新命令；若有原命令編號，先確認伺服器結果。';
  }
}
