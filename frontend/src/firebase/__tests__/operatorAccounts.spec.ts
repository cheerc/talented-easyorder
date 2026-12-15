// @ts-expect-error Node-only file access reads firestore.rules in Emulator tests.
import { readFileSync } from 'node:fs';
// @ts-expect-error Node-only path access locates firestore.rules.
import path from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  claimOperatorInvite,
  deleteOperator,
  inviteOperator,
  listOperatorInvites,
  listOperators,
} from '../operatorAccountRepository';

/**
 * 帳號頁（spec §4.1）：`operators/{uid}` 與 `operatorInvites/{email}` 的 Rules，以及 repository 入口，
 * 在 demo-easyorder Firestore Emulator 上驗證。CI 的 rules-matrix 步驟以 EASYORDER_REQUIRE_CLOUD_RULES_MATRIX 必跑。
 */

declare const process: { env: Record<string, string | undefined>; cwd: () => string };

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? process.env.FIREBASE_FIRESTORE_EMULATOR_ADDRESS;
const required = process.env.EASYORDER_REQUIRE_CLOUD_RULES_MATRIX === 'true';
if (required && !emulatorHost) {
  throw new Error('Operator accounts Rules suite requires FIRESTORE_EMULATOR_HOST; refusing to skip.');
}
const describeWithEmulator = emulatorHost ? describe : describe.skip;
const [emulatorName = '127.0.0.1', emulatorPortText = '8080'] = (emulatorHost ?? '').split(':');
const defaultRulesPath = path.resolve(process.cwd(), process.cwd().endsWith('frontend') ? '../firestore.rules' : 'firestore.rules');
const rulesPath = process.env.EASYORDER_TEST_RULES_PATH ?? defaultRulesPath;

const HOLDER = { uid: 'acct-holder', email: 'acct-holder@example.test', displayName: '合成持有者', active: true };
const OTHER = { uid: 'acct-other', email: 'acct-other@example.test', displayName: '合成操作員乙', active: true };
const INACTIVE = { uid: 'acct-inactive', email: 'acct-inactive@example.test', displayName: '停用操作員', active: false };
/** e2e seed 形狀：多了 role、createdAt、updatedAt。 */
const LEGACY = { uid: 'acct-legacy', email: 'acct-legacy@example.test', displayName: '舊操作員', active: true, role: 'admin' };
const INVITEE = { uid: 'acct-invitee', email: 'acct-invitee@example.test', displayName: '合成受邀者' };
const STRANGER = { uid: 'acct-stranger', email: 'acct-stranger@example.test', displayName: '合成路人' };
const EPOCH = 3;

let env: RulesTestEnvironment;

function googleDb(user: { uid: string; email: string }, claims: { emailVerified?: boolean; provider?: string } = {}): Firestore {
  return env.authenticatedContext(user.uid, {
    email: user.email,
    email_verified: claims.emailVerified ?? true,
    firebase: { sign_in_provider: (claims.provider ?? 'google.com') as 'google.com' },
  }).firestore() as unknown as Firestore;
}

async function admin<T>(run: (db: Firestore) => Promise<T>): Promise<T> {
  let result!: T;
  await env.withSecurityRulesDisabled(async context => {
    result = await run(context.firestore() as unknown as Firestore);
  });
  return result;
}

async function exists(docPath: string): Promise<boolean> {
  return admin(async db => (await getDoc(doc(db, docPath))).exists());
}

async function seed(): Promise<void> {
  const now = Timestamp.now();
  await admin(async db => {
    await setDoc(doc(db, `operators/${HOLDER.uid}`), HOLDER);
    await setDoc(doc(db, `operators/${OTHER.uid}`), OTHER);
    await setDoc(doc(db, `operators/${INACTIVE.uid}`), INACTIVE);
    await setDoc(doc(db, `operators/${LEGACY.uid}`), { ...LEGACY, createdAt: now, updatedAt: now });
    await setDoc(doc(db, 'system/accessLease'), { holderUid: HOLDER.uid, epoch: EPOCH, updatedAt: now });
  });
}

async function seedInvite(email: string, by = HOLDER): Promise<void> {
  await admin(db => setDoc(doc(db, `operatorInvites/${email}`), {
    email, invitedByUid: by.uid, invitedByEmail: by.email, createdAt: Timestamp.fromMillis(Date.now() - 60_000),
  }));
}

const inviteFields = (email: string, by = HOLDER) => ({
  email, invitedByUid: by.uid, invitedByEmail: by.email, createdAt: serverTimestamp(),
});

const claimBatch = (db: Firestore, user: { uid: string; email: string; displayName: string }, overrides: Record<string, unknown> = {}) => {
  const batch = writeBatch(db);
  batch.set(doc(db, `operators/${user.uid}`), { uid: user.uid, email: user.email, displayName: user.displayName, active: true, ...overrides });
  batch.delete(doc(db, `operatorInvites/${user.email}`));
  return batch;
};

