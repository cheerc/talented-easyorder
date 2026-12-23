# 交易更正、作廢、取消與撤回契約

已入帳的交易只能用這裡的五種命令修改。算式的唯一來源是[後端規格 §7](2026-10-13-free-production-backend-spec.md)；交易文件的共用欄位見[訂餐契約 §2](2026-10-16-cloud-orders-contract.md)。

## 1. 範圍

- 五種命令：`CorrectTransaction`、`VoidTransaction`、`CancelKeepDeposit`、`CancelRefund`、`Undo`。
- 可修改的列：學生的訂餐、繳費、退款，以及櫃台收支（`studentId` 為 `__cashier__`）。
- 交易永遠不刪除，作廢只把 `status` 改成 `voided`。
- 畫面入口：F1 改當日交易（補登日視圖改該日）；F5「查帳與歷史更正」改過去日的學生交易，只提供更正與作廢，且只限從未關帳的日子（[後端規格 §7.3](2026-10-13-free-production-backend-spec.md)）。

## 2. 規則

1. 每種修改都要理由，1–500 字，存在命令的 `reason`（等於 `payload.reason`）。撤回的理由固定為「送出後立即撤回」。
2. 只能修改 `active` 的列；已作廢的列不能再改（回 `INVALID_INPUT`）。
3. 營業日必須是 open 或 reopened，且不早於 `goLiveDate`；已關帳回 `DAY_CLOSED`。
4. `CancelRefund` 與 `Undo` 會在櫃台退還或收回現金，只限台北今天的列。更正、作廢、取消留款也可用在 open 或 reopened 的較早日期。
5. 更正不改列的種類、帳戶與營業日：
   - 訂餐可改餐費、實收、備註（`amount = paidAmount − mealPrice`）。
   - 繳費的實收必須 ≥ 1；要改成 0 請作廢。
   - 櫃台收支不能改變收入／支出方向，金額 ≥ 1，原因不能空白。
   - 退款金額 ≥ 1、原因不能空白；調高時帳戶餘額不能變成負數。畫面另有兩個限制：訂餐頁在改完後餘額仍為負時不送出任何退款修改（調低、作廢也一樣）；帳戶歷史頁的退款金額只能維持或調低（今天的金流留在今天）。
   - 內容沒有變更時拒絕。
6. 取消只適用訂餐。
   - `CancelKeepDeposit`：有收款時，這筆變成同額繳費，餐點與菜單快照清空，現金不變，錢留在帳戶。沒收款時直接作廢，不留下 0 元繳費。
   - `CancelRefund`：作廢這筆訂餐，把當時實收的現金退還給學生。
7. `Undo` 只用在剛新增、還沒被改過的列，必須同時符合：
   - 原建立者本人（`operatorUid == auth.uid`）；
   - `revision == 1`；
   - `lastCommandId == payload.targetCommandId`。

   畫面的 5 秒是成功確認後的操作時窗，不是安全界線；Rules 以上面三條和台北今天把關。
8. 停用帳戶既有的交易仍可更正或取消，但不能新增餐點。已刪除帳戶的交易不能再改。

## 3. 命令

- `targets`：`{ transactionId, studentId, dayId }`。`studentId` 是學生 UUID 或 `__cashier__`，必須等於交易本身的學生。
- `expectedRevisions`：
  - 學生列：`{ transaction, student, day }`，三個都 ≥ 1；
  - 櫃台收支列：`{ transaction, day }`，沒有學生版本。
- `payload`：
  - `CorrectTransaction`：`{ mealPrice, paidAmount, amount, note, reason }`（完整新值）；
  - `Undo`：`{ targetCommandId, reason }`；
  - 其他三種：`{ reason }`。
- 收據檢查：`reason == payload.reason`、`studentId == targets.studentId`、`businessDate == dayId`。`before`／`after` 快照含 `head`、`day`、`transaction`，學生列另含 `student`；原值永遠可從 `before.transaction` 追溯。
- `cashEffect` 由 Rules 與 `cloudTransactionMutation.ts` 用同一算式計算：
  - `before`：這筆修改前的現金貢獻；`after`：修改後的現金貢獻；`delta = after − before`。
  - 現金貢獻：訂餐／繳費是 `paidAmount`；櫃台收支是 `paidAmount − mealPrice`；退款是 `−amount`；作廢的列是 0。
  - `reasonKind`：
    - 更正：金額有變是 `correction`，否則 `none`；
    - 作廢：原本有現金是 `correction`，否則 `none`；
    - 取消留款：`none`；
    - 取消退款，或撤回訂餐／繳費：有收款是 `refund`，否則 `none`；
    - 撤回櫃台收支或退款：`reversal`。
  - `refundAmount`：`reasonKind` 是 `refund` 時等於原實收，否則 0。只是稽核紀錄，不參與應有現金計算。

