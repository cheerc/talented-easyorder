# 日結契約：關帳、重開、補登與關帳後補記

這份契約定義營業日怎麼關帳、重開、補開帳、補登過去的日子、關帳後補記，以及帳務異常怎麼算。集合與命令總表、金額算式、日期生命週期見[後端 spec](2026-10-13-free-production-backend-spec.md) §5、§6.1、§7.1、§7.4；為什麼這樣決定見[決策紀錄](../../decisions.md)。

**用語對照**：畫面用語「補登」＝程式／資料中的 backfill（`StartBackfill`、`backfillDays`、`backfilled`）；識別字、command kind、collection 與 testid 不改名。「補開帳」（`BackfillOpeningCash`）與「關帳後補記」（`RecordPostCloseEntry`）是另外兩個概念，畫面用語不同，不可混用。

## 1. 範圍

| 命令 | 用途 | 章節 |
|---|---|---|
| `CloseDay`、`ReopenDay` | 關帳、重開 | §2–§6 |
| `BackfillOpeningCash` | 過去的日子補開帳 | §10 |
| `SetOpeningCash` | 今天開帳（主要規則見[日期與供應商契約](2026-10-15-cloud-day-vendors-contract.md)）；本契約只管差額原因 | §11.4 |
| `StartBackfill` | 把過去的日子標為補登中 | §12、§13 |
| `RecordPostCloseEntry` | 在已關帳的日子補記櫃台收支 | §15 |

## 2. 規則

1. 狀態只走 `open → closed → reopened → closed → …`，只有 `CloseDay` 和 `ReopenDay` 能改營業日狀態。
2. **CloseDay**：營業日為 open 或 reopened、開帳現金已確認（`openingCash` 不是 null）、日期不晚於台北今天。
   - `expectedCash = openingCash + retainedReceipts + cashierIncome − cashierExpense − accountRefunds`（spec §7.1；Rules、寫入器、回執與備份共用同一算式）。
   - `countedCash` 為 0 至 1,000,000,000 的整數。`payload.expectedCash` 只用來確認操作員看到的數字，必須等於 Rules 由當日統計算出的值。
   - `countedCash ≠ expectedCash` 時 `note` 必填（1–500 字）；相同時可空白。命令的 `reason` 固定為 null。
   - 有補登標記的日子另有對齊條件（§14）。
3. **ReopenDay**：營業日須為 closed；`reason` 必填 1–500 字，命令 `reason` 等於 `payload.reason`。
4. 已關帳的營業日，交易（建立、更正、作廢、取消、撤回、退款、櫃台收支）、菜單、開帳現金與期初更正一律被拒，寫入器回 `DAY_CLOSED`。
5. 這兩個命令的現金影響固定為 0；不改 `totals`、菜單或開帳現金。
6. 關帳與交易同時送出時，兩者都寫同一份營業日文件並各自帶 `expectedRevisions.day`，所以只會得到「交易先入帳、關帳因版本衝突失敗」或「關帳先完成、交易被拒」。

## 3. 命令

- `targets`：`{ dayId, settlementRevision }`，`settlementRevision = 營業日 lastSettlementRevision + 1`。
- `expectedRevisions`：`{ day, settlement }`，`day ≥ 1`，`settlement = 目前的 lastSettlementRevision`。
- `payload`：CloseDay `{ countedCash, note, expectedCash }`，補登日另帶 `alignWithDayId`（§14）；ReopenDay `{ reason }`。
- 共用欄位：`businessDate == dayId`、`studentId == null`、`reason`（CloseDay 為 null，ReopenDay 為原因）。
- `before`：`{ head, day, previousSettlement }`，`previousSettlement` 是第 n−1 版（第 1 版時為 null）。`after`：`{ head, day, settlement }`。

## 4. 日結版本文件 `days/{dayId}/settlements/{n}`

固定 15 個欄位，建立後不可改、不可刪：

| 欄位 | 內容 |
|---|---|
| `dayId`、`revision` | 營業日與版號 n（文件 ID 為 `String(n)`） |
| `status` | `closed` 或 `reopened` |
| `totals` | 當下營業日 8 欄統計 |
| `openingCash`、`expectedCash` | 當下開帳現金與 spec §7.1 應有現金 |
| `countedCash`、`difference` | 關帳為實點與 `countedCash − expectedCash`；重開為 null |
| `note` | 關帳為說明，重開為重開原因 |
| `actorUid`、`actorEmail` | 操作者 |
| `sourceSeq`、`committedAt` | 命令序號與伺服器時間 |
| `previousRevision` | n − 1 |
| `lastCommandId` | 建立這一版的命令 |

## 5. 原子寫入與 Rules 分工

一次 commit 寫 4 份文件：`system/dataHead`、`days/{dayId}`、`days/{dayId}/settlements/{n}`、`commands/{commandId}`。任何一份缺漏或不合規則，整批拒絕。

