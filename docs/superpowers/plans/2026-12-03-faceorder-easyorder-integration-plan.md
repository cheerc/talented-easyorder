# FaceOrder（Android）→ EasyOrder（Firebase Web）刷臉訂餐串接執行計畫

日期：2026-12-03。狀態：**計畫，尚未實作**（r3：依 Gate 1 八項阻擋修訂，§8 Operator 決定不變；對照見 §9）。本檔只存在 plan 分支 `plan/faceorder-easyorder-integration`，不併入 `main`。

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
- 平板帳號由維護者在 Firebase console 建立（Auth 使用者＋`faceDevices/{uid}` 文件），和 `operators` 的作法相同；client 不能建立、修改、列出 `faceDevices`。停用：先把 `active` 設 `false`，必要時再停用 Auth 使用者；只停 Auth 不代表已簽發 token 或已進 inbox 的事件立即失效。
- 平板不持有 staff 憑證、service account 或 Admin SDK。平板只保存 Firebase refresh token（以 Android Keystore 的 AES-GCM 金鑰加密，金鑰別名與生物特徵金鑰不同），不保存密碼。
- 換平板：新平板用同一個帳號登入，UID 不變，綁定仍有效（前提是本機註冊資料有搬過去，見 P9；沒搬就重新註冊、重新綁定）。

### 3.2 識別碼

- `eventId`、`enrollmentId`：平板產生的 UUID v4，**小寫**標準格式。Rules 以 `^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` 驗證（新 helper `validFaceId`）。
- `enrollmentId` 是平板上一筆註冊（一個人）的穩定編號：建立註冊時產生，改名、改本機編號、重新拍照都不變；刪除後重新註冊會得到新的。臉部變動另遞增 `faceRevision`；事件帶 `enrollmentId`、`faceRevision` 與所見 `bindingRevision`，不帶帳戶身分。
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
| `leaseEpoch` | int | 當前有效租約的 epoch；見 §3.4 |

**`faceBindings/{enrollmentId}`**

| 欄位 | 誰寫 | 型別／限制 |
|---|---|---|
| `schemaVersion` | 平板 | `1` |
| `enrollmentId` | 平板 | 等於文件 ID，`validFaceId` |
| `deviceUid` | 平板 | `== request.auth.uid` |
| `label` | 平板 | string 1–20（平板上的顯示名稱） |
| `codeHint` | 平板 | string 0–32（平板上的本機編號，只是給櫃台看的提示） |
| `requestedAt` | 平板 | timestamp，建立或改標籤時 `== request.time` |
| `faceRevision` | 平板 | 初始 ≥ 1，臉變動時嚴格遞增；離線多次變動可跳版，絕不回退 |
| `bindingRevision` | 平板、櫃台 | 初始 1；任何更新恰 +1，寫入端固定使用所讀版本，不自動改用最新版 |
| `state` | 平板、櫃台 | `pending`／`bound`／`revoked`／`removed`；`removed` 是不可重新使用的 tombstone |
| `decisionLeaseEpoch` | 櫃台 | 櫃台決策寫入自己的 epoch；平板重設／移除時為 `null` |
| `studentId` | 櫃台 | `bound` 時為 `validStudentId` 且該 `students` 文件存在；其他狀態為 `null` |
| `decidedAt` | 櫃台 | 平板建立／更新時為 `null`；櫃台決策時 `== request.time` |

**`faceOrderEvents/{eventId}`**

| 欄位 | 誰寫 | 型別／限制 |
|---|---|---|
| `schemaVersion` | 平板 | `1` |
| `eventId` | 平板 | 等於文件 ID，`validFaceId` |
| `deviceUid` | 平板 | `== request.auth.uid` |
| `enrollmentId` | 平板 | `validFaceId` |
| `faceRevision` | 平板 | 正整數，提交所比對的本機臉版本 |
| `bindingRevision` | 平板 | 正整數，提交前伺服器回報的綁定版本 |
| `action` | 平板 | 只接受 `'order'` |
| `createdAt` | 平板 | `== request.time` |
| `state` | 平板建立、櫃台更新 | `pending`；`uncertain` 可再變 `accepted`；`accepted`／`rejected` 終態 |
| `claim` | 櫃台 | 初始 `null`；寫入一次後不可改，見 §3.5 |
| `result` | 櫃台 | 初始 `null`；其餘 `{ code, commandId, transactionId, leaseEpoch, handledAt }` |

`claim` 為 `{ commandId, transactionId, studentFingerprint, bindingRevision, datasetId, leaseEpoch, claimedAt }`。`studentFingerprint` 為小寫 64 hex：SHA-256(UTF-8(`eventId + ':' + studentId`))；只用來比對當時已確認的帳戶，即使後來改綁也不會拿新帳戶判歷史 receipt。事件與結果不寫 `studentId`，不用指紋查名冊。`claimedAt`、`result.handledAt` 等於 `request.time`。

`accepted` 要求 `ORDERED`、有不可變 claim；Rules 確認 result 的 ID 等於 claim、一次 `get(commands/{commandId})` 查 receipt 的 `commandId`、`kind == 'CreateOrder'`、`targets.transactionId`、`before.head.datasetId`／`after.head.datasetId` 都與 claim 符合。**Rules 不能推導 UUIDv5 或驗證 SHA-256／原始帳戶對映**；這部分由可信 consumer 驗證（§3.5）。不能因 Rules 通過就宣稱已證明全部相關性。`rejected` 只可從無 claim 的 `pending` 寫入；`uncertain` 只可從有 claim 的 `pending` 寫入。這兩種結果的命令／交易 ID 為 `null`。

### 3.4 Rules 能力表

| 路徑 | 平板（`faceDevice()`） | 櫃台 | 其他人 |
|---|---|---|---|
| `faceDevices/{uid}` | `get` 自己那份 | `currentHolder()` 可 `get`，不可 `list` | 無；所有 client 寫入拒絕 |
| `faceStation/current` | `get` | `currentHolder()` 可 `get`；`commandHolder(leaseEpoch)` 可寫心跳 | 無；`list`、`delete` 拒絕 |
| `faceBindings/{id}` | `get`／`list` 限自己；建立 `pending`；改標籤、編號或升臉版本時重設為 `pending`；刪除改寫 `removed` | `currentHolder()` 可 `get`／`list`；`commandHolder(decisionLeaseEpoch)` 可依原 `bindingRevision` 確認／改綁／撤銷／移除 | 無；任何 client 不可實體刪除 |
| `faceOrderEvents/{id}` | `create`；`get` 自己或不存在文件；不可改、刪、列 | `currentHolder()` 可 `get`／`list`；claim／結果寫入各用 `commandHolder` 核對該寫入的 epoch | 無 |

- 每個允許 `list` 的 statement 單獨寫，明列 `listWithinLimit()`（≤ 500）；裝置查綁定另需 `deviceUid` filter，`faceStation` 和 `faceDevices` 不允許列舉。
- 綁定 ID／裝置 UID 不可變；更新一律驗 `new.bindingRevision == old.bindingRevision + 1`。櫃台不得改平板欄位或 `faceRevision`；平板不得設 `bound` 或 `studentId`。`bound` 須指向存在的學生。移除是保留 ID／版本的 tombstone（`studentId`、`label`、`codeHint` 清除，後兩者用空字串）；不可復用 ID 或把它重新變成 `pending`，避免版本 ABA。UI 不列移除項；誤移除須重新註冊取得新 ID。
- 建事件時 Rules 核對綁定屬於該裝置、`bound`、且臉版本與綁定版本吻合。Claim 只能由無 claim 的 `pending` 加一次，只改 `claim` 欄；Rules 核對當時事件 TTL、活躍裝置、綁定所屬／狀態／臉版本／綁定版本、當 epoch 的新鮮心跳，以及當前資料集。結果不改請求或 claim；結果 epoch 核對的是現在的寫入者，不是原命令 epoch。
- 平板對 `students`、`studentCodes`、`days`、`transactions`、`commands`、`system/*`、`operators`、`accessEvents`、`vendors` 等既有集合的讀寫全部拒絕（測試逐一證明）。
- Rules 存取（不靠快取）：平板事件建立 2 次（裝置＋綁定）；心跳 2 次；櫃台改綁最多 3 次；claim 6 次（操作員、租約、裝置、綁定、心跳、dataHead）；結果最多 3 次（操作員、租約、receipt）。各為獨立單文件寫入，不進 `CreateOrder` transaction，不占既有 19/20 預算。只新增四個 `match` 和其 helper；使用既有 `commandHolder(epoch)`，不改舊區塊。Claim transaction 的事件讀取／可能的 VerifyMutation 另計持有人檢查，P1 用真 Emulator 量測並記錄單筆及整批預算。

### 3.5 事件生命週期與 consumer 規則

| 常數（新增） | 值 | 用途 |
|---|---|---|
| `FACE_EVENT_TTL_MS` | 15,000 | 超時不得取得新 claim 或開始 `createOrder` |
| `FACE_EVENT_SETTLE_MS` | 25,000 | 已 claim 且尚無相符 receipt，可轉為非終態 `uncertain`；不是沒扣款的證據 |
| `FACE_HEARTBEAT_INTERVAL_MS` | 20,000 | consumer 持有 Web Lock 時的心跳間隔 |
| `FACE_STATION_FRESH_MS` | 45,000 | 心跳偵測窗（容許漏一次）；不是分頁仍活著的保證 |
| `FACE_RESULT_WAIT_MS` | 25,000 | 平板等結果的上限 |