## 4. 原子寫入

一次 commit 寫 5 份文件（櫃台收支列沒有學生，寫 4 份）：

- `commands/{id}`；
- `system/dataHead`：seq + 1；
- `days/{dayId}`：revision + 1；
- `students/{studentId}`：revision + 1；
- 既有的 `transactions/{id}`：revision + 1、`lastCommandId`、`updatedAt`。

少寫任何一份都被 Rules 拒絕；沒有命令就直接改交易也被拒絕，使用權持有者也一樣。

- 交易：只能改 §2 允許的欄位。建立時間、帳戶、日期、建立者、`createdSeq` 都不變。
- 學生：`currentBalance = 原餘額 − 舊貢獻 + 新貢獻`，學生貢獻是 `amount`，退款是 `−amount`，作廢是 0。只改 `currentBalance`、`revision`、`lastCommandId`、`updatedAt`。
- 日統計：8 欄都改成 `原值 − 舊列貢獻 + 新列貢獻`（`cloudLedgerProjection.contribution`）。作廢的列不計份數、餐費與收款；取消留款後只計 `retainedReceipts`。

## 5. 應有現金

算式不因更正而不同，見[後端規格 §7.1](2026-10-13-free-production-backend-spec.md)。

例：開帳 1,000、學生 A 期初 100。
1. A 訂餐 90、實收 100：應有現金 1,100，A 餘額 110。
2. 餐費更正為 110：現金不變，A 餘額 90。
3. 取消並退款：訂餐作廢、`retainedReceipts` 減 100，應有現金回到 1,000，A 餘額回到 100。

## 6. 畫面（F1）

- **撤回**：新增（訂餐、繳費、櫃台收支、退款）由伺服器確認後，底部短暫通知顯示「送錯了？可撤回 {誰} 的{項目}：現金 ±$X，餘額回到 $Y」與「撤回」按鈕，5 秒後消失；補登日不提供。成功訊息（不顯示命令序號）：「已撤回 {誰} 的{項目}，帳戶餘額與現金已回復」。
- **付款明細（E）**：列出這位學生當日所有的列，包含作廢的列（標示「已作廢」、刪除線、不計入合計）。有效列可以修改。
- **今日現金**：櫃台收支列有「更正」「作廢」；作廢的列標示「已作廢」。
- **修改表單**：
  - 訂餐的動作：更正；取消訂餐，錢留在帳戶；取消訂餐並退還 $X。沒收款的訂餐只有一個「取消訂餐」；補登日不提供退還現金。
  - 其他列的動作：更正、作廢（記錯了）。
  - 依列的種類顯示可改欄位；更正與作廢的理由必填。取消訂餐的理由選填，未填時前端送出「取消訂餐」；命令與 Rules 仍要求 1–500 字非空理由。
  - 預覽「現金影響」（含帳本更正／退還現金給學生／沖回）與「帳戶餘額：$A → $B」，算式與 Rules 相同。會被拒絕的內容在送出前就顯示原因並停用確認鈕。
  - 作廢會改變現金時提醒「作廢只更正帳本，不是今天退現金或收現金；要把錢退給學生請改用退款。」
- **送出**：結果不明時的處理見[訂餐契約 §5.6](2026-10-16-cloud-orders-contract.md#56-送出與結果確認)。版本衝突時顯示「這筆交易、學生或營業日已在別處變更，{動作}沒有生效。已重新讀取最新資料，請確認後再操作。」，並保留表單。

## 7. 讀取與對帳

- 交易清單含 `voided` 列；日統計對帳以作廢列貢獻 0 重算，與 `day.totals` 不一致時停下。
- 備份的解碼與重播接受這五種命令，形狀同 §3。重播以命令的 `after` 快照覆寫交易，重算 8 欄 `totals` 必須等於 `day.totals`，否則拒絕整份備份。

## 8. Rules 預算

見 [Rules 預算](../../ops/p05-rules-budget.md)。

## 9. 測試位置

- Rules 與命令：`frontend/src/firebase/__tests__/cloudTransactionMutation.spec.ts`。
- 算式與命令格式：`frontend/src/domain/__tests__/cloudTransactionMutation.test.ts`。
- 備份相容：`frontend/src/firebase/__tests__/cloudBackup.spec.ts`。
- 畫面：`frontend/src/components/cloud/CloudOrdersPage.test.tsx`、`frontend/src/components/cloud/CloudAccountHistoryPage.test.tsx`。