- 命令（`validDaySettlementCommand`）：持有人與租約、命令信封、targets／expectedRevisions、§2 的狀態與金額規則、零現金影響，並把 `before`／`after` 快照綁到實際文件（含第 n−1 版）。
- 營業日（`dayCloseCommand`）：只改 `status`、`lastSettlementRevision`、`revision`、`lastCommandId`、`updatedAt`；檢查狀態轉換與版號 +1。
- 日結版本（`settlementCreateCommand`）：整份文件等於由命令與 `before.day` 算出的固定內容；路徑版號等於 `targets.settlementRevision`。`update`、`delete` 一律拒絕；讀取只限目前持有人。

本契約的命令檢查大多巢狀放在 `validCommandCreate` 的最後一個 operand 內，不新增頂層 `||`，以免吃掉其他命令的運算式餘裕。各命令的存取次數與運算式餘裕見 [Rules 預算](../../ops/p05-rules-budget.md)。

## 6. Client 與備份

- `cloudCommandSchema.ts`：命令正規化、解碼與回執驗證；`settlementExpectedCash` 與 `decodeSettlementDoc` 由寫入器、讀取與備份共用。
- `cloudCommandRepository.ts`：寫入前檢查營業日版本、日結版號、狀態、開帳現金、未來日期與應有現金是否變動；讀第 n−1 版並確認第 n 版不存在。
- `cloudDayCloseRepository.ts`：日結的讀取與寫入入口。`read(dayId)` 由伺服器讀營業日與完整版本 1..n（最多 200 版）；數量、連續性或狀態不符、讀取期間 head 變動都 fail closed。
- 備份：每一版以實際路徑 `days/{dayId}/settlements/{n}` 保存；重播檢查第 n 版尚不存在、`before.previousSettlement` 等於已重播的第 n−1 版。

## 7. 過去日期但沒有營業的營業日

`EnsureDay` 可以建立一個過去日期的 open 營業日，裡面沒有開帳現金也沒有交易。未關帳的日子分三類（`classifyUnclosedDay`）：

| 類別 | 條件 | 處理 |
|---|---|---|
| `needs-close` | 已有開帳現金 | 可以關帳 |
| `missing-opening` | 沒有開帳現金，而且是今天或有有效交易 | 今天到「菜單與開帳」開帳；過去的日子先補開帳（§10） |
| `no-business` | 過去的日子，沒有開帳現金，有效交易數為 0 | 沒有營業就不需處理，也不算未關帳；其實有營業時可補開帳後關帳 |

## 8. 驗收

- 關帳、重開、補開帳、補登、對齊與補記的 Rules 和寫入器：Emulator `frontend/src/firebase/__tests__/cloudDayClose.spec.ts`。
- 備份匯出、解密、重播與偽造被拒：`frontend/src/firebase/__tests__/cloudBackup.spec.ts`。
- 畫面：`CloudDayClosePage.test.tsx`、`CloudLedgerAnomaliesPage.test.tsx`、`CloudOrdersPage.test.tsx`、`CloudDayVendorsPage.test.tsx`；端對端 `frontend/e2e/cloud-production.spec.ts`。
- 固定驗收案例見後端 spec §11。

## 9. 日結頁

- 預設日期是伺服器租約的台北日期，瀏覽器時鐘不決定營業日。`readOverview()` 讀 head、租約與所有 open／reopened 營業日；超過 200 天或讀取期間 head 變動都 fail closed。未來的預排日期不列入未關帳清單。
- 未關帳清單只列**目前查看日以外**、早於今天的日子（`no-business` 不算），點日期前往處理；沒有其他日子時顯示「過去沒有未關帳的日子」。`no-business` 的日子另列為「沒有營業的過去日期」，同樣不列目前查看日，沒有就整塊不顯示。
- 日期列與清單的狀態文字來自同一個函式 `dayStateLabel`，同一天兩處相同。
- 關帳表單顯示伺服器算出的應有現金，輸入實點即時顯示差額；差額不為 0 時說明必填。今天沒有開帳現金時，提示先到「今日設定 › 菜單與開帳」確認。說明與各種原因送出前先去頭尾空白，純空白視同未填（Rules 只檢查長度）。
- 還有其他待核對的命令時不能關帳（spec §7.4）。
- 命令結果不明時保留原命令編號，用相同編號與相同內容查詢回執；結果確認前不能切換頁面。共用規則見[未決命令復原契約](2026-10-21-cloud-command-recovery-contract.md)。
- 切換日期時，有尚未送出的輸入要先確認捨棄。失去使用權時清除整頁資料與草稿。
- 每個版本列出應有、實點、差額、說明、操作者與台北時間。
- 備份不在本頁，在「今日設定 › 資料備份」。那一頁自己回報導覽鎖；還有待核對的命令時暫停備份。