**平板送出**

1. 確認掃描快照仍是同一筆本機註冊與臉版本，且同步無待辦；從伺服器讀自己的綁定，要求 `bound`、同 device、同臉版本及相同標籤／編號。用 `documents:batchGet` 的 `readTime` 檢查 `readTime − heartbeatAt ≤ 45s`；不用平板時鐘，也不把心跳當作入帳證明。臉變更、綁定不符或任一讀取失敗都不建立事件。
2. 產生 `eventId`，以 REST `documents:commit` 帶 `currentDocument.exists = false` 建立文件，寫入臉版本與所見綁定版本。建立回應不明時，只在同一次互動且仍在原等待預算內、前置檢查仍成立時最多重試一次；使用**同一個 `eventId`**，`ALREADY_EXISTS` 接著讀原事件。無 SDK 離線佇列。
3. 每秒讀自己的事件，遇終態、`uncertain` 或等待達上限即停止；建立結果不明與等待逾時統一顯示「尚未收到櫃台回覆，請到櫃台確認是否已訂餐」。本次互動後不再送、不再查，不補送。事件不帶營業日或本機時間。

**櫃台 consumer**（只在伺服器確認持有租約且持有 `easyorder-face-consumer` Web Lock 時派送）

1. 一筆一筆處理。固定推導兩個 UUIDv5，先向伺服器讀 `readCommand(commandId)`，對帳須走下列 receipt 核對；讀失敗不派送、不寫否定結果。已 claim 的事件一律只對帳，不能被任何分頁、epoch 或重啟再送。
2. 無 claim 時，使用伺服器心跳讀回值＋自該次心跳請求**開始前**記下的 `performance.now()` 經過時間，當保守的伺服器時間上界（不得扣掉網路延遲或用較晚讀回時間當錨）（超過 45 秒未校正則 fail closed；不授予權限）。估計超過 TTL 或不是伺服器台北今日則不派送，待伺服器 Rules 確認 `request.time > createdAt + 15s` 後才可寫 `EXPIRED`；之後任何前置拒絕也只可用 **`claim == null` 的 Rules 比對**寫成 `rejected`。若另一個 consumer 已搶到 claim，拒絕寫入失敗、重讀後只對帳。
3. 依序伺服器讀綁定、裝置、營業日、學生，檢查 §3.6 條件（臉／裝置／事件所見的綁定版本不符用 `BINDING_NOT_BOUND`；裝置停用用 `DEVICE_INACTIVE`；營業日無菜單、期初日晚於今日等用 `DAY_NOT_READY`）。**先讀學生版本再查當天交易**：用既有 index `(studentId, businessDate, createdAt, __name__)`、`limit(51)`，先確認不超過 50，若有 active bento 訂單即 `ALREADY_ORDERED`。其後若有櫃台加單，學生版本變動使既有 command 拒絕舊版本；不以查詢結果取代帳務圍欄。
4. 啟動 guard 要求 online、作用域（db／UID／epoch／dataset）已確認、既有 recovery 沒有阻擋。準備不可變 claim（§3.3），以 `runTransaction` 讀事件確認為 `pending` 且無 claim，然後只寫該文件；以 §3.4 Rules 再驗之。**只有在本次交易取得伺服器成功回應的那次執行**可繼續；交易 callback 不得派送命令；無回應、失敗、已見 claim、事後讀回相同 claim 均不授權派送。若 P3 實測既有 SDK／環境會在本程式停送後自行重送帳務命令，暫停並回報邊界衝突，不新增重送或放寬 TTL。
5. **緊接 `createOrder` 前**，以 server-only 並行重讀裝置、綁定和 `getPendingRecoveryContext`，要求 active、同裝置、同 studentId、同 `bindingRevision`、同 `faceRevision` 且仍 `bound`，並再檢查 scope／原 epoch／停止旗標／Web Lock／TTL，最後檢查與呼叫之間不得有另一個 await。只呼叫一次既有 `createOrder`：`mealKind: 'bento'`、`mealPrice: day.menu.price`、`paidAmount: 0`、`menuRevision: day.menu.revision`、`otherItemName: null`、`note: '刷臉訂餐'`、兩個 expected revisions 用步驟 3 版本；使用 claim 的 IDs 與當時租約 epoch。**已發起的提交與稍後撤銷／改綁／停用競賽仍可能入帳**；不承諾原子撤銷。已啟動的提交也可能跨過平板等待期限；未在有效 consumer 與 TTL 內啟動的事件不能事後補送。
6. 成功也走伺服器 receipt 核對。`REVISION_CONFLICT`、`DAY_CLOSED`、`UNKNOWN_RESULT`、其他提交錯誤或最後重讀不符：**不再派送，不寫終態否定**；只對帳。達 settle 時閾且無相符 receipt → `uncertain`／`OUTCOME_UNKNOWN`；保留 claim。任何已 claim 的事件，即使 `uncertain`，日後查到相符 receipt 可升為 `accepted`。異常／不相關 receipt 不得被當成成功，顯示待核對原因，保留事件。

**Receipt 與復原**

- 驗 `receipt.kind == 'CreateOrder'`、`receipt.commandId == UUIDv5(NS_FACE_COMMAND, eventId)`、`receipt.targets.transactionId == UUIDv5(NS_FACE_TRANSACTION, eventId)`、`targets.studentId` 為合法 UUID 且其 fingerprint 等於 claim 中「派送前已綁帳戶」的 fingerprint。須與 claim 的 dataset／當前已確認 scope 一致；已改綁／已停用不抹去已入帳的歷史事實。無 claim 或 scope 不符不可補成功。對帳走相同驗證，不回送原 payload，也不要求原 receipt epoch 等於現行 epoch。
- **每事件嘗試記憶**：伺服器持久化 claim 是唯一的 one-shot 權利；行程內以 eventId 合併同時處理的 Promise，在 `finally` 移出。重啟／接手只讀 claim，不重建提交權；已 claim 且當時未送出的事件也保守顯示不確定。每個 eventId 固定 commandId，既有 Rules 另拒絕相同 ID 重複命令。
- **Journal**：沿用實際 `CloudPendingRecoveryBoundary` 掃描／監聽，不把 query-only 的 `confirmPending` 當清除 API、不直接刪 storage、不默認放行。P3 的核心不另建 journal，也不在 scope 不明時新送；P4 讓既有 Boundary 負責 journal：同一 db／UID／dataset、現行 epoch、同 generation、完整快照、無本機 in-flight 的記錄經 `confirmPendingPage` 確認 matched，走既有 `journal.removeIf(record, guard)`；異常與清除失敗留原 gate。receipt 跨 UID 時只補事件，不碰原 UID 的 journal。若伺服器查無 receipt，仍顯示 `not-found` 且保留原 journal；由操作員核對後透過既有 `handleDismiss`（`dismiss`／`removeIf`，帶相同 scope、generation、線上及非 in-flight 守門）人工清除，或依既有規則 `manualContinue` 繼續，不把這兩個動作視為沒入帳的證明。錯資料集、讀取錯誤、另一筆非本事件命令、換範圍的遲到回應絕不由 consumer 自行清除。Boundary 若在重啟時鎖住外殼，matched 先由 Boundary 清掉；not-found 先走原人工流程，外殼掛載後繼續事件對帳。清 journal 不刪 claim 或停止後續補 receipt，也不更動既有 `commitCommand`。
- 不靠心跳證明分頁存活：最後成功心跳起最多 45 秒可能仍允許平板送件；若真無活著且有效租約的 consumer，就不會開始扣款，平板最晚在本次等待截止提示確認。接手只在尚未 claim 且仍在 TTL 內可開始派送；同 UID 舊 epoch 的心跳、claim、結果與帳務寫入均被拒。落地已完成的命令仍由新 epoch 對帳。
- **輪巡／公平性**：新 `pending` 用 `createdAt` 下界的即時查詢搭配 `where(state == pending)`、`limit(20)`；處理完每頁後向後推 cursor，翻頁仍每頁重查 TTL。另以每 60 秒最多一頁（5 筆）、兩種狀態交替輪巡過往 `pending` 和 `uncertain`（依 `createdAt` 與文件 ID 穩定排序、保留 cursor 至頁尾再重頭；最多一個 sweep 同時執行），前者安全收尾未 claim 或做 claim 對帳，後者只對帳；不能反覆取同一批前 20 而餓死後續。超出額度時停止輪巡並提示；不承諾舊事件即時對帳。P1/P3 驗證新查詢索引，`firestore.indexes.json` 僅加必要索引（不改帳務索引）。

### 3.6 結果碼與平板訊息

| `result.code` | `state` | 平板顯示 |
|---|---|---|
| `ORDERED` | `accepted` | 「{顯示名稱} 訂餐成功」 |
| `ALREADY_ORDERED` | `rejected` | 「今天已訂，加訂請到櫃台」 |
| `BINDING_NOT_BOUND` | `rejected` | 「這張臉還沒綁定帳戶，請到櫃台」 |
| `ACCOUNT_INACTIVE` | `rejected` | 「帳戶已停用，請到櫃台」 |
| `DAY_NOT_READY` | `rejected` | 「今天還不能訂餐，請到櫃台」 |
| `DAY_CLOSED` | `rejected` | 「今天已關帳，請到櫃台」 |
| `EXPIRED` | `rejected` | 「逾時未處理，請到櫃台點餐」（只限無 claim） |
| `DEVICE_INACTIVE` | `rejected` | 「平板尚未連上 EasyOrder，請到櫃台點餐」 |
| `OUTCOME_UNKNOWN` | `uncertain` | 「尚未收到櫃台回覆，請到櫃台確認是否已訂餐」 |
| `REJECTED_OTHER` | `rejected` | 「無法訂餐，請到櫃台」 |

