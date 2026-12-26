# 程式品質改善計畫

狀態：使用者已同意三批都做（2026-12-26），通過獨立審查後才開始實作。本檔只放在計畫分支，不併入 `main`，完成後連同分支刪除。

基準：`main` 的 `4fef7f1`。文中的數字都在這個 commit 上實測；行號只供找位置，實作時以當時的程式為準。

## 1. 結論

這個系統的底子已經不錯：TypeScript strict 沒有錯誤、ESLint 沒有問題、來源碼沒有 `any`、帳務寫入有 Rules 和 Emulator 測試把關。所以不需要大改，也不需要形式化驗證工具。值得做的是下面四件事，依重要性排列：

1. **有些 Rules 檢查沒有測試看著。** 實際放寬 Rules 後，既有測試照樣通過（§3.1、§3.2）。這是本計畫最重要的發現。
2. **沒人用的舊程式還留著**，其中包含一套多餘的應有現金算式；正式程式裡也還有兩套並存。之後的人或 agent 容易只改到其中一套（§3.3）。
3. **可以由工具判斷的事，現在靠人記**：死碼、模組界線、E2E 的型別、漏接的 Promise（§3.4）。
4. **三個大畫面各自抄了一份「送出、結果不明、查詢、重試」流程**，改一處要記得改三處（§3.5）。

計畫分 13 個 phase，每個 phase 一個 PR，分成三批，依序慢慢推進。每一批做完都可以停，不會留下半成品。

| 批次 | Phase | 內容 |
|---|---|---|
| 甲：先補洞、先刪 | 1–4 | 修 #797／#799、補 Rules 測試並刪舊副本、平板時限測試、刪死碼 |
| 乙：交給工具看守 | 5–7、8A、8B | 死碼與界線檢查、型別設定、帳務性質測試、E2E 改每日執行、CI 拆平行 |
| 丙：整理大畫面 | 9–12 | 共用解碼小工具、共用命令流程（逐頁搬） |

### 1.1 使用者已決定的事（2026-12-26）

| # | 問題 | 決定 |
|---|---|---|
| D1 | 做到哪一批？ | 三批都做，慢慢推進。Phase 10、11 的停止條件仍然有效 |
| D2 | 要不要把 `e2e` 設成 `main` 的必要檢查？ | 不要，E2E 每日執行就好。做法見 Phase 8A；分支保護設定不用改 |
| D3 | 新增 `knip` 和 `fast-check` 兩個開發用套件？ | 同意 |

Phase 8A 的「部署前檢查」**不是**使用者的決定，是本計畫為了補回 D2 移走的保障而加的，已告知使用者；使用者不要的話，只拿掉那一步，其餘不受影響。

## 2. 目標、範圍與不做的事

### 2.1 目標

- 放寬 §3.1 列出的任何一條建立訂餐／儲值檢查，或改動平板的 10 秒、45 秒時限，CI 會變紅。其他命令的 Rules 檢查不在這次的保證內。
- 來源碼只剩正式程式會走到的東西，新的死碼由 CI 擋下。
- 模組界線、E2E 型別、漏接 Promise 由 CI 檢查，不再靠審查者記得。
- 程式與測試的總行數下降。PR 從送出到 CI 有結果的時間縮短。
- E2E 每日失敗時一定有人知道，而且經部署 workflow 或本機 `firebase-test` 入口部署的程式都跑過 E2E（使用者自己在本機部署正式環境的路徑不改）。

### 2.2 不在範圍

- **備份與還原**：目前暫緩。`frontend/src/firebase/cloudBackup.ts`、備份測試與還原 CLI 都不改，連重複的小工具也不動。
- **`firebase-production`、部署、正式資料、金鑰、付費方案**：不碰。
- **`firestore.rules` 的行為**：整份計畫不改 Rules。Phase 2、3 只加測試；若測試揭露 Rules 真的有錯，停下來另外開 issue。
- **資料格式**：不改集合名、欄位名、命令種類、payload。[決策紀錄](../../decisions.md)列為刻意保留的相容行為全部保留。
- **平板 App 的程式**：在它自己的 repo 另外計畫；本計畫只負責兩邊契約的檢查（Phase 3）。

## 3. 現況證據

規模：非測試來源碼約 3.97 萬行，測試與 E2E 約 6.81 萬行。最大的檔案是 `frontend/src/components/cloud/CloudOrdersPage.tsx`（2,763 行）。

### 3.1 訂餐 Rules 有檢查沒被測到

做法：在 repo 外複製一份 `firestore.rules`，放寬建立訂餐與儲值的檢查，用 `EASYORDER_TEST_RULES_PATH` 指向它跑 Emulator 測試。分兩次做，第二次是計畫審查時補做的：

| 放寬的檢查 | 位置（`firestore.rules`） | 舊副本有測 |
|---|---|---|
| **第一次** | | |
| 學生姓名、菜名、菜單價格、供應商 ID 與名稱必須等於當時資料 | 966–970 | 部分 |
| 菜單版本必須是目前版本 | 1077 | 有 |
| 日期不得早於學生期初日 | 1018、1091 | 有 |
| 餐費必須是 0 到 1,000,000 的整數 | 961、1071 | 有 |
| 儲值金額必須大於 0 | 963、1085 | 有 |
| 交易文件不得多出未知欄位 | 947 | 有 |
| **第二次** | | |
| 實收金額不得超過 1,000,000 | 963、965、1072、1085 | 有 |
| 日期不得早於啟用日 | 956、1003、1093 | 有 |
| 便當餐費必須等於當天菜單價格 | 1078 | 有 |
| 交易的伺服器時間與建立序號 | 974–975、981、1120–1121 | 有（時間） |
| 交易金額等於實收減餐費 | 964 | 沒有 |
| 交易的實收與餐費等於命令內容 | 960、962 | 沒有 |
| 交易類型與餐別 | 958–959 | 沒有 |
| 交易狀態與版本 | 972–973 | 沒有 |
| 交易的操作者 | 976–977、1123–1124 | 沒有 |
| 備註、來源裝置、其他餐點名稱 | 971、978–979 | 沒有 |
| 命令記錄的現金變動 | 1089 | 沒有 |
| 命令記錄的學生與日期版本 | 995–996 | 沒有 |

