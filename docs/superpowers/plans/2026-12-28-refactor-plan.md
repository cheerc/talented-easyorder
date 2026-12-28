# EasyOrder 好維護重構計畫

基準：`main` = `dd50725`。本檔取代 2026-12-26 品質計畫的批次丙（舊 P9–P12），是目前唯一的重構清單。本檔只放在 `claude/*` 分支，不併入 `main`，全部完成後連同分支刪除。

## 1. 結論

整體不需要大改。值得做的只有五件，依序是 R1 到 R5，每件一個 PR，都不改畫面、文字、命令內容、資料格式與 Rules。

| 階段 | 做什麼 | 為什麼必要 | 正式程式淨行數 | 要先等 `5fd28aa` 的 firebase-test 驗收嗎 |
|---|---|---|---|---|
| R1 | 合併完全相同的小函式 | 日期檢查有 5 份、登入身分檢查有 6 份，改一份很容易漏掉其他份 | 約 −90（估計） | 不用 |
| R2 | 命令文件的共同欄位集中到一處 | 21 個地方各自手抄同一組欄位；新增命令時抄漏一欄，帳本就不完整 | 約 −145（試寫實測） | 要 |
| R3 | 先補測試，再把「送出、查結果、重試」抽成共用流程，菜單與開帳頁先用 | 兩頁各有一份幾乎相同的流程，是目前最大的重複 | 約 0 | 要 |
| R4 | 日結頁改用同一份流程 | 做完才真的少一份 | R3 加 R4 約 −550（試寫實測） | 要，且在 R3 之後 |
| R5 | 合併 Emulator 測試的共用準備程式 | 同一段準備程式最多有 12 份 | 0；測試約 −350（估計） | 不用，但在 R2 之後 |

R2 到 R4 動到記帳與送出流程。先收到驗收結果，之後若有問題，才分得出是原本就有還是重構造成的。驗收發現的問題先修完，再開始 R2。

## 2. 目標、範圍與不做的事

**目標**

- 同一條安全規則只寫在一處：命令送出、結果不明時的查詢與重試、命令文件的共同欄位、日期與身分檢查。
- 使用者看到的行為、文字、鍵盤操作，以及送往伺服器的內容，重構前後相同。
- 正式程式與測試都變少。

**範圍**：`frontend/src/firebase/` 的資料讀寫、`frontend/src/components/cloud/` 的日結頁與菜單開帳頁，以及對應測試。R1 另外會讓訂餐頁、學生頁、報表頁改用相同的小函式。

**不碰**

- `firestore.rules`、`frontend/src/firebase/cloudBackup.ts`、`frontend/src/maintenance/`、`BackupScreen`、平板橋接（`faceBridge*`、`faceOrderConsumer.ts`）。備份相關一律暫緩。
- `frontend/src/domain/cloudLedgerExport.ts`：CSV 匯出正由另一個 PR 修改。那個 PR 若也改到報表頁，R1 等它合併後再開始。
- 命令種類、payload、集合與欄位名、錯誤代碼、畫面文字。
- 部署。合併不等於部署；部署 `firebase-test` 依 `CLAUDE.md` 另外進行。

## 3. 舊 P9–P12 的處置

| 舊階段 | 決定 | 理由 |
|---|---|---|
| P9 共用解碼器 | 縮小，改為 R1 | 真正相同的只有小函式。`decodeHead`、`decodeLease`、`decodeDay`、`decodeVendor` 各份的嚴格程度不同，合併會改變「哪些資料會被拒絕」，不做 |
| P10 共用流程，菜單與開帳頁先用 | 保留，改為 R3，並加上「先補測試」 | 見 §4.2 |
| P11 日結頁 | 保留，改為 R4；「不可有日結專用選項」改成「只准一組具名的 `gate`」 | 日結有真正不同的規則（規格 §7.4：還有待核對命令時不能關帳），原條件字面上做不到 |
| P12 學生頁 | 取消 | 見下 |

