# 計畫：移除學生 500 份上限與帳戶歷史頁的更正

- 基準：`main` 的 `fb36520`（#795）。行號以此為準；前面的 PR 合併後要重新定位。
- 決定：使用者 2026-12-23 選擇兩項都刪。
- 本檔只放計畫分支，不併入 `main`。

## 目標

1. 學生名單沒有份數上限，畫面不再顯示容量。
2. 帳戶歷史頁（F5）只查帳。過去、從沒關帳的日子改從補登更正。
3. 程式與測試淨減少約 1,400 行，不改任何已存資料的讀法。

## 範圍外（兩個 PR 都不做）

- 不改 `firestore.rules`、命令種類、payload、收據解碼、備份與重播。`CorrectTransaction`、`VoidTransaction` 照常由訂餐頁使用。
- 不動 Rules 的 `listWithinLimit()`：它限制單次查詢，不限制學生總數。
- 不動供應商的 500 份上限（`cloudDayVendorRepository.ts:43`），也不刪 `cloudRulesProof.spec.ts`。兩者另案。
- `firestore.rules:18-19` 的註解說完整掃描讀到 500 份會自己停，PR 1 之後對學生不再成立。只是註解，下次改 Rules 時一起修。
- 不新增補登功能，不改訂餐頁與日結頁的行為。
- 不部署。

## 順序

| 順序 | 內容 | 開始條件 | 合併條件 |
|---|---|---|---|
| 0 | #788 型別檢查 | 進行中 | 不屬本計畫 |
| 1 | PR 1：學生上限 | #788 已合併 | 一般審查與 CI |
| 2 | PR 2：F5 更正 | PR 1 已合併 | 獨立 Reviewer、CI，**以及下方的 firebase-test 關卡** |

兩個 PR 都改 `docs/decisions.md`，所以依序做，不平行。

## PR 1：移除學生 500 份上限

### 改動

| 檔案 | 改什麼 |
|---|---|
| `frontend/src/firebase/cloudStudentRepository.ts:31`、`:403-431` | 刪 `MAX_STUDENTS` 與三個「超過 500 人」錯誤。每頁 `STUDENT_PAGE_SIZE`（200）讀到不足一頁為止。保留伺服器確認、逐份解碼、前後 head 比對 |
| `frontend/src/components/cloud/CloudStudentsPage.tsx:198-199`、`:1396-1397`、`:1600-1605` | 刪兩個常數、兩個計數、容量文字與警示 |
| `frontend/src/components/cloud/CloudStudentsPage.css:179-183` | 刪 `.cloud-students__documents` |
| `frontend/src/maintenance/capacityGate.ts:62`、`:85` | 只改註解：500 是估算規模，不是程式上限。數字與輸出不變 |
| 學生契約 §6.1、§6.2 | 刪上限與容量兩項，改寫「讀完整份名單，沒有份數上限」 |
| `docs/decisions.md` §5 | 記：不設上限。真正的限制是每日免費讀取量 |

後端規格 §8、§10 的「500」是驗證規模，保留。

呼叫端只有五頁，介面不變：訂餐（`cloudOrderRepository.ts:478`）、報表（`cloudReadRepository.ts:901`）、刷臉平板（`CloudFaceBridgePage.tsx:238`）、學生、帳戶歷史。

### 測試

- **RED**
  - `cloudStudentRepository.spec.ts:170-185`：兩筆併成一筆「501 份跨三頁讀完，順序與字串編號不變」。現在會得到 `INCOMPLETE_SNAPSHOT`。
  - `CloudStudentsPage.test.tsx:1497`：改成斷言畫面沒有「學生文件」。現在會失敗。
- **GREEN**：上表的實作。
- **刪除**：`CloudStudentsPage.test.tsx:1505-1520` 整筆、`:1172` 與 `:1499` 的斷言；`frontend/e2e/cloud-production.spec.ts:1639`。
- **保留**：`cloudStudentRepository.spec.ts:187` 起「任一頁有壞資料就整份拒絕」，以及讀取期間變動的測試。

### 驗收

1. 501 份學生可完整讀出。
2. 學生頁沒有容量文字或警示，「N / M 位」仍在。
3. `grep -rnE "MAX_STUDENT|STUDENT_DOCUMENTS|學生文件 |超過 500 人" frontend/src frontend/e2e` 沒有結果。

### 驗證命令（在 `frontend/`）

```bash
npx vitest run src/components/cloud/CloudStudentsPage.test.tsx src/maintenance/__tests__/capacityGate.test.ts
EASYORDER_REQUIRE_CLOUD_STUDENTS=true npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only firestore "npx vitest run src/firebase/__tests__/cloudStudentRepository.spec.ts --maxWorkers=1"
npm run lint
npx tsc --noEmit -p tsconfig.app.json
node ../scripts/check-docs.mjs
```

完整單元測試與 E2E 交給 CI。

## PR 2：F5 只查帳

### 改動

