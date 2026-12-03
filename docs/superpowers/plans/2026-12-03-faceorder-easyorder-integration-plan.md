# FaceOrder（Android）→ EasyOrder（Firebase Web）刷臉訂餐串接執行計畫

日期：2026-12-03。狀態：**計畫，尚未實作**（r2：併入 Operator 對 §8 待決問題的決定與 Gate 1 修正，見 §8 與 §9）。本檔只存在 plan 分支 `plan/faceorder-easyorder-integration`，不併入 `main`。

- 計畫基準：talented-easyorder `origin/main` @ `368d8486487f4aaec32a4b9c28d3359311d63b2e`；talented-faceorder `origin/main` @ `f495d1373bf4c1d799159ac54f599ca65537fb9a`，以及待合併分支 `origin/feat/face-circle-avatar` @ `15e5a3c2989d2f3c39adfdbfe8141180df19b27a`（faceorder 各 phase 以這個分支的內容為準，見 Ruling R1）。
- 來源：Investigation Report（DIAGNOSED，2026-12-03，方案 A′）與 Operator 2026-12-03 決定（Dispatch Brief 轉述）。與 [`faceorder-handoff-spec.md`](../specs/faceorder-handoff-spec.md)（10/13）或 faceorder `docs/PLAN.md` §3 衝突之處（加訂一份、平板取消、Cloud Function、離線補送、照片上雲），以 Operator 決定為準。
- 本計畫引用的既有路徑、symbol、命令都已對上述 commit 核對；標「新增（proposed）」的是本計畫提出、尚不存在的名稱；標「待確認」的附確認方法。沒有任何測試或建置在撰寫本計畫時執行過。

## 1. 目標

1. 排隊的人在平板刷臉、按「正確，訂餐。」後，由**持有租約的櫃台 EasyOrder 分頁**自動以既有 `CreateOrder` 命令入帳一份今日餐點（實收 0，餐費記在帳戶餘額），平板只在看到後台確認結果後才顯示「訂餐成功」。
2. 平板對帳務沒有任何寫入權；它只能建立自己的事件、讀自己的事件結果與綁定狀態、讀櫃台心跳。
3. 平板上的一筆註冊（人臉）對應到 EasyOrder 的 `students/{studentId}`（UUID），對應關係由櫃台人員在 PC 上確認、改綁、停用。
4. 櫃台沒開或平板離線時，平板明確拒絕並請人到櫃台；不排隊、不補送。

## 2. 範圍與不做的事

### 2.1 範圍內

- easyorder：四個新 Firestore 集合的 Rules、櫃台端的綁定管理、事件 consumer、心跳、最小狀態畫面、文件。
- faceorder：連線用的純 Kotlin 模組、裝置登入、註冊綁定、掃描流程改成送事件並等結果、Manifest 開放網路權限（只供這條通道）。
- 後續可選、可獨立合併：事件清理（P8）、平板備份／還原（P9）。

### 2.2 不做（Operator 決定或本計畫 Ruling）

- 不用 Cloud Functions、Cloud Run、Blaze、付費功能；不碰 payroll／billing。
- 平板不加訂、不取消、不收款；取消走櫃台既有 F1 流程。
- 不做離線佇列、重送佇列、歷史本機訊號補送。
- 照片、embedding、分數、影格、診斷資料不離開平板。
- 不規劃試營運／正式營運 gate、同意書流程、上線排程。部署只沿用 repo 既有規則（agent 只用 `demo-easyorder` Emulator 與 `firebase-test`）。
- 不新增 command kind、不改 command payload、不改交易／學生／營業日投影欄位、不改備份格式（Ruling R4）。
- 不改 Hosting CSP（Web 端仍只連 Firestore／Auth）。
- 不做多台平板、不做 10/13 spec 的 `faceRoster`、`dailyOrderStatus`、註冊回報、F3「人臉」欄、頂部在線燈號。

### 2.3 依據的現況事實（已核對）

| 事實 | 位置 |
|---|---|
| `CreateOrder` 一次提交 5 份文件，Rules 存取 19/20（含租約 VerifyMutation），command create 單筆已達 10/10 | `docs/ops/p05-rules-budget.md`「CreateOrder 與 CreatePayment」；`firestore.rules` `validCreateTransaction` |
| Rules 把交易 `sourceDevice` 釘在 `'pc'`、`operatorUid` 釘在 `request.auth.uid` | `firestore.rules` `validTransactionDoc` |
| 命令編號接受 UUID 版本 1–8（v5 合法） | `firestore.rules` `validCommandId`；`frontend/src/firebase/cloudCommandRepository.ts` `readCommand` |
| 已存在的 receipt 與新輸入語意（`leaseEpoch`／`expectedRevisions`／payload）不同時 `commitCommand` 會拒絕 | `cloudCommandRepository.ts` `assertStoredReceiptMatches` |
| 學生每被任一命令改動 `revision` 就 +1，`CreateOrder` 由 Rules 檢查 `expectedRevisions.student` | `firestore.rules` `validTransactionCommand`、`validStudentAdvance` |
| 訂餐入口與輸入欄位 | `frontend/src/firebase/cloudOrderRepository.ts` `createOrder`／`CreateCloudOrderInput` |
| 只有兩個檔案可寫 Firestore，由測試守門 | `frontend/src/firebase/__tests__/clientWriteSurface.test.ts` `WRITE_ALLOWLIST` |
| Rules 每個 `match` 區塊都必須列在矩陣 | `frontend/src/firebase/__tests__/rulesMatrixCoverage.test.ts`、`rulesMatrix.ts` `COLLECTION_MATRIX` |
| 同分頁選一頁做事的 Web Locks 寫法 | `frontend/src/firebase/activeAccountLease.ts` `startLeaseHeartbeat` |
| 持有租約後才掛載的區塊（key 為 `uid:epoch`，在未決命令復原邊界之內） | `frontend/src/App.tsx` `CloudSections`、`CloudPendingRecoveryBoundary` |
| 櫃台頁靠最新 receipt 監聽得知別處寫入，閒置時自動補讀 | `frontend/src/firebase/dataHeadWatch.ts`；`components/cloud/CloudOrdersPage.tsx` `refreshFromExternalHead` |
| 櫃台送出遇 `REVISION_CONFLICT` 會重讀並請操作者再確認 | `CloudOrdersPage.tsx` 第 356–360 行訊息 |
| faceorder 身分主鍵是 `orderCode`（最多 32 字），Room 版本 1、`exportSchema = false` | faceorder `app/src/main/java/tw/com/talented/faceorder/data/db/FaceOrderDatabase.kt`、`data/RegistrationRules.kt` |
| faceorder 按鈕只呼叫 `SignalRepository.record` 寫本機訊號；「已訂餐」來自本機訊號 | faceorder `scan/ScanViewModel.kt` `act`、`onTerminal`；`data/SignalRepository.kt` |
| faceorder Manifest 移除 `INTERNET`、`ACCESS_NETWORK_STATE` 與 ORT telemetry，關閉備份與裝置轉移 | faceorder `app/src/main/AndroidManifest.xml`、`res/xml/data_extraction_rules.xml` |
| faceorder `CLAUDE.md` 寫 public，但 GitHub 實際可見性為 **private**（`gh repo view cheerc/talented-faceorder --json visibility` → `PRIVATE`，2026-12-03）；easyorder 為 **public**。faceorder 仍以「當作公開」處理機密：只放 `local-data/`（gitignore＋pre-commit） | faceorder `CLAUDE.md`「本機機密資料」、`.gitignore`；`gh repo view` |
| faceorder 沒有 CI workflow；`:app` 單元測試用 JUnit 5，沒有 HTTP client 依賴 | faceorder `app/build.gradle.kts`、`gradle/libs.versions.toml` |

## 3. 契約（Phase 0 的作者照此寫進 spec）

契約版本 `contractVersion = 1`。以下集合名稱、欄位、常數都是新增（proposed）。四個集合都**不屬於 command 鏈與 P14 備份**（和 `accessEvents` 同性質）：它們不帶帳務，帳務效果只來自既有 `CreateOrder` 命令。

### 3.1 角色與身分

| 角色 | 身分 | 權限來源 |
|---|---|---|
| 櫃台（staff） | 既有：Google 登入＋`operators/{uid}`＋有效租約 | 既有 `currentHolder()` |
| 平板（device） | Firebase Auth **Email/Password** 帳號（一台平板一個）＋`faceDevices/{uid}.active == true` | 新 helper `faceDevice()` |

- `faceDevice()`（新增）：`request.auth != null`、`request.auth.token.firebase.sign_in_provider == 'password'`、讀 `faceDevices/{request.auth.uid}`，要求 `uid` 相符、`email == request.auth.token.email`、`active == true`。一次 Rules `get`。
- 兩種身分互斥：staff 規則要求 `sign_in_provider == 'google.com'`（既有 `signedGoogle()`），device 規則要求 `'password'`。把平板 UID 加進 `operators` 也過不了 staff 規則；staff 帳號也過不了 device 規則。
- 平板帳號由維護者在 Firebase console 建立（Auth 使用者＋`faceDevices/{uid}` 文件），和 `operators` 的作法相同；client 不能建立、修改、列出 `faceDevices`。停用：把 `active` 設 `false` 或在 console 停用該 Auth 使用者。
- 平板不持有 staff 憑證、service account 或 Admin SDK。平板只保存 Firebase refresh token（以 Android Keystore 的 AES-GCM 金鑰加密，金鑰別名與生物特徵金鑰不同），不保存密碼。
- 換平板：新平板用同一個帳號登入，UID 不變，綁定仍有效（前提是本機註冊資料有搬過去，見 P9；沒搬就重新註冊、重新綁定）。

### 3.2 識別碼

