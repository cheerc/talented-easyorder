# 繳費（W）與櫃台收支（A）契約

交易文件的共用欄位、送出與結果確認見[訂餐契約](2026-10-16-cloud-orders-contract.md)；本契約只寫繳費與櫃台收支不同的地方。

## 1. 範圍

- 繳費：`CreatePayment`。櫃台收支：`CreateCashMovement`。
- 從學生餘額退還現金用[退款](2026-10-16-cloud-refund-contract.md)；改錯帳用[更正與撤回](2026-10-16-cloud-transaction-mutations-contract.md)。
- 兩種命令的營業日條件都和訂餐相同（[訂餐契約 §3](2026-10-16-cloud-orders-contract.md#3-命令-createorder)）：台北今天，或有補登標記的過去日。

## 2. 繳費（W，`CreatePayment`）

- `targets`、`expectedRevisions` 與寫入的 5 份文件和訂餐相同；`payload` 為 `{ paidAmount, note }`。
- 交易為 `type: 'payment'`、`mealKind: null`、`mealPrice 0`、`amount = paidAmount`，菜單與供應商快照為空。日統計只有 `activeTransactionCount + 1` 與 `retainedReceipts += paidAmount`。
- 金額為 1–1,000,000 的整數；0、負數、小數與非數字在送出前拒絕，Rules 也拒絕。輸入負數時提示「收款金額不能是負數。要退錢給學生請用「退款」。」
- 停用帳戶仍可繳費。
- 成功訊息在伺服器收據確認後以底部短暫通知顯示（約 4 秒；可撤回時與 5 秒撤回時窗同步）：「已確認 {編號} {姓名} 繳費 $X 完成」，不顯示命令序號。

## 3. 櫃台收支（A，`CreateCashMovement`）

### 3.1 命令

- `targets`：`{ transactionId, dayId }`，不含學生；`expectedRevisions`：`{ transaction: 0, day }`。
- `payload`：`{ mealPrice, paidAmount, reason }`，**恰一邊 > 0**：收入 `mealPrice 0, paidAmount X`；支出 `mealPrice X, paidAmount 0`。金額為整數，上限 1,000,000；`reason` 必填 1–500 字。
- 收據：`reason == payload.reason`、`studentId == '__cashier__'`、`businessDate == dayId`。
- `cashEffect`：收入 `{before 0, after X, delta X, reasonKind 'collection', refundAmount 0}`；支出 `{before 0, after -X, delta -X, reasonKind 'payout', refundAmount 0}`。
- `before`／`after` 只有 `head`、`day`、`transaction` 三個快照；`before.transaction` 為 `null`。

### 3.2 原子寫入

一次 commit 寫 `commands/{id}`、`system/dataHead`（seq + 1）、`days/{dayId}`（revision + 1）與新的 `transactions/{id}`。**不寫任何學生文件**；多寫學生或少寫營業日都被 Rules 拒絕。

- 交易：`type: 'expense'`、`studentId: '__cashier__'`、`studentNameSnapshot: '櫃台'`、`mealKind: null`、`note` 等於理由、`amount = paidAmount − mealPrice`、`createdSeq` 等於新 seq。
- 日統計：`activeTransactionCount + 1`、`cashierIncome += paidAmount`、`cashierExpense += mealPrice`；其餘欄位不變。

### 3.3 畫面

- 未選學生時按 A 或「櫃台收支」打開面板：支出／收入切換、金額、原因，支出有「付餐費給廠商」快捷鍵；預覽「現金影響：−$80」。
- 錯誤訊息：「櫃台收支金額必須是 1 到 1,000,000 的整數」、「櫃台收支原因必填，且不能超過 500 字」。
- 成功訊息（底部短暫通知，不顯示命令序號）：「已確認櫃台支出 $80入帳」。

## 4. 應有現金

算式只寫在[後端規格 §7.1](2026-10-13-free-production-backend-spec.md)。餐費不是現金支出；帳戶退款另見[退款契約](2026-10-16-cloud-refund-contract.md) §5。

右欄「今日現金」卡片列出開帳現金、學生收款、櫃台收入、櫃台支出、帳戶退款、應有現金與當日櫃台收支明細。開帳現金未確認時顯示「開帳現金未確認，無法計算」。

例：開帳 1,000、學生收款 200、櫃台收入 50、櫃台支出 80，應有現金 1,170。

## 5. 讀取與對帳

- `expense` 列：學生必須是 `__cashier__`、名稱必須是「櫃台」、理由非空、恰一邊 > 0；其他列不得使用 `__cashier__`。
- 日統計對帳由交易重算 `cashierIncome`／`cashierExpense`；`retainedReceipts` 不含 `expense` 列。與 `day.totals` 不一致時停下，不顯示金額。
- `expense` 列沒有學生，不做「交易指向存在的學生」檢查。

## 6. Rules 預算

見 [Rules 預算](../../ops/p05-rules-budget.md)。
