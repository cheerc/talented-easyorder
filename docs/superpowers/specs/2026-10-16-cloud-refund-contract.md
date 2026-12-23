# 帳戶退款契約（`CreateRefund`）

從學生的帳戶餘額退還現金。交易文件的共用欄位、送出與結果確認見[訂餐契約](2026-10-16-cloud-orders-contract.md)；本契約只寫退款不同的地方。

## 1. 範圍

- 只退台北今天、只從目前餘額退。退款不能記到過去日期，補登中也不能退款；若是處理之前某天的事，在退款原因註明是哪一天（理由見[決策紀錄 §4](../../decisions.md#4-帳務操作)）。
- 取消訂餐時退還當筆實收，是另一個命令 `CancelRefund`；改錯的退款用更正、作廢或撤回。都見[更正與撤回契約](2026-10-16-cloud-transaction-mutations-contract.md)。

## 2. 規則

1. 金額是 1 到目前餘額的整數（上限 1,000,000），不退成欠款；餘額 ≤ 0 時不能退。
2. 理由必填，1–500 字。
3. 營業日必須是台北今天、狀態 open 或 reopened、不早於 `goLiveDate`，也不早於學生的期初日；已關帳回 `DAY_CLOSED`。
4. 停用帳戶也可以退；已刪除帳戶不行。

## 3. 命令

- `targets`：`{ transactionId, studentId, dayId }`；`studentId` 不得是 `__cashier__`。
- `expectedRevisions`：`{ transaction: 0, student, day }`。
- `payload`：`{ amount, reason }`。
- 收據：`reason == payload.reason`、`studentId == targets.studentId`、`businessDate == dayId`。
- `cashEffect`：`{ before: 0, after: -amount, delta: -amount, reasonKind: 'refund', refundAmount: amount }`。
- `before`／`after` 快照含 `head`、`student`、`day`、`transaction`；`before.transaction` 為 `null`。

## 4. 原子寫入

一次 commit 寫 `commands/{id}`、`system/dataHead`（seq + 1）、`days/{dayId}`（revision + 1）、`students/{studentId}`（revision + 1）與新的 `transactions/{id}`。少寫學生或營業日都被 Rules 拒絕。

- 交易文件：`type: 'refund'`、`amount` 為正整數、`mealPrice 0`、`paidAmount 0`、`mealKind: null`、`note` 等於理由、`studentNameSnapshot` 等於學生姓名、`createdSeq` 等於新 seq。不在 `paidAmount` 放負數，所有收款欄位維持非負。
- 學生：`currentBalance −= amount`；只改 `currentBalance`、`revision`、`lastCommandId`、`updatedAt`。
- 日統計：`activeTransactionCount + 1`、`accountRefunds += amount`；份數、餐費、`retainedReceipts`、櫃台收支都不變。

## 5. 應有現金

算式只寫在[後端規格 §7.1](2026-10-13-free-production-backend-spec.md)。退款只透過 `accountRefunds` 扣一次，不和學生收款互相抵銷；`cashEffect.refundAmount` 只是稽核紀錄，不參與計算。

例：開帳 1,000、學生 A 期初 100，退款 60 → A 餘額 40、`accountRefunds` 60、應有現金 940。

## 6. 畫面

- 選學生後在繳費（W）模式按「退款」打開退款框：顯示目前餘額，金額預設為全部正餘額（上限 1,000,000），理由必填；預覽「現金影響：−$X」與「退款後餘額」。
- 送出前一律跳確認框：「確定從 {姓名} 的帳戶退還 $X 現金嗎？退款後餘額 $Y」。
- 補登日不能退款，提示「補登中不能退款：退款會動到現場現金，只能在今天做。」
- 錯誤訊息：「退款金額必須是 1 到 {餘額} 的整數（不能超過目前餘額）」、「退款原因必填，且不能超過 500 字」、「帳戶餘額不是正數，沒有可退的金額」。
- 成功訊息在伺服器收據確認後以底部短暫通知顯示，不顯示命令序號：「已確認 {編號} {姓名} 退款 $X 完成」。
- 右欄「今日現金」有「帳戶退款」一行；付款明細列出「退款：{理由}」並另計「今日退款」，不算進「今日收款」。
- 刪除餘額為正的學生前，學生頁也用同一個命令先退完餘額，同樣記在今天，因此今天的營業日必須可寫。

## 7. 讀取與對帳

- `refund` 列：`mealPrice 0`、`paidAmount 0`、`amount` 1–1,000,000、理由非空、學生不得是 `__cashier__`。
- 日統計對帳由交易重算 `accountRefunds`；`retainedReceipts` 只算訂餐與繳費。與 `day.totals` 不一致時停下，不顯示金額。
- 日統計必須是 8 欄；沒有 `accountRefunds` 的 7 欄日統計回 `UNSUPPORTED_SCHEMA`，不顯示金額。

## 8. Rules 預算

見 [Rules 預算](../../ops/p05-rules-budget.md)。

## 9. 測試位置

- Rules 與命令：`frontend/src/firebase/__tests__/cloudRefund.spec.ts`。
- 畫面：`frontend/src/components/cloud/CloudOrdersPage.test.tsx`。
