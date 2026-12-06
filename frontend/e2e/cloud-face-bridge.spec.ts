import { createHash } from 'node:crypto';
import { test, expect, E2E_BASE_URL, openGoogleSession, signInGoogle } from './fixtures';
import { E2E_IDENTITIES, createPasswordEmulatorUserForRulesDenial } from './helpers/auth';
import {
  PROJECT,
  removeDocument,
  seedAccessLease,
  upsertDocument,
} from './helpers/seed';
import { enterSystem } from './helpers/session';

const FIRESTORE_EMULATOR = 'http://127.0.0.1:8080';
const AUTH_EMULATOR = 'http://127.0.0.1:9099';
const API_KEY = 'dummy-api-key';
const DATASET_ID = 'e2e-empty-p06-dataset';
const DEVICE_EMAIL = 'e2e-face-device-01@example.test';
const DEVICE_PASSWORD = 'synthetic-e2e-device-password-01';
const ENROLLMENT_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const STUDENT_ID = '11111111-1111-4111-8111-111111111111';
const STUDENT_CODE = '081';
const STUDENT_NAME = '合成刷臉學員';
const TABLET_LABEL = '平板刷臉甲';
const VENDOR_ID = 'face-e2e-vendor-01';

const NS_FACE_COMMAND = 'b9f6ac62-94f8-4563-983c-6800d6635016';
const NS_FACE_TRANSACTION = '8ccc0676-05ee-4387-97e9-976273878043';

function uuidV5(namespaceUuid: string, name: string): string {
  const nsBytes = Buffer.from(namespaceUuid.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(nsBytes).update(Buffer.from(name, 'utf8')).digest();
  const out = Buffer.from(hash.subarray(0, 16));
  out[6] = (out[6]! & 0x0f) | 0x50;
  out[8] = (out[8]! & 0x3f) | 0x80;
  const hex = out.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function taipeiToday(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const value = (type: string) => parts.find(part => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function decodeAdminValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if ('stringValue' in raw) return raw.stringValue;
  if ('integerValue' in raw) return Number(raw.integerValue);
  if ('doubleValue' in raw) return raw.doubleValue;
  if ('booleanValue' in raw) return raw.booleanValue;
  if ('nullValue' in raw) return null;
  if ('timestampValue' in raw) return String(raw.timestampValue);
  if ('mapValue' in raw) {
    const fields = (raw.mapValue as { fields?: Record<string, unknown> } | undefined)?.fields ?? {};
    return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeAdminValue(v)]));
  }
  if ('arrayValue' in raw) {
    const values = (raw.arrayValue as { values?: unknown[] } | undefined)?.values ?? [];
    return values.map(decodeAdminValue);
  }
  return undefined;
}

async function readAdminDoc(collection: string, docId: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(
    `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents/${collection}/${encodeURIComponent(docId)}`,
    { headers: { Authorization: 'Bearer owner' } },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Failed to read ${collection}/${docId}: ${await res.text()}`);
  const body = (await res.json()) as { fields?: Record<string, unknown> };
  const fields = body.fields ?? {};
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeAdminValue(v)]));
}

async function listAdminDocIds(collection: string): Promise<string[]> {
  const ids: string[] = [];
  let pageToken = '';
  do {
    const query = new URLSearchParams({ pageSize: '100' });
    if (pageToken) query.set('pageToken', pageToken);
    const res = await fetch(
      `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents/${collection}?${query}`,
      { headers: { Authorization: 'Bearer owner' } },
    );
    if (!res.ok) throw new Error(`Failed to list ${collection}: ${await res.text()}`);
    const body = (await res.json()) as { documents?: Array<{ name?: string }>; nextPageToken?: string };
    for (const doc of body.documents ?? []) {
      const id = doc.name?.split('/').at(-1);
      if (id) ids.push(id);
    }
    pageToken = body.nextPageToken ?? '';
  } while (pageToken);
  return ids;
}

/** Creates a synthetic faceOrderEvents document authenticated as the Email/Password tablet device under real Rules. */
async function createDeviceOrderEvent(
  deviceIdToken: string,
  deviceUid: string,
  eventId: string,
  enrollmentId = ENROLLMENT_ID,
  faceRevision = 1,
  bindingRevision = 2,
): Promise<void> {
  const docName = `projects/${PROJECT}/databases/(default)/documents/faceOrderEvents/${eventId}`;
  const res = await fetch(
    `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents:commit`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${deviceIdToken}`,
      },
      body: JSON.stringify({
        writes: [
          {
            currentDocument: { exists: false },
            update: {
              name: docName,
              fields: {
                schemaVersion: { integerValue: '1' },
                eventId: { stringValue: eventId },
                deviceUid: { stringValue: deviceUid },
                enrollmentId: { stringValue: enrollmentId },
                faceRevision: { integerValue: String(faceRevision) },
                bindingRevision: { integerValue: String(bindingRevision) },
                action: { stringValue: 'order' },
                state: { stringValue: 'pending' },
                claim: { nullValue: null },
                result: { nullValue: null },
              },
            },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
            ],
          },
        ],
      }),
    },
  );
  if (!res.ok) {
    throw new Error(`Failed to create faceOrderEvent ${eventId} as device: ${res.status} ${await res.text()}`);
  }
}