- `eventId`、`enrollmentId`：平板產生的 UUID v4，**小寫**標準格式。Rules 以 `^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` 驗證（新 helper `validFaceId`）。
- `enrollmentId` 是平板上一筆註冊（一個人）的穩定編號：建立註冊時產生，改名、改本機編號、重新拍照都不變；刪除後重新註冊會得到新的。它是綁定文件的 ID，也是事件裡唯一的身分欄位。
- **事件不帶 `studentId`、`studentCode`、姓名、`orderCode`**。帳戶由櫃台端依 `faceBindings/{enrollmentId}.studentId` 解析，平板無法指定任意帳戶。
- 事件 → 命令的固定對映（只有 Web 端計算）：
  - `commandId = UUIDv5(NS_FACE_COMMAND, eventId)`，`NS_FACE_COMMAND = b9f6ac62-94f8-4563-983c-6800d6635016`
  - `transactionId = UUIDv5(NS_FACE_TRANSACTION, eventId)`，`NS_FACE_TRANSACTION = 8ccc0676-05ee-4387-97e9-976273878043`
  - name 是 `eventId` 小寫字串的 UTF-8 bytes（RFC 4122 §4.3，SHA-1）。
  - 測試向量：`eventId = 3f2b8c1e-5d47-4a9b-8e21-6c0f9d7a1b34` → `commandId = 1bcc397a-fa19-5ecb-94fa-2c6df34fdfd8`、`transactionId = 97f7d09e-9445-5974-a946-c5250e4473e2`（以 Python `uuid.uuid5` 算出，2026-12-03）。

### 3.3 文件結構

時間欄位都是 Firestore `Timestamp`，由伺服器時間寫入（Web SDK `serverTimestamp()`；REST `updateTransforms` 的 `setToServerValue: REQUEST_TIME`），Rules 要求等於 `request.time`。所有文件都以 `exactMap` 鎖定欄位，不得多欄。

**`faceDevices/{deviceUid}`**（維護者建立）

| 欄位 | 型別 | 說明 |
|---|---|---|
| `uid` | string | 等於文件 ID |
| `email` | string | 平板帳號 email |
| `active` | bool | |
| `label` | string 1–40 | 例如 `faceorder-01`，只供人看 |

**`faceStation/current`**（單一文件；櫃台 consumer 的心跳）

| 欄位 | 型別 | 說明 |
|---|---|---|
| `schemaVersion` | int `1` | |
| `heartbeatAt` | timestamp | `== request.time` |

**`faceBindings/{enrollmentId}`**

| 欄位 | 誰寫 | 型別／限制 |
|---|---|---|
| `schemaVersion` | 平板 | `1` |
| `enrollmentId` | 平板 | 等於文件 ID，`validFaceId` |
| `deviceUid` | 平板 | `== request.auth.uid` |
| `label` | 平板 | string 1–20（平板上的顯示名稱） |
| `codeHint` | 平板 | string 0–32（平板上的本機編號，只是給櫃台看的提示） |
| `requestedAt` | 平板 | timestamp，建立或改標籤時 `== request.time` |
| `state` | 平板建立為 `pending`；櫃台改 `bound`／`revoked` | |
| `studentId` | 櫃台 | `bound` 時為 `validStudentId` 且該 `students` 文件存在；其他狀態為 `null` |
| `decidedAt` | 櫃台 | 櫃台每次改狀態 `== request.time`；`pending` 時為 `null` |

**`faceOrderEvents/{eventId}`**

| 欄位 | 誰寫 | 型別／限制 |
|---|---|---|
| `schemaVersion` | 平板 | `1` |
| `eventId` | 平板 | 等於文件 ID，`validFaceId` |
| `deviceUid` | 平板 | `== request.auth.uid` |
| `enrollmentId` | 平板 | `validFaceId` |
| `action` | 平板 | 只接受 `'order'` |
| `createdAt` | 平板 | `== request.time` |
| `state` | 平板建立為 `pending`；櫃台改一次 | `pending`→`accepted`／`rejected` |
| `result` | 櫃台 | 建立時 `null`；終態為 `{ code, commandId, handledAt }` |

`result.code` 見 §3.6；`result.handledAt == request.time`；`accepted` 時 `code == 'ORDERED'` 且 `commandId` 為合法命令編號，**且 Rules 以一次 `get(commands/{commandId})` 要求該 receipt 存在、`kind == 'CreateOrder'`**；`rejected` 時 `commandId == null`。

### 3.4 Rules 能力表

| 路徑 | 平板（`faceDevice()`） | 櫃台（`currentHolder()`） | 其他人 |
|---|---|---|---|
| `faceDevices/{uid}` | `get` 自己那份 | 無 | 無；所有 client 寫入拒絕 |
| `faceStation/current` | `get` | `get`；`create`／`update`（欄位如 §3.3） | 無；`list`、`delete` 拒絕 |
| `faceBindings/{id}` | `get`／`list`（限 `deviceUid == 自己`，`list` 仍須 `listWithinLimit()`）；`create`（`pending`、`studentId == null`、`decidedAt == null`）；`update` 只能改 `label`／`codeHint`／`requestedAt`，且**必須同時把狀態重設為 `pending`、`studentId`／`decidedAt` 設 `null`**；`delete` 自己那份 | `get`／`list`；`update` 只能改 `state`／`studentId`／`decidedAt`（`bound` 或 `revoked`）；`delete` | 無 |
| `faceOrderEvents/{id}` | `create`（如 §3.3）；`get`（文件不存在，或 `deviceUid == 自己`）；不能 `update`／`delete`／`list` | `get`／`list`（`listWithinLimit()`）；`update` 只能把 `pending` 改成終態一次，只動 `state`／`result`；不能改請求欄位；不能 `delete`（P8 另議） | 無 |

- 平板對 `students`、`studentCodes`、`days`、`transactions`、`commands`、`system/*`、`operators`、`accessEvents`、`vendors` 等既有集合的讀寫全部被既有規則拒絕（它們都要求 `signedGoogle()`）；Rules 測試必須逐一證明。
- Rules 存取次數（每個 `get`／`exists` 各算一次，不靠快取）：平板任一操作 1 次；櫃台寫心跳 2 次；櫃台改綁定 3 次（操作員、租約、`students` 存在）；櫃台寫事件結果 3 次（操作員、租約、receipt）。都是單筆寫入，不進任何 command transaction，所以**不占用 `CreateOrder` 的 19/20 預算**。
- 既有 `match` 區塊一行都不改；只在 catch-all 之前新增四個區塊與兩個 helper。

### 3.5 事件生命週期與 consumer 規則

常數（新增）：

| 常數 | 值 | 用途 |
|---|---|---|
| `FACE_EVENT_TTL_MS` | 15,000 | 事件建立後超過這段時間，consumer 不再開始入帳 |
| `FACE_EVENT_SETTLE_MS` | 120,000 | 超過這段時間且查無 receipt 才寫 `EXPIRED` |
| `FACE_HEARTBEAT_INTERVAL_MS` | 60,000 | 櫃台心跳間隔 |
| `FACE_STATION_FRESH_MS` | 150,000 | 平板判定櫃台在線的心跳新鮮度（容許漏一次） |
| `FACE_RESULT_WAIT_MS` | 25,000 | 平板等結果的上限 |
| `FACE_COMMIT_ATTEMPTS` | 3 | 同一事件因版本衝突重讀重試的上限 |

狀態：`pending` →（櫃台）`accepted` 或 `rejected`。終態不可再改，任何人不可刪。

**平板送出**

1. 送出前先確認櫃台在線：讀 `faceStation/current`（REST `documents:batchGet`，取回應的 `readTime`），`readTime − heartbeatAt ≤ FACE_STATION_FRESH_MS` 才算在線。不用平板時鐘。
2. 產生 `eventId`，以 REST `documents:commit` 建立文件，帶 `currentDocument.exists = false`。這是必須連線的寫入，沒有 SDK 離線佇列。
3. 回應不明（逾時）時只能用**同一個 `eventId`** 重試建立；`ALREADY_EXISTS` 視為先前那次已成功。
4. 每秒 `get` 一次自己的事件，直到 `state != 'pending'` 或滿 `FACE_RESULT_WAIT_MS`。
5. 逾時仍是 `pending` 或讀不到：顯示「尚未收到櫃台回覆，請到櫃台確認是否已訂餐」，這個事件就此放棄，之後不再送、不再查。
6. 平板不送 `businessDate`、不送本機時間；營業日由櫃台端依伺服器時間決定。

**櫃台 consumer**（只在已確認持有租約、且搶到 Web Lock `easyorder-face-consumer` 的那一個分頁執行）

伺服器時間估計：consumer 每次寫心跳後以 `getDocFromServer` 讀回 `heartbeatAt`，用它加上單調時鐘（`performance.now()`）的經過時間估計伺服器現在時間。校正超過 90 秒就先重寫心跳再處理事件。這個估計只用來**拒絕**過期事件，不授予任何權限；租約與營業日仍由 Rules 以 `request.time` 判定。

對每一筆 `pending` 事件 E，依序：

1. 算出 `commandId`、`transactionId`（§3.2）。
2. **先查 receipt**（`readCommand(commandId)`）。存在 → 寫結果 `accepted`／`ORDERED`，結束。讀取失敗 → 不寫結果，下一輪再試。
3. 事件年齡 `age = 伺服器現在 − E.createdAt`：
   - `age > FACE_EVENT_SETTLE_MS` → 寫 `rejected`／`EXPIRED`。
   - `FACE_EVENT_TTL_MS < age ≤ FACE_EVENT_SETTLE_MS` → 什麼都不寫，留待下一輪（只會再走第 2 步對帳）。
   - `age ≤ FACE_EVENT_TTL_MS` → 繼續。