| 檔案 | 改什麼 |
|---|---|
| `frontend/src/components/cloud/CloudAccountHistoryPage.tsx` | 刪更正草稿、`⋯` 選單、表單、送出、10 秒提示、查詢與重試、`mutationRecoveryRegistry`（主要在 `:43-134`、`:144-148`、`:431-804`、`:941-974`，以及 state 與重設清單中的對應欄位）。保留查詢、失去使用權時清空畫面、晚到的讀取不得覆寫 |
| 同檔 `:819`、`:851`、`:867` | 標題改「查帳」，區段改「區間交易」，讀取中文字拿掉「更正入口」 |
| 同檔操作欄 `:887-896` | 條件與現在的 `canMutate`（`:432-440`）相同：交易有效（`status === 'active'`）、過去、日期 `open`、`lastSettlementRevision === 0`、帳戶未刪除，才顯示「要更正請到日結頁補登這一天」。已作廢的列維持「唯讀」，其他情況的文字不變 |
| `frontend/src/components/cloud/CloudAccountHistoryPage.css:54-58`、`:64-112` | 刪更正表單、復原區、選單樣式 |
| `frontend/src/domain/cloudLedgerReport.ts:245`、`frontend/src/firebase/cloudReadRepository.ts:963` | 刪 `studentRevision`，只有更正在用 |
| 後端規格 §7.3 第三段、§10 L07 | F5 唯讀；過去未關帳日從補登檢視更正，並寫明那天之後要照日結契約 §14 零差額關帳。L07 改為從訂餐頁的補登檢視更正 |
| 更正契約 §1、§2 第 5 點、§9 | 刪 F5 入口與 F5 退款限制，更新測試位置 |
| 訂餐契約 `:182` | 頁名改「查帳（F5）」 |
| `docs/decisions.md` | 改寫 `:73`「帳戶歷史頁不能調高過去的退款」；新增：F5 只查帳，理由是能改的日子和補登相同；代價是更正過的日子不能再帶差額關帳（見下方 Rulings 第一點） |

`cloudOrderRepository.ts` 的 `mutateTransaction`、`confirmPendingIntent`、`cleanupConfirmedIntent` 由訂餐頁使用，不刪。`useCloudActionOwner` 另有報表與診斷頁使用，不刪。

### Rulings

- **代價：更正過的過去日子不能再帶差額關帳。** F5 和補登能改的日子相同，但關帳條件不同。使用者決定前已被告知這項代價，選擇接受。
  - 現在：在 F5 更正沒有標記的日子，之後仍可「實點 ≠ 應有」加備註關帳。
  - 之後：更正前要先開始補登。有標記的日子只能零差額關帳，有對齊日時實點還要等於對齊日的開帳現金（日結契約 §14、`firestore.rules` 的 `validDaySettlementCommand`）。標記不能取消。
  - 例：昨天沒關帳，抽屜真的短少 50，今天已用短少後的金額開帳。更正昨天一筆繳費後，要在昨天補一筆 50 的櫃台支出並寫原因才能關帳；對齊日是今天時，也可以帶原因改今天的開帳現金。短少因此記成昨天的收支，或移到今天，不再是昨天的日結差額。
  - 不需要更正的日子不受影響，照樣可以帶差額關帳。
- 退款：補登檢視沿用訂餐頁規則，過去的退款列可以調高，只要改完餘額不為負。這是現有行為，修正的是那一天的紀錄，不是今天付的錢。
- 餘額為負（改完後仍為負）時不能改退款，調低和作廢都不行。F5 現在兩者都可以，刪掉後就不行（更正契約 §2 第 5 點）；這和 `decisions.md` 已裁定的「餘額為負時不做退款修改」一致。
- 不做直接跳到補登的按鈕。發生次數少，一行文字就夠。

### 測試

- **RED**（`CloudAccountHistoryPage.test.tsx`）：過去、未關帳的有效交易沒有「更正」「作廢」，並顯示「要更正請到日結頁補登這一天」。現在會失敗。同一筆再放一列已作廢的交易，斷言它顯示「唯讀」、沒有這行提示。
- **替代路徑的保護**（`CloudOrdersPage.test.tsx` 的 `backfill view`）：更正 `tx-live`（當天就記好的列），斷言 `mutateTransaction` 收到 `dayId: GAP` 與三個版本號。這筆現在就會通過，PR 要寫明它不是 RED。現有 `:2161` 只檢查按鈕，沒有送出。
- **E2E**（`cloud-report-history.spec.ts` 的 R01/L07）
  - `:831-921` 改成：F5 確認沒有更正鈕，到訂餐頁選 `d2`，從付款明細把 80 改成 105，再回 F5 核對餘額與 105。`d2` 在測試資料裡已有補登標記。
  - 保留「後日日結文件逐位元不變」的斷言。
  - 只為攔截 F5 重讀而寫的診斷與輔助函式（`:190-278`、`:301-368`、`:928-932`）確認沒有其他用途後刪除。
- **刪除**
  - E2E `:962-1147` 整筆。
  - 單元測試 `:224`、`:275`、`:359`、`:458`、`:479`、`:501`、`:543`、`:578-773` 整個 describe、`:922`、`:943`、`:955`。