**P12 取消的理由**：學生頁的流程外觀相似，行為卻不同。它送出與查詢前不檢查離線；清理本機紀錄的時機不同；刪除帳號時要把結果交給下一步；被拒絕與本機儲存失敗時的處理和文字也不同。要共用，就得加很多只給它用的選項，或改變行為。**重新考慮的條件**：學生頁的送出流程因需求或錯誤而必須改動時。

## 4. 證據

數字量自 `649896c`。從它到 `dd50725` 只改了 `firestore.rules` 與 `cloudCommands.spec.ts`，正式的 TypeScript 程式沒有變。

### 4.1 重複在哪裡

- 以連續 6 行相同計算，日結頁與菜單頁有 258 處，其他任兩個正式檔案最多 40 處。
- `isCurrent`、`ownsOperation`、`updateFor`、計時器、結果不明的處理，兩頁逐行相同；其餘流程只差變數寫法與少數頁面規則。
- `cloudCommandRepository.ts` 的 `commitCommandInternal` 有 1,187 行，其中 21 處手抄命令文件的同一組欄位。
- 去掉註解與空白後完全相同的函式：正式程式 24 組，重複 180 行；測試 58 組，重複 671 行。

### 4.2 試寫結果

試寫稿在 repo 外，只用來量測，不是要合併的程式。

**共用流程（R3 加 R4）**

- 兩頁共刪 1,215 行、加 155 行，新增兩個檔案共 510 行，淨減 550 行。
- 兩頁與復原流程的 290 個既有測試不改就通過；全部單元測試 2,070 個通過（另有 1,126 個需要 Emulator 而略過），型別檢查通過。
- 沒有跑 E2E。lint 需要在新檔案關掉 `react-hooks/refs` 與 `react-hooks/preserve-manual-memoization`，另有 3 個相依項目警告還沒處理。
- **既有頁面測試守不住這個流程。** 逐一改壞共用流程的 20 個檢查，有 15 個改壞後 290 個測試仍全部通過。所以「既有測試通過」不足以證明行為沒變，R3 必須先補測試。這 15 項是否已由 E2E 守住，沒有查。

**命令共同欄位（R2）**

- 21 處中改了 19 處，淨減 145 行。
- 在 Emulator 上擷取命令實際要寫入的完整清單，重構前後比對 43 批寫入，涵蓋全部 28 種命令：順序、路徑與每個欄位都相同（時間欄位只比對型別）。唯一差異是 `RecordBackup` 的加密檔雜湊與由它算出的指紋，這兩個值每次執行本來就不同。
- `cloudRulesMatrix.spec.ts` 63 個測試前後都通過。其他帳務 Emulator 測試沒有跑。

## 5. 階段

共同規則：

- 每個 PR 都從最新 `main` 開始，一次只合併一個。R2、R3、R4 視為 High-Risk：由另一個 Reviewer thread 審查，不與其他 PR 同時進行。
- 純重構不需要先失敗的測試。R1 至 R4 **不可修改既有測試**；只有 R3 的第一個 commit 可以新增測試。必須改既有測試才能通過，代表行為變了，停下來回報。
- 每個 PR 都要在 `frontend/` 通過下列命令，並等 CI 全綠：

```bash
npx tsc -b
npm run lint
npx knip --production
npx vitest run
```

### R1：合併完全相同的小函式

**做法**

- 新增 `documentFields.ts`（放在 `frontend/src/firebase/`），收入 `plainRecord`、`exactKeys`、`validDate`、`timestampIso`、`taipeiDate`、`UUID`，以及只回答是或否的「已驗證 Google 帳號」判斷。改用它的檔案：`cloudCommandRepository.ts`、`cloudDayCloseRepository.ts`、`cloudDayVendorRepository.ts`、`cloudOrderRepository.ts`、`cloudReadRepository.ts`、`cloudStudentRepository.ts`。
- 各檔案保留自己的錯誤類別與錯誤文字，只共用判斷。
- 新增 `commandFlowText.ts`（放在 `frontend/src/components/cloud/`），收入 `errorCode`、`isAuthorizationLoss`、`browserIsOnline`、`clientCommandId`、`freezeValue`。菜單頁、日結頁、訂餐頁、學生頁、報表頁只換掉內容相同的那幾個。