4. 讀 `faceBindings/{E.enrollmentId}`：不存在、`deviceUid != E.deviceUid`、或 `state != 'bound'` → `BINDING_NOT_BOUND`。
5. `dayId` = 伺服器現在時間的台北日期；`E.createdAt` 的台北日期不同 → `EXPIRED`。讀 `days/{dayId}`：不存在或 `menu == null` → `DAY_NOT_READY`；`status == 'closed'` → `DAY_CLOSED`。
6. 讀 `students/{studentId}`（伺服器讀取）：不存在或 `status != 'active'` → `ACCOUNT_INACTIVE`；`openingBalance.asOfDate > dayId` → `DAY_NOT_READY`。
7. **在讀完學生之後**，查該學生當天的交易（既有 index `transactions (studentId, businessDate, createdAt, __name__)`，`limit 51`）：有任何 `status == 'active' && type == 'order' && mealKind == 'bento'` → `ALREADY_ORDERED`；超過 50 筆 → `REJECTED_OTHER`（fail closed）。
8. 再檢查一次 `age ≤ FACE_EVENT_TTL_MS`，然後呼叫既有 `createOrder`：`mealKind: 'bento'`、`mealPrice: day.menu.price`、`paidAmount: 0`、`menuRevision: day.menu.revision`、`otherItemName: null`、`note: '刷臉訂餐'`、`expectedStudentRevision`／`expectedDayRevision` 用第 5、6 步讀到的版本、`leaseEpoch` 用目前租約。
9. 依結果：
   - 成功 → 寫 `accepted`／`ORDERED`。
   - `REVISION_CONFLICT` → 回第 2 步，同一事件最多 `FACE_COMMIT_ATTEMPTS` 次；用完就留在 `pending`。
   - `DAY_CLOSED` → `DAY_CLOSED`。
   - `UNKNOWN_RESULT`、`OFFLINE`、`QUOTA_EXCEEDED`、`LEASE_LOST`、`ACCESS_BUSY`、`UNAUTHORIZED`、`MAINTENANCE`、`LOCAL_STORAGE_UNAVAILABLE` → **不寫結果**，留在 `pending`；之後只會經第 2 步對帳或第 3 步過期。
   - 其他錯誤碼 → 先再查一次 receipt（存在就 `ORDERED`），不存在才寫 `REJECTED_OTHER`。
10. 寫結果被 Rules 拒絕時重讀事件：已是終態就當完成。

為什麼第 7 步不需要 transaction：櫃台為同一學生建立的任何訂餐都會讓 `students/{id}.revision` +1。先讀學生（版本 R）再查交易，查到的清單至少涵蓋版本 R 當下；之後若有新訂餐，版本就不是 R，第 8 步會被 Rules 以 `expectedRevisions.student` 拒絕並重跑。

**冪等與「恰好一次」的界線**

- 同一 `eventId` 永遠對應同一 `commandId`。Rules 要求 `commands/{commandId}` 建立前不存在，所以**一個事件最多產生一筆命令、一筆交易、一次餘額影響**，不論幾個分頁、幾台 PC、重試幾次。
- 命令提交與事件結果是兩次寫入，不是原子的（原因見 Ruling R3）。中間當掉時事件停在 `pending` 而命令已存在；下一個 consumer 由第 2 步補寫 `accepted`。
- 平板在 25 秒沒有結果時說的是「請到櫃台確認」，不是「失敗」。這段期間事件可能已入帳、也可能稍後才入帳或永遠不入帳。櫃台人員在 F1 看得到該帳戶當天是否已有訂餐（既有的重複訂餐確認）；若櫃台先替他訂了，事件之後再處理時會因學生版本變動重讀，得到 `ALREADY_ORDERED`。
- 已知殘留：consumer 在 15 秒內開始提交、但提交因網路拖到 25 秒後才落地時，平板已顯示「請到櫃台確認」而訂單仍會成立。Rules 無法在不超過存取預算的情況下把事件時間綁進命令（R3），這個窗口以上一點的人工確認收斂。

**租約接手**：B 接手後 A 的命令因 `leaseEpoch`／持有人檢查被 Rules 拒絕，A 的結果寫入也被拒絕（不是持有人）；A 的 consumer 隨 `CloudSections` 卸載而停止。B 的 consumer 啟動後從 `pending` 清單照上面流程處理：A 已提交的由 receipt 對帳，未提交且仍在 15 秒內的由 B 入帳，其餘過期。沒有寬限期。

**櫃台不在**：沒有 consumer 就沒有心跳；平板在送出前就拒絕。已建立但沒人處理的事件會在下一次 consumer 啟動時被標成 `EXPIRED`。

### 3.6 結果碼與平板訊息

| `result.code` | `state` | 平板顯示 |
|---|---|---|
| `ORDERED` | `accepted` | 「{顯示名稱} 訂餐成功」 |
| `ALREADY_ORDERED` | `rejected` | 「今天已訂，加訂請到櫃台」 |
| `BINDING_NOT_BOUND` | `rejected` | 「這張臉還沒綁定帳戶，請到櫃台」 |
| `ACCOUNT_INACTIVE` | `rejected` | 「帳戶已停用，請到櫃台」 |
| `DAY_NOT_READY` | `rejected` | 「今天還不能訂餐，請到櫃台」 |
| `DAY_CLOSED` | `rejected` | 「今天已關帳，請到櫃台」 |
| `EXPIRED` | `rejected` | 「逾時未處理，請到櫃台點餐」 |
| `REJECTED_OTHER` 或平板不認得的碼 | `rejected` | 「無法訂餐，請到櫃台」 |

平板本機狀況（沒有事件結果）：

| 狀況 | 平板顯示 |
|---|---|
| 未設定連線、未登入、裝置未核准 | 「平板尚未連上 EasyOrder，請到櫃台點餐」 |
| 櫃台心跳過期或讀不到 | 「櫃台未連線，請到櫃台點餐」 |
| 送出中 | 「正在送出，請稍候」 |
| 確定沒送出（連線建立前就失敗） | 「無法連線，沒有送出，請到櫃台點餐」 |
| 等結果逾時 | 「尚未收到櫃台回覆，請到櫃台確認是否已訂餐」 |

結果只含狀態碼、命令編號、時間；不含價格、餘額、交易明細、帳戶名稱。

### 3.7 身分綁定流程

1. 平板註冊（拍照＋輸入顯示名稱與本機編號）成功後建立 `faceBindings/{enrollmentId}`（`pending`）。離線時先留在本機，之後由同步補建（建立缺的、更新標籤不同的；**同步不自動刪除雲端多出來的綁定**）。
2. 櫃台在「今日設定 › 刷臉平板」看到待綁定清單（平板輸入的名稱與編號提示），選一個帳戶後確認 → `bound`。可改綁（換 `studentId`）、停用（`revoked`）、移除（刪文件，用於平板上已不存在的註冊）。
3. 多張臉可綁同一帳戶（共用帳戶）。依 §3.5 第 7 步，同帳戶當天第二個人刷臉會得到「今天已訂，加訂請到櫃台」。
4. 平板改顯示名稱或本機編號 → 綁定被 Rules 強制重設為 `pending`，櫃台要再確認一次。只重新拍照不重設（櫃台本來就看不到臉，確認的是「名稱 ↔ 帳戶」）。
5. 平板刪除註冊 → 盡力刪除雲端綁定；離線時留下的孤兒由櫃台移除。孤兒不會造成入帳（沒有臉會對到它）。
6. 既有平板註冊在升級後各自得到新的 `enrollmentId`，全部從 `pending` 開始，由櫃台逐一確認；不依 `orderCode` 自動對應。

### 3.8 隱私邊界

| 方向 | 內容 |
|---|---|
| 平板 → 雲端 | `enrollmentId`、顯示名稱（人員輸入的文字）、本機編號提示、訂餐事件（`enrollmentId`＋伺服器時間） |
| 雲端 → 平板 | 自己的裝置文件、櫃台心跳時間、自己的綁定（含狀態與已綁的 `studentId` UUID）、自己的事件結果 |
| **永不跨通道** | 照片、embedding、相似度分數、影格、診斷 CSV；餘額、價格、交易、命令、學生名冊、其他裝置的資料 |

`studentId` 是不透明 UUID，平板讀得到自己綁定上的值（Rules 無法只遮一個欄位）；它不能拿來讀任何學生資料。

### 3.9 帳務語意

刷臉訂單就是一筆櫃台持有人帳號建立的 `CreateOrder`：`type: 'order'`、`mealKind: 'bento'`、餐費＝當天菜單價、`paidAmount: 0`、`cashEffect` 無現金、`sourceDevice: 'pc'`、`operatorUid`＝當時持有租約的操作員、`note: '刷臉訂餐'`。學生餘額減餐費（允許負數，沿用既有規則）。取消、更正、撤回都走櫃台既有流程。可追溯：事件 `result.commandId` → `commands/{commandId}`；反向由備註與 `UUIDv5` 對映。

### 3.10 容量估計（寫進 spec，不改 P16 gate）

以櫃台開 8 小時、每天 100 筆刷臉訂餐估：心跳寫 480、讀回 480；事件建立 100、結果 100；consumer 每筆事件約 6 次文件讀取（receipt、綁定、營業日、學生、當日交易查詢、對帳）；平板心跳輪詢 480、等結果每筆約 3 次。新增寫入約 700／日、讀取約 3,000–5,000／日（含 Rules 相依讀取），遠低於 Spark 20,000 寫／50,000 讀。訂餐命令本身取代原本櫃台會建立的那一筆，不是新增量。PC 24 小時不關時心跳寫入為 1,440／日。

## 4. Phase／PR 拆分

一個 phase 一個 PR，各在一個 repo。實作 phase 在 **P0a、P0b 都合併後**才開始。

