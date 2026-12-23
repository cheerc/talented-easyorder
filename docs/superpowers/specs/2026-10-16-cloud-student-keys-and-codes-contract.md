# 學生契約：內部鍵、可改編號、帳戶維護與刪除

這份契約定義學生主檔、編號索引、學生相關命令，以及「學生」頁。提交、序號與回執的共用規則見[後端 spec](2026-10-13-free-production-backend-spec.md) §6，餘額算式見 §7.1。期初更正見[期初更正契約](2026-10-17-cloud-opening-correction-contract.md)，刷臉綁定見[刷臉訂餐契約](faceorder-handoff-spec.md)。

## 1. 設計原則

1. **內部鍵 `studentId`** 是客戶端建檔時產生的 UUID，永不改變。交易、命令與稽核都以它關聯學生，所以改編號、改名都不影響歷史交易與餘額。
2. **畫面編號 `studentCode`** 是使用者看到與輸入的編號（`001`–`999999`），可以改。`studentCodes/{studentCode}` 索引保證使用中與停用的帳戶之間不重複。
3. **歷史保留當時的樣子**：交易保存 `studentNameSnapshot`，之後改名不改寫舊交易。
4. **餘額只能由可稽核的命令改變**，沒有直接指定餘額的入口。要更正金額，到櫃台記收款、訂餐或退款。
5. **不實際刪除學生**：刪除是把狀態改成 `deleted`，文件留著供報表、查帳與備份使用。

## 2. 資料結構

### 2.1 學生主檔 `/students/{studentId}`

文件 ID 為 UUID；Rules 接受版本 1–8 的 UUID，系統建檔用 v4。

```ts
interface CloudStudentDoc {
  studentId: string;                          // 與文件 ID 相同
  studentCode: string;                        // 正規形式，如 "001"、"1000"
  displayName: string;                        // 1–100 字元
  aliases: string[];                          // 最多 10 個，各 1–100 字元
  status: 'active' | 'inactive' | 'deleted';
  openingBalance: {
    amount: number;                           // 整數，-1,000,000,000 .. 1,000,000,000
    asOfDate: string;                         // YYYY-MM-DD
    note: string;                             // 最多 500 字元
    createdAt: Timestamp;
  };
  currentBalance: number;                     // 整數
  createdAt: Timestamp;
  revision: number;                           // 從 1 起遞增
  lastCommandId: string;
  updatedAt: Timestamp;
}
```

| 狀態 | 意思 |
|---|---|
| `active` | 使用中 |
| `inactive` | 已停用，只來自舊資料。仍佔用編號，櫃台找得到，可以繳費與退款，不能訂新餐 |
| `deleted` | 已刪除，終局。編號釋出，不能再有任何異動 |

### 2.2 編號唯一索引 `/studentCodes/{studentCode}`

文件 ID 為正規形式的編號，內容為 `{ studentId, lastCommandId, updatedAt }`。文件 ID 的唯一性就是互斥鎖。已刪除的帳戶沒有索引，所以同一編號可以同時有一個已刪除的帳戶和一個新帳戶。

## 3. 編號正規化

建檔、改號與搜尋共用 `frontend/src/domain/student.ts`：

1. 去頭尾空白，全形數字轉半形。
2. 必須是整數，值在 1 至 999,999；拒絕 0、負數、小數與非數字。
3. 小於 1000 補零到 3 位（`5`、`05`、`0005` 都是 `005`）；1000 以上不補零（`001000` 是 `1000`）。
4. Rules 只接受正規形式：`^(00[1-9]|0[1-9][0-9]|[1-9][0-9]{2,5})$`。

## 4. 命令

所有學生命令的 `targets` 都是 `{ studentId }`，`businessDate` 為 null，現金影響為 0。除了 `CreateStudent`，`expectedRevisions` 都是 `{ student: 目前版本 }`。

### 4.1 CreateStudent

- `expectedRevisions`：`{ student: 0 }`；命令 `reason` 為 null。
- `payload`：`{ studentCode, displayName, aliases, openingBalance: { amount, asOfDate, note } }`。`asOfDate` 只能是上線日或台北今天。
- 學生頁固定送 `aliases: []` 與 `openingBalance: { amount: 0, asOfDate: goLiveDate, note: '' }`；要從非 0 開始，到櫃台記收款、訂餐或退款。
- 寫入 4 份文件：命令、`system/dataHead`、學生（`active`、`revision` 1、`currentBalance` 等於期初）、編號索引。編號已被使用就拒絕。

### 4.2 ChangeStudentCode

- `payload`：`{ studentCode, reason }`，`reason` 必填 1–500 字，命令 `reason` 等於它。使用中與已停用的帳戶都能改號；新舊編號相同會被拒。
- 寫入 5 份文件：命令、`system/dataHead`、學生（只改 `studentCode`、`revision`、`lastCommandId`、`updatedAt`）、建立新索引、刪除舊索引。
- **兩帳戶互換編號**不能一次完成，要借一個空號分三次：A 改成空號 → B 改成 A 的原編號 → A 改成 B 的原編號。

### 4.3 EditStudent 與 SetStudentStatus

- `EditStudent`：`payload` 帶 `displayName`、`aliases` 其中一個或兩個，至少一項真的改變；命令 `reason` 為 null。
- `SetStudentStatus`：`payload` 為 `{ status: 'active' | 'inactive', reason }`，狀態必須真的改變，`reason` 1–500 字。學生頁只用它把舊資料的停用帳戶「恢復使用」；停用的命令與 Rules 保留給既有資料與回執復原。
- 兩者都不能改 `studentCode`，編號索引不變。

