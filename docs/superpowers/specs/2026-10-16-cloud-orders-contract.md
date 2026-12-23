# 訂餐契約：F1 今日餐點與其他餐點（`CreateOrder`）

本契約寫訂餐的資料、命令、讀取與 F1 畫面。共用的帳務邊界、Rules 與算式以[後端規格](2026-10-13-free-production-backend-spec.md)為準；同一個 F1 頁面上的其他操作見[繳費與櫃台收支](2026-10-16-cloud-payments-cash-contract.md)、[退款](2026-10-16-cloud-refund-contract.md)、[更正與撤回](2026-10-16-cloud-transaction-mutations-contract.md)、[未決命令復原](2026-10-21-cloud-command-recovery-contract.md)。

## 1. 設計原則

1. **只用伺服器資料**：名冊、菜單、交易與日統計一律由伺服器讀取，寫入以伺服器收據為準。沒有本機帳務 store，也沒有練習資料 fallback。
2. **內部鍵與畫面編號分開**：交易與命令只用學生 UUID（`studentId`）。操作員輸入、掃碼與搜尋用正規化編號 `studentCode`（`001`–`999999`），由已載入的名冊對到 UUID。換編號不影響歷史交易。
3. **原子提交**：一筆訂餐由 `commitCommand` 在同一交易內寫完五份文件（§3），缺一不可。
4. **兩種餐點**：
   - **今日餐點（`mealKind: 'bento'`）**：帶入當日菜單的品名、單價、供應商與菜單版次。當日沒有菜單就不能訂。
   - **其他餐點（`mealKind: 'other'`）**：操作員輸入品名與金額，`menuRevision` 為 `null`。當日沒有菜單也可以訂。
5. **不用過期數值入帳**：菜單、學生或營業日的版次已在伺服器變動時，以 `REVISION_CONFLICT` 中止，請操作員依最新價格與餘額重新確認。
6. **帳務原則**：
   - 停用帳戶不能新增餐點，已刪除帳戶不能有任何異動；畫面與 Rules 都擋。
   - 零收款合法，欠款（負餘額）合法。
   - 當天已有訂餐時，加訂前要再確認一次（§5.3）。
   - 送出中防連按；失去使用權時立即遮罩並清空資料。
7. **顯示偏好**：套用 `easyorder-ui-tweaks` 的主題與字級（body `data-theme`／`data-scale`），主題在操作員選單切換。

## 2. 資料結構

### 2.1 交易文件 `/transactions/{transactionId}`

四種 `type` 共用同一組 24 個欄位，不多不少。下表寫欄位意義與 `CreateOrder` 建立時的值；其他種類的值見各自的契約。

```ts
export interface CloudTransactionDoc {
  transactionId: string;                 // 交易 UUID，與文件 ID 相同
  studentId: string;                     // 學生 UUID；櫃台收支為 '__cashier__'
  businessDate: string;                  // 台北營業日 YYYY-MM-DD
  type: 'order' | 'payment' | 'expense' | 'refund'; // 訂餐為 'order'
  mealKind: 'bento' | 'other' | null;    // 非訂餐為 null
  mealPrice: number;                     // 餐點單價，整數 0 .. 1,000,000
  paidAmount: number;                    // 當筆實收，整數 0 .. 1,000,000
  amount: number;                        // 訂餐為 paidAmount - mealPrice
  studentNameSnapshot: string;           // 建立時的學生姓名（1–100 字元）
  menuNameSnapshot: string;              // 今日餐點為菜單品名，其他為 ''
  menuPriceSnapshot: number;             // 今日餐點為菜單單價，其他為 0
  vendorIdSnapshot: string;              // 今日餐點為供應商 ID，其他為 ''
  vendorNameSnapshot: string;            // 今日餐點為供應商名稱，其他為 ''
  otherItemName: string | null;          // 其他餐點為品名（1–100 字元），其他為 null
  status: 'active' | 'voided';           // 建立時為 'active'；作廢只改此欄，不刪文件
  revision: number;                      // 建立時為 1，每次更正或作廢加 1
  createdAt: Timestamp;                  // 伺服器時間 request.time，之後不變
  createdSeq: number;                    // 等於建立命令的 seq，之後不變
  operatorUid: string;                   // 建立者 UID，之後不變
  operatorEmail: string;                 // 建立者 Email，之後不變
  sourceDevice: 'pc';                    // 新寫入固定為 'pc'
  note: string;                          // 備註，0–500 字元
  lastCommandId: string;                 // 最後一次異動的 commandId
  updatedAt: Timestamp;                  // 最後一次異動的伺服器時間
}
```

### 2.2 營業日文件 `/days/{YYYY-MM-DD}`

訂餐對 `totals`（8 欄）的影響：

