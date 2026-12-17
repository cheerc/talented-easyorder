# 供應商：直接刪除、便當清單、開帳時選供應商帶出菜單 執行計畫

> 本計畫只放在 `plan/vendor-menu` 分支，不併入 `main`；全部 phase 合併後連同分支刪除（CLAUDE.md）。

- Base：`main` `5495239`
- 授權來源（Owner 對話，2026-12-17）：
  - 「現在發現供應商的部分「編輯/停用/恢復」的功能，我也想要比照學生資料那樣，可以刪除，不需要停用跟恢復」
  - 「供應商刪除不需要理由」
  - 「菜單跟供應商綁定在一起的吧？我本來的設想是每天開帳的時候，先選供應商再自動跳出該供應商的菜單」
  - 選擇做法 2（一家多道，開帳時挑）：「一家可能有多種便當可以選，但也有可能當天要開帳時，可以有一個其他選項，點下去可以輸入臨時菜單。每天小朋友不選餐點的，大家都統一吃一樣的」
  - 另三項先前提出的建議（刪除後編號不重用、舊的已停用供應商可恢復或刪除、菜單用過的供應商不擋刪除），Owner 回覆時只改了「理由」一項，本計畫依建議寫成裁決 R2、R4、R5，Owner 可隨時推翻。
  - 合併授權：Owner 的常設規則「在審查通過、CI 全綠後合併 easyorder 的 PR」。部署不在本計畫，由 Owner 自行執行。
- 範圍：只改 `cheerc/talented-easyorder`。FaceOrder 不讀 `vendors`，訂單只用當日菜單快照，本計畫不改 FaceOrder、訂餐、報表、日結。

## 1. 目標

1. 供應商可以直接刪除：不用先停用、不用填理由。畫面拿掉「停用」，也不再有狀態選單。
2. 每家供應商可以存一份便當清單（名稱＋價格，最多 10 道）。
3. 「菜單與開帳」頁的日期菜單改成：先選供應商 → 列出這家的便當與「其他」→ 選便當就帶入名稱與價格（仍可改）；選「其他」就自己輸入臨時菜名與價格。當天仍只有一道「今日餐點」，學生不選餐。

## 2. 範圍與排除

**納入**

- `RemoveVendor` 改為：使用中或已停用都可刪、payload 沒有理由（`{}`）、`command.reason == null`（P1）。
- 供應商文件與 `SaveVendor` payload 新增 `menuItems`（P2）。
- 供應商頁：拿掉狀態選單與「停用」；每列「編輯」「刪除」，舊資料的已停用供應商另有「恢復使用」（P1）；編輯表單加便當清單（P2）。
- 日期菜單表單改成先選供應商再選便當／其他（P3）。
- 同 PR 更新 backend spec 與 `menu-vendor-management-spec.md`；最後一個 docs PR 更新 handoff（P4）。

**排除**

- 一天多道菜、學生自己選餐（Owner 選做法 2）。`SetDayMenu`、`days.menu`、`CreateOrder`、交易快照、報表、日結、FaceOrder 全部不動。
- 真的刪除 `vendors/{id}` 文件、讓編號可重用：見 R2。
- 拿掉 `SaveVendor` 的 `status` 欄位或 `inactive` 值：只拿掉畫面入口（R4）。
- 「複製上週菜單」照舊保留（R7）。
- 便當清單的圖片、排序拖拉、跨供應商共用便當。
- `firebase-production` 與任何部署。

## 3. 現況（以 `5495239` source 為準）

- `vendors/{vendorId}`：10 個欄位 `vendorId, name, phone, note, status(active|inactive), deleted, createdAt, revision, lastCommandId, updatedAt`（`firestore.rules:204-216` `validVendor`；`frontend/src/firebase/firestoreSchema.ts:130-142`）。`vendorId` 是使用者輸入的文件 ID。
- `SaveVendor`：建立或更新，payload `vendorId,name,phone,note,status`（`firestore.rules:635-707`；`frontend/src/domain/cloudCommandSchema.ts:345-358, 700-723, 1922-1940`）。建立時文件不能已存在（含已移除的墓碑），所以移除過的編號永遠不能再用（`cloudCommandRepository.ts` `供應商 ID 已存在或曾使用；不得重用`）。
- `RemoveVendor`：payload `{reason}`（1–500 字，`command.reason == payload.reason`；實際生效的是 `p07CommandEnvelope` `firestore.rules:316-318`，`validRemoveVendor` 走它（`:716`）；`commandEnvelope` `:283-285` 的清單也列了 RemoveVendor，但 RemoveVendor 不經過它），只能對 `status == 'inactive'` 且未刪除的供應商，結果 `deleted = true`（`firestore.rules:709-750`、`:2248-2254` `vendorUpdateCommand`；`cloudCommandSchema.ts:359-365, 707-709, 1942-1951`；`cloudCommandRepository.ts` RemoveVendor 分支）。spec §6.1 表格寫「移除須先停用」。
- 供應商只被兩處用到：
  - `SetDayMenu` 直接設定與沿用兩條路徑都 `get` 供應商文件，要求 `validVendor`、`status == 'active'`、`deleted == false`、`vendorNameSnapshot == vendor.name`（`firestore.rules:774-833`）。
  - 訂單只存當日菜單的 `vendorIdSnapshot`／`vendorNameSnapshot`（`firestore.rules:912-913`），不讀供應商文件；報表、CSV、查帳只顯示快照。
