# Menu And Vendor Management Spec

> **2026-09-29 範圍更新：** 本檔保留為既有設計／實作基線。當時目標見 [Frontend prototype workflow spec](https://github.com/cheerc/talented-easyorder/blob/999169a5f4e2e2a07fed1a1e8cdb6704f0f1b89d/docs/superpowers/specs/frontend-prototype-workflow-spec.md)（已移除，僅供追溯）；現行行為以[後端 spec](2026-10-13-free-production-backend-spec.md) 為準。本輪每天只有晚餐，僅做每日菜單與供應商基本維護；catalog、圖片與多餐擴充暫緩。每日價格快照與日期鎖以後端 spec 為準。

## 功能描述

Menu And Vendor Management 定義每日餐點設定、供應商主檔、菜單 catalog、價格與圖片 metadata，以及歷史交易需要保存的菜單/供應商快照。

> **2026-12-17（P1）：** prototype 的領域層 `domain/menu.ts`（`validateTodayMenu`、`filterActiveVendors`、停用後才能刪的 `deleteInactiveVendor`、catalog 等）只剩測試在用，且與直接刪除的規則衝突，已刪除。雲端的供應商與菜單規則以 [cloud day vendors contract](2026-10-15-cloud-day-vendors-contract.md) 與 `firestore.rules` 為準；下文提到這些函式與型別的段落只是歷史設計紀錄。

原本的領域層（`domain/menu.ts`，已刪除）：`TodayMenu`（每日餐點）、`Vendor`（供應商）、`MenuCatalogItem`（菜單目錄）、`MenuSnapshot`（交易快照）。驗證邏輯（`validateTodayMenu`）檢查 itemName 非空、price 正整數、vendorId 指向 active vendor。支援從 catalog 推廣到今日菜單（`promoteCatalogItemToTodayMenu`）。供應商篩選（`filterActiveVendors`）預設只顯示 active 供應商。

## 使用者故事

- As an admin, I want to set today's menu name, price, and vendor before lunch service so that the POS charges the correct amount.
- As an admin, I want to maintain vendor contact information so that operators can call the right vendor from the counter screen.
- As an admin, I want to reuse menu catalog entries so that repeated meals do not need to be retyped.
- As an admin, I want to deactivate old vendors or menu items so that historical data remains intact while new operations stay clean.
- As a counter operator, I want today's menu and vendor phone visible in the POS idle state so that I can confirm the service day setup quickly.
- As a reporting user, I want transaction and settlement rows to preserve menu/vendor snapshots so that later edits do not rewrite history.

## 驗收標準

### Today's Menu Setup

Given no transactions exist for the selected business date
When an admin saves today's menu with valid name, positive integer price, and active vendor
Then POS idle state, order preview, and report summaries use the saved menu immediately.

Given an admin saves today's menu with an empty item name
When `validateTodayMenu` runs
Then the validation result has `valid: false` and `errors` includes `'itemName'`.

Given an admin saves today's menu with price `0`, a negative price, or a non-integer value
When `validateTodayMenu` runs
Then the validation result has `valid: false` and `errors` includes `'price'`.

Given an admin saves today's menu with an inactive or non-existent vendor
When `validateTodayMenu` runs
Then the validation result has `valid: false` and `errors` includes `'vendorId'`.

Given at least one transaction already exists for the business date
When an admin changes today's menu name, price, or vendor
Then the UI warns that existing transactions keep their original snapshots and the change applies only to future transactions.

#### 開帳時先選供應商，再選便當或「其他」（P3，2026-12-18）

「菜單與開帳」頁的日期菜單表單依序是：供應商下拉（只列使用中、未刪除）→「今日便當」單選群組（這家每道便當「名稱 · $價格」，最後是「其他」）→ 菜單名稱、價格。當天仍只有一道菜單，學生不選餐，大家吃一樣的；便當清單只幫忙填表，送出的仍是 `SetDayMenu`（名稱、價格、供應商與供應商目前名稱），Rules 不檢查菜名是否在清單裡。

Given no vendor is chosen yet
When the menu form is shown
Then there is no bento group, the name and price fields are disabled, and the hint says 「先選供應商，就會列出這家的便當。」.

Given an admin chooses a vendor
When the vendor has bentos
Then only that vendor's bentos and 「其他」 are listed with none picked; picking a bento fills its name and price, which stay editable; editing either value afterwards marks 「其他」 instead (the edited values are kept); picking 「其他」 clears the name and price for a temporary menu; typing without a pick also counts as 「其他」.

Given an admin chooses a vendor without bentos
When the bento group is shown
Then 「其他」 is its only option and is already picked.

Given an admin changes the vendor
When the previous vendor's bento or typed values are in the form
Then the pick, the name and the price are cleared, so one vendor's menu is never saved under another.

Given a day that already has a menu
When the form loads
Then its vendor is chosen and the matching bento (same name and price) is picked, otherwise 「其他」 with the saved name and price; when that vendor is deleted or inactive, no vendor is chosen, the name and price stay empty, and a warning says 「原供應商「{菜單上的店名}」已無法選用，請改選」, so the old vendor cannot be saved again.

Given an admin picks a day in 「複製上週菜單」
When the form is filled
Then that vendor is chosen and the bento with the same name and price is picked, otherwise 「其他」 with the copied name and price.

### Vendor Management

Given an admin creates a vendor with name and phone
When the vendor is saved
Then it appears in the active vendor list (via `filterActiveVendors`) and can be selected for today's menu.

Given any vendor that is not deleted, including one in use by a configured menu (P1, 2026-12-17)
When an admin presses 「刪除」 and confirms the danger dialog 「刪除 {名稱}（{編號}）？刪除後不能復原，編號也不能再用。已設定的菜單與舊訂單照舊顯示當時的店名。」
Then the vendor becomes a tombstone (`deleted = true`, `status` unchanged) with no reason asked, leaves the vendor list and the menu vendor dropdown, and its ID can never be reused; days whose menu already names it keep taking orders from their snapshot.

There is no deactivate action any more: the edit form has no status select and saving keeps the current status.

#### 便當清單（P2，2026-12-17）

每家供應商可以記錄 0 至 10 道便當（名稱＋價格），方便開帳時挑選；它不是日帳來源，交易仍以當天菜單的快照為準。

Given an admin creates or edits a vendor
When the 「便當」 section is shown
Then it lists one row per bento with 「第 N 道便當名稱」 and 「第 N 道便當價格」 and a 「刪除第 N 道便當」 button; with no rows it says 「還沒有便當，可以不填；開帳時仍可自己輸入菜單。」; 「新增便當」 adds an empty row and is disabled at 10 rows with the hint 「最多 10 道便當，已達上限。」.

Given an admin submits the vendor form
When a bento name is empty or longer than 100 characters after trimming, a price is not a whole number from 1 to 1,000,000, or two names are the same after trimming
Then the page shows 「第 N 道便當名稱必須為 1 至 100 個字元。」, 「第 N 道便當價格必須是 1 至 1,000,000 的整數。」 or 「便當名稱「…」重複，同一家供應商的便當名稱不能相同。」 and sends nothing; otherwise it sends the trimmed names and integer prices in order (an empty list is valid).

Given vendors are listed
When the vendor table is shown
Then its 「便當」 column lists each bento as 「名稱 $價格」 joined by 「、」 (for example 「雞腿便當 $90、排骨便當 $85」), or 「—」 when there is none. 「恢復使用」 keeps the list; a vendor saved before P2 has no list and shows 「—」 until it is saved again.

Given a vendor is inactive (only older data has one)
When an admin views the vendor list
Then it shows an 「已停用」 badge and offers 「恢復使用」 (back to active, every other field unchanged) besides 「編輯」 and 「刪除」, and the menu vendor dropdown still excludes it.

Given an admin edits a vendor phone number
When viewing old transaction or settlement records
Then historical rows still show the vendor snapshot (`vendorNameSnapshot`) captured at transaction time via `createMenuSnapshot`.

### Menu Catalog

Given an admin creates a catalog item with name, default price, and default vendor
When they promote it via `promoteCatalogItemToTodayMenu`
Then today's menu is prefilled from the catalog item (businessDate, itemName, price, vendorId, vendorNameSnapshot, catalogItemId) and remains editable before save.

`MenuCatalogItem` supports: itemId, name, defaultPrice, defaultVendorId, category, imageUrl, description, status, createdAt, updatedAt, revision.

## 技術約束

- Vite 8 + React 19 + TypeScript 6 + Zustand 5.
- Price fields use integer TWD only. No floating-point currency.
- Phase 1 requires one active primary lunch menu per business date. Multi-item cart is out of scope.
- Menu/vendor records must be plain serializable data for Zustand persistence and Firebase mapping.
- Historical transactions store `MenuSnapshot` via `createMenuSnapshot`: menuNameSnapshot, menuPriceSnapshot, vendorIdSnapshot, vendorNameSnapshot.
- Image handling is URL/path metadata only. Binary upload/storage is out of scope.
- Vendor ids and catalog item ids must be stable; UI list keys must not use array index.
- Test chain: `npx tsc --noEmit`, `npm run lint`, `npx vitest run`, `npm run build`.

## 原型型別（原 `domain/menu.ts`，P1 已刪除；僅供歷史參考）

```ts
export type RecordStatus = 'active' | 'inactive';

export interface Vendor {
  vendorId: string;
  name: string;
  phone: string;
  note: string;
  status: RecordStatus;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface TodayMenu {
  businessDate: string;
  itemName: string;
  price: number;
  vendorId: string;
  vendorNameSnapshot: string;
  catalogItemId?: string;
  updatedAt: string;
  revision: number;
}

export interface MenuCatalogItem {
  itemId: string;
  name: string;
  defaultPrice: number;
  defaultVendorId?: string;
  category: string;
  imageUrl?: string;
  description?: string;
  status: RecordStatus;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface MenuSnapshot {
  menuNameSnapshot: string;
  menuPriceSnapshot: number;
  vendorIdSnapshot: string;
  vendorNameSnapshot: string;
}

export interface MenuValidationResult {
  valid: boolean;
  errors: string[];
}
```

## 與其他模組的介面

### 輸入

- Active business date from [訂餐契約](2026-10-16-cloud-orders-contract.md) / app date context.
- Vendor and catalog edits from admin UI.
- Historical reference checks from [日結契約](2026-10-17-cloud-day-close-contract.md).

### 輸出

- `TodayMenu` for POS order preview and transaction creation.
- `Vendor` records for admin CRUD and display.
- `MenuCatalogItem` records for reusable future menu setup.
- Menu/vendor snapshots (`MenuSnapshot`) for transactions and daily settlements.

### 依賴關係

- [訂餐契約](2026-10-16-cloud-orders-contract.md) depends on active today's menu price/name/vendor to compute order transactions.
- [日結契約](2026-10-17-cloud-day-close-contract.md) depends on snapshots for historical reporting and settlement.
- Firebase layer depends on flat serializable menu/vendor rows and stable ids.

## 不在本模組範圍

- Multi-item cart and checkout; Phase 1 remains one primary lunch item.
- Inventory, vendor billing, or purchase order management.
- Binary image upload/storage.
- Payment provider integration.
