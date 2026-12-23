# 日期與供應商契約：營業日、每日菜單、開帳現金與供應商

這份契約定義 `EnsureDay`、`SetDayMenu`、`SetOpeningCash`、`SaveVendor`、`RemoveVendor` 五個命令，以及「菜單與開帳」和「供應商」兩頁。提交、序號與回執的共用規則見[後端 spec](2026-10-13-free-production-backend-spec.md) §6；補開帳、差額原因與補記見[日結契約](2026-10-17-cloud-day-close-contract.md)。

## 共用規則

- 每個營業日只有一道晚餐菜單，學生不選餐。菜單目錄、圖片、多餐購物車、庫存與供應商請款不在範圍。
- 交易保存當下的菜單與供應商快照。之後改菜單、改供應商或刪除供應商，都不改寫既有交易與舊日期。
- 所有命令走同一個 `commitCommand`：先讀後寫、回執不可改、head `seq` +1、目標 `revision` +1、完整前後快照、伺服器操作者與時間、現金影響為 0。正規化、回執解碼、備份重播、寫入器與 Rules 必須一致。
- `EnsureDay` 接受上線日（`goLiveDate`）起的任何日期，包含未來；只建立空白、未開帳的 open 營業日，不重設已存在的日子。
- 文字長度以原字元計算；價格是新臺幣整數。

## 讀取資料

讀取結果都經過嚴格解碼，時間是 ISO 字串。

```ts
interface CloudVendorRecord {
  vendorId: string; name: string; phone: string; note: string;
  status: 'active' | 'inactive'; deleted: boolean;
  menuItems: Array<{ name: string; price: number }>;  // 舊文件沒有這個欄位時讀成 []
  createdAt: string; revision: number; lastCommandId: string; updatedAt: string;
}
interface CloudDayMenuRecord {
  businessDate: string; itemName: string; price: number; vendorId: string;
  vendorNameSnapshot: string; updatedAt: string; revision: number;
  inheritedFromDate: string | null;
}
interface CloudDayRecord {
  dayId: string; status: 'open' | 'closed' | 'reopened'; revision: number;
  menu: CloudDayMenuRecord | null; openingCash: number | null;
  openedBy: string | null; openedAt: string | null;
  totals: CloudDayTotalsRecord; lastSettlementRevision: number;
  lastCommandId: string; updatedAt: string;
}
interface CloudDayTotalsRecord {
  activeTransactionCount: number; bentoCount: number; otherMealCount: number;
  mealTotal: number; retainedReceipts: number; cashierIncome: number; cashierExpense: number;
  accountRefunds: number;
}
interface CloudDayVendorSnapshot {
  dayId: string;                 // 要求的日期，沒給就是 selectionDate
  selectionDate: string;         // 使用中租約 updatedAt 的台北日期
  day: CloudDayRecord | null;    // null：伺服器還沒有這個營業日
  vendors: CloudVendorRecord[];  // 未刪除的供應商，含舊資料的 inactive
  seq: number; datasetId: string; goLiveDate: string;
}
interface CloudLastWeekMenuItem {
  dayId: string; itemName: string; price: number; vendorId: string;
  vendorName: string;            // 供應商目前的名稱
}
```

`selectionDate` 來自伺服器寫入的租約時間，不用瀏覽器時鐘，也不用 `dataHead.updatedAt`。租約時間可能還停在昨天：讀取照樣回傳那個日期，但新的 `SetDayMenu` 會被拒，直到租約更新成今天。畫面要重新載入，不可悄悄改掉已凍結命令的 `selectionDate`。

## 讀取規則

入口是 `createCloudDayVendorRepository(db, options)`（`frontend/src/firebase/cloudDayVendorRepository.ts`）。

