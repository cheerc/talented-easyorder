import { settings } from './helpers/navigation';
// P07 date, vendor, menu, and opening-cash workflow against the isolated Emulator.

import { test, expect } from './fixtures';
import { PROJECT, readAccessLease } from './helpers/seed';
import { withWeekday } from './helpers/businessDate';

const FIRESTORE_EMULATOR = 'http://127.0.0.1:8080';

type AdminDocument = Record<string, unknown> & { id: string };

function taipeiToday(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const value = (type: string) => parts.find(part => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function shiftDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Tuesday of the calendar week before the one `today` belongs to (weeks run Monday to Sunday). */
function lastWeekTuesday(today: string): string {
  const dayOfWeek = new Date(`${today}T00:00:00.000Z`).getUTCDay();
  const thisMonday = shiftDate(today, -((dayOfWeek + 6) % 7));
  return shiftDate(thisMonday, -7 + 1);
}

function decodeAdminValue(value: unknown): unknown {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if ('stringValue' in raw) return raw.stringValue;
  if ('integerValue' in raw) return Number(raw.integerValue);
  if ('doubleValue' in raw) return raw.doubleValue;
  if ('booleanValue' in raw) return raw.booleanValue;
  if ('nullValue' in raw) return null;
  if ('timestampValue' in raw) return raw.timestampValue;
  if ('mapValue' in raw) {
    const fields = (raw.mapValue as { fields?: Record<string, unknown> } | undefined)?.fields ?? {};
    return decodeAdminFields(fields);
  }
  if ('arrayValue' in raw) {
    const values = (raw.arrayValue as { values?: unknown[] } | undefined)?.values ?? [];
    return values.map(decodeAdminValue);
  }
  return undefined;
}

function decodeAdminFields(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeAdminValue(value)]));
}

async function listAdminDocuments(collection: string): Promise<AdminDocument[]> {
  const documents: AdminDocument[] = [];
  let pageToken = '';
  do {
    const query = new URLSearchParams({ pageSize: '100' });
    if (pageToken) query.set('pageToken', pageToken);
    const response = await fetch(
      `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents/${collection}?${query}`,
      { headers: { Authorization: 'Bearer owner' } },
    );
    if (!response.ok) throw new Error(`Failed to list Emulator ${collection}: ${await response.text()}`);
    const body = await response.json() as {
      documents?: Array<{ name?: string; fields?: Record<string, unknown> }>;
      nextPageToken?: string;
    };
    for (const document of body.documents ?? []) {
      const id = document.name?.split('/').at(-1);
      if (!id) throw new Error(`Emulator returned an invalid ${collection} document path`);
      documents.push({ id, ...decodeAdminFields(document.fields ?? {}) });
    }
    pageToken = body.nextPageToken ?? '';
  } while (pageToken);
  return documents;
}

async function readAdminDocument(collection: string, documentId: string): Promise<AdminDocument | null> {
  const response = await fetch(
    `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents/${collection}/${encodeURIComponent(documentId)}`,
    { headers: { Authorization: 'Bearer owner' } },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Failed to read Emulator ${collection}/${documentId}: ${await response.text()}`);
  const body = await response.json() as { name?: string; fields?: Record<string, unknown> };
  const id = body.name?.split('/').at(-1);
  if (!id) throw new Error(`Emulator returned an invalid document path for ${collection}/${documentId}`);
  return { id, ...decodeAdminFields(body.fields ?? {}) };
}

async function deleteAdminDocument(collection: string, documentId: string): Promise<void> {
  const response = await fetch(
    `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents/${collection}/${encodeURIComponent(documentId)}`,
    { method: 'DELETE', headers: { Authorization: 'Bearer owner' } },
  );
  if (!response.ok) throw new Error(`Failed to delete Emulator ${collection}/${documentId}: ${await response.text()}`);
}

async function resetDemoP07Data(head: 'p07-isolated' | 'global-empty'): Promise<void> {
  for (const collection of ['days', 'vendors', 'commands']) {
    const documents = await listAdminDocuments(collection);
    for (const document of documents) await deleteAdminDocument(collection, document.id);
  }

  // The P07 fixture starts three weeks earlier so D02 can create a day in last week to copy from; the
  // global-empty head matches e2e/global-setup.ts so later suites see their initial dataset.
  const isolated = head === 'p07-isolated';
  const goLiveDate = isolated ? shiftDate(taipeiToday(), -21) : taipeiToday();
  const fields: Record<string, Record<string, unknown>> = {
    schemaVersion: { integerValue: '1' },
    datasetId: { stringValue: isolated ? 'e2e-p07-d02-isolated' : 'e2e-empty-p06-dataset' },
    seq: { integerValue: '0' },
    lastCommandId: { nullValue: null },
    maintenance: { booleanValue: false },
    goLiveDate: { stringValue: goLiveDate },
    updatedAt: { timestampValue: new Date().toISOString() },
  };
  const mask = new URLSearchParams();
  for (const field of Object.keys(fields)) mask.append('updateMask.fieldPaths', field);
  const response = await fetch(
    `${FIRESTORE_EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents/system/dataHead?${mask}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
      body: JSON.stringify({ fields }),
    },
  );
  if (!response.ok) throw new Error(`Failed to reset demo P07 dataHead: ${await response.text()}`);
}