- 命令正規化：`cloudCommandSchema.ts:654` `normalizeEnabledCommandInput` 同時服務新輸入（`cloudCommandRepository.ts:867, 1073`、`cloudDayVendorRepository.ts:274, 281`）與已存回執（`decodeEnabledCommandDoc` `cloudCommandSchema.ts:2209`、`sameCommandSemantics` `:2139`、`cloudCommandRepository.ts:426, 804`、`cloudBackup.ts:161`），本身不知道是哪一種。回執解碼另外在 `:2174-2181` 要求 RemoveVendor 的 `reason` 是字串、`:2217-2221` 要求等於 `payload.reason`。
- 契約文件：`docs/superpowers/specs/2026-10-15-cloud-day-vendors-contract.md:89, 105, 111-112, 143` 與 backend spec §3.1 F4（`:44`「停用才可移除」）、§6.1 表格（`:134`）。
- 讀供應商文件的 decoder 有三處，都要求剛好 10 個欄位：`cloudCommandRepository.ts:312` `decodeVendor`、`cloudDayVendorRepository.ts:358` `decodeVendor`、`cloudCommandSchema.ts:1053` `validateReceiptVendor`；備份的 vendor projection 只檢查部分欄位（`cloudBackup.ts:218-223`），payload 欄位表 `:515`。
- 畫面：`CloudDayVendorsPage.tsx`。`view === 'vendors'` 是供應商頁（表格、「編輯／停用／恢復」、已停用才有「移除」與理由欄，`:1722-1800`）；`view === 'day'` 是「菜單與開帳」頁，日期菜單卡（`CloudDayMenuForm`）與開帳現金卡並排（`:1625-1720`）。`CloudDayVendorForm` 編輯模式有狀態選單（`CloudDayVendorForms.tsx:102-115`）。日期菜單表單是菜名、價格、供應商下拉（只列使用中）＋「複製上週菜單」（`CloudDayVendorForms.tsx:130-300`）。
- `frontend/src/domain/menu.ts` 是 prototype 留下的領域函式，只有 `src/domain/__tests__/{menu,vendorMaintenance}.test.ts` 與 `fixtures.ts` 在用。
- Rules expression 上限每份文件 1,000（`firestore.rules:153-155` 註解：學生 10 個別名每次檢查約 100 個 expression，所以拆出 `validStudentCore`）。`docs/ops/p05-rules-budget.md:178`：直接設定 `SetDayMenu` 的 command-create 規則餘裕只有 +10 個 `pad10`（+20 失敗），沿用路徑最壞案例 `P07.9a` 的 day 規則 +20（+30 失敗）。這兩條都會讀供應商文件。
- 容量：`docs/ops/p16-storage-footprints.json:60-66` 存 SaveVendor／RemoveVendor 的命令位元組，`cloudCapacityStorage.spec.ts:185-190` 要求量測結果與檔案完全相同（CI `ci.yml:198`）。

## 4. 設計裁決（Ruling）