const deleteBatch = (db: Firestore, target: { uid: string; email: string }) => {
  const batch = writeBatch(db);
  batch.delete(doc(db, `operators/${target.uid}`));
  batch.delete(doc(db, `operatorInvites/${target.email}`));
  return batch;
};

describeWithEmulator('operator accounts: firestore.rules and repository (spec §4.1)', () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: 'demo-easyorder',
      firestore: { host: emulatorName, port: Number(emulatorPortText), rules: readFileSync(rulesPath, 'utf8') as string },
    });
  }, 60_000);

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(async () => {
    await env.clearFirestore();
    await seed();
  });

  describe('1. 邀請（operatorInvites）', () => {
    it('持有者可以邀請、列出與取消邀請', async () => {
      const db = googleDb(HOLDER);
      await assertSucceeds(setDoc(doc(db, `operatorInvites/${INVITEE.email}`), inviteFields(INVITEE.email)));
      const listed = await assertSucceeds(getDocs(query(collection(db, 'operatorInvites'), limit(10))));
      expect(listed.docs.map(item => item.id)).toEqual([INVITEE.email]);
      await assertSucceeds(getDoc(doc(db, `operatorInvites/${INVITEE.email}`)));
      await assertSucceeds(deleteDoc(doc(db, `operatorInvites/${INVITEE.email}`)));
      expect(await exists(`operatorInvites/${INVITEE.email}`)).toBe(false);
    });

    it('不是持有者（已核准但沒有租約、停用、未核准、未登入、非 Google）都不能邀請、列出或取消', async () => {
      await seedInvite(STRANGER.email);
      const others: Firestore[] = [
        googleDb(OTHER),
        googleDb(INACTIVE),
        googleDb(INVITEE),
        googleDb(HOLDER, { provider: 'password' }),
        googleDb(HOLDER, { emailVerified: false }),
        env.unauthenticatedContext().firestore() as unknown as Firestore,
      ];
      for (const db of others) {
        await assertFails(setDoc(doc(db, `operatorInvites/${INVITEE.email}`), inviteFields(INVITEE.email)));
        await assertFails(getDocs(query(collection(db, 'operatorInvites'), limit(10))));
        await assertFails(deleteDoc(doc(db, `operatorInvites/${STRANGER.email}`)));
      }
      expect(await exists(`operatorInvites/${INVITEE.email}`)).toBe(false);
      expect(await exists(`operatorInvites/${STRANGER.email}`)).toBe(true);
    });

    it('租約過期的持有者不能邀請', async () => {
      await admin(db => setDoc(doc(db, 'system/accessLease'), {
        holderUid: HOLDER.uid, epoch: EPOCH, updatedAt: Timestamp.fromMillis(Date.now() - 10 * 60_000),
      }));
      await assertFails(setDoc(doc(googleDb(HOLDER), `operatorInvites/${INVITEE.email}`), inviteFields(INVITEE.email)));
    });

    it('欄位偽造、大寫、ID 不符、自我邀請、列表沒有 limit 與 update 都被拒', async () => {
      const db = googleDb(HOLDER);
      const ref = (id: string) => doc(db, `operatorInvites/${id}`);
      await assertFails(setDoc(ref(INVITEE.email), { ...inviteFields(INVITEE.email), invitedByUid: OTHER.uid }));
      await assertFails(setDoc(ref(INVITEE.email), { ...inviteFields(INVITEE.email), invitedByEmail: OTHER.email }));
      await assertFails(setDoc(ref(INVITEE.email), { ...inviteFields(INVITEE.email), createdAt: Timestamp.fromMillis(Date.now() - 60_000) }));
      await assertFails(setDoc(ref(INVITEE.email), { ...inviteFields(INVITEE.email), note: 'extra' }));
      await assertFails(setDoc(ref(INVITEE.email), { email: INVITEE.email, invitedByUid: HOLDER.uid, invitedByEmail: HOLDER.email }));
      await assertFails(setDoc(ref(STRANGER.email), inviteFields(INVITEE.email)));
      await assertFails(setDoc(ref('Acct-Invitee@example.test'), inviteFields('Acct-Invitee@example.test')));
      await assertFails(setDoc(ref('not-an-email'), inviteFields('not-an-email')));
      await assertFails(setDoc(ref(HOLDER.email), inviteFields(HOLDER.email)));
      await assertFails(getDocs(collection(db, 'operatorInvites')));
      await assertFails(getDocs(query(collection(db, 'operatorInvites'), limit(501))));
      await seedInvite(INVITEE.email);
      await assertFails(updateDoc(ref(INVITEE.email), { invitedByEmail: OTHER.email }));
      await assertFails(setDoc(ref(INVITEE.email), inviteFields(INVITEE.email)));
    });

    it('被邀請者可以讀自己的邀請，不能讀別人的', async () => {
      await seedInvite(INVITEE.email);
      await seedInvite(STRANGER.email);
      await assertSucceeds(getDoc(doc(googleDb(INVITEE), `operatorInvites/${INVITEE.email}`)));
      await assertFails(getDoc(doc(googleDb(INVITEE), `operatorInvites/${STRANGER.email}`)));
      await assertFails(getDoc(doc(googleDb(INVITEE, { provider: 'password' }), `operatorInvites/${INVITEE.email}`)));
    });
  });

  describe('2. 兌換邀請（被邀請者自己建立 operators）', () => {
    it('有邀請時可兌換一次：建立本人文件並刪除邀請，之後就是有效白名單', async () => {
      await seedInvite(INVITEE.email);
      const db = googleDb(INVITEE);
      await assertSucceeds(claimBatch(db, INVITEE).commit());
      expect(await exists(`operators/${INVITEE.uid}`)).toBe(true);
      expect(await exists(`operatorInvites/${INVITEE.email}`)).toBe(false);
      await assertSucceeds(getDoc(doc(db, `operators/${INVITEE.uid}`)));
      await assertSucceeds(getDoc(doc(db, 'system/accessLease')));
    });

    it('沒有邀請、用別人的邀請、少了刪邀請或只刪邀請都被拒', async () => {
      const db = googleDb(INVITEE);
      await assertFails(claimBatch(db, INVITEE).commit());
      await seedInvite(STRANGER.email);
      await assertFails(claimBatch(db, { ...INVITEE, email: STRANGER.email }).commit());
      await seedInvite(INVITEE.email);
      await assertFails(setDoc(doc(db, `operators/${INVITEE.uid}`), { uid: INVITEE.uid, email: INVITEE.email, displayName: INVITEE.displayName, active: true }));
      await assertFails(deleteDoc(doc(db, `operatorInvites/${INVITEE.email}`)));
      expect(await exists(`operators/${INVITEE.uid}`)).toBe(false);
      expect(await exists(`operatorInvites/${INVITEE.email}`)).toBe(true);
    });

    it('兌換文件的欄位必須是本人、啟用、沒有多餘欄位，且只能用 Google 已驗證帳號', async () => {
      await seedInvite(INVITEE.email);
      const db = googleDb(INVITEE);
      await assertFails(claimBatch(db, INVITEE, { active: false }).commit());
      await assertFails(claimBatch(db, INVITEE, { role: 'admin' }).commit());
      await assertFails(claimBatch(db, INVITEE, { uid: OTHER.uid }).commit());
      await assertFails(claimBatch(db, INVITEE, { email: OTHER.email }).commit());
      await assertFails(claimBatch(db, INVITEE, { displayName: '' }).commit());
      await assertFails(claimBatch(db, INVITEE, { displayName: 'x'.repeat(101) }).commit());
      await assertFails(claimBatch(googleDb(INVITEE, { provider: 'password' }), INVITEE).commit());
      await assertFails(claimBatch(googleDb(INVITEE, { emailVerified: false }), INVITEE).commit());
      // 替別人的 uid 建文件（用自己的邀請）也不行。
      const batch = writeBatch(db);
      batch.set(doc(db, `operators/${STRANGER.uid}`), { uid: STRANGER.uid, email: INVITEE.email, displayName: 'x', active: true });
      batch.delete(doc(db, `operatorInvites/${INVITEE.email}`));
      await assertFails(batch.commit());
      expect(await exists(`operatorInvites/${INVITEE.email}`)).toBe(true);
    });

    it('已在名單上的人不能靠邀請覆寫自己的文件', async () => {
      await seedInvite(OTHER.email);
      await assertFails(claimBatch(googleDb(OTHER), { ...OTHER, displayName: '改名' }).commit());
      expect(await admin(async db => (await getDoc(doc(db, `operators/${OTHER.uid}`))).data())).toEqual(OTHER);
    });
  });

  describe('3. 列出與刪除帳號', () => {
    it('持有者可以列出所有帳號、讀他人文件', async () => {
      const db = googleDb(HOLDER);
      const listed = await assertSucceeds(getDocs(query(collection(db, 'operators'), limit(10))));
      expect(listed.docs.map(item => item.id).sort()).toEqual([HOLDER.uid, INACTIVE.uid, LEGACY.uid, OTHER.uid].sort());
      await assertSucceeds(getDoc(doc(db, `operators/${OTHER.uid}`)));
      await assertFails(getDocs(collection(db, 'operators')));
    });

    it('不是持有者只能讀自己，不能列出或讀別人', async () => {
      const db = googleDb(OTHER);
      await assertSucceeds(getDoc(doc(db, `operators/${OTHER.uid}`)));
      await assertFails(getDoc(doc(db, `operators/${HOLDER.uid}`)));
      await assertFails(getDocs(query(collection(db, 'operators'), limit(10))));
    });

    it('持有者可以刪除他人（含 legacy 形狀的文件），同 batch 刪掉該 email 的邀請', async () => {
      await assertSucceeds(deleteBatch(googleDb(HOLDER), OTHER).commit());
      expect(await exists(`operators/${OTHER.uid}`)).toBe(false);
      await seedInvite(LEGACY.email);
      await assertSucceeds(deleteBatch(googleDb(HOLDER), LEGACY).commit());
      expect(await exists(`operators/${LEGACY.uid}`)).toBe(false);
      expect(await exists(`operatorInvites/${LEGACY.email}`)).toBe(false);
    });

    it('不能刪除自己', async () => {
      await assertFails(deleteBatch(googleDb(HOLDER), HOLDER).commit());
      await assertFails(deleteDoc(doc(googleDb(HOLDER), `operators/${HOLDER.uid}`)));
      expect(await exists(`operators/${HOLDER.uid}`)).toBe(true);
    });

    it('刪除他人時若留下該 email 的邀請就被拒', async () => {
      await seedInvite(OTHER.email);
      await assertFails(deleteDoc(doc(googleDb(HOLDER), `operators/${OTHER.uid}`)));
      expect(await exists(`operators/${OTHER.uid}`)).toBe(true);
    });

    it('不是持有者不能刪除任何人；operators 的 update 一律拒絕', async () => {
      await assertFails(deleteBatch(googleDb(OTHER), INACTIVE).commit());
      await assertFails(deleteBatch(googleDb(OTHER), HOLDER).commit());
      await assertFails(updateDoc(doc(googleDb(HOLDER), `operators/${OTHER.uid}`), { active: false }));
      await assertFails(updateDoc(doc(googleDb(OTHER), `operators/${OTHER.uid}`), { displayName: '改名' }));
    });

    it('被刪除的人不能自己加回來；殘留邀請在刪除時一併消失', async () => {
      // 前端檢查之後才對已在名單上的 email 發的邀請：刪除時一定要一起刪掉。
      await seedInvite(OTHER.email);
      await assertSucceeds(deleteBatch(googleDb(HOLDER), OTHER).commit());
      expect(await exists(`operatorInvites/${OTHER.email}`)).toBe(false);
      await assertFails(claimBatch(googleDb(OTHER), OTHER).commit());
      await assertFails(setDoc(doc(googleDb(OTHER), `operators/${OTHER.uid}`), OTHER));
      await assertFails(getDoc(doc(googleDb(OTHER), 'system/accessLease')));
      expect(await exists(`operators/${OTHER.uid}`)).toBe(false);
    });
  });

  describe('4. repository 入口完整流程', () => {
    it('邀請 → 受邀者兌換 → 列表 → 刪除 → 無法再兌換', async () => {
      const holderDb = googleDb(HOLDER);
      const invited = await inviteOperator(holderDb, { uid: HOLDER.uid, email: HOLDER.email }, '  Acct-Invitee@Example.test ');
      expect(invited).toBe(INVITEE.email);
      expect((await listOperatorInvites(holderDb)).map(item => item.email)).toEqual([INVITEE.email]);
      await expect(inviteOperator(holderDb, { uid: HOLDER.uid, email: HOLDER.email }, INVITEE.email)).rejects.toThrow('已經邀請過');
      await expect(inviteOperator(holderDb, { uid: HOLDER.uid, email: HOLDER.email }, HOLDER.email)).rejects.toThrow('不能邀請自己');

      const inviteeDb = googleDb(INVITEE);
      expect(await claimOperatorInvite(inviteeDb, INVITEE)).toBe(true);
      expect(await claimOperatorInvite(inviteeDb, INVITEE)).toBe(false);
      expect(await claimOperatorInvite(googleDb(STRANGER), STRANGER)).toBe(false);

      const operators = await listOperators(holderDb);
      const invitee = operators.find(item => item.uid === INVITEE.uid);
      expect(invitee).toEqual({ uid: INVITEE.uid, email: INVITEE.email, displayName: INVITEE.displayName, active: true });
      expect(await listOperatorInvites(holderDb)).toEqual([]);

      await expect(deleteOperator(holderDb, HOLDER.uid, { uid: HOLDER.uid, email: HOLDER.email })).rejects.toThrow('不能刪除自己');
      await deleteOperator(holderDb, HOLDER.uid, { uid: INVITEE.uid, email: INVITEE.email });
      expect((await listOperators(holderDb)).some(item => item.uid === INVITEE.uid)).toBe(false);
      expect(await claimOperatorInvite(inviteeDb, INVITEE)).toBe(false);
      expect(await exists(`operators/${INVITEE.uid}`)).toBe(false);
    });
  });
});