結果：**沒有任何一項測試因為 Rules 變鬆而失敗。** 第一次 10 個測試檔 721 項，第二次 11 個測試檔 759 項；第二次每一列還各用一筆違規訂餐確認：正式 Rules 拒絕，放寬後接受。每個 Emulator 的第一項測試可能因冷啟動逾時，放寬逾時設定後都通過。還原、備份、容量等測試檔沒有跑。

現在的正式 Rules 是對的，這不是漏洞；問題是以後有人改壞了，CI 不會發現。表中標「有」的，只有 `frontend/src/firebase/__tests__/cloudRulesProof.spec.ts` 在測，但它測的是一份早期的 Rules 副本，不是正式的 `firestore.rules`。

這份副本加測試共 2,255 行、36 項。除了上表標「有」的各列，其餘主題在正式 Rules 的測試有對應：

| 舊測試的主題 | 正式 Rules 的對應測試 |
|---|---|
| 訂餐與儲值整批寫入、重送、夾帶兩筆命令、缺少任一文件 | P05.2、P05.3、P05.12–P05.16、P05.34 |
| 假造命令上的序號、操作者、時間、租約 | P05.28、P05.29、P05.35、`cloudRulesMatrix.spec.ts` |
| 實收金額為負、學生與日期快照不符、已關帳日、直接寫入 | P05.9、P05.17、P05.18、P05.30、P05.31 |
| 更正、作廢、取消退款 | P10.3、P10.4、P10.19、P10.20 |
| 關帳、重開、不可改寫 | P11.1、P11.2、P11.7、P11.10–P11.12 |
| 身分與租約 | A01、A02、A04 系列、P05.22 |

P05.31 也有一筆 1,000,001 的案例，但它是被餘額檢查擋下，不能證明金額上限有測到。

### 3.2 平板契約的時限沒被測到

契約規定事件 10 秒失效、櫃台 45 秒內要有心跳。`firestore.rules:2552`、`firestore.rules:2573`、`firestore.rules:2617` 直接寫死數字。把它們改成 5 秒與 25 秒後，三個橋接測試檔共 46 項**全部通過**（改長則會有 2 項失敗）。原因是測試只用 11 秒和很舊的心跳驗證「太晚要拒絕」，沒有驗證「還在時限內要接受」。

若有人誤改這些數字，學生會在正常等待時間內被拒絕，CI 不會發現。

另外，兩個 repo 的契約 fixture 目前逐位元相同。平板 repo 會比對釘住的版本，但用真的平板用戶端打真的 Rules 的測試 `EasyOrderEmulatorContractTest` 只能手動跑。

### 3.3 死碼

用 knip 的正式模式掃描，約有 51 個只有測試在用的 export、10 個沒人用的檔案、16 個沒人用的型別。主要是：

- `frontend/src/domain/cashClose.ts`、`frontend/src/domain/cashSession.ts`、`frontend/src/domain/ledgerReport.ts`：執行期函式只有測試在用，正式程式只用到型別。前兩個檔案含一套沒人用的應有現金算式。
- `frontend/src/domain/ledgerExport.ts`：正式程式只用兩個欄名常數。
- `frontend/src/firebase/firestoreSchema.ts`（326 行）：早期的 schema，正式程式只用兩個型別。
- `frontend/src/components/ui/` 的 `NumberField`、`NumericInput`、`PageSkeleton`、`ReasonField`、`Tabs`，以及 `frontend/src/hooks/useConnectionStatus.ts`。

另外，**正式程式本身有兩套應有現金算式**，目前結果相同：`frontend/src/domain/cloudCommandSchema.ts:1490` 的 `settlementExpectedCash` 用於寫入關帳、核對收據和日結頁；`frontend/src/domain/cloudLedgerProjection.ts:212` 的 `expectedCashFromTotals` 用於訂餐頁。只改其中一套，訂餐頁和日結就會對不上。加上死碼那套，都違反根目錄 `CLAUDE.md`「金額只有一套算式」。

有些看似沒人用但**不能刪**：`frontend/src/firebase/operatorAdmin.ts`（與維護工具做一致性比對）、`frontend/src/maintenance/`（由 `scripts/easyorder-data-maintenance.mjs` 和容量測試使用）。

### 3.4 工具可以看守但還沒看守的事

| 檢查 | 現在的違反數 |
|---|---|
| E2E 與 Playwright 設定檔的型別（目前不在任何 tsconfig 內） | 74，集中在 3 個 spec |
| `exactOptionalPropertyTypes`／`noImplicitOverride`／`noImplicitReturns` | 29／2／0 |
| 漏接 Promise（`no-floating-promises`／`no-misused-promises`） | 0／2 |
| `switch` 漏掉分支（`switch-exhaustiveness-check`） | 1（該處有 `default`） |
| 模組界線：`domain` 不依賴 `firebase` 目錄 | 2（都是型別） |
| 模組界線：`firebase` 不依賴 `store` | 1（`frontend/src/firebase/authService.ts:7`） |
| 模組界線：畫面不直接用 Firebase SDK 的值 | 4 個畫面共 17 處抄同一段 `getAuth(...)` |
| 循環相依 | 2 |

### 3.5 重複的程式

- `CloudDayVendorsPage.tsx`、`CloudDayClosePage.tsx`、`CloudStudentsPage.tsx` 各有一份命令送出與復原流程（`beginAttempt`、`showUnknownResult`、`settleWithReceipt`、`runPreparedCommand`、`checkPendingCommand` 等），每頁約 500–600 行。
- 流程狀態用好幾個獨立旗標表示（可否重試、收據、逾時、安靜模式），型別允許不可能的組合。
- 讀取文件的小工具（檢查整數、檢查欄位、檢查日期、解 `dataHead`、解租約）在 `frontend/src/firebase/` 各檔重複 3 到 6 份。