- **R1 沿用 `RemoveVendor`，不新增 command kind。** 仍是墓碑（`deleted = true`），清單與選單都排除已刪除的。只放寬條件：`before.status` 可為 `active` 或 `inactive`，`after.status == before.status`（狀態不變，只改 `deleted`）。不新增 kind，就不用動 kind 數量、權限矩陣覆蓋表與容量表的 kind 清單。
- **R2 刪除後編號不重用。** 編號就是 `vendors/{id}` 文件 ID；舊的 `days.menu.vendorId` 與交易 `vendorIdSnapshot` 指向它。允許重用會讓舊菜單（例如「複製上週菜單」）接到新店家。畫面在新增時若撞到已刪除的編號，顯示「這個編號曾被使用（已刪除），請換一個」。
- **R3 刪除不用理由（Owner）。** 新的 `RemoveVendor` payload 是 `{}`、`command.reason == null`；`commandEnvelope` 與 `p07CommandEnvelope` 都不再對 `RemoveVendor` 要求理由。舊的命令（payload `{reason}`、`command.reason` 為字串）已經存在資料與備份裡：前端回執驗證、備份 decode／replay 必須**兩種都接受**（舊形狀：`reason` 1–500 字且 `command.reason == payload.reason`；新形狀：payload `{}` 且 `command.reason == null`）。Rules 只驗證新寫入，所以只接受新形狀。
- **R4 「停用」只拿掉畫面。** 編輯表單不再有狀態選單，`SaveVendor` 更新時送回目前的 `status`。舊資料中已停用的供應商照舊顯示「已停用」，列上有「恢復使用」（`SaveVendor`，`status: 'active'`，其他欄位不變）與「刪除」。`SaveVendor` 的 `status` 欄位、`inactive` 值與 Rules 不動。
- **R5 不擋刪除。** 今天或未來日期的菜單用到這家也可以刪：已存的 `days.menu` 與訂單是快照，照常訂餐、日結。之後要改那天的菜單時，下拉選單不會有這家，須改選別家（與現在停用供應商的行為相同）。確認對話框寫明這點。
- **R6 便當清單存在供應商文件上。** 新欄位 `menuItems`：list，0–10 項，每項恰為 `{name, price}`，`name` 字串 1–100 字，`price` 整數 1–1,000,000（與 `days.menu.price` 同範圍）。不另開 collection：便當只是開帳時的建議，日帳的權威仍是 `days.menu`，單一文件可讓 `SaveVendor` 一次寫完、備份照舊由 vendor projection 帶走。上限 10 是為了 Rules expression 預算（見 §5.2），Owner 若需要更多再評估。同一家內名稱不可重複只由畫面檢查，Rules 不檢查。
- **R7 日期菜單仍是一道。** `SetDayMenu` 完全不改：選便當或「其他」都只是幫忙填表，送出的仍是 `itemName, price, vendorId, vendorNameSnapshot`。Rules 不檢查送出的菜名是否在便當清單裡（「其他」本來就不在清單裡）。「複製上週菜單」保留：挑選後選中那家供應商；若名稱與價格剛好等於清單中某道便當就選那道，否則選「其他」並帶入名稱、價格。
- **R8 舊文件沒有 `menuItems`。** 已存在的供應商文件是 10 個欄位。不做資料遷移：Rules 與所有 decoder 接受「10 欄、沒有 `menuItems`」或「11 欄、有合法 `menuItems`」兩種；decoder 把缺少視為 `[]`。新的 `SaveVendor`（建立、更新、恢復使用）一律寫入 `menuItems`，所以文件在第一次被儲存後就變成 11 欄。`RemoveVendor` 不改 `menuItems`（有就照舊、沒有就照舊沒有）。
- **R9 `SaveVendor` payload 新增 `menuItems`。** 新命令一律帶 `menuItems`（Rules 要求 `exactMap(payload, [...6 keys])`、`vendorAfter.menuItems == payload.menuItems`）。舊命令沒有這個鍵：前端回執驗證、備份 payload 欄位表把它列為 optional；replay 時舊命令的 after 沒有 `menuItems` 也合法。
- **R10 版面不大改。** 「菜單與開帳」頁已經是日期菜單卡與開帳現金卡在同一頁；本計畫只改日期菜單卡的表單內容，不搬卡片、不合併送出按鈕（兩者是不同 command，各自保留結果確認與復原）。
- **R12 新舊形狀分兩個正規化入口。** `normalizeEnabledCommandInput` 只接受新形狀（RemoveVendor payload `{}`；SaveVendor payload 必帶 `menuItems`），所有新輸入照舊走它，舊形狀在交易前就回 `INVALID_INPUT`，不會送到 Rules 才被拒。新增 `normalizeStoredCommandInput`（或同一函式加只供內部使用的模式參數），額外接受舊形狀，只由讀已存命令的地方呼叫：`decodeEnabledCommandDoc`、`sameCommandSemantics`、`cloudCommandRepository.ts:426, 804`、`cloudBackup.ts:161`。stored 模式只放寬驗證、不改值：不替舊 SaveVendor payload 補 `menuItems`、不刪舊 RemoveVendor 的 `reason`，因為 `cloudBackup.ts:164-166` 要求正規化後的 payload 與原紀錄相同，fingerprint 也由正規化後的 payload 計算（`cloudCommandSchema.ts:2120-2134`）。R8 的「缺少視為 `[]`」只適用於供應商文件，不適用於命令 payload。實作時以 `rg normalizeEnabledCommandInput` 再盤點一次，pending journal 讀回本機待確認命令的路徑若會遇到升級前留下的舊形狀，走 stored 模式只做查詢、不重送。
- **R13 不為 `menuItems` 加索引豁免。** 設計上限 20 家 × 10 道，索引項目很少；`firestore.indexes.json` 不動，避免多一項要部署的設定。
- **R11 清掉 `domain/menu.ts` 的死碼。** 該檔只剩測試在用，而且內容（停用後才能刪、catalog）與新規則衝突。P1 刪除 `domain/menu.ts` 與只測它的 `menu.test.ts`、`vendorMaintenance.test.ts`，`fixtures.ts` 中只為它存在的型別一併移除；若實作時發現有非測試引用，改為只刪不再成立的函式並在 PR 說明。