| Phase | Repo | 內容 | 前置 | Lane |
|---|---|---|---|---|
| P0a | easyorder | Spec／文件 PR：新契約、解除 Android 限制 | 無 | docs，先行 |
| P0b | faceorder | 文件 PR：對齊同一份契約 | P0a 合併；`feat/face-circle-avatar` 已併入 faceorder `main` | docs |
| P1 | easyorder | Rules 四個集合＋Rules 測試＋契約 fixture＋CI 步驟 | P0a、P0b | High-Risk，序列 |
| P2 | easyorder | 綁定 repository＋「刷臉平板」綁定管理畫面 | P1 | High-Risk，序列 |
| P3 | easyorder | consumer 核心（判定、入帳、對帳、心跳），無畫面 | P2 | High-Risk，序列 |
| P4 | easyorder | 掛載 consumer、狀態與今日事件清單、E2E | P3 | 序列 |
| P5 | faceorder | 純 Kotlin 連線模組 `:easyorderlink`＋契約測試 | P1 合併（取 fixture）；P0b | 序列（faceorder lane） |
| P6 | faceorder | `enrollmentId`、裝置登入、綁定同步、Manifest 開網路 | P5 | 序列 |
| P7 | faceorder | 掃描流程改送事件並等結果 | P6 | 序列 |
| P8（可選） | easyorder | 終態事件清理 | P4 | High-Risk，序列 |
| P9（可選） | faceorder | 平板備份／還原 | P7；Operator 同意匯出設計 | 獨立 |

跨 repo 順序：P1 必須先合併，faceorder 才能複製 fixture。P1 合併後，easyorder 的 P2→P3→P4 與 faceorder 的 P5→P6→P7 可以兩條 lane 並行；各自 lane 內因為重疊檔案（easyorder：`faceBridgeRepository.ts`、`App.tsx`；faceorder：`data/`、`AppContainer.kt`、`scan/`）必須序列。兩邊都完成後做 §5.4 的整合驗證。

### P0a — easyorder：契約與指引（Docs PR，RED/GREEN 不適用）

檔案：

- `docs/superpowers/specs/faceorder-handoff-spec.md`：整份改寫為本計畫 §3 的契約（含 §2.2 的不做事項、§3.10 容量、維護者建立平板帳號的步驟、復原後綁定與裝置需重建的說明）。開頭註明取代 10/13 版本與哪些舊決定失效。不保留已不存在的 `frontend/src/domain/faceOrder.ts`、`store/posActions/faceActions.ts` 引用。
- `CLAUDE.md`：把「不碰 payroll、billing／Blaze、Android」改成「不碰 payroll、billing／Blaze；Android 只限 FaceOrder 串接（見 spec）」；記錄用途為自用研究、非商業、不上架；指向 spec，不複製 schema。
- `REVIEW.md`：第 12 點同步；第 3 點加一句：刷臉橋接的四個集合不帶帳務，只能由 `frontend/src/firebase/faceBridgeRepository.ts` 寫入，帳務效果仍只能經 `CreateOrder`；「依變更區域必查」加上刷臉檔案要查的項目（receipt 先查、不換 ID、平板讀不到帳務集合）。
- `docs/superpowers/specs/2026-10-13-free-production-backend-spec.md`：§3.2 與 §12 各加一句指向新 spec（不重寫內容）。
- `docs/superpowers/plans/2026-10-13-faceorder-backend-plan.md`：頂端加「已由 2026-12-03 契約取代，僅存歷史」。
- `README.md` 第 3 行「Android 整合另…」字句同步。
- `docs/DEVELOPMENT-HANDOFF.md`：新增接手點，寫明授權來源（Operator 2026-12-03）、phase 清單、plan 分支名稱與 commit。

驗收：spec 涵蓋 §3 每一小節；文件內每個相對連結與 code path 存在；沒有真實姓名、專案 ID、email。
驗證：`git diff --stat origin/main...HEAD` 只有上列檔案；逐一核對連結與路徑（`ls`／`git grep`）；PR 寫 `docs-check` 判斷，並註明沒有跑 app 測試。

### P0b — faceorder：文件對齊（Docs PR，RED/GREEN 不適用）

檔案：`CLAUDE.md`、`docs/PLAN.md`。

- `docs/PLAN.md` §0 階段表與 §3 改寫：Phase 2 改為本契約（指向 easyorder spec 的固定 commit，不複製 schema）；刪除或標示失效：方案 A／B 的待決、離線佇列重送、今日訂餐狀態投影、註冊狀態回寫、照片上雲（Phase 3 標為不做）；§2.1 `orderCode` 改述為「本機編號，不是 easyorder 身分」。
- `CLAUDE.md`：「相關專案」段改正（easyorder 路徑、身分是 `studentId` UUID 由櫃台綁定、不得擅改 easyorder）；「模型與資料保護」段把 Manifest 規則改成「`INTERNET` 只供 EasyOrder 通道；`ACCESS_NETWORK_STATE` 與 ORT telemetry 仍移除；驗收看合併後 Manifest 與 APK」；`local-data/` 清單加 `easyorder/`（連線設定）；指令清單加 `./gradlew :easyorderlink:test`（標明 P5 之後才存在）；文案規則改為「看到後台 `accepted` 才能顯示訂餐成功」。

前置：`origin/feat/face-circle-avatar` 已併入 faceorder `main`（該分支改了 `docs/PLAN.md` 45 行）。
- `CLAUDE.md` 的「這個 repo 是 **public**」敘述改為與 GitHub 實際可見性一致（目前 private），但保留「當作公開、機密只放 `local-data/`」的規則。

驗證：`git diff --stat`；連結與路徑核對；機密檢查（沒有專案 ID、API key、email、真實姓名）。

### P1 — easyorder：Rules 與契約 fixture（High-Risk）

檔案：

- `firestore.rules`：新增 `faceDevice()`、`validFaceId()` 與四個 `match` 區塊，放在 `match /daily_settlements/{document=**}` 之前。既有區塊不動。
- `frontend/src/firebase/firestorePaths.ts`：四個路徑函式。
- `frontend/src/firebase/__tests__/faceBridgeRules.spec.ts`（新增）：`@firebase/rules-unit-testing` 對真 Rules。
- `frontend/src/firebase/__tests__/fixtures/faceBridge/contract-v1.json`（新增）：`contractVersion`、兩個 namespace、§3.2 測試向量、§3.5 常數、§3.6 結果碼清單、四種文件的合法樣本（合成資料）。
- `frontend/src/firebase/__tests__/rulesMatrix.ts`：`COLLECTION_MATRIX` 加四列；`CollectionMatrixEntry` 的 `readers` 若無法表達「平板或持有人」，新增一個值並在 `cloudRulesMatrix.spec.ts` 補對應斷言。
- `frontend/package.json`：新增 script `test:face-bridge-rules`。
- `.github/workflows/ci.yml`：`build-and-test` 加一步跑上面的 spec，設 `EASYORDER_REQUIRE_FACE_BRIDGE: 'true'`，沒有 Emulator 時 spec 必須拋錯而不是 skip（比照 `activeAccountLease.spec.ts` 開頭的寫法）。
- `docs/DEVELOPMENT-HANDOFF.md`：接手點。

Rules 測試必須涵蓋（每項 allow 與 deny 都要）：

1. 平板：建立合法事件；缺欄、多欄、`deviceUid` 不是自己、`state != 'pending'`、`result != null`、`createdAt` 不是伺服器時間、`action != 'order'`、大寫或非 v4 的 ID、覆寫已存在事件、更新、刪除、`list` 全拒。
2. 平板：讀自己的事件、讀不存在的事件允許；讀別台裝置的事件拒絕。
3. 平板：綁定的建立／改標籤（必須重設為 `pending`）／刪除；企圖自己設 `bound`、設 `studentId`、改 `deviceUid`、讀或列別台的綁定全拒；`list` 沒帶 `limit` 或超過 500 拒絕。
4. 平板：讀 `faceStation/current` 允許，寫入拒絕。
5. 平板讀寫 `students`、`studentCodes`、`days`、`transactions`、`commands`、`system/dataHead`、`system/accessLease`、`operators`、`accessEvents`、`vendors`、`faceDevices`（別人的）全拒。
6. `active: false` 的裝置、沒有 `faceDevices` 文件的 password 帳號、Google 帳號冒充裝置、匿名帳號全拒。
7. 櫃台持有人：寫心跳；改綁定為 `bound`（學生存在）／`revoked`；`bound` 指向不存在的學生拒絕；改平板欄位拒絕。
8. 櫃台持有人：把 `pending` 事件寫成 `rejected`（各結果碼）；寫 `accepted` 且 receipt 存在允許、receipt 不存在拒絕、指向非 `CreateOrder` 的 receipt 拒絕；改請求欄位拒絕；終態再改拒絕；刪除拒絕。
9. 非持有人的核准操作員、過期租約、未核准 Google 帳號對四個集合的寫入全拒。
10. fixture 的四種合法樣本都被接受。

TDD：RED commit 放測試、fixture、矩陣、script、CI 步驟（允許案例因 catch-all 拒絕而失敗，`rulesMatrixCoverage.test.ts` 因矩陣多出不存在的 `match` 而失敗）；GREEN commit 放 `firestore.rules` 與 `firestorePaths.ts`。

驗收：上列測試全過且 0 skipped；既有 Rules／command 證明不退步；`wc -c firestore.rules` 低於 256,000。

### P2 — easyorder：綁定 repository 與管理畫面（High-Risk）

檔案：