未知碼、非法 state/result 配對或解碼失敗一律顯示結果不明，不顯示成功或確定未扣款。

平板本機狀況（沒有事件結果）：

| 狀況 | 平板顯示 |
|---|---|
| 未設定連線、未登入、裝置未核准 | 「平板尚未連上 EasyOrder，請到櫃台點餐」 |
| 櫃台心跳過期或讀不到 | 「櫃台未連線，請到櫃台點餐」 |
| 送出中 | 「正在送出，請稍候」 |
| 確定沒送出（連線建立前就失敗） | 「無法連線，沒有送出，請到櫃台點餐」 |
| 等結果逾時 | 「尚未收到櫃台回覆，請到櫃台確認是否已訂餐」 |

結果只含狀態碼、命令／交易編號、租約 epoch、時間；不含價格、餘額、交易明細、帳戶名稱。

### 3.7 身分綁定流程

1. 平板註冊（拍照＋輸入顯示名稱與本機編號）成功後建立 `faceBindings/{enrollmentId}`（`pending`）。離線時先留在本機，之後由同步補建（建立缺的、更新標籤不同的；**同步不自動刪除雲端多出來的綁定**）。
2. 櫃台在「今日設定 › 刷臉平板」看到待綁定清單（平板輸入的名稱與編號提示），選一個帳戶後確認 → `bound`。可改綁（換 `studentId`）、停用（`revoked`）、移除（保留最小 tombstone，用於平板上已不存在的註冊）。
3. 多張臉可綁同一帳戶（共用帳戶）。依 §3.5 consumer 第 3 步，同帳戶當天第二個人刷臉會得到「今天已訂，加訂請到櫃台」。
4. 平板改名或改編號，或者重新註冊／更換照片／以新裁切取代 embedding，都重設為 `pending`。可辨識資料有變更時同一筆本機交易遞增 `faceRevision`；重新產生辨識用 embedding 也要先持久化新版本再發布。同步失敗不得讓新版臉訂餐；只接受伺服器回報目前臉版本已 `bound`，不使用舊成功快取。
5. 平板刪除註冊 → 盡力將雲端綁定改為 `removed`；離線留下的孤兒由櫃台移除。不存在的本機註冊不能建立新事件；之前已提交的事件仍依 §3.5 的 TTL 與撤銷競賽界線。
6. 既有平板註冊在升級後各自得到新的 `enrollmentId`，全部從 `pending` 開始，由櫃台逐一確認；不依 `orderCode` 自動對應。

### 3.8 隱私邊界

| 方向 | 內容 |
|---|---|
| 平板 → 雲端 | `enrollmentId`、顯示名稱（人員輸入的文字）、本機編號提示、訂餐事件（`enrollmentId`、`faceRevision`、`bindingRevision`＋伺服器時間） |
| 雲端 → 平板 | 自己的裝置文件、櫃台心跳時間、自己的綁定（含狀態與已綁的 `studentId` UUID）、自己的事件結果 |
| **永不跨通道** | 照片、embedding、相似度分數、影格、診斷 CSV；餘額、價格、交易、命令、學生名冊、其他裝置的資料 |

`studentId` 是不透明 UUID，平板讀得到自己綁定上的值（Rules 無法只遮一個欄位）；它不能拿來讀任何學生資料。

### 3.9 帳務語意

刷臉訂單就是一筆櫃台持有人帳號建立的 `CreateOrder`：`type: 'order'`、`mealKind: 'bento'`、餐費＝當天菜單價、`paidAmount: 0`、`cashEffect` 無現金、`sourceDevice: 'pc'`、`operatorUid`＝當時持有租約的操作員、`note: '刷臉訂餐'`。學生餘額減餐費（允許負數，沿用既有規則）。取消、更正、撤回都走櫃台既有流程。可追溯：事件 `result.commandId` → `commands/{commandId}`；反向由備註與 `UUIDv5` 對映。

### 3.10 容量估計（寫進 spec，不改 P16 gate）

以櫃台開 8 小時、每天 100 筆訂餐估：心跳 1,440 寫＋1,440 次讀回；平板背景輪詢仍每 60 秒（480 次）＋每筆送出前的 station、binding 讀各一次。事件／claim／結果約 300 寫；正常 consumer 每筆約 10–14 文件讀＋交易查詢實際命中（≤51），不含既有帳務提交。另有 Rules 存取、listener、poll 與歷史 sweep（常態重大項之一：合計每分鐘最多 5 筆、不掃已終態；8 小時最多掃到 2,400 筆，receipt 和 scope 讀取另計）。新寫入正常約 1,740／日；24 小時心跳 4,320 寫／日。P3 量正常與堆積日的文件讀／寫和 Rules 相依讀，將基礎量、既有用量、上限場景分列；P4 以增量退避控制 sweep（量測任何日預估合計接近 Spark 50,000 讀／20,000 寫就縮減背景 sweep 而不放寬 TTL、租約或前景對帳）。不改 P16 gate，不承諾背景掃描的固定收斂時間。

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

- `firestore.rules`：新增 `faceDevice()`、`validFaceId()`、§3.4 其他 bridge helper 與四個 `match` 區塊，放在 `match /daily_settlements/{document=**}` 之前。既有區塊不動。
- `firestore.indexes.json`：若以 `state + createdAt` 的 range／order 查詢需要複合索引，在 P1 加 `faceOrderEvents` 的索引，P3 以查詢同形狀核對；Emulator 不保證驗證索引存在，須另做靜態核對。
- `frontend/src/firebase/firestorePaths.ts`：四個路徑函式。
- `frontend/src/firebase/__tests__/faceBridgeRules.spec.ts`（新增）：`@firebase/rules-unit-testing` 對真 Rules。
- `frontend/src/firebase/__tests__/fixtures/faceBridge/contract-v1.json`（新增）：`contractVersion`、兩個 namespace、§3.2 測試向量、§3.5 常數、§3.6 結果碼清單、四種文件的合法樣本（合成資料）。
- `frontend/src/firebase/__tests__/rulesMatrix.ts`：`COLLECTION_MATRIX` 加四列，`CollectionMatrixEntry.readers` 加 `holder-or-face-device`；`rulesMatrixCoverage.test.ts:40–62` 同步擴 reader-class 白名單、保留分開 `get`／`list` 與 `listWithinLimit()` 檢查；`cloudRulesMatrix.spec.ts` 的 `resolve`／`seedCollectionState` 加合成裝置和 bridge 文件，`identities`／`mayRead`／`probe` 分開按 get 與 list 判斷：staff 可查，該裝置只能 get 自己的事件、查自己綁定時用 `where(deviceUid == uid)`，無 filter 或別台查詢拒絕；新增裝置身分不授權任何舊列。
- `frontend/package.json`：新增 script `test:face-bridge-rules`。
- `.github/workflows/ci.yml`：`build-and-test` 加一步跑上面的 spec，設 `EASYORDER_REQUIRE_FACE_BRIDGE: 'true'`，沒有 Emulator 時 spec 必須拋錯而不是 skip（比照 `activeAccountLease.spec.ts` 開頭的寫法）。
- `docs/DEVELOPMENT-HANDOFF.md`：接手點。

Rules 測試必須涵蓋（每項 allow 與 deny 都要）：

1. 平板：建立合法事件；缺欄、多欄、`deviceUid` 不是自己、`state != 'pending'`、`result != null`、`createdAt` 不是伺服器時間、`action != 'order'`、大寫或非 v4 的 ID、覆寫已存在事件、更新、刪除、`list` 全拒。
2. 平板：讀自己的事件、讀不存在的事件允許；讀別台裝置的事件拒絕。
3. 平板：綁定的建立／改標籤、升臉版本（必須重設 `pending`、清帳戶與決策時間）／移除（tombstone）；企圖自己設 `bound`、設 `studentId`、改 `deviceUid`、讀或列別台的綁定全拒；`list` 沒帶 `limit` 或超過 500 拒絕。
4. 平板：讀 `faceStation/current` 允許，寫入拒絕。
5. 平板讀寫 `students`、`studentCodes`、`days`、`transactions`、`commands`、`system/dataHead`、`system/accessLease`、`operators`、`accessEvents`、`vendors`、`faceDevices`（別人的）全拒。
6. `active: false` 的裝置、沒有 `faceDevices` 文件的 password 帳號、Google 帳號冒充裝置、匿名帳號全拒。
7. 櫃台持有人：`get` 裝置（不允許 list）、寫新鮮心跳；讀綁定 `get` 不需 query limit、`list(limit: 500)` 允許、無 limit／501 拒絕；按所見版本確認、改綁、撤銷、移除允許。舊版本、篡改平板欄位、綁不存在學生、tombstone 復用、不重設即換臉、臉版本倒退、舊臉版本建立事件拒絕。
8. claim 只有一次、只限 TTL 內、有活躍裝置且版本與心跳吻合；未 claim 可寫 `rejected`、已 claim 不可，`uncertain` 可持相符 receipt 升 `accepted`。驗正常、無 receipt、非 `CreateOrder`、不同交易的合法 `CreateOrder`、跨資料集、改請求／claim、結果終態再改、刪除；拒絕同 UID 舊 epoch 的心跳、claim、結果與綁定決策。
9. 非持有人的核准操作員、過期租約、未核准 Google 帳號對四個集合的寫入全拒。
10. fixture 的四種合法樣本都被接受。