## 5. 資料與 Rules 契約（durable contract；P1、P2 同 PR 更新 backend spec §5 表格、§6.1 表格、§9 相關描述與 `menu-vendor-management-spec.md`）

### 5.1 `RemoveVendor`（P1）

- `commandEnvelope`（`firestore.rules:283-285`）：從需要理由的 kind 清單拿掉 `RemoveVendor`（`SetStudentStatus`、`ChangeStudentCode`、`DeleteStudent` 不變）。
- `p07CommandEnvelope`（`firestore.rules:316-318`）：一律 `command.reason == null`（刪掉 `RemoveVendor` 的例外分支）；同步更新 `firestore.rules:847-849` 註解。
- `validRemoveVendor`：`exactMap(command.payload, [])`（或 `command.payload == {}`，取 expression 較少者）；刪掉理由相關條件；`vendorBefore.status in ['active','inactive']`、`vendorBefore.deleted == false`；`vendorAfter.status == vendorBefore.status`、`vendorAfter.deleted == true`；其餘欄位比對照舊。
- `vendorUpdateCommand` 的 RemoveVendor 分支：同上放寬 `before.status`、`after.status == before.status`、payload `{}`、`command.reason == null`；`affectedKeys().hasOnly(['deleted','revision','lastCommandId','updatedAt'])` 不變（所以 `menuItems` 不能被刪除命令改動）。
- 前端：`cloudCommandSchema.ts` 依 R12：新輸入的 RemoveVendor payload 只能是 `{}`，stored 模式另外接受舊的 `{reason}`。回執解碼 `:2174-2181` 把 RemoveVendor 從「reason 必為字串」清單移出，改為：payload 有 `reason` 時 `raw.reason` 必須等於它，payload 是 `{}` 時 `raw.reason` 必須是 null；`:2217-2221` 同步。回執驗證（`:1910-1951`）依 payload 形狀決定 `expectedReason`；`before.status` 接受 active／inactive、`after.status == before.status`；原本逐欄比對（`:1944-1949`）改為 `equalExcept(before, after, ['deleted','revision','lastCommandId','updatedAt'])` 加上兩邊鍵集合相同，讓之後新增的 `menuItems` 也被綁住。`cloudCommandRepository.ts` RemoveVendor 分支：條件改為未刪除即可、`status` 不變、`reason: null`。`cloudDayVendorRepository.ts` `RemoveVendorInput` 拿掉 `reason`。
- 備份：`cloudBackup.ts:515` `RemoveVendor: { required: [], optional: ['reason'] }`；replay／decode 經同一個回執驗證，兩種形狀都過；竄改（例如新形狀卻 `command.reason` 非 null、舊形狀 reason 不一致、after 改了名稱）fail closed。

### 5.2 `menuItems`（P2）

- Rules：
  - 拆出 `validVendorCore(vendor, vendorId)`：現有 10 欄檢查，但改為接受 `exactMap(vendor, 10 keys)` 或 `exactMap(vendor, 11 keys) && vendor.menuItems is list && vendor.menuItems.size() <= 10`（不檢查每一項的內容）。
  - `validVendorMenuItems(items)`：`items is list && items.size() <= 10`，再以 `items.size() <= i || validVendorMenuItem(items[i])` 展開 i = 0..9；`validVendorMenuItem(item)`：`exactMap(item, ['name','price'])`、`name is string`、長度 1–100、`price is int`、1–1,000,000。
  - `validVendor` = core ＋（沒有 `menuItems` 或 `validVendorMenuItems`）。用在 `vendors` 的 `allow create` 與 `allow update` 的 after；`allow update` 的 before 與 `SetDayMenu` 兩條路徑改用 `validVendorCore`（before 已在寫入時驗過；`SetDayMenu` 只需要 status、deleted、name，避免每次設定菜單都付十道便當的 expression）。
  - `validSaveVendorCommon`：`exactMap(command.payload, ['vendorId','name','phone','note','status','menuItems'])`、`command.payload.menuItems is list`、`vendorAfter.menuItems == command.payload.menuItems`。不在命令規則逐項驗證：同一個原子提交裡 `vendors` 文件規則會完整驗證 `vendorAfter.menuItems`，兩者相等即證明 payload 合法，命令建立規則（所有 kind 共用的派送入口，`firestore.rules:1319` 起）不多付約 100 個 expression。
  - 註解寫明：`exactMap` 只是 `hasOnly`（`firestore.rules:58-60`），不檢查鍵是否齊全；「10 欄或 11 欄」成立是靠後面逐欄存取在缺欄時拒絕。
  - `vendorUpdateCommand` SaveVendor 分支的 `affectedKeys().hasOnly([...])` 加 `'menuItems'`。
  - Expression 預算：逐項驗證只出現在 `vendors` 文件規則的 after（約 10×12 個 expression）。`SetDayMenu` 兩條路徑改用 `validVendorCore`，但 core 多了「10 欄或 11 欄」的分支，而直接設定的 command-create 規則只剩 +10 個 `pad10`。P2 依 `docs/ops/p05-rules-budget.md` 的 probe 方法重新量測並更新該文件：SaveVendor 建立／更新（10 道、名稱各 100 字）的 vendor 與 command 規則、直接 `SetDayMenu` command-create、`P07.9a` 的 day 規則，後兩者使用 11 欄、10 道便當的供應商。任何一條降到 0 以下就先縮小 core 的分支（例如改成 `vendor.size() in [10, 11]` 加 `!('menuItems' in vendor) || vendor.menuItems is list`）或降低便當上限並回報 Owner，不得放寬其他檢查。
  - 存取次數不變（沒有新的 `get`）。