## 10. 補開帳（`BackfillOpeningCash`）

`SetOpeningCash` 只能設台北今天。過去的日子若整天沒確認開帳現金（例如網路中斷），用這個命令補上後才能關帳；與 `SetOpeningCash` 分開，稽核紀錄看得出是事後補的。

- 條件：營業日已存在、日期早於台北今天、不早於上線日、狀態 open 或 reopened、`openingCash`／`openedBy`／`openedAt` 都是 null。已關帳的日子要先重開；已有開帳現金的日子不能用補開帳改。
- `targets {dayId}`、`expectedRevisions {day}`（目前版本，≥ 1）、`payload {openingCash, reason}`：`openingCash` 為 0 至 20,000 的整數，`reason` 必填 1–500 字，命令 `reason` 等於 `payload.reason`。`businessDate == dayId`、`studentId == null`、現金影響為 0。`before`／`after` 為 `{head, day}`。
- 一次 commit 寫 3 份文件：`system/dataHead`、`days/{dayId}`、`commands/{commandId}`。營業日只改 `openingCash`、`openedBy`（操作者 uid）、`openedAt`（伺服器時間）、`revision +1`、`lastCommandId`、`updatedAt`。
- 寫入器以租約 `updatedAt` 的台北日期為今天。已關帳回 `DAY_CLOSED`；版本不符回 `REVISION_CONFLICT`；營業日不存在、今天或未來、早於上線日、已有開帳現金回 `INVALID_INPUT`。
- 補開帳本身**不會**讓那天可以補登交易；要補登見 [§12](#12-補登過去的日子startbackfill)。伺服器上不存在的日子要先用 `EnsureDay` 建立。
- 日結頁：查看過去、未關帳、沒有開帳現金的日子時出現「補開帳」表單，完成後同一頁出現關帳表單。
- 備份：重播驗證營業日早於提交時的台北日期、不早於上線日、前後快照只差上述 6 個欄位、補開帳者與時間等於命令的操作者與 `committedAt`。

<a id="11-p11c1-帳務異常與開帳差額原因"></a>

## 11. 帳務異常與開帳差額原因

開帳現金應等於上一個已關帳日的有效關帳現金（§15.3）。不同時警示、記成帳務異常，但仍允許照輸入的金額繼續當天作業。過去有資料卻沒關帳的日子，在處理完之前持續警示。

### 11.1 異常定義

純函式 `computeLedgerAnomalies`（`frontend/src/domain/ledgerAnomalies.ts`）。「今天」是租約 `updatedAt` 的台北日期；晚於今天的預排日不檢查。輸出依日期排序，同一天先列 `unclosed-past-day`。

- **`opening-mismatch`**：某日 D 已有 `openingCash`，D 之前最近一個 `status == 'closed'` 的營業日 P 存在，而且 D 的 `openingCash` 不等於 P 的**有效關帳現金**（最新日結版本的實點，加上計入該版本的補記淨額，§15.3）。`difference = openingCash − 有效關帳現金`。
  - 輸出含 P 的日期、實點、補記淨額與有效關帳現金，D 的開帳現金、差額、兩天相差的日曆天數，以及兩天之間沒有營業日文件的日子（`gapDays` 最多列 31 天，最舊在前；`gapDayCount` 是總數）。
  - 找不到 P（上線第一天）不算異常；中間放假且金額一致也不算。
  - P 只看 `closed`：重開中的日子不算已關帳，往更早找；同一天多次關帳取最新版本。
  - P 與 D 之間若有未關帳的日子，仍照上述規則比對。
- **`unclosed-past-day`**：日期早於今天、狀態 open／reopened，且有開帳現金或有效交易數大於 0。`no-business` 的日子與今天不算。

### 11.2 讀取

`createCloudLedgerReader(db)`（`cloudDayCloseRepository.ts`）只從伺服器讀，每一段讀取後都比對 dataHead；`seq` 或 `datasetId` 變動回 `STALE_SNAPSHOT`。

- **異常掃描** `read()`：讀最近 60 天（歷史較短就到上線日）的營業日，加上更早的所有 open／reopened 營業日，並另查視窗前最近一個已關帳日，讓視窗內第一個開帳日仍能比對。每個已關帳日再讀最新日結版本；補記整個集合掃一次，依日子分組。營業日依文件 ID 升冪、每頁 200 筆、以 `startAfter` 分頁讀完。
- 失敗上限（超過回 `INCOMPLETE_SNAPSHOT`，不截斷）：未關帳日 200 天、營業日 20,000 份、補記 20,000 筆。已關帳日缺最新版本也回 `INCOMPLETE_SNAPSHOT`；版本不是關帳版本或格式不符回 `UNSUPPORTED_SCHEMA`。
- **上一個已關帳日** `findPreviousClosed(dayId)`（開帳表單、補登表單與 `SetOpeningCash` 寫入器共用）：從 `dayId` 往回，每段 31 個曆日，找到第一個 `closed` 就停，最遠到上線日。讀取量只取決於離上一個已關帳日多遠；異常掃描失敗不會擋住開帳。
- `findOpeningContext(dayId)` 用同一個往回查找，另回傳 P 的營業日／日結版本、計入目前版本的補記 ID（排序）、中間缺日數與未關帳日清單，供開帳表單判斷補記選項與防止使用過期資料。
- 日結版本不可改，讀取器在記憶體以 `(datasetId, dayId, revision)` 快取。
- 查詢只用文件 ID 範圍或單欄位條件，不需要 composite index。

### 11.3 畫面

- **入口**：頂端列在有異常時顯示「異常 N」；操作員選單的「帳務檢查」隨時可開異常頁。掃描時機：取得使用權後、打開異常頁、開帳與日結頁的命令確認成功之後；切頁不重讀。導覽鎖定時不能點。
- **異常頁** `CloudLedgerAnomaliesPage`：讀取中、讀取失敗與沒有異常各有說明。讀到資料後，頁首寫「檢查範圍：最近 60 天，加上所有未關帳的日子」。
  - `unclosed-past-day`：一個按鈕「到日結頁處理 YYYY-MM-DD」。
  - `opening-mismatch`：說明兩天的金額、差額與相隔天數。`gapDayCount > 0` 時列出缺日，每天一顆「開始補登這一天」，導向日結頁（§13.1）；`gapDayCount == 0` 時提供「到前一個已關帳日補記差額」（§15.8）。
  - 按鈕只導向日結頁，不在異常頁送命令；文案不暗示金額已更正。
- **開帳區警示**：「菜單與開帳」可開帳時，只要有 `unclosed-past-day` 就顯示過去未關帳的天數與日期，附「查看帳務異常」。
- **開帳表單**：顯示上一個已關帳日的日期與實點，有補記時另顯示淨額與有效關帳現金。輸入金額與有效關帳現金不同時即時警示，並出現必填的差額原因（去頭尾空白後 1–500 字），仍可送出；相同或沒有上一個已關帳日時沒有原因欄。上一個已關帳日讀取中或失敗時不能送出，可重新查詢。
- **開帳時一併補記差額**：表單多一個**預設不勾選**的選項「同時把差額補記到 {上一個已關帳日}」。只有今天尚未開帳、有上一個已關帳日、`gapDayCount == 0`、中間沒有未關帳日、差額不為 0 且 `|差額| ≤ 20,000` 時才顯示；金額改變時重算，選項消失就清除勾選。已開帳日的差額走異常頁捷徑（§15.8）。
  - 勾選後預覽目標日期、方向、金額、「補記送出後不能修改或刪除」與「先補記，再開帳」；差額原因只填一次，兩個命令共用。
  - 送出前重讀今天的營業日與開帳上下文。跨過午夜、資料集改變、今天的營業日版本改變或已開帳、上一個已關帳日與中間日子的摘要（含計入的補記 ID）改變，或不再提供相同目標日、方向與金額時，**不送出任何命令**，改顯示最新資料、清空原因並取消勾選。
  - 先送 `RecordPostCloseEntry`；回執確認後再重讀一次，仍是今天、今天仍未開帳、補記後差額為 0，才以另一個 command ID 送 `SetOpeningCash`。不需要第二次按鍵。
  - 補記被明確拒絕：不開帳。補記結果未知：不開帳，沿原 command ID 查回執或重試，確認後才進入開帳前檢查。補記已確認但開帳前檢查不通過：不開帳也**不再補記**，由操作者以一般開帳完成。開帳被明確拒絕：保留「補記已完成、開帳未完成」，重新載入後預填金額與原因，只能走一般開帳。開帳結果未知：沿同一個 command ID，絕不重送補記。補記不可刪除，不做自動回滾。
  - 兩步之間表單與導覽鎖定；每次等待後核對使用者、使用權與操作世代，失去授權時清除表單資料。
  - 串接狀態只在記憶體。重新整理後，未知結果由待核對命令閘門處理；補記若已成功，有效關帳現金已包含它，差額為 0，不會重複補記。

### 11.4 `SetOpeningCash` 選填差額原因

- payload 是 `{openingCash}` 或 `{openingCash, reason}`。有 `reason` 時長度 1–500 字，且命令頂層 `reason` 等於 `payload.reason`；沒有時命令 `reason` 為 null。不帶原因的舊命令與舊備份照常有效。
- 原因只留在命令文件，營業日不存原因。
- **「有差額才必填」由畫面與寫入器強制，不是 Rules 保證**，因為 Rules 無法得知上一個已關帳日。寫入器送出前用 §11.2 的查找比對有效關帳現金：金額不同而原因缺少或純空白時回 `INVALID_INPUT`，不送出命令；查找失敗時回對應錯誤碼（`STALE_SNAPSHOT` → `REVISION_CONFLICT`、`INCOMPLETE_SNAPSHOT` → `UNSUPPORTED_SCHEMA`），不當成「不需原因」放行。原因送出前去頭尾空白；金額相同時帶原因也可以。

### 11.5 驗收與範圍

- 單元：`ledgerAnomalies.test.ts`、`cloudLedgerReader.test.ts`、`cloudCommandSchema.dayVendor.test.ts`；其餘見 §8。
- 不做：在異常頁顯示開帳差額原因（要另讀命令文件）；限制誰可以重開（每個操作員都可以）。

<a id="12-p11c2a-回填斷層日startbackfill"></a>

## 12. 補登過去的日子（`StartBackfill`）

某天整天沒用系統或漏記時，把那一天標成「補登中」並寫下原因，之後就能補登那天的訂餐、繳費與櫃台收支。

### 12.1 機制

- **建立那一天**：用 `EnsureDay`（上線日後的過去日期）與 `BackfillOpeningCash`（§10）。
- **`StartBackfill` 條件**：營業日存在、早於台北今天、不早於上線日、狀態 open 或 reopened、**`lastSettlementRevision == 0`**（從沒關過帳）、還沒有標記。
  - `targets {dayId}`、`expectedRevisions {day}`（目前版本，≥ 1）、`payload {reason}`（1–500 字，命令 `reason` 等於它）、`businessDate == dayId`、`studentId == null`、現金影響為 0、`before`／`after` 為 `{head, day, backfill}`。
  - 一次 commit 寫 3 份文件：`system/dataHead`、`commands/{commandId}`、`backfillDays/{dayId}` = `{dayId, reason, startedBy, startedAt, commandId}`。營業日文件不動，`before.day` 與 `after.day` 相同。
- **標記不可改也不可刪**：`backfillDays/{dayId}` 只有目前持有人能讀，只能經由這個命令建立，`update`／`delete` 一律拒絕。
- **標記後開放的命令**：`CreateOrder`、`CreatePayment`、`CreateCashMovement`。Rules 的 `validTransactionDay` 接受台北今天，或有標記的日子；每個路徑另外要求營業日為 open／reopened。補登的備註與今天一樣是一般文字，沒有格式要求。
- **不開放**：`CreateRefund`（會動到現場現金）、`Undo`、`CancelRefund` 只限今天。更正、作廢本來就能用在過去未關帳的日子。`SetDayMenu` 直接設定本來就能設過去未關帳日的菜單。
- **怎麼判定一筆交易是補登的**：交易文件不加欄位。該日有 `backfillDays/{dayId}`，而且交易 `createdAt` 的台北日期晚於 `businessDate`，就是補登的（`isBackfilled`）。兩個條件都由 Rules 保證。
- **關帳之後**：標記日關帳後，三種命令被拒；重開後可以繼續補登，再次關帳仍要符合 §14。沒有標記、關過帳又重開的日子不能補登，因為 `StartBackfill` 只標記從沒關過帳的日子。

### 12.2 寫入器與錯誤碼

三種交易命令不在客戶端判斷日期，由 Rules 決定；被拒時再讀營業日診斷原因（§13.3）。

| 情況 | 錯誤碼 |
|---|---|
| `StartBackfill`：狀態 closed，或關過帳 | `DAY_CLOSED` |
| `StartBackfill`：今天、未來、上線日前、營業日不存在、已有標記、原因缺少或過長 | `INVALID_INPUT` |
| 補登交易：營業日為 closed | `DAY_CLOSED` |
| 補登交易：沒有標記、關過帳又重開 | `DAY_CLOSED`，訊息說明沒有補登標記，要修正請用更正或作廢 |
| 補登交易：過去日沒有標記 | `INVALID_INPUT`，訊息指向日結頁開始補登 |
| 版本不符 | `REVISION_CONFLICT` |
| 非持有人 | `LEASE_LOST` |

`StartBackfill` 的回執驗證：營業日前後相同、標記欄位等於 payload 原因、操作者 uid、`committedAt` 與 `commandId`。交易回執接受台北今天或過去的未關帳日；標記是否存在不在回執內，由 Rules 與備份重播證明。

### 12.3 備份

- 標記以實際路徑 `backfillDays/{dayId}` 保存。
- 重播驗證標記：日期早於提交時的台北日期、`lastSettlementRevision == 0`、狀態 open／reopened、之前沒有同日標記、`startedBy` 與 `startedAt` 等於命令的操作者與 `committedAt`、原因等於 payload。
- 重播驗證補登交易：提交時的台北日期晚於營業日時，該日必須已有較早重播出的標記，且當時不是 closed；營業日晚於提交日期也被拒。沒有補登的舊備份照常通過。

### 12.4 文件存取

補登路徑比今天的交易多一次 `exists(backfillDays/{dayId})`，今天的交易先短路，不多付成本。`backfillDays` 只用文件 ID 讀取（日結總覽每 30 個營業日一個查詢），不需要 index。

### 12.5 驗收與範圍

- 單元：`cloudBackfillReader.test.ts`（台北日界與標記解碼）；其餘見 §8。
- 標記的讀取入口：`readBackfillDay(dayId)`；日結總覽的每個未關帳日也帶 `backfill`。

## 13. 補登的畫面

### 13.1 開始補登（日結頁，三步）

- **入口**：異常頁的缺日按鈕（§11.3），或直接在日結頁選那一天。
- **表單**只對早於台北今天、不早於上線日、從沒關過帳、還沒有標記的日子顯示：補登原因必填 1–500 字。還沒有開帳現金時再加開帳現金（0–20,000 的整數），**預設為上一個已關帳日的有效關帳現金**；改成別的金額必須另寫 1–500 字的差額原因，當作 `BackfillOpeningCash` 的 `reason`；金額相同時 `reason` 用補登原因。
- **三個命令，各有自己的 command ID**：`EnsureDay`（沒有營業日文件）→ `BackfillOpeningCash`（沒有開帳現金）→ `StartBackfill`。下一步由**伺服器現況**推導，確認完一步自動接下一步，重試不會重做已完成的步驟。
- **失敗**：頁面保留計畫，按「繼續」從那一步續跑，也可以放棄。明確被拒時用新命令與目前版本續跑；結果不確定時沿用原 command ID 先查回執（§9）。
- **上一個已關帳日查詢失敗**：需要開帳現金的日子不能開始補登，顯示原因與「重新查詢」。
- **補登中的日子**：顯示原因與「到訂餐頁補登」，不再提供第二次開始；已關帳時沒有這個按鈕。標記日重開後標「補登中（已重開）」，另說明補登完要再關帳一次，現金仍要與下一天的開帳對齊。

### 13.2 訂餐頁的補登檢視

- 有標記且未關帳的日子會出現在日期選單（`listCloudBackfillingDays`）；沒有這種日子就沒有選單。清單讀不到時只顯示一行說明，今天的作業不受影響；使用權、身分問題仍照常處理。
- `loadSnapshot({dayId})`：空值或今天就是今天；過去日必須介於上線日與今天之前且有標記，否則回 `INVALID_INPUT`，頁面提供「回到今天」。檢視的那天已關帳時不能登記。
- 補登檢視的列、合計與命令都屬於那一天；顯示「正在補登 YYYY-MM-DD」、原因與「回到今天」。只開放訂餐、繳費與櫃台收支；**退款**、**5 秒撤回**與**取消訂餐並退還**都不提供，要修正用更正、作廢或「取消訂餐，錢留在帳戶」。
- 那天沒有菜單時只能登記「其他餐點」，並提示去設定那天的菜單。
- 補登的列（`isBackfilled`）顯示「補登」。
- 櫃台操作後的重讀沿用頁面手上的補登日清單（`knownBackfillDays`，上次讀取成功才沿用），省讀取量；第一次載入、切換日期、重新載入與回到今天仍重讀。正在檢視那一天的標記每次都重讀。

### 13.3 寫入器診斷

補登交易被 Rules 拒絕時，寫入器才多讀租約與標記兩份文件，把原因分成 §12.2 的幾種；成功路徑不多讀。有標記的重開日被拒時回 `INVALID_INPUT`，因為日期不是被拒的原因。

### 13.4 驗收與範圍

見 §8。這一節只有畫面與讀取端；命令與 Rules 見 §12、§14。

<a id="14-p11c3-回填日關帳對齊"></a>

## 14. 補登日的關帳對齊

補登日關帳時，實點現金必須等於**下一個有開帳的日子**的開帳現金，對不上就不能關帳，要回頭補齊那天的帳。例：星期一關帳 1,000，星期二斷線事後補登，星期三開帳 950；星期二的開帳預設 1,000，補登後應有現金與實點都必須是 950，差的 50 元要補登星期二的交易或收支。

只適用於有 `backfillDays/{dayId}` 標記的日子，每一次關帳（含重開後再關帳）都檢查；一般日子的關帳不變。

重開後補登若改變了應有現金：對齊日是今天時，可以用 `SetOpeningCash` 帶原因改今天的開帳現金；對齊日是過去日時，它的開帳現金不能再改，必須在補登日補一筆對沖的櫃台收支（附原因），讓應有現金回到對齊日的開帳現金。

### 14.1 `CloseDay` 對已標記日子的額外條件（Rules）

- **命令規則 `validDaySettlementCommand`**：payload 是一般的三個欄位，或加上 `alignWithDayId`。有這個欄位時 `countedCash == expectedCash`（不接受有差額但寫說明）；`alignWithDayId` 為 `null`，或一個**晚於本日**、不晚於今天的日期，且那天的 `openingCash` 等於 `countedCash`。
- **營業日規則 `dayCloseCommand`**：**有標記就必須帶 `alignWithDayId`，沒標記就不能帶**。一般日子的命令、指紋與備份因此不變。
- 其餘與一般關帳相同；日結版本的形狀不變，`difference` 必為 0。

### 14.2 Rules 的極限與寫入器的責任

Rules 不能查詢範圍，所以無法證明本日與 `alignWithDayId` 之間沒有其他已開帳的日子，也無法證明傳 `null` 時之後真的沒有。由寫入器補上：

- `findNextOpened(dayId)`：從本日後一天往前掃到租約的台北日期，每段 31 個曆日，找到第一個 `openingCash != null` 的營業日（不論狀態）就停；每段之後比對 data head。
- `closeDay` 帶 `alignWithDayId` 時，先確認這個 command ID 還沒有回執（重試不受掃描結果影響），再 `findNextOpened`；結果與 `alignWithDayId` 不同就回 `REVISION_CONFLICT` 並說明最近的是哪一天，不送命令。
- 交易內再讀一次標記與對齊日：有標記卻沒帶、沒標記卻帶了、有差額、對齊日不存在、沒開帳或金額不符 → `INVALID_INPUT`。
- 異常頁（§11）是安全網：對不上的相鄰日仍顯示 `opening-mismatch`。

### 14.3 畫面（日結頁）

- 有標記、還沒關帳、已有開帳現金的日子，載入時多一次 `findNextOpened`；失敗只停用關帳，顯示原因與「重新查詢」。
- 關帳區顯示對齊日與它的開帳現金、目前應有現金與差額；之後沒有已開帳的日子時，說明不需對齊，實點等於應有現金即可。實點預設填入對齊金額。
- 對齊差額不為 0：「確認關帳」與實點欄停用，說明日期、金額與差多少，引導到訂餐頁補登。補登日的備註是選填。

### 14.4 備份

- 解碼：`CloseDay` 的 payload 接受選填 `alignWithDayId`（`null` 或合法日期）。
- 重播：沒有標記的日子帶 `alignWithDayId` 被拒；有帶時日結 `difference == 0` 且 `countedCash == expectedCash`；不是 `null` 時對齊日必須晚於本日，且重播到這筆命令時已有 `openingCash`、金額相等。
- **刻意放寬**：重播接受「有標記的日子關帳卻沒帶 `alignWithDayId`」，因為對齊規則加入前的備份就是這個形狀。代價是偽造或損毀的備份可以把標記日寫成有差額的關帳並通過重播，而現行 Rules 不允許這種關帳。收緊為「標記日必帶欄位」屬**暫緩開發**（[#784](https://github.com/cheerc/talented-easyorder/issues/784)，見[決策紀錄](../../decisions.md)）。

### 14.5 （保留編號）

原內容已併入 §13.2（訂餐頁讀取量）與 §12.2、§13.3（診斷訊息）。

### 14.6 驗收與範圍

單元 `cloudCommandSchema.dayClose.test.ts`、`cloudLedgerReader.test.ts`；其餘見 §8。

<a id="15-p11c4-關帳後補記recordpostcloseentry"></a>

## 15. 關帳後補記（`RecordPostCloseEntry`）

已關帳的日子發現漏記現金時，補記**有標記、原因必填**的一般櫃台收支；學生的訂餐與繳費不能這樣動。例：星期一關帳 1,000，星期三開帳 950，中間沒有營業；在星期一補記 50 元支出並寫原因，星期一的有效關帳現金變成 950，`opening-mismatch` 消失。

### 15.1 機制（Rules）

- 一次 commit 寫三份文件：`system/dataHead`、`commands/{commandId}`、`postCloseEntries/{commandId}`。**不寫營業日、日結版本、交易與學生**。
- 條件：營業日 `status == 'closed'`（重開中的日子走一般流程）、日期不早於上線日。
- `payload = {direction: 'income' | 'expense', amount, reason}`：`amount` 為 1–20,000 的整數；`reason` 原始字串長度 1–500，命令頂層 `reason` 等於它。
- **空白原因**：Rules 的 `reason.trim().size() >= 1` 拒絕全由 U+0000–U+0020 組成的原因；client 另拒絕空字串與全由空格、tab、CR、LF 組成的原因。全形空白（U+3000）、NBSP 等 Unicode 空白不會被 Rules 擋下。**回執、補記讀取與備份驗證不得拒絕 Rules 可寫入的值**，否則一筆不可修改的補記會卡住讀取或匯出。原因一律保留原字串。
- 補記文件 `{entryId, dayId, settlementRevision, direction, amount, reason, createdBy, createdAt, commandId}`，`entryId == commandId`，`settlementRevision` 等於營業日目前的 `lastSettlementRevision`。只有目前持有人能讀，只能經由這個命令建立，不可改、不可刪。

### 15.2 冪等與 `expectedRevisions`

`expectedRevisions = {day, settlement}`：分別等於營業日目前的 `revision` 與 `lastSettlementRevision`。寫入器在交易內讀營業日，提交時若這一天被重開，交易會失敗重試；Rules 在提交當下也比對目前的營業日。重試沿用同一個 command ID：已有回執就回傳回執，不會重複。

### 15.3 有效關帳現金

- 有效關帳現金 = 最新日結版本的 `countedCash` + Σ income − Σ expense，**只計入 `settlementRevision == lastSettlementRevision` 的補記**（`frontend/src/domain/postCloseEntries.ts`）。
- 重開再重新關帳後，舊補記只當歷史顯示，不再計入（重新點算已經涵蓋它們）。
- 用在：`opening-mismatch` 與開帳差額原因（§11）、補登日的開帳預設值（§13.1）。
- 補登日的對齊（§14）**不用**有效關帳現金，比的是下一個已開帳日自己的 `openingCash`；關帳後才有的差額由異常頁接手。
- 讀取：單一日子依 `dayId` 查詢並分頁讀完；異常掃描讀整個集合一次。讀取期間 head 變動、任何一頁失敗或總量超過 20,000 筆，整個結果 fail closed。

### 15.4 寫入器

`recordPostCloseEntry(input)` 在交易內確認營業日為 `closed`、兩個版本吻合、日期不早於上線日、補記尚不存在：不是已關帳日回 `INVALID_INPUT`，版本不符回 `REVISION_CONFLICT`。回執驗證 head 推進、`cashEffect` 全為 0、營業日前後相同且為 `closed`、`before.postCloseEntry === null`，補記各欄位與 payload、操作者、`committedAt` 相符。

### 15.5 備份

- 補記以實際路徑 `postCloseEntries/{commandId}` 保存；`before`／`after` 為 `{head, day, postCloseEntry}`。
- 匯出與開啟時的驗證同 §15.4，金額、方向與原因長度同 §15.1，營業日不早於上線日。
- 重播到這筆命令時，營業日必須是 `closed`、`lastSettlementRevision` 等於補記的 `settlementRevision`，且補記尚不存在。沒有補記的舊備份照常通過。

### 15.6 驗收與範圍

單元 `postCloseEntries.test.ts`、`ledgerAnomalies.test.ts`、`openingPostClose.test.ts`；其餘見 §8。

### 15.8 畫面

- 日結頁只在營業日為 `closed` 時提供補記表單：方向、1–20,000 元整數金額、必填 1–500 字原因。補記不改原關帳版本、營業日或學生交易。超過 20,000 元時明示單筆上限並停用送出，不自動拆單。
- 已關帳日顯示有效關帳現金。補記歷史列出方向、金額、原因、操作者、台北時間、所屬日結版本與是否計入。只有目前版本的補記標為計入；重開日仍顯示歷史，但沒有表單。
- **異常頁捷徑**：`opening-mismatch` 且 `gapDayCount == 0` 時，跳到前一個已關帳日，帶入差額快照、方向與絕對金額（`difference > 0` 為收入，`< 0` 為支出）；原因留白。`gapDayCount > 0` 時只提供補登。
- **送出前重讀**：從捷徑帶入的補記，送出前重讀該已關帳日與最新異常。日結仍為 `closed`、兩個版本仍符合畫面、異常仍是相同差額且指向相同的前一個已關帳日、`gapDayCount == 0`，才送出。有任何變動就不送出，改顯示最新資料、清空原因，並要求勾選核對後再送；異常已消失或不再符合時，清掉預填並提示回異常頁。
- **這是過期草稿保護，不是跨分頁鎖，也不保證全域只送一次**：兩個分頁在同一時點各自提交，仍可能都成功，畫面提醒同一筆差額只在一個視窗操作。維持隨機 command ID 與 server expected revisions，不新增 deterministic ID 或後端鎖。未知結果沿原 command ID 與原內容查回執或重試；失去授權時清除表單資料。
- 開帳表單（§11.3）是補記的第二個入口，保護與限制相同。補記不改營業日版本，所以它另外比對上一個已關帳日計入的補記 ID，另一個分頁先補記時這邊不會送出。
- 一般修帳用補記；需要修正整個關帳版本時，用必填原因的重開。