TDD：RED commit 放測試、fixture、矩陣、script、CI 步驟（允許案例因 catch-all 拒絕而失敗，`rulesMatrixCoverage.test.ts` 因矩陣多出不存在的 `match` 而失敗）；GREEN commit 放 `firestore.rules`、必要的 `firestore.indexes.json` 與 `firestorePaths.ts`。實測 ledger 預算不回退，並量測 claim 交易。

驗收：上列測試全過且 0 skipped；既有 Rules／command 證明不退步；`wc -c firestore.rules` 低於 256,000。

### P2 — easyorder：綁定 repository 與管理畫面（High-Risk）

檔案：

- `frontend/src/domain/faceBridge.ts`（新增）：型別、嚴格 decoder（未知欄位或值 fail closed）、常數、結果碼。
- `frontend/src/firebase/faceBridgeRepository.ts`（新增）：`listBindings`（業務上限 100、`limit(101)` 探測；超出明示清單不可用，不能當完整清單）、`bindEnrollment`、`revokeBinding`、`removeBinding` 固定以使用者畫面所見的 `bindingRevision` 與現行 `leaseEpoch` 送出，不以重試自動換版本；含墓碑計入查詢上限，UI 不顯示墓碑。讀取一律 server（`getDocFromServer`／`getDocsFromServer`），結果經 decoder。
- `frontend/src/firebase/__tests__/clientWriteSurface.test.ts`：`WRITE_ALLOWLIST` 加 `firebase/faceBridgeRepository.ts`，並更新測試名稱與註解中的「兩個」。
- `frontend/src/components/cloud/CloudFaceBridgePage.tsx`、`.css`、`.test.tsx`（新增）：待綁定／已綁定／已停用清單；選帳戶（沿用 `listCloudStudents` 的名單，顯示編號與名稱）；確認對話框顯示「平板名稱 → 帳戶編號 名稱」；送出中鎖按鈕；失敗顯示原因並重讀。
- `frontend/src/App.tsx`：`CloudSection` 加一個值（例如 `'face'`）、`CLOUD_SECTION_LABELS`、今日設定子導覽加「刷臉平板」。
- `frontend/src/firebase/__tests__/faceBridgeRepository.spec.ts`（新增，Emulator）與 CI 步驟（併入 P1 的 face 步驟或同旗標）。
- `docs/DEVELOPMENT-HANDOFF.md`：接手點。

驗收：

- 平板建立的 `pending` 綁定出現在清單；確認後文件為 `bound` 且 `studentId` 正確；改綁、停用、移除各自成立。停在確認對話框時由裝置改標籤／臉版本，或另一 staff 改綁／撤銷／移除，再送出必敗；重讀顯示新內容，必須使用者重新確認。
- 非持有人或租約失效時操作被拒並顯示原因，不留半套狀態。
- 綁到停用帳戶允許（入帳時才拒絕）但畫面標示帳戶已停用。
- 畫面不直接呼叫 Firestore 寫入 API（寫入守門測試通過）。

TDD：RED＝repository Emulator spec 與頁面測試（驅動 `faceBridgeRepository` 的公開函式與頁面互動）；GREEN＝實作。改畫面前先讀 `docs/FRONTEND-UI-STYLE.md`。

### P3 — easyorder：consumer 核心（High-Risk）

檔案：

- `frontend/src/domain/faceBridge.ts`：`uuidV5`（`crypto.subtle.digest('SHA-1')`）、`faceCommandIds(eventId)`、帳戶 fingerprint／receipt 驗證、純函式 `decideFaceOrder(...)`（輸入：事件、綁定、營業日、學生、當日交易、伺服器時間估計；輸出：入帳輸入或拒絕碼或等待）。
- `frontend/src/firebase/faceBridgeRepository.ts`：`subscribePendingEvents`／有界歷史掃描（§3.5，略過 cache 與 pending-write 快照）、claim 交易、伺服器讀 device／binding、`writeEventResult`、`writeHeartbeat`（皆帶 `leaseEpoch`）、`readStudentDayOrders`。
- `frontend/src/firebase/faceOrderConsumer.ts`（新增）：`createFaceOrderConsumer(db, options)`，`processEvent(event)` 實作 §3.5；入帳只經 `createCloudOrderRepository(db, options).createOrder`；對帳用 `readCommand`，搭配 `getPendingRecoveryContext` 確認作用域前後一致與 `accepted` Rules 資料集防線；注入時鐘及測試同步點。
- `frontend/src/firebase/__tests__/faceOrderConsumer.spec.ts`（新增，Emulator、真 Rules）與 `frontend/src/domain/__tests__/faceBridge.test.ts`（新增）。
- CI 的 face 步驟加入新 spec。
- `docs/DEVELOPMENT-HANDOFF.md`：接手點。

Emulator spec 必須以真 Rules 驅動 `processEvent`，涵蓋：

1. 正常：建立一筆交易，學生餘額減菜單價，營業日 `bentoCount`、`mealTotal` 各加一份，`retainedReceipts` 不變，交易 `note == '刷臉訂餐'`、`paidAmount == 0`；事件 `accepted`；`commandId`／`transactionId` 等於 fixture 的對映。
2. 同一事件、同一 UID／epoch 的兩個 consumer 競搶 claim，其中一個延遲提交：最多呼叫一次 `createOrder`、最多一筆交易。持久 claim 後斷線或 process 重啟（尚未呼叫／已呼叫兩種）不得重新派送。
3. receipt 已存在但沒有結果 → 重跑只補 `accepted`，即使綁定已改／裝置已停用。不相符的合法 CreateOrder（錯 command ID、交易 ID 或帳戶各別）不得 `accepted`；後兩項也用相符 command ID 的合成 receipt 做 decoder／consumer 負例，確保不是單靠 receipt 查詢路徑碰巧隔離。
4. 另一 UID 或同 UID 新 epoch 接手 → 舊 epoch 的帳務／心跳／結果／claim 寫入被拒；已入帳則新 consumer 可對帳而不重送，測同 UID 舊 epoch 不能靠有效 UID 通過。
5. 真 Rules 下走完整前置拒絕：缺綁定／pending／revoked／removed、裝置不符／停用、舊臉版本、帳戶不存在／停用、營業日不存在／無菜單／已關帳、期初日在將來。以暫停點在首次讀後與最後 `createOrder` 前分別撤銷、改綁、更新臉、停用；在最後重讀可見的變更下不得呼叫 `createOrder`，in-flight 才變更的案例只接受記錄過的殘留窗口。
6. `ALREADY_ORDERED`：已有 active bento（含櫃台或共用帳戶）；取消後可再訂；其他餐點／繳費不擋。
7. 櫃台與 consumer 競賽：後者讀學生後、`createOrder` 之前櫃台建單，舊版本的派送失敗而不補送，櫃台只有一筆；在前置查詢已見該單則直接 `ALREADY_ORDERED`，已 claim 後衝突回 `uncertain`。
8. 逾 15 秒不能 claim；未 claim 的 `EXPIRED` 與 claim 互斥（競賽兩個順序皆測）。已 claim 的提交暫停、另一個同 UID／epoch runner 在等待窗後查無 receipt → 只能 `uncertain`，釋放提交後入帳，下一輪補 `accepted`，不得出現 `EXPIRED` 與扣款並存。
9. 以 `cloudCommandRepository.failure.spec.ts` 的失敗注入：成功提交後遺失回應，以及失敗且伺服器長時間查無 receipt。前者補 `accepted`，後者保持不確定，重啟仍不重送；核心不清 journal，P4 測既有 Boundary 的兩條 scoped 路徑。
10. 停止、失租約、跨資料集時不再派送，遲到寫入不能被新 epoch 重標；失敗讀取不當作未入帳。
11. `helpers/firestoreMeter.ts` 量文件讀寫（含 claim／重新讀取及 sweep 頁面情境），Rules 相依成本依 §3.4 另計；實測後固定回歸上限。
12. 備份相容：對含刷臉訂單的資料跑既有匯出與 replay；`npm run test:cloud-backup` 仍綠。

TDD：RED＝domain 測試與 Emulator spec；GREEN＝實作。`commitCommand`、`cloudCommandRepository.ts`、`firestore.rules` 在本 phase 不改；若實作發現非改不可，停下回報（屬於範圍擴大）。

### P4 — easyorder：掛載、狀態畫面與 E2E

檔案：