- 前端型別與 decoder：`firestoreSchema.ts` `CloudVendorDoc` 加 `menuItems?: { name: string; price: number }[]`；`cloudCommandRepository.ts` `decodeVendor`、`cloudDayVendorRepository.ts` `decodeVendor`（`CloudVendorRecord` 加 `menuItems`，缺少時 `[]`）、`cloudCommandSchema.ts` `validateReceiptVendor` 都接受 10 或 11 欄並驗證每一項。`cloudCommandRepository.ts` SaveVendor 建立／更新寫入 `menuItems: payload.menuItems`。`cloudCommands.ts` `SaveVendor` payload 型別加 `menuItems`。`cloudCommandSchema.ts` `normalizePayload('SaveVendor')`：`menuItems` 在新輸入為必填；回執（`:1922-1940`）：payload 有 `menuItems` 時要求 `after.menuItems` 相等，沒有時要求 after 也沒有；`equalExcept` 的例外清單加 `menuItems`。
- 備份：`cloudBackup.ts:515` `SaveVendor: { required: [...5 keys], optional: ['menuItems'] }`；vendor projection 檢查（`:218-223`）接受有或沒有 `menuItems`，有時須為合法清單；還原寫回的供應商文件照 after snapshot 原樣。`restoreReport.ts`、`restoreVerify.ts` 只算文件數，不需改；若 `restoreVerify` 有逐欄比對供應商，P2 同步。
- 容量：`cloudCapacityStorage.spec.ts` 的 SaveVendor 場景改成帶 10 道（名稱 100 字）的最大清單，重新產生 `docs/ops/p16-storage-footprints.json`；`cloudCapacity.spec.ts` 存取次數不變。若 `capacityGate` 的 fixed bytes 因此改變，同步 `docs/ops/p16-capacity-gate.json` 與 `capacityGate.test.ts`，PR 附數字 diff。

## 6. Phase 規劃（1 phase = 1 PR）

每個 PR：RED commit 只加會失敗的測試（經真正入口），GREEN commit 才放實作；PR body 依 `.github/PULL_REQUEST_TEMPLATE.md` 記錄 base／head SHA、RED／GREEN commit、實跑命令與輸出、CI run、未執行項目、未部署。指令都在 `frontend/` 下執行，Emulator 只用 `demo-easyorder`，測試資料一律合成。實作開始時以 `rg "RemoveVendor|SaveVendor|'inactive'|移除|停用" frontend/src frontend/e2e docs/ops docs/superpowers/specs` 再盤點，PR 列出全部觸及點。

### P1　供應商直接刪除（不用理由）、拿掉停用

**改動**

- `firestore.rules`：§5.1。
- `frontend/src/domain/cloudCommands.ts`（RemoveVendor payload 型別）、`cloudCommandSchema.ts`、`firebase/cloudCommandRepository.ts`、`firebase/cloudDayVendorRepository.ts`、`firebase/cloudBackup.ts`：§5.1。
- 畫面（`CloudDayVendorsPage.tsx`、`CloudDayVendorForms.tsx`）：
  - 編輯表單拿掉狀態選單；送出時 `status` 用目前值。
  - 列上按鈕：「編輯」、「刪除」；`status === 'inactive'` 另有「恢復使用」。拿掉「編輯／停用／恢復」與「移除」、理由欄。
  - 「刪除」開 `ConfirmDialog`（`variant="danger"`、預設焦點在取消）：「刪除 {名稱}（{編號}）？刪除後不能復原，編號也不能再用。已設定的菜單與舊訂單照舊顯示當時的店名。」
  - 狀態欄：只有已停用顯示「已停用」徽章，使用中不顯示（或整欄拿掉、改在名稱旁標示；以 `docs/FRONTEND-UI-STYLE.md` 為準）。
  - 說明（HelpTip）改寫，拿掉停用、移除、恢復的敘述。
  - 新增時撞到已刪除編號的錯誤訊息（R2）：repository 回 `INVALID_INPUT` 時，畫面若在已讀到的實體文件中找到該編號且已刪除，顯示專用訊息；否則照舊。若現有讀取不保留已刪除文件，改為只調整 repository 錯誤訊息文字，不額外讀取。