- `loadSnapshot(targetDayId?)`：只從伺服器讀目標日、全部供應商，以及前後的租約與 head；不掃描較早的日子。日期早於上線日或格式不對回 `INVALID_INPUT`。
- 供應商每頁 200 筆讀完整個集合，**上限 500 份文件，已刪除的也算**。先嚴格解碼每一份文件（含已刪除的），再濾掉已刪除。超過上限回 `INCOMPLETE_SNAPSHOT`，讀取期間 head 或租約日期變動回 `STALE_SNAPSHOT`，格式不符回錯誤，不回傳部分名單。
- `readLastWeekMenus(dayId, vendors)`：只在按「複製上週菜單」時讀。
  - 「上週」是 `dayId` 所屬週（週一至週日）的前一個曆週，只取週一到週五；用日期字串計算，不用瀏覽器時鐘或時區。
  - 一次伺服器查詢，以文件 ID 範圍升冪、`limit(5)`。每一列都嚴格解碼，格式不符回 `UNSUPPORTED_SCHEMA`。
  - 沒有菜單的日子，以及供應商不存在、已刪除或非使用中的日子略過；其餘每天各列一筆，不合併。全部沒有時顯示「上週沒有菜單」，不再往前找。
  - 沒有 head 圍欄，因為清單只是填表建議，儲存仍由 `SetDayMenu` 檢查。其他餐點不複製。
- `findPreviousClosed`、`findOpeningContext`：開帳表單用，見日結契約 §11.2。

## 命令

`vendorId` 為 1–64 個字元，不含 `/`。每個命令的 `studentId` 都是 null；`reason` 除了帶差額原因的 `SetOpeningCash` 外都是 null。

| 命令 | targets | expectedRevisions | payload |
|---|---|---|---|
| `EnsureDay` | `{dayId}` | `{day: 0}` | `{businessDate: dayId}` |
| `SaveVendor` | `{vendorId}` | `{vendor: 0}` 新增；編輯為目前版本 | `{vendorId, name, phone, note, status, menuItems}` |
| `RemoveVendor` | `{vendorId}` | `{vendor: 目前版本}` | `{}` |
| `SetDayMenu` | `{dayId}` | `{day: 目前版本, headSeq: 讀取時的 seq}` | `{selectionDate, itemName, price, vendorId, vendorNameSnapshot, inheritedFromDate}` |
| `SetOpeningCash` | `{dayId}` | `{day: 目前版本}` | `{openingCash}` 或 `{openingCash, reason}` |

### SaveVendor

- 名稱 1–100 字、電話 0–100 字、備註 0–500 字；空字串代表清除。新增一律是 `active`。編輯保留 `createdAt`，已刪除的不能編輯。
- `menuItems` 是便當清單，0–10 道，每道恰為 `{name, price}`：名稱 1–100 字，價格 1–1,000,000 的整數。新命令必須帶這個欄位，寫入後供應商的清單等於 payload。清單只幫忙開帳時填表，不是帳務來源。
- **舊資料**：沒有 `menuItems` 的舊 `SaveVendor` 與 10 個欄位的舊供應商文件，讀取、回執復原與備份重播照原樣接受；下一次儲存才寫入清單。

### RemoveVendor

- 任何未刪除的供應商都能直接刪除，不需先停用，也不需理由，包含已設定在菜單中的。
- 刪除是標記：`deleted` 改為 true，只另外改 `revision`、`lastCommandId`、`updatedAt`；`status`、便當清單與其他欄位不變。不實際刪除文件，**編號不能再用**，再用同編號新增會被拒：「這個編號曾被使用（已刪除），請換一個。」
- 已設定它的菜單照舊用快照訂餐；它不能再被選為菜單供應商或編輯。
- **舊資料**：舊命令的 payload 是 `{reason}`（1–500 字，命令 `reason` 等於它），刪除前為 inactive。讀取、回執復原與備份重播兩種形狀都接受；新命令只接受 `{}`。

### SetDayMenu

- 營業日須為 open 或 reopened；未來日期可以預排，過去未關帳的日子也可以設定。
- 名稱 1–100 字，價格 1–1,000,000 的整數。供應商必須使用中、未刪除，且目前名稱等於 `vendorNameSnapshot`。
- `selectionDate` 必須是提交當時的台北今天；`headSeq` 必須等於提交前的 head `seq`。跨過午夜或讀取後資料有變動，都會被拒。
- 菜單 `revision` 從 1 起每次 +1；營業日只另外改 `revision`、`lastCommandId`、`updatedAt`，不動統計與開帳現金。
- **畫面只送直接設定**（`inheritedFromDate: null`）。沿用菜單的路徑（`inheritedFromDate` 是來源日期）保留在命令、Rules、回執與備份重播，供舊資料使用：來源日早於目標日且不晚於 `selectionDate`，名稱、價格、供應商與來源菜單相同，供應商仍使用中且沒有改名。