- `frontend/src/firebase/faceOrderConsumer.ts`：`start()`／`stop()`：Web Lock `easyorder-face-consumer`（比照 `startLeaseHeartbeat`；瀏覽器沒有 Web Locks 就不啟動）、心跳計時、事件佇列一次處理一筆、按 §3.5 限額輪巡 `pending`／`uncertain`、停止時取消監聽與計時。
- `frontend/src/App.tsx`：在 `CloudSections` 掛載（生命週期跟 `uid:epoch` 的 key 走，所以失去租約或換帳號即停止）；傳遞 `hasUnresolvedPendingCommands`、scope 與 stop guard；外殼掛載時可只對帳，不新派送。`CloudPendingRecoveryBoundary.tsx`／`frontend/src/components/cloud/__tests__/CloudPendingRecoveryBoundary.scope.test.tsx` 走既有 `recover`、`handleDismiss`／`manualContinue` 及 journal 變動通知，不在 bridge 實作清除。補 production 掛載測試：同 scope 有匹配 receipt 時清除精確 journal 列；同 scope no-receipt 維持 `not-found`，驗人工核對後清除但事件仍可補 `accepted`；換 UID／epoch／dataset、in-flight 或不同命令不得誤清，含跨重啟與延遲落地。
- `frontend/src/components/cloud/CloudFaceBridgePage.tsx`：加狀態列（本分頁處理中／由其他分頁處理／未啟動與原因、最後心跳時間）與「今天的刷臉事件」清單（最近 20 筆：時間、平板名稱標籤、結果；按「重新載入」才讀，不常駐監聽）。
- `frontend/e2e/cloud-face-bridge.spec.ts`（新增）：沿用 `e2e/global-setup.ts` 的 demo seed／Auth，櫃台登入、有效心跳後建立事件，F1 出現該訂餐、事件 `accepted`，另測關頁只留下有限時效的心跳。`frontend/playwright.config.ts` 的 `testMatch` 顯式加入 `**/cloud-face-bridge.spec.ts`；使用 `.github/workflows/ci.yml` 既有 `playwright.config.ts` shard／原本完整 suite 命令，不新增分片。`scripts/__tests__/e2e-ci.test.mjs` 新增 config 探測與 workflow shard guard；另在 CI 的該 shard 專屬 step 使用 §5.2 的 `--list` 命令，零案例或不含該檔即失敗，不動彙總判定。
- consumer 的元件／hook 單元測試（假時鐘）：只有搶到鎖的一個實例處理；卸載後不發起新寫，舊 epoch 遲到寫入被拒；心跳 20 秒／新鮮度 45 秒；超過一頁的待處理／不確定事件不餓死。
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
  - `FirestoreRest`：`commit`（`currentDocument.exists=false`＋伺服器時間 transform）、`batchGet`（取 `readTime`）、`runQuery`，使用 `currentDocument.updateTime`／已見 `bindingRevision + 1` 做 CAS；把 HTTP 狀態分成「確定沒送出／確定被拒／結果不明」。
  - `FaceBridgeClient`：`readStation()`、`createEvent()`、`readEvent()`、`readBinding()`、`upsertBinding()`、`listOwnBindings()`、`removeBinding()`（CAS 寫 tombstone，不送 DELETE）。
  - `FaceOrderSubmitter`：§3.5「平板送出」的六步狀態機，注入時鐘與 sleeper，回傳 §3.6 的結果或本機狀況。
  - `BindingSync`：純函式，輸入本機註冊清單（含臉版本、持久同步待辦）與雲端綁定清單，輸出要建立、依 revision CAS 更新的動作（不產生刪除）。臉版本跳版可同步，雲端新版／tombstone 不得被舊版復活；更新失敗、離線或綁定未確認時保持阻擋，不沿用成功快取。
- `easyorderlink/src/test/resources/contract/contract-v1.json`：從 easyorder P1 合併 commit 原樣複製；`SOURCE.txt` 記該 commit SHA。
- 測試：以 JDK 內建 `com.sun.net.httpserver.HttpServer` 當假伺服器驅動真 HTTP 路徑。

測試涵蓋：

1. 編碼出的事件與綁定文件和 fixture 樣本逐欄相同；結果碼清單與常數和 fixture 相同。
2. 送出成功 → `accepted`；各 `rejected` 碼對到正確訊息類別；`uncertain`／未知碼／不符狀態的結果視為不確定。
3. 櫃台心跳過期、讀不到、未登入 → 不建立事件。
4. 建立逾時 → 同 `eventId` 重試；`ALREADY_EXISTS` 視為成功後續等結果。
5. 等滿 25 秒 → 回報「結果不明」，之後不再發任何請求。
6. 連線建立失敗 → 「確定沒送出」。
7. token 過期自動更新一次；更新失敗回報未登入。
8. `BindingSync`：缺的建立、標籤或臉版本不同的更新、CAS 失敗不解鎖、雲端多的不刪、tombstone 不復活。
9. **Emulator 契約測試**（環境變數 `EASYORDER_EMULATOR=1` 時才跑，否則明確標示 skipped）：對 easyorder 真 Rules 的 Auth＋Firestore Emulator，實際登入、建立 pending 綁定、由 Emulator 測試 seed 確認綁定後建立事件、讀回；並確認讀 `students`、別台事件被拒。seed `faceDevices` 用 Emulator 的管理者標頭（`Authorization: Bearer owner`；**待確認**，方法是查 Firebase Emulator Suite 文件或先以 `curl` 對本機 Emulator 試一次）。

TDD：RED＝上述測試（模組骨架與空實作可在 RED commit，使測試因行為不符而失敗，不是編譯失敗）；GREEN＝實作。本 phase 不改 `:app`、不改 Manifest，App 行為不變。

### P6 — faceorder：`enrollmentId`、裝置登入、綁定同步、Manifest

前置：P5；`feat/face-circle-avatar` 已在 `main`。

檔案（`app/src/main/java/tw/com/talented/faceorder/` 下，除非另註）：

- `data/db/FaceOrderDatabase.kt`：`IdentityEntity` 加 nullable `enrollmentId`（唯一索引）、`faceRevision`（非 null，SQL 預設 1）、持久的綁定同步待辦（SQL 預設 true）。版本 2 的 `Migration(1, 2)` 只加欄位與索引；`exportSchema = true` 並提交 v2 schema JSON（`app/schemas/`，透過現有 KSP 設 `room.schemaLocation`；v1 由固定基準的真 Room schema 匯出／對照，不從 v2 倒推）。同一 `@Transaction applyEdit` 先檢查舊列與目的編號，在 renumber 時先將舊列 `enrollmentId` 暫設 `NULL`（不刪父列、不觸發照片 cascade），再用原 ID insert 新列，移動照片和訊號後刪舊列；換照則遞增臉版本並原子換照片中繼資料。任何寫入錯誤整筆回滾，舊 ID、照片、訊號及舊編號完整保留。僅改名／編號保留臉版本，但都記持久同步待辦。
- `AppContainer.kt`：讓目前 `Room.databaseBuilder(..., "faceorder.db")` 經同一個 production builder factory 註冊 `Migration(1, 2)` 並由測試用隔離的 DB 名打開；不使用 destructive fallback。
- `data/GalleryRepository.kt`：`reload` 時替沒有 `enrollmentId` 的身分持久補值，`enroll` 產生 UUID v4。`replaceEnrollment`／`commitEdit` 把變更寫進上述交易；重建 embedding 用新的加密檔，照片中繼資料與臉版本一併 commit 後才發布，失敗保留原版或阻擋該 enrollment，不原地覆寫舊 embedding 後沿用舊版本。`Gallery.Entry` 帶 `enrollmentId`、`faceRevision`；`RegistrationRules.kt` 的 `Gallery.withEdit` 和 `publishEdit` 同步以提交後版本發布，`delete` 回傳被刪的 `enrollmentId`。
- `data/CloudCredentialStore.kt`（新增）：refresh token 以新的 Keystore 別名（例如 `faceorder-cloud-v1`）AES-GCM 加密存 `filesDir`；不重用 `BiometricCipher` 的別名。
- `data/CloudLink.kt`（新增）：組裝 `:easyorderlink`，提供登入、登出、連線狀態、`syncBindings()`（呼叫 `BindingSync` 後依 CAS 執行動作）、移除綁定。只在確認伺服器版本且本機快照仍相同時清同步待辦；不明結果不當成功，不用舊 bound 快取解鎖。同步不發事件。
- `AppContainer.kt`：建立上述物件；App 啟動與登入成功後同步一次。
- `register/EnrollViewModels.kt` 與 `ui/AppRoot.kt`／`register/RegisterScreens.kt`：核對現有註冊與換照提交路徑都落在 DAO 版本交易；成功後觸發同步／移除，換照即使同步失敗也保留新版資料，但狀態顯示「尚未同步」並阻擋訂餐。
- `register/RegisterScreens.kt`、`ui/ListRows.kt`：人員列表每列顯示綁定狀態（待櫃台綁定／已綁定／已停用／尚未同步）；本機編號欄位的說明文字改為「本機編號（給櫃台對照用）」。
- `settings/SettingsScreen.kt`、`data/SettingsRepository.kt`：以「EasyOrder 連線」區塊（帳號、密碼輸入、登入／登出、狀態、重新同步）取代 `BackendUrlField` 與「後台訂餐整合：尚未啟用」列；移除 `backendUrl` 設定。
- `app/build.gradle.kts`：`implementation(project(":easyorderlink"))`；從 `local-data/easyorder/firebase.properties`（`projectId`、`apiKey`）產生 `BuildConfig` 欄位，檔案不存在時為空字串，App 顯示未設定並停用連線（fail closed）；不另引進 SQLite JDBC。
- `app/src/main/AndroidManifest.xml`：`INTERNET` 改為正常宣告；`ACCESS_NETWORK_STATE` 與 `ai.onnxruntime.TelemetryInitializer` 維持移除；`application` 加 `android:usesCleartextTraffic="false"`；備份與 `dataExtractionRules` 不動。
- `scan/ScanViewModel.kt`、`scan/ScanScreen.kt`：P6 過渡期可辨識與顯示候選，但只顯示「刷臉訂餐尚未啟用，請到櫃台點餐」與離開，不讀舊 `todayStatus`；既有 `confirmOrder`／`cancelOrder` 到 `act` 的舊路徑在 ViewModel 層解除，UI 也不提供訂餐／取消。已登入且已 bound 也相同。
- 測試：擴充既有 `GalleryEditDaoTest.kt`，新增同套件 migration instrumented 測試、Scan 真入口測試（P6 建 test seam，P7 沿用）。