- R11：刪除 `domain/menu.ts` 與相關測試。
- 容量：`helpers/kindScenario.ts:96-98` 改新形狀後，RemoveVendor 命令位元組改變；重新產生 `docs/ops/p16-storage-footprints.json`，以 `capacityGate.test.ts:223-228` 核對 `docs/ops/p16-capacity-gate.json`，PR 附數字 diff。
- spec：`2026-10-17-cloud-day-close-contract.md:143`（拿掉「RemoveVendor 除外」）；`2026-10-15-cloud-day-vendors-contract.md:89, 105, 111-112, 143`（RemoveVendorInput 拿掉 reason、envelope reason 為 null、可刪使用中、舊理由形狀保留相容）；backend spec §3.1 F4（`:44`）改為「逐筆建立、編輯、直接刪除；舊資料的停用供應商可恢復使用或刪除」；backend spec §6.1 表格 `SaveVendor／RemoveVendor` 列改為「revision、防整陣列覆寫；刪除不需先停用、不需理由（舊命令的理由保留相容）」；§5 表格 vendors 列不變（P2 才加欄）；`menu-vendor-management-spec.md` 更新刪除規則（取代「hard delete is blocked … offers deactivate instead」那段）。

**驗收**

1. 持有者對使用中、已停用的供應商各送新的 `RemoveVendor`（payload `{}`）成功：`deleted == true`、`status` 不變、其他欄位不變、seq 前進 1。
2. 拒絕：payload 帶 `reason`、`command.reason` 非 null、已刪除的再刪、偽造 after（改名稱、改 status、`deleted` 仍 false）、非持有者／無租約／maintenance。
3. 已刪除的供應商不能被 `SetDayMenu` 選用、不能被 `SaveVendor` 更新（照舊）；用到它的既有菜單日照常 `CreateOrder`（快照）。
4. 回執與備份：舊形狀 `RemoveVendor`（有理由、刪除前已停用）的命令鏈與新形狀的命令鏈都能 decode／replay；竄改 fail closed（新形狀卻帶理由、舊形狀理由不一致、after 改了名稱或其他欄位）。舊形狀命令經 `exportCloudBackup` 與 `verifiedReceipt`（同 commandId 復原）都驗證通過。
5. 新輸入帶舊形狀（payload `{reason}`）在交易前回 `INVALID_INPUT`，Firestore 沒有寫入。
6. 畫面：供應商頁沒有「停用」「狀態」選單；使用中供應商可直接刪除（確認後送出、結果未知時顯示確認中不重送）；已停用供應商有「恢復使用」與「刪除」；編輯儲存不改 status。

**測試（RED → GREEN）**

- `src/firebase/__tests__/cloudRulesMatrix.spec.ts`（`RemoveVendor` allow／deny；`rulesMatrix.ts`／`helpers/kindScenario.ts` 的場景改為新形狀）：驗收 1–3 的 Rules 部分。
- `src/firebase/__tests__/cloudCommands.spec.ts`（既有 vendor 案例改新形狀，另加使用中直接刪除）：驗收 1、3、5 經 `commitCommand` 入口。
- 其他帶舊 RemoveVendor 形狀、CI 會跑到的測試一起改：`cloudCommandRepository.failure.spec.ts:622`、`helpers/kindScenario.ts:96-98`、`cloudRulesMatrix.spec.ts:356`、`cloudCapacityStorage.spec.ts`（足跡檔）。SaveVendor 呼叫在 P1 不動（P1 的 normalizer 仍以 `exactKeys` 拒絕多出的鍵），留到 P2。
- `src/firebase/__tests__/cloudDayVendorRepository.recovery.test.ts` 與 `cloudDayVendorRepository.spec.ts`：`removeVendor` 入口、同 commandId 復原。
- `src/domain/__tests__/cloudCommandSchema.dayVendor.test.ts`：兩種 payload 形狀、回執驗證。
- `src/firebase/__tests__/cloudBackup.spec.ts`：驗收 4。
- `src/components/cloud/CloudDayVendorsPage.test.tsx`、`CloudDayVendorForms.test.tsx`：驗收 6。
- `e2e/cloud-day-vendors.spec.ts`（與其他用到停用／移除供應商的 e2e，例如 `scenarios.spec.ts`、`helpers/scenarios.ts`、`cloud-keyboard.spec.ts`，以 rg 盤點）：改為直接刪除流程。

### P2　供應商便當清單

**改動**