- `frontend/src/domain/faceBridge.ts`（新增）：型別、嚴格 decoder（未知欄位或值 fail closed）、常數、結果碼。
- `frontend/src/firebase/faceBridgeRepository.ts`（新增）：`listBindings`（`limit` 探測 `上限 + 1`，超過 fail closed）、`bindEnrollment`、`revokeBinding`、`removeBinding`。讀取一律 server（`getDocFromServer`／`getDocsFromServer`），結果經 decoder。
- `frontend/src/firebase/__tests__/clientWriteSurface.test.ts`：`WRITE_ALLOWLIST` 加 `firebase/faceBridgeRepository.ts`，並更新測試名稱與註解中的「兩個」。
- `frontend/src/components/cloud/CloudFaceBridgePage.tsx`、`.css`、`.test.tsx`（新增）：待綁定／已綁定／已停用清單；選帳戶（沿用 `listCloudStudents` 的名單，顯示編號與名稱）；確認對話框顯示「平板名稱 → 帳戶編號 名稱」；送出中鎖按鈕；失敗顯示原因並重讀。
- `frontend/src/App.tsx`：`CloudSection` 加一個值（例如 `'face'`）、`CLOUD_SECTION_LABELS`、今日設定子導覽加「刷臉平板」。
- `frontend/src/firebase/__tests__/faceBridgeRepository.spec.ts`（新增，Emulator）與 CI 步驟（併入 P1 的 face 步驟或同旗標）。
- `docs/DEVELOPMENT-HANDOFF.md`：接手點。

驗收：

- 平板建立的 `pending` 綁定出現在清單；確認後文件為 `bound` 且 `studentId` 正確；改綁、停用、移除各自成立。
- 非持有人或租約失效時操作被拒並顯示原因，不留半套狀態。
- 綁到停用帳戶允許（入帳時才拒絕）但畫面標示帳戶已停用。
- 畫面不直接呼叫 Firestore 寫入 API（寫入守門測試通過）。

TDD：RED＝repository Emulator spec 與頁面測試（驅動 `faceBridgeRepository` 的公開函式與頁面互動）；GREEN＝實作。改畫面前先讀 `docs/FRONTEND-UI-STYLE.md`。

### P3 — easyorder：consumer 核心（High-Risk）

檔案：

- `frontend/src/domain/faceBridge.ts`：`uuidV5`（`crypto.subtle.digest('SHA-1')`）、`faceCommandIds(eventId)`、純函式 `decideFaceOrder(...)`（輸入：事件、綁定、營業日、學生、當日交易、伺服器時間估計；輸出：入帳輸入或拒絕碼或等待）。
- `frontend/src/firebase/faceBridgeRepository.ts`：`subscribePendingEvents`（`where('state','==','pending')`＋`limit(20)`，略過 cache 與 pending-write 快照）、`writeEventResult`、`writeHeartbeat`（寫後讀回 `heartbeatAt`）、`readStudentDayOrders`。
- `frontend/src/firebase/faceOrderConsumer.ts`（新增）：`createFaceOrderConsumer(db, options)`，`processEvent(event)` 實作 §3.5 的十步；入帳只經 `createCloudOrderRepository(db, options).createOrder`，對帳只經 `readCommand`；注入時鐘供測試。
- `frontend/src/firebase/__tests__/faceOrderConsumer.spec.ts`（新增，Emulator、真 Rules）與 `frontend/src/domain/__tests__/faceBridge.test.ts`（新增）。
- CI 的 face 步驟加入新 spec。
- `docs/DEVELOPMENT-HANDOFF.md`：接手點。

Emulator spec 必須以真 Rules 驅動 `processEvent`，涵蓋：

1. 正常：建立一筆交易，學生餘額減菜單價，營業日 `bentoCount`、`mealTotal` 各加一份，`retainedReceipts` 不變，交易 `note == '刷臉訂餐'`、`paidAmount == 0`；事件 `accepted`；`commandId`／`transactionId` 等於 fixture 的對映。
2. 同一事件處理兩次、兩個 consumer 同時處理：只有一筆命令與交易，事件終態一致。
3. 命令已提交但結果沒寫（測試直接跳過結果寫入後重跑）：第二次只補寫 `accepted`，不再入帳。
4. 另一個租約 epoch 的 consumer 接手後處理同一事件（receipt 的 `leaseEpoch`／版本與現在不同）：以 receipt 對帳為 `accepted`，不回報錯誤。
5. 各拒絕碼：綁定不存在／`pending`／`revoked`／`deviceUid` 不符；學生不存在／停用；營業日不存在／沒菜單／已關帳；期初日在今天之後。
6. `ALREADY_ORDERED`：當天已有櫃台訂餐、已有刷臉訂餐（共用帳戶第二張臉）；當天訂餐被取消後可再訂；只有「其他餐點」或繳費不擋。
7. 競賽：consumer 讀完學生後、提交前，櫃台為同一學生建立訂餐 → 提交被拒、重讀後 `ALREADY_ORDERED`，總共一筆訂餐。
8. 年齡：超過 15 秒不入帳且不寫結果；超過 120 秒且無 receipt 寫 `EXPIRED`；超過 120 秒但 receipt 存在寫 `accepted`。
9. `UNKNOWN_RESULT`（沿用 `cloudCommandRepository.failure.spec.ts` 的失敗注入手法）：不寫結果、不換 ID；下一輪依 receipt 有無收斂；結束後未決命令 journal 沒有殘留項目（以既有 `confirmPending` 流程清除）。
10. 失去租約：命令與結果寫入都被 Rules 拒絕，事件維持 `pending`。
11. 讀寫量：以 `helpers/firestoreMeter.ts` 斷言單一正常事件的 consumer 文件讀取不超過 §3.10 的數字加合理餘裕（實測後把上限寫進測試）。
12. 備份相容：對含一筆刷臉訂單的資料跑既有備份匯出與重播檢查通過（`npm run test:cloud-backup` 仍綠；必要時在 face spec 內加一個以既有匯出函式驗證的案例）。

TDD：RED＝domain 測試與 Emulator spec；GREEN＝實作。`commitCommand`、`cloudCommandRepository.ts`、`firestore.rules` 在本 phase 不改；若實作發現非改不可，停下回報（屬於範圍擴大）。

### P4 — easyorder：掛載、狀態畫面與 E2E

檔案：

- `frontend/src/firebase/faceOrderConsumer.ts`：`start()`／`stop()`：Web Lock `easyorder-face-consumer`（比照 `startLeaseHeartbeat`；瀏覽器沒有 Web Locks 就不啟動）、心跳計時、事件佇列一次處理一筆、每 30 秒重看 `pending`、停止時取消監聽與計時。
- `frontend/src/App.tsx`：在 `CloudSections` 掛載（生命週期跟 `uid:epoch` 的 key 走，所以失去租約或換帳號即停止）；有未決命令（`hasUnresolvedPendingCommands`）時不開始新的入帳（§3.5 第 4–8 步），但仍執行第 2 步的 receipt 對帳並清除自己留下的 journal 項目，避免被自己的未決命令卡住。
- `frontend/src/components/cloud/CloudFaceBridgePage.tsx`：加狀態列（本分頁處理中／由其他分頁處理／未啟動與原因、最後心跳時間）與「今天的刷臉事件」清單（最近 20 筆：時間、平板名稱標籤、結果；按「重新載入」才讀，不常駐監聽）。
- `frontend/e2e/` 新增一個 spec（Emulator：以關閉 Rules 的 context 種入裝置、綁定與事件 → 櫃台登入後 F1 出現該筆訂餐、事件變 `accepted`、`faceStation/current` 有心跳）。新 spec 歸入哪個 Playwright 設定、是否需要改 `scripts/__tests__/e2e-ci.test.mjs`：**待確認**，方法是讀 `frontend/playwright.config.ts` 的 `testMatch` 與 `scripts/e2e-ci-gate.mjs`。
- consumer 的元件／hook 單元測試（假時鐘）：只有搶到鎖的一個實例處理；卸載後不再寫入；心跳間隔。
- `docs/DEVELOPMENT-HANDOFF.md`：接手點。

驗收：

- 兩個同帳號分頁同時開著，只有一個寫心跳與處理事件；關掉它後另一個接手。
- 櫃台頁閒置時刷臉訂單自動出現在當日清單（既有 #587 機制）；櫃台有草稿時不被打斷，送出若遇版本衝突走既有「請確認後再登記」訊息，且不會重複入帳。這個行為要有一個測試把它記錄下來。
- 失去租約後 consumer 停止，`faceStation/current` 不再更新。
- 其他頁面的「其他裝置已更新資料」提示會因刷臉訂單出現，屬預期；PR 的 Known limitations 註明。

TDD：RED＝E2E spec 與掛載測試；GREEN＝掛載與畫面。

### P5 — faceorder：連線模組 `:easyorderlink`

檔案（faceorder；新增模組，仿 `facecore/build.gradle.kts` 的純 Kotlin/JVM 設定）：

- `settings.gradle.kts`：`include(":easyorderlink")`。
- `easyorderlink/build.gradle.kts`：`kotlin-jvm`、JUnit 5、`libs.kotlinx.serialization.json`（只用 `JsonElement` API，不加 serialization 編譯器外掛）。不依賴 Android 類別，HTTP 用 `java.net.HttpURLConnection`。
- `easyorderlink/src/main/kotlin/.../`：
  - `EasyOrderEndpoints`：專案 ID、API key、三個 base URL（預設 `identitytoolkit.googleapis.com`、`securetoken.googleapis.com`、`firestore.googleapis.com`，可改成 Emulator）。
  - `DeviceAuth`：`accounts:signInWithPassword`、以 refresh token 換 ID token、過期前更新；token 儲存由介面注入。
  - `FirestoreRest`：`commit`（`currentDocument.exists=false`＋伺服器時間 transform）、`batchGet`（取 `readTime`）、`runQuery`、`delete`；把 HTTP 狀態分成「確定沒送出／確定被拒／結果不明」。
  - `FaceBridgeClient`：`readStation()`、`createEvent()`、`readEvent()`、`upsertBinding()`、`listOwnBindings()`、`deleteBinding()`。
  - `FaceOrderSubmitter`：§3.5「平板送出」的六步狀態機，注入時鐘與 sleeper，回傳 §3.6 的結果或本機狀況。
  - `BindingSync`：純函式，輸入本機註冊清單與雲端綁定清單，輸出要建立、要更新的動作（不產生刪除）。