驗收：

- 既有註冊升級後照片、名稱、訊號都在，每人得到一個 `enrollmentId`；改名、改編號、重新拍照後 `enrollmentId` 不變；刪除再註冊得到新的。
- 新臉的 revision 遞增，待櫃台重綁；離線換照、重開 App、同步失敗與舊 bound 回應都不能變成「已綁定可送」。無論連線或綁定狀態，P6 都不記本機訂餐／取消、不送事件；註冊、辨識、診斷照常。
- 合併後 Manifest 與 APK 的權限恰為 `CAMERA`、`INTERNET`；沒有 `ACCESS_NETWORK_STATE`；沒有 ORT telemetry provider；`allowBackup=false` 與資料擷取規則仍在。
- repo 內沒有專案 ID、API key、帳號、密碼。

TDD：RED＝先以 pinned `15e5a3c` v1 的真 Room builder 建合成 v1 DB 或使用其匯出 schema 作 test fixture（不含照片／個資，先用 v1 Room 對照校驗），再「以現生產 builder 開啟、驗 `PRAGMA user_version = 2`、讀回舊資料、補 UUID、以 production DAO `applyEdit` 改編號」；加 rename＋換照、目標號碼衝突、唯一索引及照片／訊號保留案例。基準先因仍開 v1／缺新版行為而紅（可用 schema 探測而非引用尚未存在欄位）；GREEN 必須在真的 Room＋SQLite Android runtime 過，不可以 JDBC 或 AndroidTest 編譯當通過。P6 的 scan RED 驅動真 `ScanViewModel` 配對到 `Confirm`／舊 `AlreadyOrdered` 路徑並呼叫相應動作，舊版會產生訊號；GREEN 同入口證明「只能離開」、兩種動作都不寫。測試可用非行為改動的依賴注入 seam、合成 session candidate、真 Room／記錄型邊界，不 mock ViewModel 或 UI 的業務 callback。

P6 驗收必在**隔離 arm64 Android Emulator／專用空白測試裝置**跑 §5.3 的 instrumented 測試；環境未備則明列未執行並阻擋本 phase 驗收，不解除安裝或覆寫 Operator 的 release。另有 Operator-run 覆蓋升級驗證（`docs/RELEASE.md` 的同金鑰 `adb -s <測試平板序號> install -r <APK>`）；確認名冊保留、能登入、列表有正確綁定狀態，不把此步當作取代 RED/GREEN。

### P7 — faceorder：掃描流程送事件並等結果

檔案：

- `scan/ScanViewModel.kt`：`ScanPhase` 移除 `AlreadyOrdered`，加送出中與結果階段；`onTerminal` 不再查本機 `todayStatus`；開放 P6 關閉的 `confirmOrder`，經 `FaceOrderSubmitter` 帶匹配快照的 `enrollmentId`／`faceRevision`；呼叫時對現行 gallery 版本及本機待辦再核對，在同一個註冊／派送協調點序列化最後比對與事件建立，避免編輯後使用舊快照；無 `cancelOrder`；結果依 §3.6 顯示後進既有換人倒數；只有 `accepted` 播成功提示音。每 60 秒與每次配對成功時更新櫃台在線狀態。
- `scan/ScanScreen.kt`：移除「取消訂餐」面板；加頂端狀態橫幅（未連上 EasyOrder／櫃台未連線）；配對成功但櫃台不在線時面板只顯示訊息與「離開」；送出中鎖定按鈕並顯示「正在送出，請稍候」。
- `data/SignalRepository.kt`、`data/db/FaceOrderDatabase.kt` 的 `SignalDao`：`record` 改為記錄送出（`eventId` 由送出流程提供、狀態 `SUBMITTED`），加 `markResult`；移除 `todayStatus` 與 `OrderAction.CANCEL` 的產生路徑。App 啟動時把遺留的 `SUBMITTED` 標為 `UNKNOWN`，**不重送**。
- `docs/design/m3e-canvas-刷臉訂餐提示詞.md`、`mockup/faceorder-ui.html`：同步畫面與文案（已訂餐浮層改為結果訊息）。
- `docs/PLAN.md`：進度段落。

驗收：

- 各結果碼顯示 §3.6 的文字；沒有任何路徑在 `accepted` 之前顯示「訂餐成功」。
- 櫃台心跳逾 45 秒、未登入、未設定、待同步、舊臉版本或停用時不建立事件；尚在偵測窗內但櫃台已關閉則最多等待一輪，不能回報成功。
- 等結果逾時顯示「請到櫃台確認」，之後不再有網路請求；重開 App 不補送。
- 辨識、換人倒數、診斷疊加與停止防護的既有行為不變；`:facecore` 沒有變更。

TDD：RED＝以 P6 的測試 seam 擴充真 `ScanViewModel` 測試（或 Compose 操作真 ViewModel），送合成 terminal match 進實際 `onTerminal`，經 `ScanScreen` 對應的 `confirmOrder()`，不是直接呼叫 submitter／mapper。使用 fake 網路／音效／時鐘，保留真實狀態機、動作和訊號路徑。P6 baseline 明確因無派送而紅；P7 GREEN 要看到 exact enrollment/face revision 只送一次、快速連點不重送、任何先寫本機「已訂」或取消的回歸會紅、只有 `accepted` 才有成功文案和音效。另覆蓋舊版快照／尚未同步／心跳過期不送，結果不明走換人與提示，App 重啟後不重送原事件。`FaceOrderSubmitter` 和 mapper 單測只能補強，不可替代。`connectedDebugAndroidTest` 必須實際跑。

Operator-run：平板對 `firebase-test` 的實機流程（見 §5.4）。

### P8（可選）— easyorder：終態事件清理（High-Risk）

§8 Q8 決定暫不做；將來另確認保留天數，只清已終態事件，`pending`／`uncertain` 與防 ABA 的 binding tombstone 不在此 phase 清理。

### P9（可選）— faceorder：平板備份／還原

目的：換平板時把註冊資料搬過去，不經雲端、不開系統備份。

設計提案（需 Operator 同意後才開工，見待決 Q5）：

- 設定頁「匯出註冊資料」：人員輸入一組密碼；App 把 Room 的身分與照片中繼資料、解密後的照片與 embedding 打包，以密碼衍生金鑰（PBKDF2-HMAC-SHA256、隨機 salt、至少 600,000 次迭代）＋AES-256-GCM 重新加密，寫到 App 外部 `files/export/`（和診斷 CSV 同一類位置），由 `adb pull` 取出。
- 新平板「匯入註冊資料」：選檔＋輸入密碼 → 驗證格式與模型版本 → 以新平板的 Keystore 金鑰重新加密寫入 → `enrollmentId` 與臉版本原樣保留；僅在未重建 embedding 且與伺服器 bound 版本一致才可沿用。若版本落後／資料不同、或需重建 embedding，先取得雲端最高版本後用更高版本重新核准（讀不到就阻擋，不能讓備份舊版本碰撞新的已核准版本）。
- 不變的規則：`allowBackup=false` 與資料擷取規則不動；匯出檔不含 Keystore 金鑰、不含 refresh token；密碼不落地；匯出檔取回後只放 `local-data/`；模型版本不同時 embedding 由照片重算（既有 `reload` 行為）。
- 測試：封裝格式與加解密的 JVM round-trip、錯密碼與毀損檔拒絕、匯入到非空名冊時的衝突規則（預設拒絕，不合併）。

## 5. TDD 與驗證

### 5.1 共同規則

- 每個實作 phase 兩個 commit：RED（測試，執行後因預期的行為原因失敗）在前，GREEN（實作）在後；不合併、不 squash 掉這一對。PR 內記錄兩個 commit 與 RED 的失敗輸出。P0a、P0b 是文件，豁免。
- RED 必須驅動真正入口：easyorder 是真 Rules（Emulator）、`faceBridgeRepository`、`faceOrderConsumer.processEvent`、頁面互動；faceorder 為經真 HTTP 的 `FaceBridgeClient`／`FaceOrderSubmitter`、真 Android Room builder／DAO，以及 `ScanViewModel`／`ScanScreen` 的真動作。
- Emulator 一律 `--project demo-easyorder`。Vitest 的 skip 不算通過；需要 Emulator 的 spec 在 `EASYORDER_REQUIRE_FACE_BRIDGE=true` 而沒有 Emulator 時必須拋錯。
- 回報時區分：已執行且通過、已執行且失敗、skipped、未執行（交給 CI 或 Operator）。

### 5.2 easyorder 各 phase 的命令（工作目錄 `frontend/`）

所有實作 phase：

```bash
npm ci
npm run lint
npm run build
npx vitest run
```

**App TypeScript no-new-diagnostics**（每個 EasyOrder 實作 phase）：在同一作者的隔離 worktree，候選與釘住的 PR 基準各用各自 `npm ci`／相同 Node 版執行；基準用 `git archive "$BASE_SHA" frontend | tar -x -C "$BASE_DIR"` 解到 `mktemp -d`，`BASE_SHA` 取自該 phase 經確認的 `origin/main` 40 字 SHA（不能用浮動 ref，`BASE_DIR` 不在 primary checkout）。兩份都在各自 `frontend/` 目錄執行並保留 exit code／raw output：

