export type StudentStatus = 'active' | 'inactive' | 'deleted';
export type FaceEnrollmentStatus = 'none' | 'enrolled' | 'disabled' | 'needs_review';

export interface StudentAccount {
  studentId: string;
  studentCode?: string;
  displayName: string;
  status: StudentStatus;
  currentBalance: number;
  aliases: string[];
  className?: string;
  groupName?: string;
  faceProfileId?: string;
  faceEnrollmentStatus: FaceEnrollmentStatus;
  /** 平板上這個帳戶註冊了幾張臉（共用帳戶的兄弟姊妹各一張）；平板回報才有。 */
  faceCount?: number;
  /** M0：開帳前的期初餘額。獨立於交易，重算餘額時作為起點。 */
  openingBalance?: OpeningBalance;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

// ─── M0 / U3 / P06b：學員編號正規化 ───

export const STUDENT_CODE_REGEX = /^(00[1-9]|0[1-9][0-9]|[1-9][0-9]{2,5})$/;

export type StudentCodeNormalizationResult =
  | { ok: true; code: string; numericValue: number }
  | { ok: false; reason: string };

/**
 * 學生編號規範化核心（Canonical Normalization Core）：
 * 統一 Prototype (U3) 與 Cloud (P06b) 的編號驗證與正規化規則：
 * 1. 去頭尾空白
 * 2. 全形數字（０–９）轉為半形數字（0–9）
 * 3. 必須全部由純數字組成，不得包含小數點、負號、字母、空白或符號
 * 4. 有界防護：去除前導零後長度不得大於 6 位（防範大於 999999 的超長輸入或 JS Number 溢位／科學記號）
 * 5. 數值範圍必須介於 1 至 999999 之間（0、000、負數、>=1000000 均不接受）
 * 6. 唯一正規化格式：數值 < 1000 時以 0 補齊至 3 位（例：5 / 05 / 0005 / ５ -> "005"）；1000 以上維持純數字（"1000"）
 * 7. 正規化輸出嚴格匹配 STUDENT_CODE_REGEX: /^(00[1-9]|0[1-9][0-9]|[1-9][0-9]{2,5})$/
 */
export function normalizeStudentCodeCore(input: unknown): StudentCodeNormalizationResult {
  if (typeof input !== 'string') {
    return { ok: false, reason: '學員編號必須為字串' };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, reason: '請輸入學員編號' };
  }
  const halfWidth = trimmed.replace(/[０-９]/g, ch =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
  if (!/^\d+$/.test(halfWidth)) {
    return { ok: false, reason: '學員編號只能輸入數字' };
  }
  const unpadded = halfWidth.replace(/^0+/, '');
  if (!unpadded) {
    return { ok: false, reason: '學員編號必須大於 0（從 001 開始）' };
  }
  if (unpadded.length > 6) {
    return { ok: false, reason: '學員編號上限為 6 位數（999999）' };
  }
  const num = parseInt(unpadded, 10);
  if (!Number.isSafeInteger(num) || num < 1 || num > 999999) {
    return { ok: false, reason: '學員編號範圍為 001 到 999999' };
  }
  const code = num < 1000 ? String(num).padStart(3, '0') : String(num);
  if (!STUDENT_CODE_REGEX.test(code)) {
    return { ok: false, reason: '學員編號正規化後格式不符' };
  }
  return { ok: true, code, numericValue: num };
}

/**
 * U3 / Prototype 與通用查詢適配器：
 * 回傳 Result 物件，維持 ok: false 與 reason 錯誤語義，供 UI 表單與查詢無拋錯消費。
 */
export function normalizeStudentCode(raw: string): StudentCodeNormalizationResult {
  return normalizeStudentCodeCore(raw);
}

/**
 * Cloud (P06b) 契約適配器：
 * 成功時回傳 canonical code 字串；若格式不合法或超出範圍，拋出 Error，供 Cloud Command Schema 與 Page 消費。
 */
export function normalizeStudentCodeOrThrow(input: unknown): string {
  const result = normalizeStudentCodeCore(input);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.code;
}

/** 期初餘額：有自己的日期、備註與建立時間，不偽裝成收款交易。 */
export interface OpeningBalance {
  amount: number;
  asOfDate: string;
  note: string;
  createdAt: string;
}