- `easyorderlink/src/test/resources/contract/contract-v1.json`：從 easyorder P1 合併 commit 原樣複製；`SOURCE.txt` 記該 commit SHA。
- 測試：以 JDK 內建 `com.sun.net.httpserver.HttpServer` 當假伺服器驅動真 HTTP 路徑。

測試涵蓋：

1. 編碼出的事件與綁定文件和 fixture 樣本逐欄相同；結果碼清單與常數和 fixture 相同。
2. 送出成功 → `accepted`；各 `rejected` 碼對到正確訊息類別；不認得的碼當 `REJECTED_OTHER`。
3. 櫃台心跳過期、讀不到、未登入 → 不建立事件。
4. 建立逾時 → 同 `eventId` 重試；`ALREADY_EXISTS` 視為成功後續等結果。
5. 等滿 25 秒 → 回報「結果不明」，之後不再發任何請求。
6. 連線建立失敗 → 「確定沒送出」。
7. token 過期自動更新一次；更新失敗回報未登入。
8. `BindingSync`：缺的建立、標籤不同的更新、雲端多的不刪。
9. **Emulator 契約測試**（環境變數 `EASYORDER_EMULATOR=1` 時才跑，否則明確標示 skipped）：對 easyorder 真 Rules 的 Auth＋Firestore Emulator，實際登入、建立事件、讀回、建立綁定；並確認讀 `students`、別台事件被拒。seed `faceDevices` 用 Emulator 的管理者標頭（`Authorization: Bearer owner`；**待確認**，方法是查 Firebase Emulator Suite 文件或先以 `curl` 對本機 Emulator 試一次）。

TDD：RED＝上述測試（模組骨架與空實作可在 RED commit，使測試因行為不符而失敗，不是編譯失敗）；GREEN＝實作。本 phase 不改 `:app`、不改 Manifest，App 行為不變。

### P6 — faceorder：`enrollmentId`、裝置登入、綁定同步、Manifest

前置：P5；`feat/face-circle-avatar` 已在 `main`。

檔案（`app/src/main/java/tw/com/talented/faceorder/` 下，除非另註）：

- `data/db/FaceOrderDatabase.kt`：`IdentityEntity` 加可為 null 的 `enrollmentId`（唯一索引）；資料庫版本 2；`Migration(1, 2)` 只做 `ALTER TABLE identities ADD COLUMN enrollmentId TEXT` 與建立唯一索引；`exportSchema = true` 並提交 schema JSON（`app/schemas/`，不含個資）。`applyEdit` 改編號時把 `enrollmentId` 帶到新列。`SignalDao` 加更新狀態的方法（P7 使用）。
- `data/GalleryRepository.kt`：`reload` 時替沒有 `enrollmentId` 的身分補上 UUID v4；`enroll` 產生新值；`Gallery.Entry` 帶 `enrollmentId`；`delete` 回傳被刪的 `enrollmentId`。
- `data/CloudCredentialStore.kt`（新增）：refresh token 以新的 Keystore 別名（例如 `faceorder-cloud-v1`）AES-GCM 加密存 `filesDir`；不重用 `BiometricCipher` 的別名。
- `data/CloudLink.kt`（新增）：組裝 `:easyorderlink`，提供登入、登出、連線狀態、`syncBindings()`（呼叫 `BindingSync` 後執行動作）、刪除綁定。
- `AppContainer.kt`：建立上述物件；App 啟動與登入成功後同步一次。
- `register/EnrollViewModels.kt`：註冊、編輯、重新註冊、刪除成功後觸發同步或刪除綁定（失敗不影響本機結果，只更新狀態顯示）。
- `register/RegisterScreens.kt`、`ui/ListRows.kt`：人員列表每列顯示綁定狀態（待櫃台綁定／已綁定／已停用／尚未同步）；本機編號欄位的說明文字改為「本機編號（給櫃台對照用）」。
- `settings/SettingsScreen.kt`、`data/SettingsRepository.kt`：以「EasyOrder 連線」區塊（帳號、密碼輸入、登入／登出、狀態、重新同步）取代 `BackendUrlField` 與「後台訂餐整合：尚未啟用」列；移除 `backendUrl` 設定。
- `app/build.gradle.kts`：`implementation(project(":easyorderlink"))`；從 `local-data/easyorder/firebase.properties`（`projectId`、`apiKey`）產生 `BuildConfig` 欄位，檔案不存在時為空字串，App 顯示未設定並停用連線（fail closed）；為 migration 的 JVM 測試加 `testImplementation` 的 SQLite JDBC（新增到 `gradle/libs.versions.toml`）。
- `app/src/main/AndroidManifest.xml`：`INTERNET` 改為正常宣告；`ACCESS_NETWORK_STATE` 與 `ai.onnxruntime.TelemetryInitializer` 維持移除；`application` 加 `android:usesCleartextTraffic="false"`；備份與 `dataExtractionRules` 不動。
- 測試：`app/src/test/.../data/`（JVM）與 `app/src/androidTest/.../data/`（instrumented）。

驗收：

- 既有註冊升級後照片、名稱、訊號都在，每人得到一個 `enrollmentId`；改名、改編號、重新拍照後 `enrollmentId` 不變；刪除再註冊得到新的。
- 沒有連線設定或沒登入時 App 其餘功能（註冊、辨識、診斷）照常，只是不能訂餐。
- 合併後 Manifest 與 APK 的權限恰為 `CAMERA`、`INTERNET`；沒有 `ACCESS_NETWORK_STATE`；沒有 ORT telemetry provider；`allowBackup=false` 與資料擷取規則仍在。
- repo 內沒有專案 ID、API key、帳號、密碼。

TDD：RED＝JVM 測試：(a) 以 SQLite JDBC 對版本 1 的 schema 跑 migration SQL，檢查結果欄位與索引等於匯出的版本 2 schema；(b) `Gallery`／編輯規則帶 `enrollmentId` 的行為；(c) 綁定狀態對映。GREEN＝實作。Room migration 與 DAO 交易另寫 instrumented 測試，**只能編譯，執行標為 Operator-run**（faceorder `docs/RELEASE.md`：debug 與 release 簽章不同，不為跑測試解除安裝平板上的 release）。

Operator-run（PR 內列為未執行）：用同一支 release 金鑰 `adb -s 2025061919263201 install -r` 覆蓋安裝後，確認名冊保留、能登入裝置帳號、列表顯示綁定狀態。

### P7 — faceorder：掃描流程送事件並等結果

檔案：

- `scan/ScanViewModel.kt`：`ScanPhase` 移除 `AlreadyOrdered`，加送出中與結果階段；`onTerminal` 不再查本機 `todayStatus`；`confirmOrder` 改呼叫 `FaceOrderSubmitter`（帶該人的 `enrollmentId`），移除 `cancelOrder`；結果依 §3.6 顯示後進既有換人倒數；只有 `accepted` 播成功提示音。每 60 秒與每次配對成功時更新櫃台在線狀態。
- `scan/ScanScreen.kt`：移除「取消訂餐」面板；加頂端狀態橫幅（未連上 EasyOrder／櫃台未連線）；配對成功但櫃台不在線時面板只顯示訊息與「離開」；送出中鎖定按鈕並顯示「正在送出，請稍候」。
- `data/SignalRepository.kt`：`record` 改為記錄送出（`eventId` 由送出流程提供、狀態 `SUBMITTED`），加 `markResult`；移除 `todayStatus` 與 `OrderAction.CANCEL` 的產生路徑。App 啟動時把遺留的 `SUBMITTED` 標為 `UNKNOWN`，**不重送**。
- `docs/design/m3e-canvas-刷臉訂餐提示詞.md`、`mockup/faceorder-ui.html`：同步畫面與文案（已訂餐浮層改為結果訊息）。
- `docs/PLAN.md`：進度段落。

驗收：

- 各結果碼顯示 §3.6 的文字；沒有任何路徑在 `accepted` 之前顯示「訂餐成功」。
- 櫃台不在線、未登入、未設定時不建立事件。
- 等結果逾時顯示「請到櫃台確認」，之後不再有網路請求；重開 App 不補送。
- 辨識、換人倒數、診斷疊加與停止防護的既有行為不變；`:facecore` 沒有變更。

TDD：RED＝`:easyorderlink` 的 `FaceOrderSubmitter` 補上 P7 需要的案例（若 P5 已涵蓋則以 `:app` JVM 測試驅動新的呈現對映：結果 → 畫面訊息、訊號狀態轉換、啟動時 `SUBMITTED` → `UNKNOWN`）；GREEN＝ViewModel 與畫面。`ScanViewModel` 目前沒有 JVM 測試（依賴 `AppContainer` 與 Android 類別）；把結果對映與訊號狀態抽成純 Kotlin 類別來測，ViewModel 只接線。

Operator-run：平板對 `firebase-test` 的實機流程（見 §5.4）。

### P8（可選）— easyorder：終態事件清理（High-Risk）

`firestore.rules` 允許持有人刪除「終態且 `createdAt` 早於 30 天」的 `faceOrderEvents`；consumer 啟動時每次最多刪 50 筆。Rules 測試：未滿 30 天、`pending`、非持有人、平板一律拒絕。不做也不影響功能：每年約 7 萬筆小文件，離 1 GiB 很遠。

### P9（可選）— faceorder：平板備份／還原

目的：換平板時把註冊資料搬過去，不經雲端、不開系統備份。

設計提案（需 Operator 同意後才開工，見待決 Q5）：