```bash
npx --no-install tsc -p tsconfig.app.json --noEmit --pretty false
```

只接受成功或確有 TypeScript diagnostics 的非零結果；工具／安裝／組態問題不得當作基準。以 `git diff --name-only "$BASE_SHA" HEAD` 查變更檔，檢查候選變更檔為零 diagnostics；另外比較兩份 diagnostics 的多重集合（相對路徑、TS code、完整訊息含 continuation；排除行列位移，不刪重複筆數），候選不得多出任何項。回報兩個 SHA、診斷數、差集及變更檔數；不能拿 bare `tsc`、總數相同或 Vite build 代替。

P1 另加：

```bash
npm run test:face-bridge-rules      # 新增（proposed）：EASYORDER_REQUIRE_FACE_BRIDGE=true npx firebase emulators:exec --project demo-easyorder --config ../firebase.json --only firestore "npx vitest run src/firebase/__tests__/faceBridgeRules.spec.ts --maxWorkers=1"
npm run test:cloud-rules-matrix
npx vitest run src/firebase/__tests__/rulesMatrixCoverage.test.ts
npx firebase emulators:exec --project demo-easyorder --only firestore "npx vitest run src/firebase/__tests__/firestoreRules.spec.ts"
EASYORDER_REQUIRE_ACTIVE_ACCOUNT_LEASE_PROOF=true npx firebase emulators:exec --project demo-easyorder --only firestore "npx vitest run src/firebase/__tests__/activeAccountLease.spec.ts"
EASYORDER_REQUIRE_CLOUD_ORDERS=true npx firebase emulators:exec --project demo-easyorder --only firestore "EASYORDER_REQUIRE_CLOUD_ORDERS=true npx vitest run src/firebase/__tests__/cloudOrderRepository.spec.ts --no-file-parallelism"
node --test ../scripts/__tests__/release.test.mjs ../scripts/__tests__/ci-change-scope.test.mjs ../scripts/__tests__/e2e-ci.test.mjs
wc -c ../firestore.rules
```

P05 command Rules 證明沿用 `.github/workflows/ci.yml`「P05 cloud command Rules proof」步驟的原命令（該行很長，以 workflow 為準），本機未跑就標「交給 CI」。

P2、P3 另加：按 phase 逐次把 Emulator spec 納入 `test:face-bridge-rules` 與同 CI 步驟（保留 0 skipped），本機執行：

```bash
npm run test:face-bridge-rules
npx vitest run src/components/cloud/CloudFaceBridgePage.test.tsx # P2 新增
npx vitest run src/domain/__tests__/faceBridge.test.ts             # P3 新增
npm run test:cloud-backup                                      # P3
```

P3 另跑上方 `EASYORDER_REQUIRE_CLOUD_ORDERS` 那一條；P4 因沿用 bridge core，再跑 `npm run test:face-bridge-rules`。

P4 另加（新檔尚未存在，執行後須確認 discovery 與非零案例；同一 config 已在 CI matrix）：

```bash
npx playwright test --config playwright.config.ts e2e/cloud-face-bridge.spec.ts --list
npx firebase emulators:exec --project demo-easyorder --only auth,firestore "npx playwright test --config playwright.config.ts e2e/cloud-face-bridge.spec.ts"
node --test ../scripts/__tests__/e2e-ci.test.mjs
npx vitest run src/components/cloud/__tests__/CloudPendingRecoveryBoundary.scope.test.tsx
```

有餘裕跑 `npm run test:e2e` 本機完整入口，否則其餘分組交 CI，明列未執行。

所有 phase：PR 開出後看 CI（`build-and-test` 與 `e2e` 彙總）。

### 5.3 faceorder 各 phase 的命令（repo 根目錄）

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home
./gradlew :easyorderlink:test        # P5 起
./gradlew :facecore:test             # 回歸；worktree 沒有 local-data/ 時 golden 相關測試會 skipped，要如實回報
./gradlew :app:testDebugUnitTest
./gradlew :app:lintDebug
./gradlew assembleDebug
./gradlew :app:assembleDebugAndroidTest   # P6、P7：只驗證組裝，不算執行
./gradlew :app:connectedDebugAndroidTest  # P6、P7：先只連隔離 ARM64 Android 測試目標；實際 task 名以 ./gradlew :app:tasks --all 核對
```

P5 的 Emulator 契約測試（Gate 1 修正：作者只在**自己的 faceorder worktree** 內執行，不進入 easyorder 的 worktree 或 primary checkout；easyorder 只以 `git -C` 唯讀取 P1 合併 commit `<P1_SHA>` 的檔案，寫到 faceorder worktree 的 `build/`，不提交）：

```bash
E=<已授權的-talented-easyorder-唯讀來源路徑>
mkdir -p build/easyorder-contract
git -C "$E" show "${P1_SHA}:firestore.rules" > build/easyorder-contract/firestore.rules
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
4. Operator 實機走一遍：註冊 → 櫃台綁定 → 刷臉訂餐成功 → 同一人再刷（今天已訂）→ 櫃台取消後再刷可訂 → 關掉櫃台分頁後刷臉（45 秒窗內可等待後提示核對；窗外拒送）→ 平板關 Wi-Fi 被拒 → 停用綁定後被拒 → 換照／裁切即使同步失敗也不得訂，櫃台重新綁定現版本才恢復。

第 2–4 步是 Operator-run；agent 不接收平板密碼或正式設定。未執行前，任何文件不得寫成已實機驗收。

## 6. 風險與回歸防護

| 風險 | 說明 | 防護 |
|---|---|---|
| 租約接手競賽 | A 處理到一半被 B 接手 | A 的帳務命令由既有 `leaseEpoch` 圍欄、橋接寫入由同樣的 `commandHolder(epoch)` 拒絕（同 UID 亦然）；B 先查 receipt 再決定；P3 案例 4、10 |
| 重複事件 | 平板重試、兩個 consumer、同事件多次處理 | 事件以 `exists=false` 建立；`commandId` 固定；Rules 禁止同 ID 第二筆命令；P3 案例 2、3 |
| 同一意圖兩筆訂單 | 平板逾時後櫃台代訂，事件稍後才處理 | 學生版本圍欄＋`ALREADY_ORDERED`；P3 案例 7 |
| 過期事件 | 櫃台不在時留下的事件，之後被入帳 | 15 秒 TTL 用校正過的伺服器時間；跨日一律過期；claim 另用 Rules 伺服器時間校驗 TTL；本橋接不走既有補登日期；P3 案例 8 |
| 提交結果不明 | 命令回應遺失／暫停後落地 | 持久 claim 擋重送與終態負面；`uncertain` 可補 `accepted`；journal matched 自動、not-found 由既有 scope 圍欄下的人工核對清除（P3／P4） |
| 臉／帳戶變動 | 舊候選或舊確認在換臉、改綁、停用後送達 | 本機 face revision 先持久化；Rules 綁定 CAS 和事件／claim 檢查，入帳前重讀；已 in-flight 非原子，列殘留（P1–P3／P6–P7） |
| 時鐘 | 平板或 PC 時鐘不準 | 平板用 Firestore `readTime`；PC 用心跳讀回值＋單調時鐘；估計只用來拒絕 |
| 額度 | 心跳、輪詢、Rules 相依讀取 | §3.10 估計；P3 案例 11 量測；心跳 20 秒、平板背景輪詢 60 秒、一次互動等結果上限 25 秒、歷史輪巡每分鐘合計最多 5 筆 |
| Rules 大小與運算式上限 | `firestore.rules` 目前 131,360 bytes | 新增約數 KB；P1 記錄 `wc -c`；新規則都是單筆寫入、claim 每次最多 6 次存取，另記該 transaction 的讀取／VerifyMutation 成本 |
| `CreateOrder` 預算 | 已 19/20 | 不在命令 transaction 內加任何讀寫；P1–P4 不改既有 `match` 與 `commitCommand` |
| 寫入面擴大 | 新增一個可寫 Firestore 的模組 | 只加 `faceBridgeRepository.ts` 一個檔到白名單；它只寫四個刷臉集合；REVIEW.md 明文化 |
| 備份／重播 | 刷臉訂單進備份鏈 | 它就是一般 `CreateOrder`，格式不變；P3 案例 12。四個刷臉集合不在備份內：還原到新專案後 `faceDevices` 要重建、綁定要重新確認（寫進 spec） |
| CSP | Web 端新增連線 | 沒有；`firebase.json` 不改。若實作發現需要改，停下回報 |
| 平板憑證 | refresh token 外洩 | Keystore 加密、獨立別名、不備份；能做的只有建立自己的事件與綁定請求；console 可改 `active` 停止新裝置操作及新 claim；已進帳務提交的殘留見 §3.5 |
| Keystore | 解除安裝或換機後金鑰消失 | 維持現狀（重新註冊）；P9 提供密碼保護的匯出 |
| Room migration | 版本 1→2 失敗會讓 App 無法啟動 | 加版本、同步待辦、nullable ID 與唯一索引；同一生產 builder 註冊 migration、真 Android Room 舊 DB 開啟及 renumber RED/GREEN；禁 destructive fallback 及刪舊 App 討綠 |
| 網路權限 | ORT telemetry 可能因此可用 | provider 維持移除；P6 檢查 APK |
| 機密進版控 | 專案 ID、API key、帳號進版控（easyorder 是 public；faceorder 雖為 private 仍當作公開處理） | 只放 `local-data/easyorder/`；fixture 只用 `demo-easyorder` 與合成資料；pre-commit |
| 櫃台操作被打斷 | 刷臉訂單讓營業日版本前進，櫃台草稿送出遇版本衝突 | 既有行為是重讀並請操作者再確認，不會重複入帳；P4 以測試記錄；是否要再優化見 Q6 |
| `feat/face-circle-avatar` 未合併 | faceorder 各 phase 的基準不同 | R1：列為前置；合併後內容若與 `15e5a3c` 不同，先重新核對 P6、P7 的檔案清單 |
| 單一 consumer 失效 | 瀏覽器沒有 Web Locks 或分頁被瀏覽器凍結 | 不啟動或心跳停止 → 45 秒偵測窗後平板在送出前拒絕；窗內可等待後提示櫃台核對 |