**不併**：各份 `integer`（預設上限不同）、`validDocumentId`（長度限制不同）、`formatMoney`（負號與符號不同）、`dayStatusLabel`（文字與顏色不同）、`cloudCommandSchema.ts` 的 `exactKeys`（會丟錯且有選填欄位）、傳回 `null` 的 `errorCode`、平板與備份檔案裡的副本。

**驗收**

- PR 列出每個被刪函式的 `path:line`，並說明它與共用版對各種輸入（含 `null`、陣列、不存在的日期）的結果為何相同。只要有一種輸入結果不同就不併。
- 正式程式淨行數為負。CI 的 Emulator 測試不改就通過；不另寫只測小函式的新測試。

### R2：命令文件的共同欄位集中到一處

**做法**：在 `commitCommandInternal` 的交易內加一個 `record(...)`，負責每種命令最後兩個寫入（帳本頭與命令文件）和共同欄位。各命令只傳自己不同的部分。

- `businessDate`、`studentId`、`before`、`after`、`reason`、`cashEffect` 都設為必填，由型別檢查擋漏填。試寫稿給了預設值，正式版不要這樣做：忘了填現金影響時，不應默默當成 0。
- 不搬動各命令的檢查、錯誤代碼與先後順序，不拆檔，不改 `maxAttempts`。所有讀取仍在第一個寫入之前。
- `RecordBackup` 只換成同一個 `record(...)`，寫入內容不變。

**驗收**

- 在 Emulator 上用 `frontend/src/firebase/__tests__/helpers/batchCapture.ts` 與 `kindScenario.ts` 擷取 28 種命令的寫入清單，base 與 head 各一次並逐欄比對。除了 `RecordBackup` 的 `payload.sha256` 與 `inputFingerprint`，必須完全相同，包含寫入順序。PR 附比對輸出；擷取用的暫時程式不提交。
- 同一種命令若有多個寫入分支（例如供應商新增與修改、帳戶交易與櫃台收支的更正），PR 列出每個分支由哪一批寫入比對到；沒有比對到的分支，用 `path:line` 逐欄對照。
- 下列命令通過，測試檔不改：

```bash
npm run test:cloud-rules-matrix
npm run test:cloud-capacity
npm run test:cloud-report-actions
npm run test:cloud-backup
npx firebase emulators:exec --project demo-easyorder --only firestore "EASYORDER_REQUIRE_CLOUD_COMMANDS=true npx vitest run src/firebase/__tests__/cloudCommands.spec.ts src/firebase/__tests__/cloudCommandRepository.failure.spec.ts src/firebase/__tests__/cloudPendingJournal.spec.ts --no-file-parallelism"
```

- 其餘帳務 Emulator 測試由 CI 執行。
- 合併前手動跑一次 E2E：`gh workflow run e2e-tests.yml --ref <PR 分支>`，PR 附 run 連結。

**停止條件**：任何一種命令的寫入內容不同，或淨減少不到 80 行。

### R3：先補測試，再抽共用流程，菜單與開帳頁先用

**第一個 commit 只加測試，在現在的程式上就要通過。** 對菜單頁（`CloudDayVendorsPage.test.tsx`）與日結頁（`CloudDayClosePage.test.tsx`）補下列行為。兩頁共用同一組案例，不各抄一份：