- **改寫**：`:315`（今天的列仍顯示「唯讀」，並斷言沒有補登提示；這是今天這個邊界的唯一測試）、`:331`（已刪除帳戶只顯示說明）、`:387`（失去使用權時清空候選與內容）、`:875`（只留查詢按鈕）、`uiTextContract.test.ts:66`、`cloudPagesCss.test.ts:57`、`cloudReadRepository.spec.ts:380`。

「不重送、遲到結果、同編號重試」的行為在訂餐頁各有測試（`CloudOrdersPage.test.tsx`、`p13b2-pending-journal.spec.ts`）。實作者刪除前要逐筆對照；有 F5 獨有的共用行為就移到訂餐頁測試，並在 PR 列出對照表。

### 驗收

1. F5 對任何交易都不能送出命令；查詢、稽核、日結版本、補記、資料已更新提示照常。
2. 從補登檢視更正當天就記好的交易可以送出，F5 看得到新金額，後日日結不變。
3. `grep -nE "mutateTransaction|createCloudOrderRepository|mutationRecovery" frontend/src/components/cloud/CloudAccountHistoryPage.tsx` 沒有結果。
4. `git diff --stat` 不含 `firestore.rules`、`cloudBackup.ts`、`cloudCommandSchema.ts`、`cloudCommandRepository.ts`。

### 驗證命令（在 `frontend/`）

```bash
npx vitest run src/components/cloud src/__tests__/uiTextContract.test.ts src/__tests__/App.mode.test.tsx
npm run test:cloud-reports
npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only auth,firestore "npx playwright test --config playwright.p12c.config.ts --trace off"
npm run lint
npx tsc --noEmit -p tsconfig.app.json
node ../scripts/check-docs.mjs
```

## 合併 PR 2 前的 firebase-test 關卡

**結論：PR 2 可以先實作與審查，但要等這項測試通過才合併。PR 1 不用等。**

補登日關帳的文件存取次數，以不靠快取計算：

| 情況 | 次數（上限 20） | 算法 |
|---|---:|---|
| 補登日第一次關帳，有對齊日 | 20 | 中央 8＋投影 7＋租約 1＋標記 2＋對齊日 2 |
| 重開後再關帳，有對齊日 | 23 | 上一列＋中央規則讀前一版 1＋前一版的 `VerifyMutation` 2 |

- `docs/ops/p05-rules-budget.md` 的 17 只計租約的 `VerifyMutation`，沒有計標記、對齊日與前一版，所以較小。
- Firestore 文件說部分存取會被快取，快取不計入上限（[Access call limits](https://firebase.google.com/docs/firestore/security/rules-conditions#access_call_limits)）。所以 23 可能照樣通過，但沒有保證。
- Emulator 會通過（`cloudDayClose.spec.ts` 的 `P11c3.10`），沒有 firebase-test 的紀錄。
- 23 不是 PR 2 造成的：F5 本來就不能改關過帳的日子。但 PR 2 會讓更多日子帶補登標記，標記又不能移除；如果重開後關不了帳，那天沒有別的出路。

### 測試步驟（使用者在 firebase-test 操作，合成資料）

今天要先開帳，否則沒有對齊日，次數會少算，測不到最壞情況。

1. 選一個過去、未關帳、從沒關過帳的日子，在日結頁開始補登。它和今天之間不能有其他已開帳的日子。
2. 到訂餐頁的補登檢視記一筆繳費 100，再把它更正為 120。
3. 記一筆收支，讓那天的應有現金等於今天的開帳現金。
4. 關帳，記下是否成功。
5. 重開，不改任何帳，再關帳，記下是否成功。

### 結果怎麼處理

| 結果 | PR 2 |
|---|---|
| 第 4、5 步都成功 | 可以合併；把日期與結果記進 `p05-rules-budget.md` 的 P11c3 |
| 第 4 步失敗 | 停止。補登本身不能用，保留 F5 更正，另開 issue |
| 只有第 5 步失敗 | 暫不合併。先另案修好重開後的關帳 |

## 風險

| 風險 | 處理 |
|---|---|
| 更正過的過去日子只能零差額關帳，真的短少要另記收支 | 已接受的代價，見 PR 2 的 Rulings；PR 2 的說明與 `docs/decisions.md` 都要寫出來 |
| 刪 F5 復原流程時，誤刪共用行為的唯一測試 | PR 附刪除測試與訂餐頁測試的對照表，Reviewer 逐筆核對 |
| 更新前送出的 F5 更正結果未知 | 命令日誌與格式不變，由全站「待核對命令」處理。Reviewer 核對 `CloudPendingRecoveryBoundary` 不依賴 F5 |
| 還開著的舊分頁仍有更正表單 | Rules 沒變，舊分頁照常可用，不會產生新格式 |
| 學生非常多時讀取量變高 | 每天 100 筆命令時，每多 100 份約多 2,000 次讀取（`p16-capacity-gate.json`：100 份 21,652、200 份 23,654）。線性推算約 1,500 份才到每日 50,000；這是推算，未實測 |
| 回退 | 兩個 PR 都只有前端，直接還原即可，沒有資料要轉換 |