- 設定頁「匯出註冊資料」：人員輸入一組密碼；App 把 Room 的身分與照片中繼資料、解密後的照片與 embedding 打包，以密碼衍生金鑰（PBKDF2-HMAC-SHA256、隨機 salt、至少 600,000 次迭代）＋AES-256-GCM 重新加密，寫到 App 外部 `files/export/`（和診斷 CSV 同一類位置），由 `adb pull` 取出。
- 新平板「匯入註冊資料」：選檔＋輸入密碼 → 驗證格式與模型版本 → 以新平板的 Keystore 金鑰重新加密寫入 → `enrollmentId` 原樣保留，所以用同一個裝置帳號登入後雲端綁定直接有效。
- 不變的規則：`allowBackup=false` 與資料擷取規則不動；匯出檔不含 Keystore 金鑰、不含 refresh token；密碼不落地；匯出檔取回後只放 `local-data/`；模型版本不同時 embedding 由照片重算（既有 `reload` 行為）。
- 測試：封裝格式與加解密的 JVM round-trip、錯密碼與毀損檔拒絕、匯入到非空名冊時的衝突規則（預設拒絕，不合併）。

## 5. TDD 與驗證

### 5.1 共同規則

- 每個實作 phase 兩個 commit：RED（測試，執行後因預期的行為原因失敗）在前，GREEN（實作）在後；不合併、不 squash 掉這一對。PR 內記錄兩個 commit 與 RED 的失敗輸出。P0a、P0b 是文件，豁免。
- RED 必須驅動真正入口：easyorder 是真 Rules（Emulator）、`faceBridgeRepository`、`faceOrderConsumer.processEvent`、頁面互動；faceorder 是經真 HTTP 的 `FaceBridgeClient`／`FaceOrderSubmitter`。
- Emulator 一律 `--project demo-easyorder`。Vitest 的 skip 不算通過；需要 Emulator 的 spec 在 `EASYORDER_REQUIRE_FACE_BRIDGE=true` 而沒有 Emulator 時必須拋錯。
- 回報時區分：已執行且通過、已執行且失敗、skipped、未執行（交給 CI 或 Operator）。

### 5.2 easyorder 各 phase 的命令（工作目錄 `frontend/`）

所有實作 phase：

```bash
npm ci
npm run lint
npx tsc --noEmit
npm run build
npx vitest run
```

P1 另加：

```bash
npm run test:face-bridge-rules      # 新增（proposed）：EASYORDER_REQUIRE_FACE_BRIDGE=true npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only firestore "npx vitest run src/firebase/__tests__/faceBridgeRules.spec.ts --maxWorkers=1"
npm run test:cloud-rules-matrix
npx firebase emulators:exec --project demo-easyorder --only firestore "npx vitest run src/firebase/__tests__/firestoreRules.spec.ts"
EASYORDER_REQUIRE_ACTIVE_ACCOUNT_LEASE_PROOF=true npx firebase emulators:exec --project demo-easyorder --only firestore "npx vitest run src/firebase/__tests__/activeAccountLease.spec.ts"
EASYORDER_REQUIRE_CLOUD_ORDERS=true npx firebase emulators:exec --project demo-easyorder --only firestore "EASYORDER_REQUIRE_CLOUD_ORDERS=true npx vitest run src/firebase/__tests__/cloudOrderRepository.spec.ts --no-file-parallelism"
node --test ../scripts/__tests__/release.test.mjs ../scripts/__tests__/ci-change-scope.test.mjs ../scripts/__tests__/e2e-ci.test.mjs
wc -c ../firestore.rules
```

P05 command Rules 證明沿用 `.github/workflows/ci.yml`「P05 cloud command Rules proof」步驟的原命令（該行很長，以 workflow 為準），本機未跑就標「交給 CI」。

P2、P3 另加：face 步驟的 spec（P2 加 `faceBridgeRepository.spec.ts`，P3 加 `faceOrderConsumer.spec.ts`，都併入 `test:face-bridge-rules` 或同旗標的新 script）；P3 再加 `npm run test:cloud-backup` 與 `EASYORDER_REQUIRE_CLOUD_ORDERS` 那一條。

P4 另加：`npm run test:e2e`（本機完整入口；時間長，可只跑新 spec 所屬設定並把其餘交給 CI，回報時寫清楚）。

所有 phase：PR 開出後看 CI（`build-and-test` 與 `e2e` 彙總）。

### 5.3 faceorder 各 phase 的命令（repo 根目錄）

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home
./gradlew :easyorderlink:test        # P5 起
./gradlew :facecore:test             # 回歸；worktree 沒有 local-data/ 時 golden 相關測試會 skipped，要如實回報
./gradlew :app:testDebugUnitTest
./gradlew :app:lintDebug
./gradlew assembleDebug
./gradlew :app:assembleDebugAndroidTest   # P6、P7：instrumented 測試只編譯
```

P5 的 Emulator 契約測試（Gate 1 修正：作者只在**自己的 faceorder worktree** 內執行，不進入 easyorder 的 worktree 或 primary checkout；easyorder 只以 `git -C` 唯讀取 P1 合併 commit `<P1_SHA>` 的檔案，寫到 faceorder worktree 的 `build/`，不提交）：

```bash
E=/Users/cheerc/repos/talented-easyorder
mkdir -p build/easyorder-contract
git -C "$E" show <P1_SHA>:firestore.rules > build/easyorder-contract/firestore.rules
cat > build/easyorder-contract/firebase.json <<'JSON'
{ "firestore": { "rules": "firestore.rules" },
  "emulators": { "auth": { "port": 9099 }, "firestore": { "port": 8080 }, "ui": { "enabled": false } } }
JSON
# firebase-tools 版本釘在 easyorder P1 commit 的 frontend/package-lock.json 所記版本（以 git -C show 讀出）
npx -y firebase-tools@<版本> emulators:exec --project demo-easyorder \
  --config build/easyorder-contract/firebase.json --only auth,firestore \
  "EASYORDER_EMULATOR=1 ./gradlew :easyorderlink:test --rerun"