### SetOpeningCash

- 只能設台北今天，今天不早於上線日，營業日未關帳。金額 0–20,000 的整數，拒絕 `-0`。null 是尚未確認，0 是已確認為零元；沒有清回 null 的操作。
- 第一次確認寫入 `openedBy`、`openedAt`；之後改金額保留第一次的操作者與時間。
- 差額原因 `reason` 的條件見日結契約 §11.4；過去的日子用補開帳（日結契約 §10）。

## 回執與跨日

- `headSeq` 與 `selectionDate` 都進入命令指紋與回執。
- 已存在的 command ID 先比對回執，再檢查日期與 `headSeq`；回執的 `selectionDate` 對的是 `committedAt` 的台北日期，不是今天。新寫入的前置條件失敗，不影響舊回執有效。
- 同一 ID 用不同內容回 `INVALID_INPUT`。結果未知時用同一 ID 與原內容重試，不重查來源、不改 `selectionDate`；租約日期過期時重新載入，再建立新命令。

## 菜單與開帳頁

位置：「今日設定 › 菜單與開帳」。開帳現金表單見日結契約 §11.3。

- 菜單表單依序是供應商下拉（只列使用中、未刪除）→「今日便當」單選（這家每道便當「名稱 · $價格」，最後是「其他」）→ 菜單名稱、價格。Rules 不檢查名稱是否在便當清單裡。
- 還沒選供應商時沒有便當選項，名稱與價格停用，提示「先選供應商，就會列出這家的便當。」。
- 選了便當就帶入名稱與價格，仍可修改；改成別的值就視為「其他」並保留輸入值。選「其他」清空兩欄；沒選就輸入也算「其他」。沒有便當的供應商自動選「其他」。
- 換供應商時清掉選擇、名稱與價格，避免把前一家的菜單存到另一家。
- 已有菜單的日子：選好原供應商，名稱與價格都相同的便當就選那道，否則選「其他」帶入。原供應商已刪除或停用時不選任何供應商，名稱與價格留空，警示「原供應商「{菜單上的店名}」已無法選用，請改選」。
- 「複製上週菜單」選一天後，用同樣方式填入表單，仍可修改再儲存。
- 切換日期直接載入；有尚未送出的輸入先確認捨棄。

## 供應商頁

- 表格欄位：編號、名稱、便當、電話、備註、操作。便當以「名稱 $價格」用「、」連接，沒有就顯示「—」。
- 新增與編輯表單有便當區，每列是名稱、價格與刪除；最多 10 道，滿了停用「新增便當」。沒有便當可以不填。
- 送出前去掉名稱頭尾空白並檢查：名稱 1–100 字、價格 1–1,000,000 的整數、同一家不能有相同名稱；不合就指出是第幾道並且不送出。順序照畫面保留。
- 沒有「停用」。編輯保留目前狀態；舊資料的停用供應商顯示「已停用」，可「恢復使用」（其他欄位不變）、編輯或刪除，恢復前不能選為菜單供應商。
- 刪除前確認：「刪除 {名稱}（{編號}）？刪除後不能復原，編號也不能再用。已設定的菜單與舊訂單照舊顯示當時的店名。」

## 驗收

- Rules 與寫入器：Emulator `frontend/src/firebase/__tests__/cloudCommands.spec.ts` 與 `cloudDayVendorRepository.spec.ts`。至少涵蓋：缺少或多出寫入、偽造快照／操作者／時間／序號／版本、已關帳日、錯誤的 `selectionDate`、直接刪除文件、重用已刪除的編號、新舊兩種命令形狀、開帳 null 與 0、20,000 與 20,001、`-0`。
- 讀取：恰好 500 份與超過 500 份、格式不符、讀取期間變動。
- 畫面只在取得使用權後顯示；失去使用權時清除資料與未完成操作。成功以驗證過的回執為準；回執確認後重讀失敗，只重試讀取。
- 存取次數與運算式餘裕見 [Rules 預算](../../ops/p05-rules-budget.md)。