test.describe('P07 Cloud day vendors', () => {
  test.beforeEach(async () => {
    // Demo Emulator only: keep operators and the shared access lease intact.
    await resetDemoP07Data('p07-isolated');
  });

  test.afterEach(async () => {
    // Remove P07 business documents and restore the global empty head for later suites.
    await resetDemoP07Data('global-empty');
  });

  test('operator creates today, a vendor with bentos, picks a bento or 「其他」 for the menu, and confirms a zero opening', async ({ authedPage }) => {
    test.setTimeout(60_000);
    const page = authedPage;
    await settings(page, '菜單與開帳');

    const main = page.getByRole('main', { name: '雲端日期設定與供應商管理' });
    await expect(main.getByRole('heading', { name: '菜單與開帳' })).toBeVisible();
    const dateField = main.getByLabel('營業日', { exact: true });
    const businessDate = await dateField.inputValue();
    expect(businessDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    await page.getByRole('button', { name: '建立空白營業日' }).click();
    const menuForm = main.getByRole('form', { name: `${businessDate} 菜單` });
    await expect(menuForm).toBeVisible();

    await page.keyboard.press('F4');
    await page.getByRole('button', { name: '新增供應商' }).click();
    const vendorForm = main.getByRole('form', { name: '新增供應商' });
    await vendorForm.getByLabel('供應商編號').fill('p07-ui-vendor-e2e');
    await vendorForm.getByLabel('供應商名稱').fill('P07 測試供應商');
    // P2: the vendor is created with two bentos.
    await vendorForm.getByRole('button', { name: '新增便當' }).click();
    await vendorForm.getByLabel('第 1 道便當名稱').fill('雞腿便當');
    await vendorForm.getByLabel('第 1 道便當價格').fill('90');
    await vendorForm.getByRole('button', { name: '新增便當' }).click();
    await vendorForm.getByLabel('第 2 道便當名稱').fill('排骨便當');
    await vendorForm.getByLabel('第 2 道便當價格').fill('85');
    await vendorForm.getByRole('button', { name: '建立供應商' }).click();
    const vendorRow = page.getByTestId('cloud-vendor-row-p07-ui-vendor-e2e');
    await expect(vendorRow).toContainText('P07 測試供應商');
    await expect(vendorRow).toContainText('雞腿便當 $90、排骨便當 $85');
    expect(await readAdminDocument('vendors', 'p07-ui-vendor-e2e')).toMatchObject({
      menuItems: [{ name: '雞腿便當', price: 90 }, { name: '排骨便當', price: 85 }],
    });
    await settings(page, '菜單與開帳');

    // P3：先選供應商，再從這家的便當挑一道；名稱與價格自動帶入。
    const nameField = menuForm.getByLabel('菜單名稱');
    await expect(nameField).toBeDisabled();
    await menuForm.getByLabel('供應商').selectOption('p07-ui-vendor-e2e');
    const bentoGroup = menuForm.getByRole('group', { name: '今日便當' });
    await expect(bentoGroup.getByRole('radio')).toHaveCount(3);
    await bentoGroup.getByRole('radio', { name: '排骨便當 · $85' }).check();
    await expect(nameField).toHaveValue('排骨便當');
    await expect(menuForm.getByLabel('價格（新臺幣整數）')).toHaveValue('85');
    await menuForm.getByRole('button', { name: '儲存菜單' }).click();
    await expect(main.getByText('排骨便當', { exact: true })).toBeVisible();
    expect((await readAdminDocument('days', businessDate))?.menu).toMatchObject({
      itemName: '排骨便當', price: 85, vendorId: 'p07-ui-vendor-e2e', vendorNameSnapshot: 'P07 測試供應商', inheritedFromDate: null,
    });
    // The saved day comes back with the same bento picked.
    await expect(bentoGroup.getByRole('radio', { name: '排骨便當 · $85' })).toBeChecked();

    const openingForm = main.getByRole('form', { name: `${businessDate} 開帳現金` });
    await openingForm.getByLabel(/開帳現金/).fill('0');
    await openingForm.getByRole('button', { name: '確認開帳金額' }).click();
    await expect(openingForm.getByText(/伺服器已確認開帳現金 NT\$ 0/)).toBeVisible();
    await expect(main.getByText(/已確認 確認 .* 開帳現金 完成/)).toBeVisible();

    const counter = async () => {
      await page.getByRole('navigation', { name: '主要導覽' }).getByRole('button', { name: '櫃台', exact: true }).click();
      await expect(page.getByTestId('cloud-orders-page')).toBeVisible();
      await expect(page.getByTestId('cloud-orders-loading')).toHaveCount(0);
    };
    await counter();
    await expect(page.getByTestId('cloud-topbar-bento')).toContainText('今日餐點・排骨便當');
    await expect(page.locator('.cloud-orders__menu-summary')).toContainText('排骨便當');
    await expect(page.locator('.cloud-orders__menu-summary')).toContainText('$85');

    // 「其他」：清單裡沒有的，自己輸入臨時菜單。
    await settings(page, '菜單與開帳');
    await bentoGroup.getByRole('radio', { name: '其他' }).check();
    await expect(nameField).toHaveValue('');
    await nameField.fill('P07 臨時咖哩飯');
    await menuForm.getByLabel('價格（新臺幣整數）').fill('70');
    await menuForm.getByRole('button', { name: '儲存菜單' }).click();
    await expect(main.getByText('P07 臨時咖哩飯', { exact: true })).toBeVisible();
    await expect(bentoGroup.getByRole('radio', { name: '其他' })).toBeChecked();
    expect((await readAdminDocument('days', businessDate))?.menu).toMatchObject({
      itemName: 'P07 臨時咖哩飯', price: 70, vendorId: 'p07-ui-vendor-e2e', vendorNameSnapshot: 'P07 測試供應商',
    });
    await counter();
    await expect(page.getByTestId('cloud-topbar-bento')).toContainText('今日餐點・P07 臨時咖哩飯');
    await expect(page.locator('.cloud-orders__menu-summary')).toContainText('$70');
  });

  test('D02: copies a last-week menu as a direct set, preserves earlier menu snapshots through vendor removal and supports a future direct menu', async ({ authedPage }) => {
    test.setTimeout(60_000);
    const page = authedPage;
    const today = taipeiToday();
    // A day in the previous calendar week (Tuesday): the source of 「複製上週菜單」 for today.
    const previousDate = lastWeekTuesday(today);
    const previousLabel = `${previousDate.slice(5, 7)}/${previousDate.slice(8, 10)}（二）`;
    const futureDate = shiftDate(today, 1);
    const oldVendorId = 'p07-d02-old-vendor';
    const newVendorId = 'p07-d02-future-vendor';
    const operatorUid = (await readAccessLease()).holderUid;
    expect(operatorUid).toBeTruthy();

    await settings(page, '菜單與開帳');
    const main = page.getByRole('main', { name: '雲端日期設定與供應商管理' });
    await expect(main.getByLabel('營業日', { exact: true })).toHaveValue(today);

    const dateField = main.getByLabel('營業日', { exact: true });
    await dateField.fill(previousDate);
    await expect(main.getByRole('heading', { name: `${withWeekday(previousDate)} 營業日` })).toBeVisible();
    await page.getByRole('button', { name: '建立空白營業日' }).click();
    await expect(main.getByRole('form', { name: `${previousDate} 菜單` })).toBeVisible();

    await page.keyboard.press('F4');
    await page.getByRole('button', { name: '新增供應商' }).click();
    const oldVendorForm = main.getByRole('form', { name: '新增供應商' });
    await oldVendorForm.getByLabel('供應商編號').fill(oldVendorId);
    await oldVendorForm.getByLabel('供應商名稱').fill('昨日供應商快照');
    await oldVendorForm.getByRole('button', { name: '建立供應商' }).click();
    await expect(page.getByTestId(`cloud-vendor-row-${oldVendorId}`)).toContainText('昨日供應商快照');
    await settings(page, '菜單與開帳');

    const previousMenuForm = main.getByRole('form', { name: `${previousDate} 菜單` });
    // P3：先選供應商（沒有便當清單，「其他」已預選），再輸入名稱與價格。
    await previousMenuForm.getByLabel('供應商').selectOption(oldVendorId);
    await expect(previousMenuForm.getByRole('radio', { name: '其他' })).toBeChecked();
    await previousMenuForm.getByLabel('菜單名稱').fill('昨日菜單快照');
    await previousMenuForm.getByLabel('價格（新臺幣整數）').fill('125');
    await previousMenuForm.getByRole('button', { name: '儲存菜單' }).click();
    await expect(main.getByText('昨日菜單快照', { exact: true })).toBeVisible();
    const earlierDayBeforeLaterChanges = await readAdminDocument('days', previousDate);
    expect(earlierDayBeforeLaterChanges).toMatchObject({
      id: previousDate,
      menu: {
        businessDate: previousDate,
        itemName: '昨日菜單快照',
        price: 125,
        vendorId: oldVendorId,
        vendorNameSnapshot: '昨日供應商快照',
        inheritedFromDate: null,
      },
    });

    await dateField.fill(today);
    await expect(main.getByRole('heading', { name: `${withWeekday(today)} 營業日` })).toBeVisible();
    await page.getByRole('button', { name: '建立空白營業日' }).click();
    const todayMenuForm = main.getByRole('form', { name: `${today} 菜單` });
    await expect(todayMenuForm).toBeVisible();

    // The old "latest earlier menu" card and its locked-fields flow are gone; copying fills an editable form.
    await expect(page.getByRole('button', { name: '帶入最新較早菜單' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '改為直接設定' })).toHaveCount(0);
    await todayMenuForm.getByRole('button', { name: '複製上週菜單' }).click();
    const copyDialog = page.getByRole('dialog', { name: '複製上週菜單' });
    await copyDialog.getByRole('button', { name: `${previousLabel}· 昨日菜單快照 · $125 · 昨日供應商快照` }).click();
    await expect(copyDialog).toHaveCount(0);
    await expect(todayMenuForm.getByLabel('菜單名稱')).toHaveValue('昨日菜單快照');
    await expect(todayMenuForm.getByLabel('菜單名稱')).toBeEnabled();
    await expect(todayMenuForm.getByLabel('菜單名稱')).toBeFocused();
    await todayMenuForm.getByRole('button', { name: '儲存菜單' }).click();
    await expect(main.getByText('昨日菜單快照', { exact: true })).toBeVisible();
    let todayDay = await readAdminDocument('days', today);
    expect(todayDay?.menu).toMatchObject({
      businessDate: today,
      itemName: '昨日菜單快照',
      price: 125,
      vendorId: oldVendorId,
      vendorNameSnapshot: '昨日供應商快照',
      inheritedFromDate: null,
    });

    const openingForm = main.getByRole('form', { name: `${today} 開帳現金` });
    await openingForm.getByLabel(/開帳現金/).fill('0');
    await openingForm.getByRole('button', { name: '確認開帳金額' }).click();
    await expect(openingForm.getByText(/伺服器已確認開帳現金 NT\$ 0/)).toBeVisible();
    const firstOpening = await readAdminDocument('days', today);
    expect(firstOpening).toMatchObject({ openingCash: 0, openedBy: operatorUid });
    expect(firstOpening?.openedAt).toEqual(expect.any(String));

    await openingForm.getByLabel(/開帳現金/).fill('20000');
    await openingForm.getByRole('button', { name: '更新開帳金額' }).click();
    await expect(openingForm.getByText(/伺服器已確認開帳現金 NT\$ 20,000/)).toBeVisible();
    const secondOpening = await readAdminDocument('days', today);
    expect(secondOpening).toMatchObject({ openingCash: 20_000, openedBy: firstOpening?.openedBy, openedAt: firstOpening?.openedAt });

    // Copied values stay editable like any typed values.
    await todayMenuForm.getByLabel('價格（新臺幣整數）').fill('175');
    await todayMenuForm.getByRole('button', { name: '儲存菜單' }).click();
    await expect(main.getByText('NT$ 175')).toBeVisible();
    todayDay = await readAdminDocument('days', today);
    expect(todayDay?.menu).toMatchObject({
      itemName: '昨日菜單快照',
      price: 175,
      vendorId: oldVendorId,
      vendorNameSnapshot: '昨日供應商快照',
      inheritedFromDate: null,
    });

    await page.keyboard.press('F4');
    // P1：今日菜單正在使用的供應商也能直接刪除，不必先停用、不需理由。
    const oldVendorRow = page.getByTestId(`cloud-vendor-row-${oldVendorId}`);
    await expect(oldVendorRow.getByRole('button')).toHaveText(['編輯', '刪除']);
    await oldVendorRow.getByRole('button', { name: '刪除' }).click();
    const deleteDialog = page.getByRole('dialog', { name: '刪除供應商' });
    await expect(deleteDialog).toContainText(`刪除 昨日供應商快照（${oldVendorId}）？刪除後不能復原，編號也不能再用。`);
    await deleteDialog.getByRole('button', { name: '刪除供應商' }).click();
    await expect(page.getByTestId(`cloud-vendor-row-${oldVendorId}`)).toHaveCount(0);
    await settings(page, '菜單與開帳');
    // P3：今天菜單的供應商已刪除，表單不預選供應商，並提示改選。
    await expect(todayMenuForm.getByText('原供應商「昨日供應商快照」已無法選用，請改選')).toBeVisible();
    await expect(todayMenuForm.getByLabel('供應商')).toHaveValue('');

    await dateField.fill(futureDate);
    await expect(main.getByRole('heading', { name: `${withWeekday(futureDate)} 營業日` })).toBeVisible();
    await page.getByRole('button', { name: '建立空白營業日' }).click();
    const futureMenuForm = main.getByRole('form', { name: `${futureDate} 菜單` });
    await expect(futureMenuForm).toBeVisible();
    await expect(main.getByText(/此日期可預排菜單，但不能預先開帳/)).toBeVisible();
    await expect(main.getByRole('form', { name: `${futureDate} 開帳現金` })).toHaveCount(0);

    await page.keyboard.press('F4');
    await page.getByRole('button', { name: '新增供應商' }).click();
    const futureVendorForm = main.getByRole('form', { name: '新增供應商' });
    await futureVendorForm.getByLabel('供應商編號').fill(newVendorId);
    await futureVendorForm.getByLabel('供應商名稱').fill('未來供應商');
    await futureVendorForm.getByRole('button', { name: '建立供應商' }).click();
    await expect(page.getByTestId(`cloud-vendor-row-${newVendorId}`)).toContainText('未來供應商');
    await settings(page, '菜單與開帳');
    await futureMenuForm.getByLabel('供應商').selectOption(newVendorId);
    await futureMenuForm.getByLabel('菜單名稱').fill('未來直接菜單');
    await futureMenuForm.getByLabel('價格（新臺幣整數）').fill('210');
    await futureMenuForm.getByRole('button', { name: '儲存菜單' }).click();
    await expect(main.getByText('未來直接菜單')).toBeVisible();
    await expect(main.getByRole('form', { name: `${futureDate} 開帳現金` })).toHaveCount(0);

    // Read-only Admin REST verification of the UI's real command receipts/projections.
    const earlierDayAfterLaterChanges = await readAdminDocument('days', previousDate);
    expect(earlierDayAfterLaterChanges).toEqual(earlierDayBeforeLaterChanges);
    const finalToday = await readAdminDocument('days', today);
    expect(finalToday).toMatchObject({
      menu: {
        itemName: '昨日菜單快照',
        price: 175,
        vendorId: oldVendorId,
        vendorNameSnapshot: '昨日供應商快照',
        inheritedFromDate: null,
      },
      openingCash: 20_000,
      openedBy: firstOpening?.openedBy,
      openedAt: firstOpening?.openedAt,
    });
    expect(await readAdminDocument('vendors', oldVendorId)).toMatchObject({
      vendorId: oldVendorId,
      name: '昨日供應商快照',
      status: 'active',
      deleted: true,
    });
    expect(await readAdminDocument('vendors', newVendorId)).toMatchObject({
      vendorId: newVendorId,
      name: '未來供應商',
      status: 'active',
      deleted: false,
    });
    expect(await readAdminDocument('days', futureDate)).toMatchObject({
      id: futureDate,
      menu: {
        itemName: '未來直接菜單',
        price: 210,
        vendorId: newVendorId,
        vendorNameSnapshot: '未來供應商',
        inheritedFromDate: null,
      },
      openingCash: null,
      openedBy: null,
      openedAt: null,
    });

    const commands = (await listAdminDocuments('commands')).sort((left, right) => Number(left.seq) - Number(right.seq));
    expect(commands.map(command => command.seq)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(commands.find(command => command.kind === 'EnsureDay' && (command.targets as Record<string, unknown>).dayId === previousDate)).toMatchObject({
      kind: 'EnsureDay',
      actor: { uid: operatorUid },
      targets: { dayId: previousDate },
      payload: { businessDate: previousDate },
      after: { day: { menu: null, openingCash: null } },
    });
    expect(commands.find(command => command.kind === 'SetDayMenu' && command.businessDate === today && (command.payload as Record<string, unknown>).price === 125)).toMatchObject({
      kind: 'SetDayMenu',
      payload: { selectionDate: today, inheritedFromDate: null },
      after: { day: { menu: { businessDate: today, itemName: '昨日菜單快照', inheritedFromDate: null } } },
    });
    expect(commands.find(command => command.kind === 'RemoveVendor')).toMatchObject({
      kind: 'RemoveVendor',
      reason: null,
      payload: {},
      before: { vendor: { vendorId: oldVendorId, status: 'active', deleted: false } },
      after: { vendor: { vendorId: oldVendorId, status: 'active', deleted: true } },
    });
    expect(commands.filter(command => command.kind === 'SetOpeningCash').map(command => (command.payload as Record<string, unknown>).openingCash))
      .toEqual([0, 20_000]);
    const openingReceipts = commands.filter(command => command.kind === 'SetOpeningCash');
    expect(openingReceipts).toHaveLength(2);
    expect(openingReceipts[0]).toMatchObject({
      seq: 6,
      actor: { uid: operatorUid },
      before: { day: { openingCash: null, openedBy: null, openedAt: null } },
      after: { day: { openingCash: 0, openedBy: operatorUid, openedAt: firstOpening?.openedAt } },
    });
    expect(openingReceipts[1]).toMatchObject({
      seq: 7,
      actor: { uid: operatorUid },
      before: { day: { openingCash: 0, openedBy: operatorUid, openedAt: firstOpening?.openedAt } },
      after: { day: { openingCash: 20_000, openedBy: operatorUid, openedAt: firstOpening?.openedAt } },
    });
    const finalHead = await readAdminDocument('system', 'dataHead');
    expect(finalHead).toMatchObject({ seq: 12, lastCommandId: commands.at(-1)?.commandId });
  });
});