### 3.6 帳務邏輯的測試強度

用變異測試（故意改壞程式，看測試會不會失敗）量純函式測試：

| 檔案 | 抓到的比例 |
|---|---|
| `postCloseEntries.ts` | 100% |
| `ledgerAnomalies.ts` | 96% |
| `openingPostClose.ts` | 90% |
| `cloudTransactionMutation.ts` | 69% |
| `cloudLedgerProjection.ts` | 61% |

後兩者沒抓到的多在退款、已作廢交易、櫃台收支方向。這只算純函式測試，部分漏網的可能被 Emulator 測試抓到。

試寫一個約 55 行的性質測試：隨機產生交易與更正，檢查「逐筆累加」和「全部重算」的日合計、現金、餘額一致。2,000 輪約 0.2 秒，全部通過，也就是目前沒有發現帳務算錯；它同時把 `cloudTransactionMutation.ts` 提高到 75%。

### 3.7 CI 時間

整體約 15–17 分鐘。`build-and-test` 是單一工作依序跑，889 秒，其中容量測試 157 秒、還原 101 秒、Rules 矩陣 61 秒、日結 61 秒。最長的 E2E 分組 471 秒，其中裝系統套件就佔 175 秒。P06 步驟會重跑 P05 已經跑過的 `cloudCommands.spec.ts`，約 40 秒。`ci.yml` 裡約有 16 段幾乎相同的「檢查測試數不為零」內嵌程式。

E2E 現在跑兩次：每個 PR 與每次推到 `main` 各跑一次（`ci.yml` 的 `e2e-shards`），`.github/workflows/e2e-tests.yml` 每天再跑一次。每日那次失敗會自動開 `nightly-e2e` issue，已多次實際運作（例如 #769、#780）。但它和 PR 上的那次有三個差別：

- 每日那次**沒有** Hosting 與 CSP 的瀏覽器測試，PR 那次有。
- 開 issue 的步驟用 `failure()` 判斷。它和測試在同一個工作裡，所以整個工作逾時或被取消時，很可能**不會開 issue**（推論，沒有實測）。獨立的通知工作不受影響。
- 排程設在台北時間 02:00，但 GitHub 會延後，最近十次約在 04:30 到 08:00 才開始。

部署的前置條件是該 commit 在 `ci.yml` 的 push 執行成功，所以目前部署前一定跑過 E2E。把 E2E 移出 `ci.yml` 會讓這個保障消失，Phase 8A 要補回來。

### 3.8 兩個已知問題都能重現

- **#797**：把 `findOpeningContext` 延遲 200 毫秒，`CloudDayVendorsPage.test.tsx` 的「keeps the recorded entry and never records a second one when the opening is rejected」就會失敗。原因是查詢結果只記「哪一天」，重新載入後同一天的舊結果仍被當成最新（`frontend/src/components/cloud/CloudDayVendorsPage.tsx:1560` 起）。
- **#799**：再按一次已選取的帳戶，按鈕會清掉資料並設成讀取中，但觸發讀取的條件沒變，所以永遠停在讀取中（`frontend/src/components/cloud/CloudAccountHistoryPage.tsx:289`）。

兩個是同一類錯誤：讀取狀態和「是哪一次讀取」分開存放。

## 4. 七個面向：做什麼、不做什麼

| 面向 | 已經有 | 這次做 | 不做，以及原因 |
|---|---|---|---|
| 1. 程式形狀 | strict、無 `any`、命令種類已分型 | 查詢狀態綁定請求（P1）；刪死碼（P4）；共用解碼（P9）；命令流程改成一個模組，狀態改成不能表示矛盾組合的型別（P10–12） | **全面改用品牌型別**（例如學生 ID 和交易 ID 用不同型別）：要改上百處，Rules 和收據核對已擋下送錯 ID。**codemod 工具**：重複處約 50 個且寫法有差異，逐一核對比寫轉換程式安全 |
| 2. 靜態分析 | `tsc -b`、ESLint、React hooks 規則、文件檢查 | knip、模組界線、Promise 規則（P5）；E2E 型別、兩個 TypeScript 旗標（P6） | **自動排版工具**：會改動幾乎每個檔案，讓 `git blame` 失去作用。**`noPropertyAccessFromIndexSignature`**：4,421 處，只換寫法。**`noUncheckedIndexedAccess`**：585 處，多半只會加上 `!`。**專門的界線工具**：ESLint 內建規則就夠 |
| 3. 測試 | 真 Rules 的 Emulator 測試、契約 fixture、E2E、Rules 允許／拒絕矩陣 | 補 Rules 缺口並刪副本（P2）；時限邊界（P3）；性質測試（P7）；變異測試只在 P7 手動量前後 | **畫面截圖比對**：字型與平台差異會誤報。**每個 PR 跑變異測試**：慢，且分數不是目標。**隨機測 Rules**：每輪都要開 Emulator，P2 的逐條放寬更直接 |
| 4. 形式化方法 | 無 | 不引入工具。用型別排除矛盾狀態（P10）和性質測試（P7）取得同樣好處的主要部分 | **TLA+**：同時只有一個櫃台持有租約，平板送單的交錯情況已有 14 項 Emulator 測試；規格要另外維護，而且證明的是模型，不是程式。**Lean／Coq、Z3**：帳務是整數加減，性質測試已足夠。**重新考慮的條件**：允許多個櫃台同時寫入，或送單流程再出現一次由執行順序造成的錯誤 |
| 5. 執行期 | 收據核對、帳務異常頁、日合計重算比對、本機診斷紀錄、測試環境先行 | 不新增 | **追蹤與監控服務**：多一個外部服務和個資出口。**功能開關、分批上線**：只有一個櫃台，沒有分批的對象；`firebase-test` 已扮演這個角色。**確定性模擬、錄製重播**：命令帳本本身就能重播 |
| 6. 回饋速度 | CI 分組、鎖定版本、`demo-easyorder` 隔離、每日 E2E | E2E 改為只在每日與部署前執行（P8A）；平行化、去重複（P8B） | **遠端快取或自架執行機**：成本高於省下的時間。**AI 評測（evals）**：產品裡沒有 AI |
| 7. 判斷力 | `CLAUDE.md`、`REVIEW.md`、獨立審查 | 每個 phase 把已由工具檢查的規則從文字移除，改成指向工具 | **新增 skill 或更多規則文字**：能交給工具的就不寫成文字 |