| 要守住的行為 | 對應到試寫時沒被測試抓到的檢查 |
|---|---|
| 離線時按送出或重試，不呼叫寫入，並顯示離線訊息 | 2 項 |
| 伺服器回執的命令編號不符時，不當成完成 | 1 項 |
| 寫入回報「離線」時視為結果不明，不當成失敗 | 1 項 |
| 查詢途中已收到回執，晚到的「找不到」不可蓋掉回執 | 1 項 |
| 查詢發現資料集已變更時，不可重試 | 1 項 |
| 送出時沒有登入者，或登入者中途改變時，不送出，舊結果也不可更新畫面 | 2 項 |
| 失去登入權後，還沒回來的讀取不可更新畫面 | 1 項 |
| 清理本機紀錄前，仍要是同一個操作且在線上 | 2 項 |

- 每個案例都要示範：把對應檢查改壞時測試會失敗。PR 附對照表。
- 其餘 4 項是：重試的授權旗標、共用流程裡的首次關帳檢查、送出當下的導覽狀態回報、離開頁面時清掉操作。它們看起來另有一層保護，但沒有證明。作者要用 `path:line` 指出是哪一層；指不出來就補測試。

**第二個 commit 抽出流程**

- 新增 `useDayCommandFlow.ts`（放在 `frontend/src/components/cloud/`），負責：操作的歸屬判斷、送出、10 秒提示、結果不明、唯讀查詢、同編號重試、收到回執後清理、失去登入權時清空。
- 頁面仍自己負責：讀取資料、表單草稿、開帳加補記的兩步流程、成功與失敗文字、導覽狀態回報。
- 菜單頁改用它。日結頁這個階段不動，`gate` 留到 R4 再加，避免合併沒有人用的選項。

**不可改變**

- 結果不明時保留同一個命令編號；先查回執，不自動重送。
- 每次寫入前先寫本機待核對紀錄。
- 帳號或租約改變、離開頁面後，舊回應不可更新畫面。
- 導覽鎖與表單在同一次畫面更新解除（#813）；兩步流程之間維持鎖定；10 秒內確認時安靜更新（#585）。

**驗收**

- 第一個 commit 的測試與全部既有測試，在第二個 commit 不改就通過。
- 新檔案若要關閉 lint 規則，只限 §4.2 的兩條並寫明理由，不可有新的警告。
- 手動 E2E 全部分組通過，PR 附 run 連結。

**停止條件**（任一成立就不合併抽取的部分，只合併補上的測試）

- 必須修改既有測試，或加入只給菜單頁用的旗標。
- `useDayCommandFlow.ts` 超過 500 行。
- 菜單頁淨減少不到 420 行。

### R4：日結頁改用同一份流程

**做法**：日結頁改用 `useDayCommandFlow`，並加入一組具名的 `gate`：首次送出前的檢查、重試前的檢查、送出前條件改變時的文字。補登計畫改用「這一步的命令編號」認出自己的命令，不把補登的概念放進共用流程。

**不可改變**：R3 所列各項，再加上：

- 還有待核對命令時不能關帳，按鈕、表單送出、鍵盤與重試都不能繞過。重試時讀不到待核對紀錄，當作還有。
- 首次送出被擋時，沒有送出任何東西；重試被擋時，保留原命令。
- 補登的自動下一步，只在原本那次送出直接拿到回執時發生；讀取失敗或被拒絕後，要由使用者按「繼續」。

**驗收**

- 全部既有測試與 R3 補的測試不改就通過；對日結頁再做一次「改壞檢查，測試會失敗」，包含 `gate` 的三項。
- 手動 E2E 全部分組通過，PR 附 run 連結。
- 在 `frontend/CLAUDE.md` 加一句：菜單、開帳與日結的送出流程在 `useDayCommandFlow.ts`，不要在頁面另寫一份。

**停止條件**：除了 `gate` 還需要第二組只給日結用的選項，或 R3 加 R4 合計淨減少不到 400 行。停止時一併還原 R3 的抽取，不留下只有一頁使用的共用流程；R3 補的測試保留。

### R5：合併 Emulator 測試的共用準備程式