```ts
activeTransactionCount: before.activeTransactionCount + 1,
bentoCount: before.bentoCount + (mealKind === 'bento' ? 1 : 0),
otherMealCount: before.otherMealCount + (mealKind === 'other' ? 1 : 0),
mealTotal: before.mealTotal + mealPrice,
retainedReceipts: before.retainedReceipts + paidAmount,
// cashierIncome、cashierExpense、accountRefunds 不變
```

另外 `revision + 1`、`lastCommandId = commandId`、`updatedAt = request.time`；`status`、`menu`、`openingCash` 等其餘欄位不變。

### 2.3 學生文件 `/students/{studentId}`

- `currentBalance = before.currentBalance + paidAmount - mealPrice`，範圍 `-1,000,000,000 .. 1,000,000,000`。
- `revision + 1`、`lastCommandId = commandId`、`updatedAt = request.time`；其他欄位都不能改。

## 3. 命令 `CreateOrder`

- `targets`：
  ```ts
  {
    transactionId: string;               // 新建交易 UUID
    studentId: string;                   // 目標學生 UUID
    dayId: string;                       // 營業日 YYYY-MM-DD
  }
  ```
- `expectedRevisions`：
  ```ts
  {
    transaction: 0;                      // 代表新建
    student: number;                     // 學生目前 revision (>= 1)
    day: number;                         // 營業日目前 revision (>= 1)
  }
  ```
- `payload`：
  ```ts
  {
    mealKind: 'bento' | 'other';
    mealPrice: number;                   // 0 .. 1,000,000；bento 必須等於菜單單價
    paidAmount: number;                  // 0 .. 1,000,000
    menuRevision: number | null;         // bento 必須等於當日菜單版次；other 為 null
    otherItemName: string | null;        // bento 為 null；other 為 1–100 字元
    note: string;                        // 0–500 字元
  }
  ```
- `cashEffect`：
  ```ts
  {
    before: 0,
    after: paidAmount,
    delta: paidAmount,
    reasonKind: paidAmount > 0 ? 'collection' : 'none',
    refundAmount: 0
  }
  ```
- **營業日條件**：台北今天，或有補登標記的過去日（[日結契約 §12](2026-10-17-cloud-day-close-contract.md)）；營業日文件已存在、狀態為 open 或 reopened、不早於 `goLiveDate`，也不早於學生的期初日。已關帳回 `DAY_CLOSED`。
- **冪等**：`commandId` 與 `transactionId` 在備妥訂單時各產生一次並凍結，查詢與重試都沿用同一組。同一 `commandId` 搭配不同內容時，以 `INVALID_INPUT` 拒絕，不會再寫一筆。
- **一次原子寫入 5 份文件**：
  1. `commands/{commandId}`（create：收據）
  2. `system/dataHead`（update：`seq + 1`、`lastCommandId`、`updatedAt`）
  3. `days/{dayId}`（update：§2.2）
  4. `students/{studentId}`（update：§2.3）
  5. `transactions/{transactionId}`（create：§2.1）

## 4. Rules 與讀取

### 4.1 存取次數

各文件與整筆 commit 的次數見[後端規格 §6.3](2026-10-13-free-production-backend-spec.md)，量法見 [Rules 預算](../../ops/p05-rules-budget.md)。補登日的訂餐已用滿整筆 20 次上限，命令文件也用滿單份 10 次上限；改這條路徑的 Rules 不能再多一次 `get`／`exists`／`getAfter`。

### 4.2 運算式上限

合法的最大 payload（姓名 100 字、品名 100 字、備註 500 字、最大金額）必須能成功寫入，不觸發 Firestore 每份文件 1,000 個運算式的上限；由 Emulator 測試把關。

### 4.3 讀取（`loadSnapshot`）

- **權限**：只有目前使用權持有者能 `get`／`list` 交易，`list` 有筆數上限；交易不可刪除，只能經更正類命令修改。
- **查詢**：`where('businessDate', '==', 營業日)`、`orderBy('createdAt')`、`orderBy(documentId())`，每頁最多 200 筆，單日上限 2,000 筆，超過回 `INCOMPLETE_SNAPSHOT`。複合索引在 `firestore.indexes.json`。
- **今天是哪一天**：取伺服器租約 `updatedAt` 的台北日期，不用瀏覽器時鐘。
- **一致性**：依序讀 `dataHead`、租約、營業日、名冊與交易分頁，讀完再核對租約日期與 `dataHead`。資料集、`seq` 或日期前後不同回 `STALE_SNAPSHOT` 並重讀，不拼湊兩個時間點的資料。
- **補登日清單**讀不到時，今天的工作照常，只提示補登日清單無法載入。
- **嚴格解碼**：每筆交易依 Rules 的欄位與型別解碼，四種 `type` 都接受；欄位不符回 `UNSUPPORTED_SCHEMA`。
- **對帳**：學生交易必須指向存在的學生，交易加總必須等於 `day.totals` 的 8 欄；任一不符回 `RECONCILIATION_FAILED`，畫面不顯示任何數字。份數直接取 `day.totals`。
- **自己的命令完成後**：收據的 `seq` 恰為畫面 `seq + 1` 時，只重讀該命令改到的學生、營業日與交易；否則整份重讀。閒置時收到其他裝置的新收據，走同一條更新路徑（[後端規格 §8](2026-10-13-free-production-backend-spec.md)）。