## 5. Phase

### 5.0 每個 phase 共同的規則

- 依 [CONTRIBUTING.md](../../../CONTRIBUTING.md) 開 PR，並由非作者依 [REVIEW.md](../../../REVIEW.md) 審查。
- 行為變更先提交會失敗的測試，再提交修正。純刪除與純重構沒有 RED，改以「既有行為測試一項不改仍通過」為證據。
- PR 附 `git diff --numstat main...HEAD` 的程式與測試淨行數。
- 下列「共同驗證」每個 phase 都要跑，之後各 phase 只列額外的命令。

```bash
cd frontend
npx tsc -b
npm run lint
npx vitest run
cd .. && node scripts/check-docs.mjs
```

相依與平行：

```text
甲  P1、P2、P3、P4              可平行，檔案不重疊
乙  P5（等 P1、P4）→ P6 → P8A → P8B（也等 P2）   都會改 ci.yml 或檢查設定，依序做
    P7（等 P4）                 可與 P5、P6 平行；只有 package.json 可能要解衝突
丙  P9（等乙批完成）→ P10 → P11 → P12
```

P2、P3、P8A、P8B 碰到 Rules 測試或把關，P4 碰到關帳算式，P10–P12 碰到送出與復原。這幾個用另開的 reviewer 審查；P8A、P8B 與 P10–P12 不和其他 PR 同時進行。

**E2E 怎麼跑**：Phase 8A 合併前，每個 PR 仍會照現況跑 E2E。合併後 PR 不再自動跑，改成每日執行。只有動到 E2E 檔案本身，或送出與復原流程的 PR（本計畫是 P10–P12），由作者合併前手動跑一次，並把 run 連結放進 PR：

```bash
gh workflow run e2e-tests.yml --ref <PR 分支>
```

---

### Phase 1：讀取狀態綁定請求（#797、#799）

**目標**：舊的讀取結果不會被當成新的；重按不會卡住。

**檔案**：`frontend/src/components/cloud/CloudDayVendorsPage.tsx`、`frontend/src/components/cloud/CloudAccountHistoryPage.tsx` 與各自的測試。

**做法方向**：查詢結果連同「是哪一次請求」一起存，請求不同就視為尚未就緒。查帳頁重按同一帳戶時要重新讀取。不為此建立通用查詢框架。

**RED**
1. 日期與供應商頁：重新載入後，直到**那次重新載入所觸發的** `findOpeningContext` 回來為止，開帳表單必須顯示讀取中，不能送出；回來後使用新結果。不能只用帳務資料的序號判斷：頁面快照和帳務資料各有自己的序號，而且分開載入，仍會留下空窗。
2. 查帳頁：再按一次已選取的帳戶，讀取完成後要再次顯示明細，且讀取確實多一次。

**驗收**
- 兩項新測試先失敗後通過，兩頁既有測試不改斷言。
- 補記後一鍵開帳流程直接寫入查詢結果的兩處（`CloudDayVendorsPage.tsx` 約 1385、1426 行）也納入，不會被誤判為過期，也不會蓋掉較新的結果。
- 把上一關帳日查詢延遲 200 毫秒時，§3.8 那項測試仍通過。
- 掃過其他雲端頁面是否有同類寫法，把結果寫在 PR；有的話一起修，或說明為什麼不會發生。
- PR 關閉 #797、#799。

**額外驗證**

```bash
cd frontend
npx vitest run src/components/cloud/CloudDayVendorsPage.test.tsx src/components/cloud/CloudAccountHistoryPage.test.tsx
```

**風險**：低。開帳表單在重新載入時會多顯示一小段讀取中。

---

### Phase 2：正式 Rules 補測試，刪除舊 Rules 副本

**目標**：§3.1 表中 18 列檢查任一列放寬，測試就會失敗；然後刪掉 2,255 行舊副本。

**檔案**
- 改 `frontend/src/firebase/__tests__/cloudCommands.spec.ts`：用既有的「擷取正式寫入，再竄改一處」工具加表格式案例。
- 刪 `frontend/src/firebase/__tests__/cloudRulesProof.spec.ts` 與 `frontend/src/firebase/__tests__/fixtures/cloudRulesProof.rules`。
- 改 `.github/workflows/ci.yml`：移除 P01 步驟。

**案例**：全部放進同一個表格式測試，原則上一列一到三行。每項都要求整批被拒、序號不變，並有一筆未竄改的正向對照。

- §3.1 表中 18 列各至少一項；五個快照欄位各一項。
- 日期早於學生期初日、早於啟用日各測訂餐與儲值；另加不存在的日期 2026-02-30。
- 餐費測負數、小數、超過上限；便當餐費測 101 元對 100 元菜單這類不一致。
- **除了要測的那一條，其他數字要一致。** 例如實收 1,000,001 時，餘額、日合計、現金變動都要跟著算對，否則會像現在的 P05.31 一樣被別的檢查擋下，測不到目標。

**RED**：在 repo 外做放寬版 Rules，**一次只放寬一列**，用 `EASYORDER_TEST_RULES_PATH` 執行，對應案例必須失敗；換回正式 Rules 必須通過。PR 附每列的命令與結果。同一件事若有多處檢查（例如 961 與 1071），要一起放寬。

**驗收**
- 18 列都有上述證據。
- 舊副本的 36 項測試逐項列出「由哪個正式 Rules 測試取代」，沒有取代的先補再刪。只有編號相近不算，要看案例實際被哪一條檢查擋下。
- 測試碼淨行數減少至少 2,000 行。
- `scripts/__tests__/e2e-ci.test.mjs` 等流程檢查通過。
- 不改 `firestore.rules`。