async function ensureDevicePasswordUser(email: string, password: string): Promise<{ localId: string; idToken: string }> {
  const signInRes = await fetch(
    `${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  if (signInRes.ok) {
    return (await signInRes.json()) as { localId: string; idToken: string };
  }
  return createPasswordEmulatorUserForRulesDenial(email, password);
}

async function seedFaceBridgeFixture(deviceUid: string, today: string): Promise<void> {
  const seedCmdId = '00000000-0000-4000-8000-0000000000f1';
  await upsertDocument('system', 'dataHead', {
    schemaVersion: 1,
    datasetId: DATASET_ID,
    seq: 0,
    lastCommandId: null,
    maintenance: false,
    goLiveDate: today,
    updatedAt: new Date(),
  });
  await upsertDocument('vendors', VENDOR_ID, {
    vendorId: VENDOR_ID,
    name: '合成刷臉便當店',
    phone: '',
    note: '',
    status: 'active',
    deleted: false,
    revision: 1,
    lastCommandId: seedCmdId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await upsertDocument('days', today, {
    status: 'open',
    revision: 1,
    openingCash: 1000,
    openedBy: 'e2e-seed-operator',
    openedAt: new Date(),
    menu: {
      businessDate: today,
      vendorId: VENDOR_ID,
      vendorNameSnapshot: '合成刷臉便當店',
      itemName: '刷臉測試便當',
      price: 100,
      revision: 1,
      inheritedFromDate: null,
      updatedAt: new Date(),
    },
    totals: {
      activeTransactionCount: 0,
      bentoCount: 0,
      otherMealCount: 0,
      mealTotal: 0,
      retainedReceipts: 0,
      cashierIncome: 0,
      cashierExpense: 0,
      accountRefunds: 0,
    },
    lastSettlementRevision: 0,
    lastCommandId: seedCmdId,
    updatedAt: new Date(),
  });
  await upsertDocument('students', STUDENT_ID, {
    studentId: STUDENT_ID,
    studentCode: STUDENT_CODE,
    displayName: STUDENT_NAME,
    aliases: [],
    status: 'active',
    openingBalance: {
      amount: 300,
      asOfDate: today,
      note: '',
      createdAt: new Date(),
    },
    currentBalance: 300,
    createdAt: new Date(),
    revision: 1,
    lastCommandId: seedCmdId,
    updatedAt: new Date(),
  });
  await upsertDocument('studentCodes', STUDENT_CODE, {
    studentCode: STUDENT_CODE,
    studentId: STUDENT_ID,
    updatedAt: new Date(),
  });
  await upsertDocument('faceDevices', deviceUid, {
    uid: deviceUid,
    email: DEVICE_EMAIL,
    active: true,
    label: 'faceorder-e2e-01',
  });
  await upsertDocument('faceBindings', ENROLLMENT_ID, {
    schemaVersion: 1,
    enrollmentId: ENROLLMENT_ID,
    deviceUid,
    label: TABLET_LABEL,
    codeHint: STUDENT_CODE,
    requestedAt: new Date(),
    faceRevision: 1,
    bindingRevision: 2,
    state: 'bound',
    decisionLeaseEpoch: 1,
    studentId: STUDENT_ID,
    decidedAt: new Date(),
  });
}

async function cleanupFaceBridgeData(today: string): Promise<void> {
  for (const col of ['faceOrderEvents', 'faceBindings', 'faceDevices', 'transactions', 'commands']) {
    for (const id of await listAdminDocIds(col)) {
      await removeDocument(col, id).catch(() => undefined);
    }
  }
  await removeDocument('faceStation', 'current').catch(() => undefined);
  await removeDocument('students', STUDENT_ID).catch(() => undefined);
  await removeDocument('studentCodes', STUDENT_CODE).catch(() => undefined);
  await removeDocument('days', today).catch(() => undefined);
  await removeDocument('vendors', VENDOR_ID).catch(() => undefined);
  await upsertDocument('system', 'dataHead', {
    schemaVersion: 1,
    datasetId: DATASET_ID,
    seq: 0,
    lastCommandId: null,
    maintenance: false,
    goLiveDate: today,
    updatedAt: new Date(),
  });
  await seedAccessLease({ holderUid: null, epoch: 0, updatedAt: new Date() });
}

test.describe('P4 FaceOrder counter integration E2E (demo-easyorder)', () => {
  test.setTimeout(90_000);

  let deviceUser: { localId: string; idToken: string };

  test.beforeAll(async () => {
    deviceUser = await ensureDevicePasswordUser(DEVICE_EMAIL, DEVICE_PASSWORD);
  });

  test.beforeEach(async () => {
    const today = taipeiToday();
    await cleanupFaceBridgeData(today);
    await seedFaceBridgeFixture(deviceUser.localId, today);
  });

  test.afterEach(async () => {
    await cleanupFaceBridgeData(taipeiToday());
  });

  test('counter sign-in writes live heartbeat, processes fixture event into F1 order & accepted result, and displays status + manual recent 20 events', async ({ browser }) => {
    const session = await openGoogleSession(browser, E2E_IDENTITIES.operatorA.email);
    const { page } = session;
    try {
      await enterSystem(page);

      // 1. Live heartbeat written to faceStation/current at leaseEpoch 1
      await expect.poll(async () => {
        const station = await readAdminDoc('faceStation', 'current');
        return station ? { leaseEpoch: station.leaseEpoch, hasHeartbeat: typeof station.heartbeatAt === 'string' } : null;
      }, { timeout: 15_000 }).toEqual({ leaseEpoch: 1, hasHeartbeat: true });

      // 2. Navigate to F1 counter (idle)
      await page.keyboard.press('F1');
      await expect(page.getByTestId('cloud-orders-page')).toBeVisible();
      await expect(page.getByTestId('cloud-topbar-bento').first()).toContainText('0');

      // 3. Tablet device creates synthetic faceOrderEvents document under real Rules
      const eventId = '3f2b8c1e-5d47-4a9b-8e21-6c0f9d7a1b34';
      const expectedCommandId = uuidV5(NS_FACE_COMMAND, eventId);
      const expectedTxId = uuidV5(NS_FACE_TRANSACTION, eventId);
      await createDeviceOrderEvent(deviceUser.idToken, deviceUser.localId, eventId);

      // 4. Event becomes accepted (ORDERED) with deterministic UUIDv5 IDs
      await expect.poll(async () => {
        const doc = await readAdminDoc('faceOrderEvents', eventId);
        return doc ? {
          state: doc.state,
          code: (doc.result as Record<string, unknown> | null)?.code ?? null,
          commandId: (doc.result as Record<string, unknown> | null)?.commandId ?? null,
          transactionId: (doc.result as Record<string, unknown> | null)?.transactionId ?? null,
        } : null;
      }, { timeout: 20_000 }).toEqual({
        state: 'accepted',
        code: 'ORDERED',
        commandId: expectedCommandId,
        transactionId: expectedTxId,
      });

      // 5. Idle F1 counter auto-refreshes (#587) and visibly shows the face order!
      await expect(page.getByTestId('cloud-topbar-bento').first()).toContainText('1', { timeout: 15_000 });
      await expect(page.getByTestId('cloud-orders-page')).toContainText(STUDENT_NAME);
      await expect(page.getByTestId('cloud-orders-page')).toContainText('今日餐點 1');
      const txDoc = await readAdminDoc('transactions', expectedTxId);
      expect(txDoc).toMatchObject({
        note: '刷臉訂餐',
        paidAmount: 0,
        mealPrice: 100,
        studentId: STUDENT_ID,
      });

      // 6. Navigate to F3 > 刷臉平板: verify status bar & manual refresh of today's recent events
      await page.getByRole('navigation', { name: '主要導覽' }).getByRole('button', { name: '今日設定', exact: true }).click();
      await page.getByRole('navigation', { name: '今日設定' }).getByRole('button', { name: '刷臉平板', exact: true }).click();
      await expect(page.getByRole('heading', { name: '刷臉平板' })).toBeVisible();

      const statusRegion = page.getByRole('region', { name: '刷臉訂餐處理狀態' });
      await expect(statusRegion).toContainText('本分頁處理中');

      const eventsRegion = page.getByRole('region', { name: '今天的刷臉事件' });
      await eventsRegion.getByRole('button', { name: '重新載入今日事件' }).click();
      await expect(eventsRegion).toContainText(TABLET_LABEL, { timeout: 10_000 });
      await expect(eventsRegion).toContainText('訂餐成功');
    } finally {
      await session.close();
    }
  });

  test('two same-account tabs elect one consumer, hand off on close, and closing all tabs stops heartbeats', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: E2E_BASE_URL });
    const pageA = await context.newPage();
    const pageB = await context.newPage();

    try {
      await signInGoogle(pageA, E2E_IDENTITIES.operatorA.email);
      await enterSystem(pageA);
      await expect.poll(async () => (await readAdminDoc('faceStation', 'current'))?.leaseEpoch, { timeout: 15_000 }).toBe(1);

      // Open Tab B in same context (shares Web Locks) and navigate to 刷臉平板
      await signInGoogle(pageB, E2E_IDENTITIES.operatorA.email);
      await enterSystem(pageB);
      await pageB.getByRole('navigation', { name: '主要導覽' }).getByRole('button', { name: '今日設定', exact: true }).click();
      await pageB.getByRole('navigation', { name: '今日設定' }).getByRole('button', { name: '刷臉平板', exact: true }).click();
      await expect(pageB.getByRole('region', { name: '刷臉訂餐處理狀態' })).toContainText('由其他分頁處理', { timeout: 15_000 });

      // Close Tab A -> Tab B takes over Web Lock and becomes 本分頁處理中
      const heartbeatBeforeHandoff = (await readAdminDoc('faceStation', 'current'))?.heartbeatAt;
      await pageA.close();
      await expect(pageB.getByRole('region', { name: '刷臉訂餐處理狀態' })).toContainText('本分頁處理中', { timeout: 15_000 });
      await expect.poll(async () => (await readAdminDoc('faceStation', 'current'))?.heartbeatAt, { timeout: 15_000 }).not.toBe(heartbeatBeforeHandoff);

      // Verify Tab B actively processes a fixture event after handoff
      const handoffEventId = '4f2b8c1e-5d47-4a9b-8e21-6c0f9d7a1b35';
      await createDeviceOrderEvent(deviceUser.idToken, deviceUser.localId, handoffEventId);
      await expect.poll(async () => (await readAdminDoc('faceOrderEvents', handoffEventId))?.state, { timeout: 20_000 }).toBe('accepted');

      // Close Tab B -> no active tab remains -> heartbeat stops advancing beyond its finite freshness window
      const heartbeatAtClose = (await readAdminDoc('faceStation', 'current'))?.heartbeatAt;
      await pageB.close();
      // Wait past one full 20s heartbeat interval (22s) to prove no further heartbeat is written
      await new Promise(resolve => setTimeout(resolve, 22_000));
      const heartbeatAfterClose = (await readAdminDoc('faceStation', 'current'))?.heartbeatAt;
      expect(heartbeatAfterClose).toBe(heartbeatAtClose);
    } finally {
      await context.close();
    }
  });

  test('F1 active draft is preserved during face order arrival and stale submit follows REVISION_CONFLICT guidance without double charge', async ({ browser }) => {
    const session = await openGoogleSession(browser, E2E_IDENTITIES.operatorA.email);
    const { page } = session;
    try {
      await enterSystem(page);
      await expect.poll(async () => (await readAdminDoc('faceStation', 'current'))?.leaseEpoch, { timeout: 15_000 }).toBe(1);

      // Open F1 counter, select student 081, and fill a draft paid amount
      await page.keyboard.press('F1');
      await expect(page.getByTestId('cloud-orders-page')).toBeVisible();
      await page.getByLabel('搜尋編號、姓名或別名').fill(STUDENT_CODE);
      await page.getByTestId(`search-result-${STUDENT_CODE}`).click();
      await expect(page.getByTestId('selected-student-card')).toContainText(STUDENT_NAME);
      const paidInput = page.getByLabel('實收金額（留空為 0 元）');
      await paidInput.fill('50');

      // While counter holds draft, face order event arrives and is accepted
      const eventId = '5f2b8c1e-5d47-4a9b-8e21-6c0f9d7a1b36';
      await createDeviceOrderEvent(deviceUser.idToken, deviceUser.localId, eventId);
      await expect.poll(async () => (await readAdminDoc('faceOrderEvents', eventId))?.state, { timeout: 20_000 }).toBe('accepted');

      // Counter draft MUST remain intact (not wiped!)
      await expect(paidInput).toHaveValue('50');

      // Submitting stale draft hits existing REVISION_CONFLICT guidance and does NOT double-charge
      await page.getByTestId('submit-order-button').click();
      await expect(page.getByText(/已重新讀取最新資料，請確認金額後再登記/)).toBeVisible({ timeout: 15_000 });

      // Only the 1 face order transaction exists on server
      const txIds = await listAdminDocIds('transactions');
      expect(txIds).toHaveLength(1);
      expect(txIds[0]).toBe(uuidV5(NS_FACE_TRANSACTION, eventId));
    } finally {
      await session.close();
    }
  });

  test('losing the lease stops the previous holder consumer and prevents stale epoch heartbeat writes', async ({ browser }) => {
    const operatorA = await openGoogleSession(browser, E2E_IDENTITIES.operatorA.email);
    const operatorB = await openGoogleSession(browser, E2E_IDENTITIES.operatorB.email);
    try {
      await enterSystem(operatorA.page);
      await expect.poll(async () => (await readAdminDoc('faceStation', 'current'))?.leaseEpoch, { timeout: 15_000 }).toBe(1);

      // Operator B confirms takeover -> epoch advances to 2, Operator A is kicked
      await operatorB.page.getByRole('button', { name: '登入並讓對方登出' }).click();
      await operatorB.page.getByRole('button', { name: '是，讓對方登出並繼續' }).click();
      await expect(operatorB.page.locator('.operator-strip')).toHaveAttribute('data-lease-epoch', '2', { timeout: 15_000 });
      await expect(operatorA.page.locator('.operator-strip')).toHaveCount(0, { timeout: 15_000 });

      // Operator B's consumer takes over heartbeats at epoch 2; Operator A can never revert faceStation/current to epoch 1
      await expect.poll(async () => (await readAdminDoc('faceStation', 'current'))?.leaseEpoch, { timeout: 15_000 }).toBe(2);
      await operatorB.close();
      const stationAfterBClosed = await readAdminDoc('faceStation', 'current');
      expect(stationAfterBClosed?.leaseEpoch).toBe(2);
      // Keep Operator A's kicked tab open briefly and verify it does NOT write to faceStation/current
      await new Promise(resolve => setTimeout(resolve, 3_000));
      expect(await readAdminDoc('faceStation', 'current')).toEqual(stationAfterBClosed);
    } finally {
      await operatorA.close();
      await operatorB.close().catch(() => undefined);
    }
  });
});