**做法**：把 `frontend/src/firebase/__tests__/` 裡完全相同的 `withAdmin`、`admin`、`fakeCurrentUser`、`authedDb`、`dbFor`、`shiftDate`、`taipeiDate`、`uuid`、`emptyTotals`、`ok`、`freshSnapshot`，以及 `cloudCashMovement.spec.ts` 與 `cloudRefund.spec.ts` 共用的資料建立函式，移到既有的 `helpers/`。寫法不同的版本與各測試自己的初始資料不動。

**驗收**

- 不改任何斷言；測試名稱與數量前後相同，PR 附 CI 報告的比較。
- 設了 `EASYORDER_REQUIRE_*` 卻沒有 Emulator 時，測試仍會失敗，不會略過。
- CI 步驟、`scripts/ci-gate.mjs` 與測試檔名不變；測試淨行數為負。

## 6. 順序

R1 → 收到 `5fd28aa` 的驗收結果，並修完發現的問題 → R2 → R3 → R4。R5 在 R2 之後，不和其他 PR 同時進行；這樣 R2 才有一套沒動過的測試可以比對。

R4 合併後部署一次 `firebase-test`（依 `CLAUDE.md` 先告知），請使用者試五件事：設定菜單、開帳並補記差額、補登過去一天、關帳後重開再關帳、送出後斷網再查詢結果。

## 7. 風險

| 風險 | 防範 |
|---|---|
| 重試或查詢的時序悄悄改變，造成重複收款 | R3 先補測試並證明測試會抓到；手動 E2E；另一個 thread 審查 |
| 帳本寫入內容改變，舊資料或備份讀不回來 | R2 逐欄比對 28 種命令；Rules、容量與備份測試不改就通過 |
| 小函式看似相同，遇到少見輸入時不同 | R1 逐一比對；有差異就不併 |
| 共用流程的選項越加越多 | R3、R4 的停止條件 |
| 合併後才發現問題 | 五個 PR 都不改資料格式與 Rules，還原該 PR 並重新部署即可；已寫入的資料不受影響 |

## 8. 看過但不做

| 項目 | 理由 |
|---|---|
| 把 `commitCommandInternal` 依命令拆成多個函式或檔案 | 只是搬動程式，不減少重複，卻讓記帳核心產生最大的 diff。日後新增命令時，新命令寫成獨立函式即可 |
| 拆分訂餐頁等大檔案 | 只因為長，沒有具體的失敗情境；畫面已驗證過 |
| 訂餐頁、報表頁、備份頁改用共用流程 | 訂餐頁可同時有多筆待核對；另外兩頁流程不同，備份又暫緩 |
| 拆分 `faceOrderConsumer.ts` 的主流程 | 依規格步驟排列，且有不能插入等待的區段，拆開更容易弄壞 |
| 合併 `cloudCommandSchema.ts` 的回執驗證 | 它依命令各自檢查回執，合併會讓檢查變得不清楚 |
| 統一各頁錯誤文字、共用查詢框架、CSS | 各頁文字不同，統一就改變畫面；系統規模不需要框架；CSS 幾乎沒有重複 |
| 整理 `p13b2-pending-journal.spec.ts` 的重複 | 它是 R3、R4 的安全網，重構期間不動 |
| 備份、還原、`maintenance/` 的小重複 | 備份相關暫緩 |

## 9. 只列出，不修改

這些是看到的不一致，不預設哪邊正確，也不影響本計畫開始：

1. 各檔案讀取帳本頭（`system/dataHead`）的嚴格程度不同。`cloudCommandRepository.ts:220` 與 `cloudDayVendorRepository.ts:348` 接受任何字串當最後命令編號；學生與報表的讀取會檢查編號格式，也檢查它和序號是否配對。建議維持現狀，除非實際遇到資料問題。
2. 營業日狀態是 `open` 時，菜單頁與日結頁寫「開啟中」，報表與帳戶歷史頁寫「開帳中」（`CloudDayVendorsPage.tsx:436`、`cloudDayState.ts:40`、`CloudReportPage.tsx:183`、`CloudAccountHistoryPage.tsx:52`）。建議之後改到這些頁面時再統一用詞。