**額外驗證**

```bash
cd frontend
EASYORDER_REQUIRE_CLOUD_COMMANDS=true npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only firestore "npx vitest run src/firebase/__tests__/cloudCommands.spec.ts --maxWorkers=1"
npm run test:cloud-rules-matrix
cd .. && node --test scripts/__tests__/*.test.mjs
```

**風險**：刪錯覆蓋。對策是先補、逐條證明、最後才刪，且新增與刪除分成兩個 commit。`REVIEW.md` 第 9 點不允許以刪測試換綠燈，所以對照表和放寬證據是必要附件。

---

### Phase 3：兩個 repo 的契約檢查

**目標**：平板時限改變時 CI 會發現；知道何時要跑跨 repo 的真實用戶端測試。

**檔案**：`frontend/src/firebase/__tests__/faceBridgeRules.spec.ts`、[刷臉訂餐契約](../specs/faceorder-handoff-spec.md)。

**做法**
1. 用契約 fixture 的 `FACE_EVENT_TTL_MS` 與 `FACE_STATION_FRESH_MS` 推導測試時間，不另外寫死數字。時限內（留 3 秒餘裕，避免慢機器誤報）認領要成功；超過 1 秒要拒絕。心跳同樣兩側都測。
2. `EXPIRED` 結果也測兩側：時限內不可寫入，超過後可以。
3. 契約加一小節：改動四個橋接集合的 Rules、結果碼、時限或 fixture 時，要在平板 repo 以 `EASYORDER_EMULATOR=1` 執行 `EasyOrderEmulatorContractTest`，並把結果貼在 PR。命令細節連到平板 repo，不複製。

**RED**：把 Rules 的 10 秒改 5 秒、45 秒改 25 秒，新案例必須失敗。現在這樣改全部會通過（§3.2）。

**驗收**
- 三個 Rules 位置各自改小、改大都會有測試失敗。
- 契約 fixture 位元不變，兩個 repo 不需同步改版。
- 不改 Rules、不改平板 repo。

**額外驗證**

```bash
cd frontend
npm run test:face-bridge-rules
```

**為什麼不自動化跨 repo 測試**：本 repo 公開、平板 repo 私有，這裡的 CI 無法取得平板程式，也不應放入存取憑證。平板 repo 的計畫若要在它那邊加自動檢查，以本節的契約文字為準。

**風險**：時間邊界測試可能不穩定。對策是留 3 秒餘裕，並連續跑 5 次都通過才交審。

---

### Phase 4：刪除死碼

**目標**：應有現金只剩一套算式，早期 schema 與沒人用的元件都移除。

**做法**
1. 刪除 §3.3 列出的畫面元件、hook、樣式與它們的測試；`frontend/src/__tests__/uiTextContract.test.ts` 移除 `NumberField` 那一列，[UI 規範](../../FRONTEND-UI-STYLE.md)的共用元件清單移除 `Tabs`。
2. 帳務舊模組只留下正式程式用到的型別與兩個欄名常數，搬到使用它們的檔案旁，其餘連同測試刪除。
3. `firestoreSchema.ts` 只留 `CloudOperatorDoc`、`CloudAccessEventKind`，搬到使用處後刪檔。
4. 其餘只有測試使用的 export：測試有保護正式行為的，改由正式入口測；沒有的，連同測試刪除。
5. 合併正式的兩套應有現金算式：`settlementExpectedCash` 改為呼叫 `expectedCashFromTotals`，自己不再計算。先用測試固定兩者在一般金額、退款、收支、開帳現金為 0 時相同，以及開帳現金未確認時各自現有的行為，再合併。這一步獨立一個 commit，不改任何結果。

**刪除前必做**：每一項用 `grep` 確認 `src`、`e2e`、`scripts` 都沒有使用。舊測試若驗證了某條仍然有效的帳務規則，先確認 `frontend/src/domain/__tests__/` 或 Emulator 測試有同一規則，再刪。

**不刪**：§3.3 列的例外、`docs/decisions.md` 要求保留的相容行為、`cloudLedgerProjection.ts` 裡讀舊資料的分支。拿不準的留下並寫在 PR。

**驗收**
- `cashClose`、`cashSession` 的執行期函式不存在；前端計算應有現金的式子只剩 `expectedCashFromTotals` 一處，關帳寫入、收據核對、日結頁、訂餐頁都由它得出。Rules 與備份重播各自的核對不在範圍，不動。
- CSV 欄名與順序不變，既有匯出測試不改斷言。
- 正式打包成功；PR 附刪除前後行數。
- 不改任何畫面。

**額外驗證**

```bash
cd frontend
npm run build
npm run test:cloud-reports
EASYORDER_REQUIRE_CLOUD_DAY_CLOSE=true npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only firestore "npx vitest run src/firebase/__tests__/cloudDayClose.spec.ts --maxWorkers=1"
npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only auth,firestore "npx playwright test --config playwright.keyboard.config.ts"
```

**風險**：中低。型別檢查與打包會抓到誤刪；帳務規則的覆蓋由上面的逐項核對處理。算式合併碰到關帳寫入，所以本 phase 也用另開的 reviewer 審查。

---

### Phase 5：死碼與界線檢查進 CI

**目標**：Phase 4 清掉的東西不會再長回來；界線由 lint 擋。

**做法**
1. 加入 `knip`，用正式模式在 CI 執行，基準為 0。必要例外寫在設定檔並註明原因（例如維護工具）。
2. ESLint 內建的 `no-restricted-imports`：`domain` 不得引用 `firebase`、畫面、store、hook 目錄；`firebase` 不得引用畫面、store、hook；畫面不得引用 Firebase SDK 的值（型別可以）。
3. 開啟需要型別資訊的 `no-floating-promises`、`no-misused-promises`、`switch-exhaustiveness-check`。
4. 修好現有違反：把兩個被 `domain` 引用的型別移到 `domain`；17 處 `getAuth(...)` 換成一個共用函式，讀不到使用者時維持現在的安全處理；登出清除改由呼叫端傳入；解開兩個循環相依。
5. `cloudCommandSchema.ts` 與 `faceBridge.ts` 使用 SDK 的 `Timestamp` 是既有設計，列為明確例外，不改。