- `firestore.rules`、型別、decoder、repository、備份、容量：§5.2。
- `cloudDayVendorRepository.ts` `SaveVendorInput` 加 `menuItems`；恢復使用與編輯都送目前清單。
- 畫面：
  - `CloudDayVendorForm`（新增與編輯）加「便當」區：每列名稱＋價格（整數字串，送出前檢查 1–1,000,000）、刪除這列；「新增便當」按鈕，滿 10 道時停用並提示上限；同名（去頭尾空白後相同）不可送出。可以 0 道。
  - 供應商表格加「便當」欄，列出名稱與價格（例如「雞腿便當 $90、排骨便當 $85」），沒有就顯示「—」。
- spec：`2026-10-15-cloud-day-vendors-contract.md:84-88, 111`（`SaveVendorInput` 與 payload 加 `menuItems`）；backend spec §5 表格 vendors 列加 `menuItems`（0–10 道 `{name, price}`，開帳選菜用，不是日帳來源）、§6.1；`menu-vendor-management-spec.md` 加便當清單段落。

**驗收**

1. 建立供應商時帶 0、1、10 道便當成功；更新清單（增、刪、改價）成功，`vendors` 文件 `menuItems` 與 payload 相同。
2. 拒絕：11 道、名稱空白或 101 字、價格 0／1,000,001／小數／字串、項目多欄位、payload 缺 `menuItems`（新輸入在交易前就回 `INVALID_INPUT`；Rules 也拒）、after 與 payload 不同、`RemoveVendor` 改了 `menuItems`（Rules 與回執驗證都拒）。
3. 舊的 10 欄供應商文件：照常被 `SetDayMenu` 選用、被讀取為 `menuItems: []`、被 `RemoveVendor` 刪除（仍為 10 欄）、被 `SaveVendor` 更新後變 11 欄。
4. 備份：含舊形狀 `SaveVendor`（沒有 `menuItems`）與新形狀的命令鏈可匯出、decode、replay、還原驗證；舊形狀命令經 `exportCloudBackup` 與 `verifiedReceipt` 都驗證通過（payload 原樣、fingerprint 相符）；竄改 fail closed。
5. Expression 預算：10 道、名稱 100 字的建立與更新在 Emulator 提交成功；`P07.9a` 與直接 `SetDayMenu` 用 11 欄、10 道便當的供應商提交成功；`p05-rules-budget.md` 記錄新量測的餘裕。
6. 畫面：可新增、修改、刪除便當列；超過上限、同名、價格不合法時有訊息且不送出。

**測試（RED → GREEN）**

- SaveVendor 呼叫沒有 `menuItems`、P2 後會回 `INVALID_INPUT` 的測試全部補上：`faceOrderConsumer.spec.ts:2195`、`helpers/r02Scenario.ts:138`（cloudRestore 與 cloudRulesMatrix 共用）、`cloudCapacityHistory.spec.ts:164`、`cloudCapacity.spec.ts:391`、`cloudCommandRepository.failure.spec.ts:611`、`helpers/kindScenario.ts:96`、`cloudDayVendorRepository.recovery.test.ts`；實作時以 `rg "SaveVendor|saveVendor" frontend/src frontend/e2e` 盤點其餘。
- `cloudRulesMatrix.spec.ts`（驗收 1–3 的 Rules 部分）、`cloudCommands.spec.ts`（驗收 1、3、5 經 `commitCommand`）、`cloudDayVendorRepository.spec.ts`（讀到 `menuItems`、舊文件為 `[]`）、`cloudCommandSchema.dayVendor.test.ts`、`cloudBackup.spec.ts`、`cloudRestore.spec.ts`（驗收 4）、`cloudCapacityStorage.spec.ts` 與容量表、`CloudDayVendorForms.test.tsx`、`CloudDayVendorsPage.test.tsx`、`e2e/cloud-day-vendors.spec.ts`（建立帶兩道便當的供應商）。

### P3　日期菜單：先選供應商，再選便當或「其他」

**改動**

- `CloudDayMenuForm`：
  - 順序：供應商下拉（只列使用中、未刪除）→ 便當選項（radio 群組：這家每道便當「名稱 · $價格」，最後一個是「其他」）→ 菜單名稱、價格輸入。
  - 選便當：帶入名稱與價格到輸入框，仍可修改（修改後不再標示為該道便當，視同「其他」）。選「其他」：清空名稱與價格讓使用者輸入。這家沒有便當時只有「其他」並預選。
  - 換供應商：清掉便當選擇與名稱、價格（若名稱、價格是使用者自己打的，仍清掉；避免把 A 家的菜存成 B 家）。
  - 已有菜單的日期：載入時選中該供應商；若名稱與價格等於清單中某道就選那道，否則選「其他」並帶入。該供應商已刪除或停用時，供應商不預選，並顯示「原供應商「{快照名稱}」已無法選用，請改選」。
  - 「複製上週菜單」照 R7。
  - 說明文字改寫：「先選供應商，再選今天的便當；清單裡沒有的就選『其他』自己輸入。今天的菜單只有一道，大家吃一樣的。」