## 5. F1 畫面

### 5.1 餐點份數

- 頁首固定顯示兩格：「今日餐點・{菜單品名}」與「其他餐點」的份數；0 也顯示。未設定菜單時品名為「未設定」。
- 補登日把「今日餐點」改稱「當日餐點」。
- 當日尚未建立營業日或沒有菜單時，顯示前往「菜單與開帳（F3）」的操作卡。

### 5.2 搜尋、掃碼與選取

- 搜尋框（F1 聚焦）接受編號或掃碼（先正規化再比對）、中英文姓名與別名；上下鍵選擇，Enter 確認。
- 選取後顯示姓名、編號與目前餘額。
- 停用帳戶顯示「已停用」，自動切到繳費模式，並提示「此帳戶已停用，禁止新增餐點；仍可繳費或退款。」
- 已刪除帳戶不出現在搜尋與最近帳戶；從其他入口選到時只能查看當日交易，不能訂餐、繳費、退款或更正。

### 5.3 訂餐與加訂確認

- **今日餐點（Q）**：預設模式，帶入菜單品名與單價。沒有菜單時停用並說明原因。
- **其他餐點（R）**：品名必填 1–100 字元，單價為 0–1,000,000 的整數。
- **實收金額**：空白視為 0，0–1,000,000 的整數；即時顯示預估結餘＝目前餘額＋實收金額−餐點單價。
- **備註**：最多 500 字。
- **加訂確認**：該學生當天已有任何有效訂餐時，按「確認登記」會先跳出「{學生姓名} 今天已訂 {N} 份餐點，確定要再加訂 1 份嗎？」
  - 操作者點擊「確認加訂」後才正式送出命令。焦點預設在「取消」，直接按 Enter 是取消，避免誤加。
- **補登日**：日期選單可切到有補登標記的過去日，畫面常駐補登提示。補登日可以訂餐、繳費與記櫃台收支；不能退款、撤回或「取消訂餐並退還現金」。
- **快捷鍵**：Q 今日餐點、R 其他餐點、W 繳費、E 付款明細、A 櫃台收支（未選學生時）、F1 搜尋、Esc 取消。

### 5.4 最近帳戶

- 列出今日有交易之帳戶，依有效交易的建立時間排序，最新的在前；更正舊列不改變順序。
- 摘要：「今日餐點 N」、「其他餐點 M」、「今日餐點 N・其他餐點 M」；沒有訂餐的帳戶顯示「僅繳費」、「僅退款」或「繳費・退款」。
- 作廢的列不計入，已刪除的帳戶不列出。點擊即選取該帳戶。

### 5.5 付款明細（E）

- 標題「{姓名} 今日付款明細」，列出該學生當日每筆交易的時間、項目、餐費、收款、退款與修改按鈕。
- 品名一律取自交易快照（`menuNameSnapshot`、`otherItemName`），缺值時不補預設品名。
- 合計：今日餐費、今日收款、今日退款、帳戶餘額。作廢的列以刪除線保留，不計入合計。
- 這裡只看當日；過去的交易到「查帳與歷史更正（F5）」查。

### 5.6 送出與結果確認

- 送出中停用按鈕，防止連按送出多張。
- 伺服器收據確認後才顯示成功（例如「已確認 001 王小明 訂餐完成」），清空輸入並回到搜尋。
- **結果不明**：送出 10 秒內只停用按鈕並顯示進度條；滿 10 秒或結果不明時，顯示「結果確認中，勿重新收款」與原命令編號，並鎖住輸入。
  - 「查詢原命令結果」只查收據，不送出。
  - 「以原編號重試原操作」只在成功查詢且查無收據、沒有送出或重試仍在進行、也不在維護中時才出現；沿用原 `commandId` 與原內容。
  - 已確認入帳但資料重讀失敗時，只提供「重新載入已確認資料」。
- **重新整理或換人後**的確認見[未決命令復原契約](2026-10-21-cloud-command-recovery-contract.md)。
- **明確失敗**（`REVISION_CONFLICT`、`INVALID_INPUT` 等）：重讀資料並保留輸入，請操作員重新確認。
- **失去授權**（`LEASE_LOST`、`UNAUTHORIZED`、`ACCESS_BUSY`）：立即遮罩，清空記憶體中的資料與輸入。