**RED**：各放一個故意違反的暫存檔，證明 knip 與每條界線規則會失敗，結果貼在 PR，暫存檔不提交。

**驗收**
- knip 與 lint 皆為 0，沒有整檔停用規則的註解。
- lint 時間增加不超過 15 秒（試跑為 22 秒變 32 秒）。
- 登出後清除本機敏感資料的既有測試不改斷言仍通過。
- `frontend/CLAUDE.md` 補一行檢查命令，並移除已由工具負責的文字。

**額外驗證**

```bash
cd frontend
npx knip --production
npx vitest run src/firebase/__tests__ src/__tests__
```

**風險**：登出清除的順序。這是唯一可能改變行為的地方，要有測試證明清除仍在登出流程內完成。

---

### Phase 6：型別設定補齊

**目標**：E2E 也有型別檢查；「沒有這個欄位」和「欄位是 `undefined`」分得清楚。Firestore 不接受 `undefined`，所以後者有實際意義。

**做法**
1. 新增 E2E 用的 tsconfig 並加入 `frontend/tsconfig.json` 的 references，修好 74 個錯誤。其中 48 個在 `p13b2-pending-journal.spec.ts`，多半是函式參數數量與實際不符，**要逐一判斷測試是否一直測錯東西**，不能只為了過型別而補參數。
2. 開啟 `exactOptionalPropertyTypes`、`noImplicitOverride`、`noImplicitReturns`。
3. `REVIEW.md` 刪掉「E2E 不在 tsconfig 內」的例外說明。

**RED**：加入設定後 `npx tsc -b` 失敗，錯誤數記在 PR；修好後為 0。

**驗收**
- 不新增 `any`、`@ts-expect-error` 或不必要的型別斷言。
- 74 個錯誤中若有揭露測試沒測到該測的，逐項列在 PR；發現產品問題另開 issue。
- 改到的 E2E 分組在這個 PR 的 CI 全過（此時 E2E 仍會在 PR 執行）。

**額外驗證**

```bash
cd frontend
npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only auth,firestore "npx playwright test --config playwright.p12c.config.ts && npx playwright test --config playwright.p13a-dev.config.ts && npx playwright test --config playwright.p13b2.config.ts"
```

**風險**：低，只動型別與測試。

---

### Phase 7：帳務性質測試

**目標**：任意順序的訂餐、儲值、更正、作廢、退款之後，日合計、應有現金、學生餘額三者一致。

**檔案**：`frontend/src/domain/__tests__/` 新增一個性質測試檔；補強 `cloudLedgerProjection` 既有測試；`frontend/package.json` 加 `fast-check`。

**性質**
1. 逐筆累加的日合計等於全部重算（`reconcileDayTotals`）。
2. 逐筆現金變動總和等於 `expectedCashFromTotals` 與 `settlementExpectedCash` 兩者的結果。Phase 4 合併算式後仍兩個都測，避免日後又分開。
3. 逐筆餘額變動總和等於依有效交易重算的餘額。
4. 已作廢的交易沒有任何貢獻。

**RED**：這是替既有行為加測試，沒有待修的錯。以故意改壞代替：把退款正負號、作廢判斷、收支方向各改壞一次，新測試必須失敗，結果貼在 PR。

**驗收**
- 固定亂數種子，至少 2,000 輪，且實際套用的更正超過 1,000 筆；執行時間 2 秒內。
- 失敗時印出最小反例與種子。
- 以 Stryker 在 repo 外手動量一次：`cloudTransactionMutation.ts` 至少 75%、`cloudLedgerProjection.ts` 至少 80%（基準 69%、61%）。達不到時逐一說明剩下的為何不影響行為，不為分數寫沒有意義的測試。Stryker 不加入相依套件、不進 CI。
- 測試檔不超過 120 行。

**額外驗證**

```bash
cd frontend
npx vitest run src/domain
```

**風險**：性質測試重抄一遍產品算式就沒有意義。審查時確認比較的兩邊是不同的計算路徑。

---

### Phase 8A：E2E 改為每日與部署前執行

**目標**：PR 不再等 E2E；失敗一定有人知道；部署 workflow 與本機 `firebase-test` 入口不會部署沒跑過 E2E 的程式。

**依據**：使用者 2026-12-26 決定（D2）。`REVIEW.md` 第 9 點把刪減 CI 檢查列為 🔴，所以本 phase 要在同一個 PR 把決定寫進[決策紀錄](../../decisions.md)，審查時以此為準。

**做法**
1. 把 `ci.yml` 的 `e2e-shards` 與 `e2e` 搬到 `.github/workflows/e2e-tests.yml`，取代那裡的單一工作。分組、Hosting 與 CSP 測試、平板 E2E 檢查、逾時與安裝重試都照搬，一項不少。
2. 觸發方式只留每日排程與手動。手動執行不可取消正在跑的每日執行。
3. **失敗通知**改成獨立的最後一個工作：每日執行的彙總結果只要不是成功，包含失敗、取消、逾時、分組缺少，就開 `nightly-e2e` issue；已有未關閉的就在上面留言。沿用現有的 issue 內容與分類。
4. **部署前檢查**：部署到 `firebase-test`／`firebase-production` 的 workflow 與本機 `firebase-test` 入口，除了現有的 CI 條件，另外要求該 commit 有成功的 E2E 執行。若該 commit 和某個較早、E2E 成功的 commit 之間只有文件變更（用既有的 `scripts/ci-change-scope.mjs` 分類判斷），就沿用那次結果，和現在 CI 的做法一致。都沒有就停止，並印出手動執行的命令。只加檢查，不改部署步驟，也不執行部署。
5. 文件同步：[CONTRIBUTING.md](../../../CONTRIBUTING.md) 移除 `e2e` 是合併條件的說法，寫上 §5.0 的手動時機，以及「有未關閉的 `nightly-e2e` issue 時，先處理它，再合併其他改到程式的 PR」；[REVIEW.md](../../../REVIEW.md) 第 9 點與 [部署指南](../../ops/DEPLOYMENT-GUIDE.md) 的前置條件一起改。