- `CloudDayVendorsPage.tsx`：把目前選定供應商的 `menuItems` 傳給表單（`activeVendors` 已在 snapshot 內，不新增讀取）；`menuDraft` 增加選中的便當（或「其他」）狀態，草稿未送出提醒（改日期時的 ConfirmDialog）照舊涵蓋。
- 不改 `SetDayMenu`、Rules、備份。
- spec：`menu-vendor-management-spec.md` 與 backend spec §3.1 F3 描述（「菜單表單提供…」）改成先選供應商再選便當／其他。

**驗收**

1. 選供應商後只出現這家的便當與「其他」；選便當帶入名稱與價格；選「其他」可自行輸入；送出的 `SetDayMenu` 內容正確（含 `vendorNameSnapshot`）。
2. 換供應商會清掉前一家的菜；沒有便當的供應商只有「其他」。
3. 已設定菜單的日期重新進來時，選項還原正確；原供應商已刪除時有提示且不能直接儲存舊供應商。
4. 複製上週菜單：符合清單的選中那道，不符合的選「其他」並帶入。
5. 鍵盤操作與既有 `cloud-keyboard` 流程不退步。

**測試（RED → GREEN）**

- `CloudDayVendorForms.test.tsx`、`CloudDayVendorsPage.test.tsx`（驗收 1–4）。
- `e2e/cloud-day-vendors.spec.ts`：建立帶便當的供應商 → 菜單與開帳頁選供應商 → 選便當 → 儲存 → 櫃台訂餐看到該菜名與價格；另一條走「其他」。`cloud-keyboard.spec.ts` 與其他用到菜單表單的 e2e（`helpers/scenarios.ts` 等）依新表單調整。

### P4　交接文件（docs-only）

- `docs/DEVELOPMENT-HANDOFF.md`「目前接手點」：記錄 P1–P3 已合併、Rules 有變更且**尚未部署**、Rules 與前端要一起部署到 `firebase-test`；`docs/PROJECT-STATUS.md` 對應一行。
- 只做 diff、連結、路徑核對，不宣稱跑過 app 測試。

## 7. 驗證命令（P1–P3 依變更範圍選用，PR 記錄實跑結果）

```
npm run lint
npm run build
npx vitest run
npm run test:cloud-rules-matrix
npm run test:cloud-backup
npm run test:cloud-restore      # P1、P2
npm run test:cloud-capacity     # P1、P2
npx firebase emulators:exec --project demo-easyorder --only firestore "EASYORDER_REQUIRE_CLOUD_COMMANDS=true npx vitest run src/firebase/__tests__/cloudCommands.spec.ts src/firebase/__tests__/cloudCommandRepository.failure.spec.ts src/firebase/__tests__/cloudPendingJournal.spec.ts --no-file-parallelism"
npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only firestore "EASYORDER_REQUIRE_FACE_BRIDGE=true npx vitest run src/firebase/__tests__/faceBridgeRules.spec.ts src/firebase/__tests__/faceBridgeRepository.spec.ts src/firebase/__tests__/faceOrderConsumer.spec.ts --maxWorkers=1"
npx firebase emulators:exec --project demo-easyorder --only firestore "EASYORDER_REQUIRE_CLOUD_DAY_VENDORS=true npx vitest run src/firebase/__tests__/cloudDayVendorRepository.spec.ts --no-file-parallelism"
npm run test:e2e                # 本機若無法完整執行，以 CI e2e 彙總為準並在 PR 註明
```

App project TypeScript baseline 以 CI 為準；Vitest 中 Emulator-only suite 的 skip 不算通過。

## 8. 風險

1. **Expression 預算**（P2）：便當逐項檢查是 Rules 中最貴的新項目。以 §5.2 的 core／full 拆分與 Emulator 最大值測試控制；超限時降低上限並回報 Owner。
2. **新舊命令形狀並存**（P1、P2）：回執與備份必須兩種都接受，Rules 只接受新的。漏改任何一個 decoder 會讓既有備份無法匯出或還原，所以 P1、P2 都要有「舊形狀命令鏈」的備份與還原測試。
3. **部署順序**：P1、P2 改 Rules。新前端搭舊 Rules 會被拒（例如刪除沒有理由、SaveVendor 多了 `menuItems`）；舊前端搭新 Rules 也會被拒。Rules 與前端必須一起部署（handoff 註明），Owner 部署前不要在兩個版本間混用。
4. **已刪除供應商的菜單日**（R5）：當天照常營運；之後要改那天菜單須改選別家。確認對話框與日期菜單卡的提示已說明。

## 9. 完成定義

P1–P4 皆以 squash merge 合併到 `main`，每個 PR 經獨立 review（讀 `REVIEW.md` 與變更區域 `CLAUDE.md`）無未解 🔴、required CI 全綠；計畫分支刪除；回報 Owner 需要一起部署的 Rules 與前端。部署與實機驗收由 Owner 執行。
