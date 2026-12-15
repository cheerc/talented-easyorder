/**
 * 帳號頁：以 email 邀請操作員、刪除他人、被邀請者第一次登入時自行兌換邀請。
 * 規格：docs/superpowers/specs/2026-10-13-free-production-backend-spec.md §4.1。
 *
 * Rules 是權威（firestore.rules 的 `operators/{uid}` 與 `operatorInvites/{email}`）：
 * - 邀請、取消邀請、列出、刪除他人只限目前持有使用權者；不能刪自己、不能邀請自己的 email。
 * - 刪除帳號必須在同一個 batch 刪掉該 email 的邀請，刪除後不留下可兌換的邀請。
 * - 兌換只能建立本人的 `operators/{uid}`，且必須在同一個 batch 刪掉自己的邀請（一次性）。
 * 本模組只做前端檢查與組裝寫入，不替 Rules 做授權判斷。
 */

import type { User } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import { getFirestoreMod } from './firebaseModules';
import { operatorInvitePath, operatorPath } from './firestorePaths';
import { emitError } from '../errors/errorBus';

export const OPERATOR_ACCOUNTS_LIST_LIMIT = 200;
const EMAIL_PATTERN = /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/;
const DISPLAY_NAME_MAX = 100;

export interface OperatorAccountRecord {
  uid: string;
  /** null 表示文件沒有 email 字串（例如手動在 console 建的異常文件），帳號頁不提供刪除。 */
  email: string | null;
  displayName: string;
  active: boolean;
}

export interface OperatorInviteRecord {
  email: string;
  invitedByEmail: string;
  createdAtMs: number | null;
}

export class OperatorAccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorAccountError';
  }
}

/** 邀請用的 email 正規化：去空白、轉小寫；格式不合回傳 null。 */
export function normalizeInviteEmail(input: string): string | null {
  const email = input.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !EMAIL_PATTERN.test(email)) return null;
  return email;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function timestampMs(value: unknown): number | null {
  if (value && typeof value === 'object' && 'toMillis' in value && typeof (value as { toMillis: unknown }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  return null;
}

export async function listOperators(db: Firestore): Promise<OperatorAccountRecord[]> {
  const { collection, getDocs, limit, query } = getFirestoreMod();
  const snapshot = await getDocs(query(collection(db, 'operators'), limit(OPERATOR_ACCOUNTS_LIST_LIMIT)));
  return snapshot.docs
    .map(item => {
      const data = item.data() as Record<string, unknown>;
      const email = asString(data.email);
      return {
        uid: item.id,
        email,
        displayName: asString(data.displayName) || email || item.id,
        active: data.active === true,
      };
    })
    .sort((a, b) => (a.email ?? a.uid).localeCompare(b.email ?? b.uid));
}

export async function listOperatorInvites(db: Firestore): Promise<OperatorInviteRecord[]> {
  const { collection, getDocs, limit, query } = getFirestoreMod();
  const snapshot = await getDocs(query(collection(db, 'operatorInvites'), limit(OPERATOR_ACCOUNTS_LIST_LIMIT)));
  return snapshot.docs
    .map(item => {
      const data = item.data() as Record<string, unknown>;
      return {
        email: item.id,
        invitedByEmail: asString(data.invitedByEmail) ?? '',
        createdAtMs: timestampMs(data.createdAt),
      };
    })
    .sort((a, b) => a.email.localeCompare(b.email));
}

/**
 * 邀請一個 Google email。`existingEmails` 是畫面上目前名單的 email，用來先擋「已在名單」；Rules 不檢查這點，
 * 但刪除帳號時一定會一併刪掉同 email 的邀請，所以殘留的邀請不會讓被刪的人回來。
 */
export async function inviteOperator(
  db: Firestore,
  actor: { uid: string; email: string },
  rawEmail: string,
  existingEmails: readonly string[] = [],
): Promise<string> {
  const email = normalizeInviteEmail(rawEmail);
  if (!email) throw new OperatorAccountError('請輸入正確的 Google email。');
  if (email === actor.email.trim().toLowerCase()) throw new OperatorAccountError('不能邀請自己。');
  if (existingEmails.some(existing => existing.toLowerCase() === email)) {
    throw new OperatorAccountError('這個 email 已經在帳號名單上。');
  }
  const { doc, getDoc, serverTimestamp, setDoc } = getFirestoreMod();
  const ref = doc(db, operatorInvitePath(email));
  const existing = await getDoc(ref);
  if (existing.exists()) throw new OperatorAccountError('這個 email 已經邀請過，正在等待對方登入。');
  await setDoc(ref, {
    email,
    invitedByUid: actor.uid,
    invitedByEmail: actor.email,
    createdAt: serverTimestamp(),
  });
  return email;
}

export async function cancelOperatorInvite(db: Firestore, email: string): Promise<void> {
  const { deleteDoc, doc } = getFirestoreMod();
  await deleteDoc(doc(db, operatorInvitePath(email)));
}

/** 刪除他人帳號；同一個 batch 刪掉該 email 的邀請（Rules 要求）。 */
export async function deleteOperator(
  db: Firestore,
  actorUid: string,
  target: Pick<OperatorAccountRecord, 'uid' | 'email'>,
): Promise<void> {
  if (target.uid === actorUid) throw new OperatorAccountError('不能刪除自己的帳號。');
  if (!target.email) throw new OperatorAccountError('這個帳號的資料不完整，請由維護者處理。');
  const { doc, writeBatch } = getFirestoreMod();
  const batch = writeBatch(db);
  batch.delete(doc(db, operatorPath(target.uid)));
  batch.delete(doc(db, operatorInvitePath(target.email)));
  await batch.commit();
}

/**
 * 被邀請者兌換邀請：有本人 email 的邀請才建立 `operators/{uid}` 並刪除邀請。
 * 回傳是否建立成功；沒有邀請、或 Rules 拒絕（例如已在名單上）回傳 false，不重試。
 */
export async function claimOperatorInvite(
  db: Firestore,
  user: Pick<User, 'uid' | 'email' | 'displayName'>,
): Promise<boolean> {
  const email = user.email;
  if (!email) return false;
  const { doc, getDoc, writeBatch } = getFirestoreMod();
  const inviteRef = doc(db, operatorInvitePath(email));
  try {
    const invite = await getDoc(inviteRef);
    if (!invite.exists()) return false;
    const displayName = (user.displayName?.trim() || email).slice(0, DISPLAY_NAME_MAX);
    const batch = writeBatch(db);
    batch.set(doc(db, operatorPath(user.uid)), { uid: user.uid, email, displayName, active: true });
    batch.delete(inviteRef);
    await batch.commit();
    return true;
  } catch (error) {
    emitError({
      source: 'auth',
      message: '[auth] operator invite claim failed: ' + (error instanceof Error ? error.message : String(error)),
    });
    return false;
  }
}