**失敗後誰會知道**：GitHub 會依 repo 的通知設定通知使用者有新 issue；開 PR 的人合併前、部署的人部署前也會看到。從合併到發現最多約一天，這是接受每日執行的代價。

**RED**：先改 `scripts/__tests__/e2e-ci.test.mjs` 與 `scripts/__tests__/release.test.mjs`，再改流程：
- E2E 分組必須在每日流程裡完整存在，且 `ci.yml` 不再有。
- 通知工作在彙總為失敗、取消、略過時都會執行，成功時不會，手動執行時不開 issue。
- 該 commit 沒有成功的 E2E 執行時，兩個部署入口都在呼叫任何外部部署之前停止；中間只有文件變更時放行，夾帶任何程式變更、查詢失敗或找不到紀錄時一律停止。

**驗收**
- 搬移前後的分組與測試數逐項相符，對照表附在 PR。
- 在 PR 分支手動跑一次新流程，全部成功，附連結。
- 在另一個暫時分支放一個必定失敗的分組與一個必定逾時的分組，手動執行後彙總都是紅燈，附連結後刪除該分支。排程才會開 issue，所以開 issue 的條件由上面的測試證明；合併後第一次每日執行要確認有跑且結果正確，再補記在 PR。
- `build-and-test` 名稱與行為不變。

**額外驗證**

```bash
node --test scripts/__tests__/*.test.mjs
gh workflow run e2e-tests.yml --ref <PR 分支>
```

**風險**
- 畫面回歸最多晚一天才發現。對策是上述手動時機、部署前檢查，以及一般測試與 Emulator 測試仍在每個 PR 執行。
- 公開 repo 連續 60 天沒有活動時，[GitHub 會停用排程](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)。部署前檢查可以擋住「很久沒跑卻部署」。
- 部署會多等一次 E2E（約 10 分鐘），除非該 commit 已由每日執行跑過。

---

### Phase 8B：CI 平行化與去重複

**目標**：PR 從送出到有結果由約 15–17 分鐘降到約 7 分鐘（估計），留在 PR 的檢查一項不少。

**做法**
1. `build-and-test` 拆成 4–5 個平行工作：靜態檢查與一般測試、容量、還原與 Rules 矩陣、其餘 Emulator 測試分成一或兩組。每個 Emulator 測試步驟仍有自己的 Emulator。
2. 保留名為 `build-and-test` 的彙總工作，任一工作失敗、取消、缺少或分類失敗都不通過，分支保護設定不用改。沿用 `scripts/e2e-ci-gate.mjs` 的做法。
3. 約 16 段內嵌的報告檢查改成一支有測試的共用腳本，**現有條件一條都不能少**：缺少報告、總數為零、有失敗、有略過都要失敗；另外支援每個步驟指定「必須出現的測試檔」、「最低測試數」（平板橋接為 38）和「必須存在且通過的案例」。
4. P06 不再重跑 `cloudCommands.spec.ts`。P06 步驟現在會確認 P06.3、P06.5、P06.12 和至少一項 P07 案例存在且通過，這些檢查移到 P05 步驟，因為之後只有 P05 跑這個檔。

**RED**：先在 `scripts/__tests__/` 加測試，涵蓋彙總工作的成功、失敗、取消、略過、缺少，以及報告腳本的每一種失敗：缺少報告、總數為零、有失敗、有略過、缺少指定的檔案、低於最低數、缺少指定的案例、指定的案例沒有通過。再實作。

**驗收**
- PR 附前後對照：每個測試檔在哪個工作執行、測試總數，兩邊逐檔相符；只有 P06 的重複部分消失。
- PR 附對照表：每個步驟原本檢查的檔案、最低數與案例，搬移後都還在。
- 只改文件的 PR：正常時通過；放一個壞連結時 `build-and-test` 仍會變紅。兩種都附 run 連結。
- 部署前置條件查詢的仍是 `ci.yml` 的 push 執行，行為不變。
- PR 本身的執行時間作為結果，附 run 連結。
- 在 PR 分支推一個故意失敗的 commit，證明彙總會變紅，再還原。

**額外驗證**

```bash
node --test scripts/__tests__/*.test.mjs
```

**風險**：這是把關本身，錯了會讓壞的 PR 變綠，因此單獨進行並由另開的 reviewer 審查。曾試過讓多個測試檔共用一個 Emulator，`cloudCommands.spec.ts` 會在冷啟動時逾時，所以本 phase 不合併 Emulator。

---

### Phase 9：共用解碼小工具

**目標**：`frontend/src/firebase/` 內檢查整數、純物件、欄位、日期、時間戳記，以及解 `dataHead`、租約的程式各剩一份。

**做法**
1. 先列出每個同名函式的差異（可否為負、是否允許多餘欄位、錯誤型別）。**只有行為完全相同的才合併**；不同的保留，改成能看出差異的名稱。
2. 錯誤仍由各 repository 轉成自己的錯誤型別，畫面訊息不變。
3. 畫面共用 `errorCode`、`isAuthorizationLoss`、`formatMoney`、`browserIsOnline`。
4. 不動 `cloudBackup.ts`：備份暫緩，而且它獨立解碼本來就能互相檢查。

**RED**：純重構，不適用。動手前先為要合併的函式補一組共同的邊界值測試，在舊的每一份上都通過，再合併。

**驗收**
- PR 有差異表，合併的每一組都標明「行為相同」的依據。
- 解碼仍拒絕未知或損毀的資料，沒有放寬。
- 非測試來源碼淨行數減少。
- 既有 repository 測試不改斷言。

**額外驗證**

```bash
cd frontend
npm run test:cloud-rules-matrix
npm run test:cloud-reports
npm run test:face-bridge-rules
```