```

埠號以 easyorder `firebase.json` 的 `emulators` 設定為準（實作時用 `git -C` 核對後照抄）。

P6 的 Manifest 與 APK 檢查：

```bash
./gradlew assembleDebug
~/Library/Android/sdk/build-tools/37.0.0/aapt2 dump permissions app/build/outputs/apk/debug/app-debug.apk
~/Library/Android/sdk/build-tools/37.0.0/aapt2 dump xmltree --file AndroidManifest.xml app/build/outputs/apk/debug/app-debug.apk | grep -iE "permission|TelemetryInitializer|allowBackup|usesCleartextTraffic|dataExtractionRules"
```

預期：權限只有 `android.permission.CAMERA`、`android.permission.INTERNET`（加上 AGP 自動產生的 `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` 若原本就有）；沒有 `ACCESS_NETWORK_STATE`、沒有 `TelemetryInitializer`。`aapt2` 的路徑由 `docs/RELEASE.md` 的 `apksigner` 路徑推得，**待確認**（`ls ~/Library/Android/sdk/build-tools/`）。合併後 Manifest 檔案位置隨 AGP 版本不同，用 `find app/build/intermediates -name AndroidManifest.xml -path '*merged*'` 定位。

`./gradlew assembleRelease :app:lintRelease` 需要 `local-data/signing/` 與 `local-data/models/`，agent 的 worktree 沒有 → Operator-run。

faceorder 沒有 CI；PR 內貼出上列命令的實際結果。提交前確認 `git config core.hooksPath .githooks` 已設定，pre-commit 不可繞過。

### 5.4 整合驗證（兩條 lane 都完成後；不是 PR）

1. easyorder `main` 的 Rules 與前端部署到 `firebase-test`：agent 依 repo 規則以 `gh` 觸發並核准 `Deploy to Firebase` workflow，開始前在對話告知 target、commit 與方式。
2. Operator 在 `firebase-test` console：啟用 Email/Password 登入、建立平板帳號、建立 `faceDevices/{uid}`。
3. Operator 在本機 `local-data/easyorder/firebase.properties` 填 `firebase-test` 的 `projectId` 與 `apiKey`，建置並安裝 APK，在平板登入裝置帳號。
4. Operator 實機走一遍：註冊 → 櫃台綁定 → 刷臉訂餐成功 → 同一人再刷（今天已訂）→ 櫃台取消後再刷可訂 → 關掉櫃台分頁後刷臉被拒 → 平板關 Wi-Fi 被拒 → 停用綁定後被拒。

第 2–4 步是 Operator-run；agent 不接收平板密碼或正式設定。未執行前，任何文件不得寫成已實機驗收。

## 6. 風險與回歸防護

| 風險 | 說明 | 防護 |
|---|---|---|
| 租約接手競賽 | A 處理到一半被 B 接手 | A 的命令與結果寫入由既有 `leaseEpoch`／持有人規則拒絕；B 先查 receipt 再決定；P3 案例 4、10 |
| 重複事件 | 平板重試、兩個 consumer、同事件多次處理 | 事件以 `exists=false` 建立；`commandId` 固定；Rules 禁止同 ID 第二筆命令；P3 案例 2、3 |
| 同一意圖兩筆訂單 | 平板逾時後櫃台代訂，事件稍後才處理 | 學生版本圍欄＋`ALREADY_ORDERED`；P3 案例 7 |
| 過期事件 | 櫃台不在時留下的事件，之後被入帳 | 15 秒 TTL 用校正過的伺服器時間；跨日一律過期；Rules 另外只接受伺服器當天；P3 案例 8 |
| 提交結果不明 | 命令回應遺失 | 不寫拒絕結果、不換 ID；120 秒後查無 receipt 才過期；journal 以既有流程清除；P3 案例 9 |
| 時鐘 | 平板或 PC 時鐘不準 | 平板用 Firestore `readTime`；PC 用心跳讀回值＋單調時鐘；估計只用來拒絕 |
| 額度 | 心跳、輪詢、Rules 相依讀取 | §3.10 估計；P3 案例 11 量測；心跳 60 秒、輪詢 60 秒、等結果最多 25 次 |
| Rules 大小與運算式上限 | `firestore.rules` 目前 131,360 bytes | 新增約數 KB；P1 記錄 `wc -c`；新規則都是單筆寫入、每次最多 3 次存取 |
| `CreateOrder` 預算 | 已 19/20 | 不在命令 transaction 內加任何讀寫；P1–P4 不改既有 `match` 與 `commitCommand` |
| 寫入面擴大 | 新增一個可寫 Firestore 的模組 | 只加 `faceBridgeRepository.ts` 一個檔到白名單；它只寫四個刷臉集合；REVIEW.md 明文化 |
| 備份／重播 | 刷臉訂單進備份鏈 | 它就是一般 `CreateOrder`，格式不變；P3 案例 12。四個刷臉集合不在備份內：還原到新專案後 `faceDevices` 要重建、綁定要重新確認（寫進 spec） |
| CSP | Web 端新增連線 | 沒有；`firebase.json` 不改。若實作發現需要改，停下回報 |
| 平板憑證 | refresh token 外洩 | Keystore 加密、獨立別名、不備份；能做的只有建立自己的事件與綁定請求；console 可立即停用 |
| Keystore | 解除安裝或換機後金鑰消失 | 維持現狀（重新註冊）；P9 提供密碼保護的匯出 |
| Room migration | 版本 1→2 失敗會讓 App 無法啟動 | 只加一個可為 null 的欄位與索引；JVM SQL 測試＋匯出 schema；失敗時資料仍在，可裝修正版；instrumented 測試待 Operator 執行 |
| 網路權限 | ORT telemetry 可能因此可用 | provider 維持移除；P6 檢查 APK |
| 機密進版控 | 專案 ID、API key、帳號進版控（easyorder 是 public；faceorder 雖為 private 仍當作公開處理） | 只放 `local-data/easyorder/`；fixture 只用 `demo-easyorder` 與合成資料；pre-commit |
| 櫃台操作被打斷 | 刷臉訂單讓營業日版本前進，櫃台草稿送出遇版本衝突 | 既有行為是重讀並請操作者再確認，不會重複入帳；P4 以測試記錄；是否要再優化見 Q6 |
| `feat/face-circle-avatar` 未合併 | faceorder 各 phase 的基準不同 | R1：列為前置；合併後內容若與 `15e5a3c` 不同，先重新核對 P6、P7 的檔案清單 |
| 單一 consumer 失效 | 瀏覽器沒有 Web Locks 或分頁被瀏覽器凍結 | 不啟動或心跳停止 → 平板在送出前拒絕 |

## 7. Rulings

- **R1**：faceorder 所有 phase（含 P0b）以 `origin/feat/face-circle-avatar` 併入 `main` 為前置，並依該分支內容規劃 — 該分支改了 `data/`、`db/`、`scan/`、`register/` 與 `docs/PLAN.md`，和本計畫重疊（Dispatch Brief 指定）。Operator 2026-12-03 指示由 Coordinator 安排該分支以一般 PR＋獨立 review 流程併入 faceorder `main`。
- **R2**：Phase 0 拆成 P0a（easyorder）與 P0b（faceorder）兩個 Docs PR；契約全文只在 easyorder spec，faceorder 文件以固定 commit 連結引用 — 一個 PR 只能在一個 repo，且避免同一契約兩份。
- **R3**：命令與事件結果分兩次寫入，不放進同一個 transaction — `CreateOrder` 的 Rules 存取已 19/20、command create 單筆已 10/10（`docs/ops/p05-rules-budget.md`），依該文件不靠快取的算法，事件文件即使只在 transaction 內被讀，commit 時的 VerifyMutation 也會多出持有人檢查的 2 次存取而超過 20。改以固定 `commandId`、receipt 先查、Rules 要求 `accepted` 必須有 receipt 來保證不重複與不虛報。
- **R4**：不新增 command kind、不改交易欄位；刷臉訂單是 `sourceDevice: 'pc'`、備註「刷臉訂餐」的一般 `CreateOrder` — 避免動到帳務 Rules、備份 decoder／replay 與 27 種命令的矩陣；10/13 的 `ipad_handoff` 來源值不啟用。
- **R5**：身分綁定放在雲端 `faceBindings`，由櫃台在 PC 確認；事件只帶 `enrollmentId` — 帳戶歸屬由 EasyOrder 端決定且可立即停用；平板不需要名冊投影（不必把全校姓名放進平板可讀的文件，也不必維護同步）；平板被入侵時也只能替已綁定的帳戶各訂一份。
- **R6**：平板保留 `orderCode` 當本機唯一鍵與顯示用提示，另加 `enrollmentId` 欄位，不改主鍵 — 改主鍵要重建三張表並改寫辨識比對的鍵，對存有生物特徵中繼資料、沒有 migration 測試基礎的資料庫風險過高。
- **R7**：平板用 Firebase Auth Email/Password 帳號＋`faceDevices` 白名單 — 與 staff 的 Google 規則天然互斥；換平板可沿用同一 UID；不需要 Google Play 登入設定。匿名登入的 UID 會隨重灌消失，不採用。
- **R8**：平板用 REST（`HttpURLConnection`），不引入 Firebase Android SDK — 沒有離線寫入佇列、沒有本機快取、不依賴 Google Play services 與 `google-services.json`（設定檔不進版控），純 JVM 模組可在 Mac 上對 Emulator 做契約測試。代價是用輪詢取代即時監聽。
- **R9**：櫃台在線以獨立的 `faceStation/current` 心跳表示，不讓平板讀 `system/accessLease` — 不動租約 Rules；「有人持有租約」不等於「consumer 在跑」。
- **R10**：「今天已訂」的判定是該帳戶當天有任何 active 的今日餐點訂單（不分櫃台或刷臉）；「其他餐點」與繳費不算 — 比 Coordinator 原 Ruling（只看刷臉訂單）更寬，因為它同時擋住「平板逾時後櫃台代訂、事件又被處理」的重複。Operator 可推翻（Q3）。
- **R11**：平板不送營業日與時間，由櫃台端依伺服器時間決定 — 平板時鐘不可信，且 Rules 本來就只接受伺服器當天。
- **R12**：平板端不做「今天已訂」的本機判斷與本機快取，一律送出後由後台回答 — 櫃台取消後可再訂、共用帳戶等情況只有後台知道。
- **R13**：辨識功能在未連線時仍可啟動，只有訂餐動作被擋並顯示橫幅 — 保留 Phase 1 的註冊、測試與診斷用途；配對成功時若櫃台不在線，直接顯示「請到櫃台點餐」。
- **R14**：改顯示名稱或本機編號會把綁定重設為待確認；只重新拍照不會 — 櫃台確認的是「名稱 ↔ 帳戶」，看不到臉。
- **R15**：綁定同步不自動刪除雲端多出來的綁定 — 避免新平板在還原前登入時清掉全部綁定。
- **R16**：容量只寫估計並在 P3 量測，不擴充 P16 容量 gate — 增量遠低於額度；擴充 gate 是另一個範圍。
- **R17**：契約 fixture 以 easyorder 為來源，faceorder 複製並記錄來源 commit；契約變更必須升 `contractVersion` 並兩邊同步 — 兩個 repo 沒有共用套件機制，faceorder 也沒有 CI。
- **R18**：P4 只提供最小畫面（狀態列、綁定管理、今日事件清單）；不做 10/13 的 F1 動態區、頂部燈號、F3 人臉欄 — Operator 要最簡可運作路徑。
- **R19**：`EXPIRED` 要等 120 秒才寫 — 先前一次提交可能仍在途中，過早寫拒絕會和稍後落地的訂單矛盾；平板本來就在 25 秒自行逾時。

## 8. Operator 決定（2026-12-03，原待決問題 Q1–Q10）

Operator 回覆「照 Coordinator 建議」。以下為定案，實作照此執行；與本檔前文衝突時以本節為準。

- **Q1 → 同意**：整合驗證時在 `firebase-test` 啟用 Email/Password 登入給平板帳號（Operator 在 console 操作）；console 若可關閉自助註冊就關閉。R7 維持。
- **Q2 → 假設成立**：櫃台位置的平板有可連 Google API 的 Wi-Fi；§5.4 實機時若不成立再回報。
- **Q3 → 接受 R10**：「今天已訂」＝該帳戶當天有任何 active 今日餐點訂單（櫃台或刷臉皆算）。
- **Q4 → 接受**：註冊在平板、綁定在 PC 的兩段式流程；不把名冊投影給平板。
- **Q5 → 原則同意**：P9 採密碼保護匯出檔方向；細節（格式、迭代次數、衝突規則）在要做 P9 時另行確認，P9 仍為可選、不在主線。
- **Q6 → 先接受現行行為**：刷臉訂單造成櫃台草稿送出需再確認一次；不在本計畫優化，整合驗證後若困擾再另開工作。P4 仍以測試記錄現行行為。
- **Q7 → 接受**：成功訊息「{顯示名稱} 訂餐成功」，只在 `accepted` 後顯示。
- **Q8 → 先不做 P8**：事件暫不清理；P8 保留為可選，日後需要再定保留天數。
- **Q9 → 已解決**：faceorder 實際為 private、easyorder 為 public；契約全文本來就在 easyorder spec（public），內容不含機密，可公開。P0b 修正 faceorder `CLAUDE.md` 的可見性敘述（見 P0b）。
- **Q10 → 接受**：刷臉訂單只以備註「刷臉訂餐」區分來源；不改帳務 Rules 與備份格式（R4 維持）。

## 9. 修訂紀錄

- r1 `47617cc8523abff69bf5ce46f617fce071593312`：Planner（claude-fable-5-2 high, one-shot）初版。
- r2：Coordinator（acting Planner）併入 §8 Operator 決定；修正 faceorder 可見性事實（§2.3、P0b、R8、§6）；P5 Emulator 契約測試改為只在作者自己的 faceorder worktree 內執行（§5.3）；R1 補記分支併入方式。
