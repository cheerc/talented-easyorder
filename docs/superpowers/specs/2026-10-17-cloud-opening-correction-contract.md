# 期初更正契約（`CorrectOpening`）

## 1. 範圍

- 畫面不提供期初更正入口。命令、Rules、收據解碼與備份重播都保留，用來讀取與確認既有資料（理由見[決策紀錄 §6](../../decisions.md#6-刻意保留的相容行為)），不可移除。
- 只能改期初金額與備註；期初日不能改。

## 2. 規則

1. 鎖定原本的 `openingBalance.asOfDate`：`asOfDate` 與 `openingBalance.createdAt` 永遠不變，只有 `amount` 與 `note` 可以改。
2. 金額為整數，−1,000,000,000 至 1,000,000,000；備註最多 500 字；原因 1–500 字，存在命令的 `reason`（等於 `payload.reason`）。
3. 金額與備註都沒變時拒絕（`INVALID_INPUT`），不寫入。只改備註是允許的。
4. 學生目前結餘加上期初差額：`currentBalance = 原 currentBalance − 原期初 + 新期初`。不重算交易，也沒有「直接指定目前餘額」的入口。
5. 期初日的營業日必須存在且為 open 或 reopened：不存在回 `INVALID_INPUT`，要先以 `EnsureDay` 建立；已關帳回 `DAY_CLOSED`，要先以 `ReopenDay` 重開。
6. 營業日只增加 `revision`、`lastCommandId`、`updatedAt` 作為異動紀錄；`totals`、菜單、開帳現金與狀態不變。現金影響固定為 0。
7. 停用的學生也可以更正期初，狀態維持停用；已刪除的學生不行。

## 3. 命令

- `targets`：`{ studentId, dayId }`，`dayId` 必須等於學生的 `openingBalance.asOfDate`。
- `expectedRevisions`：`{ student, day }`，兩個都 ≥ 1。
- `payload`：`{ amount, note, reason }`（完整新值）。
- 收據共用欄位：`businessDate == dayId`（原期初日）、`studentId == targets.studentId`、`reason == payload.reason`。
- `before`／`after` 快照含 `head`、`student`、`day`；原期初物件可從 `before.student.openingBalance` 追溯。
- `cashEffect` 固定 `{ before: 0, after: 0, delta: 0, reasonKind: 'none', refundAmount: 0 }`。

## 4. 原子寫入

一次 commit 寫 4 份文件：`system/dataHead`、`students/{studentId}`、`days/{dayId}`、`commands/{commandId}`。任何一份缺漏或不合規則，整批拒絕、無部分寫入。

Rules 分工：

- **命令**（`validCorrectOpening`）：檢查持有者與租約、固定欄位與範圍、`asOfDate == dayId`、營業日狀態、零現金，並把 `before`／`after` 快照綁到實際文件；學生與營業日都要前進一個 revision 並帶本命令 ID。
- **學生**（`validStudentOpeningCorrection`）：只能改 `openingBalance`、`currentBalance`、`revision`、`lastCommandId`、`updatedAt`；新期初物件必須等於 `{ amount: payload.amount, asOfDate: 原值, note: payload.note, createdAt: 原值 }` 且與原物件不同；餘額依 §2 第 4 條。只有 `CorrectOpening` 能改期初。
- **營業日**：目標日與快照相符、狀態 open／reopened、只改 `revision`、`lastCommandId`、`updatedAt`。

## 5. 程式

- `cloudCommandSchema.ts`：命令正規化與收據驗證（期初物件、餘額差額、營業日只增 revision、零現金）。
- `cloudCommandRepository.ts`：寫入前檢查兩個 revision、期初日、營業日存在與狀態、內容有變；版本衝突回 `REVISION_CONFLICT`。
- `cloudStudentRepository.ts`：保留 `ensureOpeningDay` 與 `correctOpening`，沒有畫面呼叫；`readOpeningDay`（伺服器讀取營業日 `{ revision, status }`，不存在為 `null`）仍供刪除學生前的退款使用。
- `cloudBackup.ts`：解碼與重播接受 `CorrectOpening`，重播檢查餘額差額等於期初差額。

## 6. 測試位置

- Rules 與命令：`frontend/src/firebase/__tests__/cloudOpeningCorrection.spec.ts`。
- 備份相容：`frontend/src/firebase/__tests__/cloudBackup.spec.ts`。
- Rules 預算見 [Rules 預算](../../ops/p05-rules-budget.md)。