其餘 Emulator 測試由 CI 執行。

**風險**：中。看似相同的檢查可能差一個邊界，所以先做差異表。

---

### Phase 10：共用命令流程，先搬日期與供應商頁

**目標**：送出、結果不明、查詢、重試、失去授權這套流程只寫一次，並讓矛盾的狀態寫不出來。

**做法**
1. 建立一個共用 hook，對外只提供送出、查詢、重試、關閉和目前狀態。頁面只提供「要送什麼」與「成功後做什麼」。
2. 狀態用可辨識聯合型別：每個階段只帶該階段才有的資料。例如「有收據」一定帶收據，「結果不明」一定帶同一個命令 ID，不可能同時可重試又已確認。
3. 只搬 `CloudDayVendorsPage.tsx`。

**不可改變的行為**
- 結果不明時永遠沿用同一個命令 ID，不換新 ID 重送。
- 先查伺服器收據，才判斷是否失敗；不無限自動重試。
- 換帳號、失去租約、離開頁面後，舊的回應不能寫入畫面。
- 每次送出仍先寫入待確認紀錄。

**RED**：流程搬移不改行為，以既有測試為準。先檢查上面四條在 `CloudDayVendorsPage.test.tsx` 是否都有測試，缺的先補，並在搬移前的程式上通過。

**驗收**
- 四條行為都有測試，搬移前後同一份測試通過，不改斷言。
- hook 有自己的測試，只涵蓋頁面測試蓋不到的時序。
- 頁面減少的行數大於 hook 增加行數的一半（第二頁搬完才會淨減少）。

- 合併前手動跑一次完整 E2E 並附連結（§5.0）；Phase 11、12 相同。

**停止條件**：若 hook 需要超過兩個「只給這一頁用」的選項，表示抽象不對，停下回報，不繼續 Phase 11。

**額外驗證**

```bash
cd frontend
npx vitest run src/components/cloud
npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only auth,firestore "npx playwright test e2e/cloud-day-vendors.spec.ts && npx playwright test --config playwright.p13b2.config.ts"
```

**風險**：全計畫最高，錯了可能重複收款或把不明當失敗。因此一次只搬一頁，並由另開的 reviewer 審查。

---

### Phase 11：日結頁改用共用命令流程

**檔案**：`frontend/src/components/cloud/CloudDayClosePage.tsx` 與測試。

**驗收**
- Phase 10 的四條行為在日結頁也有測試，搬移前後同一份測試通過。
- hook 的對外介面不增加只給日結用的選項。
- **Phase 10 與 11 合計，非測試來源碼淨減少至少 400 行。** 沒達到就停下，向使用者回報是否值得繼續。

**額外驗證**

```bash
cd frontend
npx vitest run src/components/cloud
EASYORDER_REQUIRE_CLOUD_DAY_CLOSE=true npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only firestore "npx vitest run src/firebase/__tests__/cloudDayClose.spec.ts --maxWorkers=1"
```

**RED 與風險**：同 Phase 10。

---

### Phase 12：學生頁改用共用命令流程

**檔案**：`frontend/src/components/cloud/CloudStudentsPage.tsx` 與測試。這一頁的流程和前兩頁有些不同，搬移前先列差異，並說明每個差異是刻意還是漂移；屬於漂移而且會改變行為的，先交使用者決定。

**驗收、RED 與風險**：同 Phase 11，但不設最低減少行數，只要求淨減少。

**額外驗證**

```bash
cd frontend
npx vitest run src/components/cloud
EASYORDER_REQUIRE_CLOUD_STUDENTS=true npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only firestore "npx vitest run src/firebase/__tests__/cloudStudentRepository.spec.ts --maxWorkers=1"
```

**刻意不含**：訂餐頁與報表頁。它們的流程形狀不同（訂餐頁可同時有多筆待確認），硬套會讓 hook 變複雜。

## 6. 整體風險

| 風險 | 對策 |
|---|---|
| 為了品質而增加更多程式 | 每個 PR 附淨行數；P2、P4 是大量刪除，P10–P11 有停止條件 |
| 刪掉其實有用的測試 | 先證明正式 Rules 或正式入口的測試會抓到，再刪 |
| 新的檢查太吵，大家開始加例外 | 每條檢查上線時就是 0，只收實際抓得到錯的規則 |
| 重構影響收款流程 | 放在最後、一次一頁、不改斷言、另開 reviewer |
| 與實機驗收撞期 | 甲、乙不改使用者看得到的流程，除了 #797、#799 的修正；丙在目前的 `firebase-test` 驗收結束後才開始，出問題時才分得清來源 |

另外，Rules 存取次數在「補登日重開後再關帳」的紙面計算是 23，超過規格的 20，Emulator 通過，仍待使用者在 `firebase-test` 確認。本計畫不改 Rules，所以不受影響；若確認失敗，應先查那個問題，再繼續本計畫的 P2、P3 與丙批。

## 7. 規格與程式不一致

只列出，目前兩邊都沒有改：

| # | 位置 | 差異 | 影響 | 建議 |
|---|---|---|---|---|
| M1 | [CONTRIBUTING.md](../../../CONTRIBUTING.md) 與 GitHub 分支保護 | 文件把 `e2e` 彙總檢查當合併條件，設定沒有要求 | E2E 失敗時 GitHub 仍允許合併 | 使用者已決定以設定為準，由 Phase 8A 改文件（D2） |
| M2 | 根目錄 `CLAUDE.md`「金額只有一套算式」與 `settlementExpectedCash`、`expectedCashFromTotals`、`cashClose.ts`／`cashSession.ts` | 規則說只有一套；正式程式有兩套在用，另有一套死碼 | 目前三套結果相同，沒有錯帳；只改一套就會讓訂餐頁與日結不一致 | 合併成一套並刪死碼（P4） |
| M3 | [後端規格](../specs/2026-10-13-free-production-backend-spec.md) §6.3 與補登日再次關帳 | 規格上限 20，紙面計算 23 | 見 §6 最後一段 | 等實測結果再決定 |