### 4.4 DeleteStudent

- 條件：帳戶為 `active` 或 `inactive`，而且 `currentBalance == 0`。`payload` 為 `{ reason }`，1–500 字，命令 `reason` 等於它。
- 寫入 4 份文件：命令、`system/dataHead`、學生（只改 `status` 為 `deleted`、`revision`、`lastCommandId`、`updatedAt`）、刪除編號索引。編號、姓名、別名、餘額與期初保留在文件裡。
- 編號立即可以給新帳戶使用。
- **刪除是終局**，沒有復原命令。之後對它的訂餐、繳費、退款、交易更正／作廢／撤回、期初更正、改名、改號、改狀態、再刪除與刷臉綁定，寫入端與 Rules 都拒絕。
- 報表、帳戶歷史與備份仍讀得到已刪除的帳戶，舊交易照樣對得到它。備份重播把它的編號當成空號，索引只屬於現在使用這個編號的帳戶。

## 5. Rules

### 5.1 刪除編號索引的授權

`studentCodes/{code}` 是 client 唯一能刪除的正式帳務資料，只能由 `ChangeStudentCode` 或 `DeleteStudent` 在同一次提交中刪除（後端 spec §6.3）。

刪除時 `request.resource` 是 null，舊索引裡的 `lastCommandId` 又是過去的命令，所以 `studentCodeDeleteCommand` 從舊索引的 `studentId` 找到提交後的學生文件，用它的 `lastCommandId` 取得這次的命令，並要求：

- 命令是這次提交新建的（提交前不存在，`committedAt == request.time`），目標是同一個學生，而且 `before.student.studentCode` 就是被刪的編號。
- `ChangeStudentCode`：提交後的編號等於 `payload.studentCode`，且與被刪的編號不同。
- `DeleteStudent`：提交後的狀態是 `deleted`，學生文件上的編號不變。

### 5.2 存取次數

`ChangeStudentCode` 已用滿單次寫入 10 次與整筆 20 次的存取上限，不能再加任何 `get`／`exists`／`getAfter`。各命令的次數與運算式餘裕見 [Rules 預算](../../ops/p05-rules-budget.md)。

## 6. 前端

### 6.1 `cloudStudentRepository.ts`

- `listCloudStudents` 只從伺服器讀完整名單，**包含已刪除的帳戶**（報表與帳戶歷史要用），每頁 200 筆。讀取期間 head 變動回 `STALE_SNAPSHOT`；含快取或未確認寫入時回 `INCOMPLETE_SNAPSHOT`。
- **學生文件上限 500 份，已刪除的帳戶也算**。超過就回 `INCOMPLETE_SNAPSHOT`，不回傳部分名單，用到名單的頁面都會停住。
- 寫入都經過 `commitCommand`；結果未知時沿用原 command ID，見[未決命令復原契約](2026-10-21-cloud-command-recovery-contract.md)。

### 6.2 學生頁 `CloudStudentsPage`

- **名單**：不列已刪除的帳戶，依編號數值由小到大排序；可用編號、姓名或別名搜尋。狀態顯示使用中或已停用。
- **容量**：顯示「學生文件 N／500（含已刪除 M）」；達 450 份時警示接近上限，請操作員聯絡系統維護者。警示不會擋下新增；第 501 份仍寫得進去，之後名單就讀不出來（§6.1）。
- **新增**：只填學員編號與姓名。編號預填最小的可用號碼（已刪除帳戶的號碼算可用，已停用的不算）。編號已被使用時，送出前就提示「學員編號 {編號} 已存在。」。
- **編輯**：改姓名與別名。別名可用換行、逗號、頓號或分號分隔。
- **改編號**：輸入新編號與必填原因；已被使用時顯示使用者姓名，並提示互換要借空號分步進行（§4.2）。
- **已停用的帳戶**：提供「恢復使用」（必填原因）與「刪除帳號」。
- 畫面沒有停用、期初欄位、更正期初與缺號列。

### 6.3 刪除帳號流程

確認視窗先重讀帳戶與刷臉綁定，顯示目前餘額、將退款金額、將移除的綁定數，並警示「刪除後此帳戶的交易不能再更正，要更正請先處理」。理由必填 1–500 字。按下「確認刪除」後依序：

1. 重讀名單。餘額與視窗顯示的不同時不送出任何操作，顯示新餘額並要求再按一次。
2. 餘額為負：先收款才能刪除。刷臉綁定超過 100 個：先到刷臉頁處理。
3. 餘額為正：以 `CreateRefund` 全額退款，記在今天，所以今天的營業日必須已建立且未關帳。
4. 逐一移除刷臉綁定，再重讀確認沒有剩下。
5. 送出 `DeleteStudent`。

任何一步失敗或中斷，帳戶都還在；再按一次會重讀伺服器狀態，從還沒完成的步驟繼續。

### 6.4 搜尋學生

櫃台與刷臉綁定共用 `filterStudents`（`frontend/src/components/ui/studentSearch.ts`）：空白不列任何人；比對編號、姓名、別名的部分文字，編號完全相同的排第一；已刪除的帳戶不出現。清單最多顯示 10 筆。