## 7. Rulings

- **R1**：faceorder 所有 phase（含 P0b）以 `origin/feat/face-circle-avatar` 併入 `main` 為前置，並依該分支內容規劃 — 該分支改了 `data/`、`db/`、`scan/`、`register/` 與 `docs/PLAN.md`，和本計畫重疊（Dispatch Brief 指定）。Operator 2026-12-03 指示由 Coordinator 安排該分支以一般 PR＋獨立 review 流程併入 faceorder `main`。
- **R2**：Phase 0 拆成 P0a（easyorder）與 P0b（faceorder）兩個 Docs PR；契約全文只在 easyorder spec，faceorder 文件以固定 commit 連結引用 — 一個 PR 只能在一個 repo，且避免同一契約兩份。
- **R3**：命令與事件結果分兩次寫入，不放進同一個 transaction — `CreateOrder` 的 Rules 存取已 19/20、command create 單筆已 10/10（`docs/ops/p05-rules-budget.md`），依該文件不靠快取的算法，事件文件即使只在 transaction 內被讀，commit 時的 VerifyMutation 也會多出持有人檢查的 2 次存取而超過 20。改以固定 `commandId`、receipt 先查、Rules 要求 `accepted` 必須有 receipt 作基本 Rules 防線；完整 receipt 關聯由 consumer 驗證，不能以存在性等同不虛報。
- **R4**：不新增 command kind、不改交易欄位；刷臉訂單是 `sourceDevice: 'pc'`、備註「刷臉訂餐」的一般 `CreateOrder` — 避免動到帳務 Rules、備份 decoder／replay 與 27 種命令的矩陣；10/13 的 `ipad_handoff` 來源值不啟用。
- **R5**：身分綁定放在雲端 `faceBindings`，由櫃台在 PC 確認；事件只帶註冊 ID 與版本 — 帳戶歸 EasyOrder 決定，新派送可停用但已 in-flight 非原子；平板不需要名冊投影（不必把全校姓名放進平板可讀的文件，也不必維護同步）；平板被入侵時也只能替已綁定的帳戶各訂一份。
- **R6**：平板保留 `orderCode` 當本機唯一鍵與顯示用提示，另加 `enrollmentId` 欄位，不改主鍵 — 改主鍵要重建三張表並改寫辨識比對的鍵，對存有生物特徵中繼資料、沒有 migration 測試基礎的資料庫風險過高。
- **R7**：平板用 Firebase Auth Email/Password 帳號＋`faceDevices` 白名單 — 與 staff 的 Google 規則天然互斥；換平板可沿用同一 UID；不需要 Google Play 登入設定。匿名登入的 UID 會隨重灌消失，不採用。
- **R8**：平板用 REST（`HttpURLConnection`），不引入 Firebase Android SDK — 沒有離線寫入佇列、沒有本機快取、不依賴 Google Play services 與 `google-services.json`（設定檔不進版控），純 JVM 模組可在 Mac 上對 Emulator 做契約測試。代價是用輪詢取代即時監聽。
- **R9**：櫃台在線以獨立的 `faceStation/current` 心跳表示，不讓平板讀 `system/accessLease` — 不動租約 Rules；「有人持有租約」不等於「consumer 在跑」。
- **R10**：「今天已訂」的判定是該帳戶當天有任何 active 的今日餐點訂單（不分櫃台或刷臉）；「其他餐點」與繳費不算 — 比 Coordinator 原 Ruling（只看刷臉訂單）更寬，因為它同時擋住「平板逾時後櫃台代訂、事件又被處理」的重複。Operator 可推翻（Q3）。
- **R11**：平板不送營業日與時間，由櫃台端依伺服器時間決定 — 平板時鐘不可信；本橋接只走今日，不使用既有帳務 Rules 的補登例外。
- **R12**：平板端不做「今天已訂」的本機判斷與本機快取，一律送出後由後台回答 — 櫃台取消後可再訂、共用帳戶等情況只有後台知道。
- **R13**：辨識功能在未連線時仍可啟動，只有訂餐動作被擋並顯示橫幅 — 保留 Phase 1 的註冊、測試與診斷用途；配對成功時若櫃台不在線，直接顯示「請到櫃台點餐」。
- **R14（R-A）** Ruling: 改名／編號或變更辨識用臉都須再核准；臉版本落地後即阻擋至當版 bound，不加 PIN — 不以同一註冊 ID 對不同 embedding 沿用授權，且維持單平板的簡單流程。
- **R15**：綁定同步不自動刪除雲端多出來的綁定 — 避免新平板在還原前登入時清掉全部綁定。
- **R16**：容量先估計，P3／P4 量測與限制輪巡，不擴充 P16 容量 gate — 只針對此橋接增量，不先保證所有堆積情境的額度；擴充 gate 是另一個範圍。
- **R17**：契約 fixture 以 easyorder 為來源，faceorder 複製並記錄來源 commit；契約變更必須升 `contractVersion` 並兩邊同步 — 兩個 repo 沒有共用套件機制，faceorder 也沒有 CI。
- **R18**：P4 只提供最小畫面（狀態列、綁定管理、今日事件清單）；不做 10/13 的 F1 動態區、頂部燈號、F3 人臉欄 — Operator 要最簡可運作路徑。
- **R19（R-E）** Ruling: 每事件只授予一次持久 claim；有 claim 後查無 receipt 只能 `uncertain`，無 claim 則由 Rules 互斥地允許終態拒絕 — 不靠時間推定網路寫入不會落地；不改帳務 Rules／`commitCommand`。保守代價是 claim 後若崩潰或衝突，可能要到櫃台核對，不能自動派送第二次。
- **R20（R-B）** Ruling: 綁定 CAS＋可移除 tombstone、事件攜帶雙版本、入帳前重讀 device／binding — 擋住舊畫面、刪除重建 ABA 與已可見撤銷；接受已 in-flight 的提交殘留。
- **R21（R-C）** Ruling: 20 秒心跳／45 秒新鮮度，橋接寫入檢查 epoch — 縮短偵測窗，不用心跳取代活著且持租約的 consumer。
- **R22（R-D）** Ruling: claim 留固定 ID、帳戶 fingerprint 與 dataset，Rules 比對 receipt IDs／交易／資料集，可信 consumer 另驗 UUIDv5 和原帳戶 — 不讀現行綁定重寫歷史，且不把 UUIDv5 能力誤歸給 Rules。
- **R23（F6–F7）** Ruling: P6 先關閉 Scan 的舊本機 ORDER／CANCEL 並驗真 Room migration／renumber，P7 再開通遠端訂餐 — 各 PR 可獨立合併，helper 或 compile-only 不能替代真 Android runtime 證明。
- **R24（F8）** Ruling: 使用既有主 Playwright shard 並釘 discovery；Rules 靜態矩陣與 allow/deny 都驗；TS 比對釘住 base 的 App project diagnostics — 避免新案例沒被執行或只檢查空的 root project。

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
- r3（依 `27f7c955b0fc4c84a80df8b5d92eb3eca29b0374` 的八項 Gate 1 findings；§8 原樣保留）：
  1. 換臉／換照核准失效：本機遞增 `faceRevision`，同步失敗阻擋，綁定與事件核對當版（§3.2–3.5、§3.7、P5–P7、R14）。
  2. 舊確認與改綁／停用競賽：Rules CAS、不復用 tombstone、最後 server 重讀，測已在途的殘留（§3.3–3.5、P1–P3、R20）。
  3. 關頁與同 UID 舊 epoch：20 秒／45 秒、心跳／claim／結果 epoch fence，同 UID 接手測試（§3.3–3.5、§3.10、P1、P3–P4、R21）。
  4. Receipt 關聯：consumer 核對 deterministic IDs 與原帳戶，Rules 加交易／資料集比對，合法無關 receipt 負例（§3.3、§3.5、P1、P3、R22）。
  5. 延遲入帳與 journal：單次 claim、無 receipt 保守 `uncertain`；既有 scoped matched／not-found 復原，重啟與延遲測試（§3.5–3.6、P3–P4、R19）。
  6. Room unique／migration：先暫清舊 ID 再 insert，生產 builder 註冊 1→2，實跑真 DB 開啟與 renumber（P6、§5.3、R23）。
  7. P6 停用本機訂餐／取消，P7 RED 驅動真 `ScanViewModel.confirmOrder` 路徑（P6–P7、§5.1、§5.3、R23）。
  8. Staff list limit／靜態矩陣；Playwright pinned shard／CI discovery；App project pinned-base diagnostics（§3.4、P1、P4、§5.2、R24）。
