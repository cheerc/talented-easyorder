# FaceOrder → EasyOrder 刷臉訂餐串接契約

本文件是兩個 repo 之間刷臉訂餐契約的唯一來源，目前為 v3（§3 開頭）。部署與實機驗收進度見[目前狀態](../../STATUS.md)。

適用於單一 Android 平板、自用研究、非商業、不上架；不刷臉的人仍到櫃台點餐。櫃台先開啟 EasyOrder 並持有租約，平板才能透過事件 inbox 訂一份今日餐點；既有帳務仍由櫃台端受 Rules 保護的命令寫入，不需逐筆由櫃台人員確認。辨識只用來提出候選人，不是身分驗證；註冊與帳戶綁定是不同操作。

## 1. 取代的設計

本契約取代 2026-10-13 的同名交接規格及其[刷臉後端計畫](https://github.com/cheerc/talented-easyorder/blob/d663ee71e1249737bc306738a53dadae34ed6d36/docs/superpowers/plans/2026-10-13-faceorder-backend-plan.md)。舊版的本機模擬、平板加訂／取消／退費提示、平板送帳戶編號／成員姓名／營業日、`ipad_handoff` 交易來源、平板寫入者身分、名冊／當日份數投影、獨立註冊回報與張數、F1 刷臉動態、頂部在線燈號與 F3「人臉」欄均不採用。也不採用曾規劃的 Cloud Function、離線訂餐補送或照片上雲。舊版不得作為開工或操作依據；原有正式帳務契約仍以[正式後端規格](2026-10-13-free-production-backend-spec.md)為準。

## 2. 範圍與排除

包含裝置登入、兩段式註冊與綁定、最小櫃台管理區、事件與結果、持有租約的 Web consumer。櫃台「今日設定 › 刷臉平板」管理綁定，並顯示消費端啟動狀態、最近心跳及今日最近 20 筆事件（手動重讀）；不更改 F1 的帳務操作。

- 不用 Cloud Functions、Cloud Run、Blaze、付費功能；不碰 payroll／billing。
- 平板不加訂、不取消、不收款；取消走櫃台既有 F1 流程。
- 不做離線佇列、重送佇列、歷史本機訊號補送。
- 照片、embedding、分數、影格、診斷資料不離開平板。
- 不規劃試營運／正式營運 gate、同意書流程、上線排程。部署只沿用 repo 既有規則（agent 只用 `demo-easyorder` Emulator 與 `firebase-test`）。
- 不新增 command kind、不改 command payload、不改交易／學生／營業日投影欄位、不改備份格式。
- 不改 Hosting CSP（Web 端仍只連 Firestore／Auth）。
- 不做多台平板、不做 10/13 spec 的 `faceRoster`、`dailyOrderStatus`、註冊回報、F3「人臉」欄、頂部在線燈號。

## 3. 串接契約

契約版本 `contractVersion = 3`（2026-12-09 修訂，對應 EasyOrder #761、#762、#763 與 FaceOrder talented-faceorder#16；Owner 2026-12-09 決定）。相對 v2 只有三項差異：(1) 平板註冊與編輯不再輸入本機編號，`codeHint` 一律寫空字串（欄位保留，舊文件可能仍有舊值）；既有註冊升級後全部回到 `pending`，由櫃台重綁（§3.7 第 6 點）；(2) `faceBindings` 新增唯一的選用欄位 `studentCode`，櫃台綁定時寫入，平板只用來顯示帳號編號（§3.3、§3.4、§3.7 第 8 點）；(3) 共用帳戶改為每個已綁定的人每天一份（§3.5 consumer 第 3 步、§3.7 第 3 點）。三項的部署有硬性順序（§3.11）。文件 `schemaVersion` 不變（仍為 1）。

v2（2026-12-08，EasyOrder #751、#752、#753）相對 v1：(1) 櫃台「停用綁定」改為「取消綁定」（`bound → pending`），`revoked` 不再寫入；(2) 櫃台「移除」會連帶刪除平板上的本機註冊（平板同步時看到自己的 `removed` 即刪除）；(3) `FACE_EVENT_TTL_MS` 與 `FACE_RESULT_WAIT_MS` 都改為 10 秒。四個集合都**不屬於 command 鏈與 P14 備份**（和 `accessEvents` 同性質）：它們不帶帳務，帳務效果只來自既有 `CreateOrder` 命令。

### 3.1 角色與身分

| 角色 | 身分 | 權限來源 |
|---|---|---|
| 櫃台（staff） | 既有：Google 登入＋`operators/{uid}`＋有效租約 | 既有 `currentHolder()` |
| 平板（device） | Firebase Auth **Email/Password** 帳號（一台平板一個）＋`faceDevices/{uid}.active == true` | 新 helper `faceDevice()` |

- `faceDevice()`（新增）：`request.auth != null`、`request.auth.token.firebase.sign_in_provider == 'password'`、讀 `faceDevices/{request.auth.uid}`，要求 `uid` 相符、`email == request.auth.token.email`、`active == true`。一次 Rules `get`。
- 兩種身分互斥：staff 規則要求 `sign_in_provider == 'google.com'`（既有 `signedGoogle()`），device 規則要求 `'password'`。把平板 UID 加進 `operators` 也過不了 staff 規則；staff 帳號也過不了 device 規則。
- 平板帳號由維護者在 Firebase console 建立（Auth 使用者＋`faceDevices/{uid}` 文件），和 `operators` 的作法相同；client 不能建立、修改、列出 `faceDevices`。停用：先把 `active` 設 `false`，必要時再停用 Auth 使用者；只停 Auth 不代表已簽發 token 或已進 inbox 的事件立即失效。
- 平板不持有 staff 憑證、service account 或 Admin SDK。平板只保存 Firebase refresh token（以 Android Keystore 的 AES-GCM 金鑰加密，金鑰別名與生物特徵金鑰不同），不保存密碼。
- 換平板：新平板用同一個帳號登入，UID 不變，只在本機還原了同一筆註冊及同一臉部版本、且和雲端核准資料一致時沿用綁定。未移轉即重新註冊、重新綁定；平板本機密碼保護的移轉屬後續可選功能。

### 3.2 識別碼

- `eventId`、`enrollmentId`：平板產生的 UUID v4，**小寫**標準格式。Rules 以 `^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$` 驗證（新 helper `validFaceId`）。
- `enrollmentId` 是平板上一筆註冊（一個人）的穩定編號：建立註冊時產生，改名、重新拍照都不變（v3 起平板沒有可輸入的本機編號）；刪除後重新註冊會得到新的。臉部變動另遞增 `faceRevision`；事件帶 `enrollmentId`、`faceRevision` 與所見 `bindingRevision`，不帶帳戶身分。
- **事件不帶 `studentId`、`studentCode`、姓名、`orderCode`**。帳戶由櫃台端依 `faceBindings/{enrollmentId}.studentId` 解析，平板無法指定任意帳戶。
- 事件 → 命令的固定對映（只有 Web 端計算）：
  - `commandId = UUIDv5(NS_FACE_COMMAND, eventId)`，`NS_FACE_COMMAND = b9f6ac62-94f8-4563-983c-6800d6635016`
  - `transactionId = UUIDv5(NS_FACE_TRANSACTION, eventId)`，`NS_FACE_TRANSACTION = 8ccc0676-05ee-4387-97e9-976273878043`
  - name 是 `eventId` 小寫字串的 UTF-8 bytes（RFC 4122 §4.3，SHA-1）。
  - 測試向量：`eventId = 3f2b8c1e-5d47-4a9b-8e21-6c0f9d7a1b34` → `commandId = 1bcc397a-fa19-5ecb-94fa-2c6df34fdfd8`、`transactionId = 97f7d09e-9445-5974-a946-c5250e4473e2`（以 Python `uuid.uuid5` 算出，2026-12-03）。

### 3.3 文件結構

時間欄位都是 Firestore `Timestamp`，由伺服器時間寫入（Web SDK `serverTimestamp()`；REST `updateTransforms` 的 `setToServerValue: REQUEST_TIME`），Rules 要求等於 `request.time`。所有文件都以 `exactMap` 鎖定欄位，不得多欄；唯一例外是 `faceBindings.studentCode`（v3），只在下表規定的情況存在。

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
| `codeHint` | 平板 | string 0–32。v3 起平板一律寫 `""`；v2 以前的文件可能仍是舊本機編號，只供櫃台顯示，不是帳戶編號 |
| `requestedAt` | 平板 | timestamp，建立或改標籤時 `== request.time` |
| `faceRevision` | 平板 | 初始 ≥ 1，臉變動時嚴格遞增；離線多次變動可跳版，絕不回退 |
| `bindingRevision` | 平板、櫃台 | 初始 1；任何更新恰 +1，寫入端固定使用所讀版本，不自動改用最新版 |
| `state` | 平板、櫃台 | `pending`／`bound`／`removed`；`removed` 是不可重新使用的 tombstone。`revoked` 是 v1 舊值：新寫入一律不產生，Rules、decoder 與平板仍接受既有文件的 `revoked`（只讀，視同 `pending`，可被改綁、取消綁定或移除） |
| `decisionLeaseEpoch` | 櫃台 | 櫃台決策（含取消綁定）寫入自己的 epoch；平板重設／移除時為 `null` |
| `studentId` | 櫃台 | `bound` 時為 `validStudentId` 且該 `students` 文件存在；其他狀態為 `null` |
| `studentCode`（v3，選用） | 櫃台 | **只在櫃台寫入 `bound`（確認或改綁）時存在**，必須等於寫入當下 `students/{studentId}.studentCode`（`validStudentCode`）。取消綁定、移除及所有平板寫入都**不得帶此欄**（平板整份寫入，`bound` 被平板重設為 `pending` 時此欄隨之消失）。只是顯示用快照：櫃台之後改帳戶編號不會更新它，重綁才會更新 |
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
| `faceBindings/{id}` | `get`／`list` 限自己；建立 `pending`；改標籤、編號提示或升臉版本時重設為 `pending`；刪除改寫 `removed`；寫入一律不得帶 `studentCode` | `currentHolder()` 可 `get`／`list`；`commandHolder(decisionLeaseEpoch)` 可依原 `bindingRevision` 確認／改綁／取消綁定／移除 | 無；任何 client 不可實體刪除 |
| `faceOrderEvents/{id}` | `create`；`get` 自己或不存在文件；不可改、刪、列 | `currentHolder()` 可 `get`／`list`；claim／結果寫入各用 `commandHolder` 核對該寫入的 epoch | 無 |

- 每個允許 `list` 的 statement 單獨寫，明列 `listWithinLimit()`（≤ 500）；裝置查綁定另需 `deviceUid` filter，`faceStation` 和 `faceDevices` 不允許列舉。
- 綁定 ID／裝置 UID 不可變；更新一律驗 `new.bindingRevision == old.bindingRevision + 1`。櫃台不得改平板欄位或 `faceRevision`；平板不得設 `bound` 或 `studentId`。`bound` 須指向存在的學生；v3 起改以一次 `get(students/{studentId})` 同時確認存在並要求 `studentCode` 等於該學生目前的 `studentCode`（取代原本的 `exists`，Rules 存取次數不變），非 `bound` 的寫入不得有 `studentCode` 欄。移除是保留 ID／版本的 tombstone（`studentId`、`label`、`codeHint` 清除，後兩者用空字串）；不可復用 ID 或把它重新變成 `pending`，避免版本 ABA。櫃台「取消綁定」是 `bound → pending`：寫入當時 epoch 為 `decisionLeaseEpoch`、`decidedAt == request.time`、`studentId: null`，`label`、`codeHint`、`faceRevision`、`requestedAt` 不變，`bindingRevision` +1；既有 v1 `revoked` 文件同樣可轉為 `pending`。櫃台移除後平板下次同步會刪除本機註冊（§3.7 第 5 點），要再使用須在平板重新註冊（新 ID）；UI 不列已 `removed` 的項目。
- 建事件時 Rules 核對綁定屬於該裝置、`bound`、且臉版本與綁定版本吻合。Claim 只能由無 claim 的 `pending` 加一次，只改 `claim` 欄；Rules 核對當時事件 TTL、活躍裝置、綁定所屬／狀態／臉版本／綁定版本、當 epoch 的新鮮心跳，以及當前資料集。結果不改請求或 claim；結果 epoch 核對的是現在的寫入者，不是原命令 epoch。
- 平板對 `students`、`studentCodes`、`days`、`transactions`、`commands`、`system/*`、`operators`、`accessEvents`、`vendors` 等既有集合的讀寫全部拒絕（測試逐一證明）。
- Rules 存取（不靠快取）：平板事件建立 2 次（裝置＋綁定）；心跳 2 次；櫃台改綁最多 3 次；claim 6 次（操作員、租約、裝置、綁定、心跳、dataHead）；結果最多 3 次（操作員、租約、receipt）。各為獨立單文件寫入，不進 `CreateOrder` transaction，不占既有 19/20 預算。只新增四個 `match` 和其 helper；使用既有 `commandHolder(epoch)`，不改舊區塊。Claim transaction 的事件讀取／可能的 VerifyMutation 另計持有人檢查，以真 Emulator 驗證並記錄單筆及整批預算。

### 3.5 事件生命週期與 consumer 規則

| 常數（新增） | 值 | 用途 |
|---|---|---|
| `FACE_EVENT_TTL_MS` | 10,000 | 超時不得取得新 claim 或開始 `createOrder`（v1 為 15,000） |
| `FACE_EVENT_SETTLE_MS` | 25,000 | 已 claim 且尚無相符 receipt，可轉為非終態 `uncertain`；不是沒扣款的證據 |
| `FACE_HEARTBEAT_INTERVAL_MS` | 20,000 | consumer 持有 Web Lock 時的心跳間隔 |
| `FACE_STATION_FRESH_MS` | 45,000 | 心跳偵測窗（容許漏一次）；不是分頁仍活著的保證 |
| `FACE_RESULT_WAIT_MS` | 10,000 | 平板等結果的上限（v1 為 25,000）；從送出前檢查開始計，事件建立時間晚於這個起點（前置讀取、建立延遲、至多一次重試），故平板放棄等待後，櫃台仍可能在該事件剩餘的 TTL 內接手入帳；逾時只能提示到櫃台確認，不是沒訂到的證據 |

**平板送出**

1. 確認掃描快照仍是同一筆本機註冊與臉版本，且同步無待辦；從伺服器讀自己的綁定，要求 `bound`、同 device、同臉版本及相同標籤／編號提示（v3 平板本機恆為 `""`）。`studentCode` 不參與送單判定；v3 另要求讀到的 `studentId` 等於掃描確認畫面當時顯示的帳戶（§3.7 第 8 點）。用 `documents:batchGet` 的 `readTime` 檢查 `readTime − heartbeatAt ≤ 45s`；不用平板時鐘，也不把心跳當作入帳證明。臉變更、綁定不符或任一讀取失敗都不建立事件。
2. 產生 `eventId`，以 REST `documents:commit` 帶 `currentDocument.exists = false` 建立文件，寫入臉版本與所見綁定版本。建立回應不明時，只在同一次互動且仍在原等待預算內、前置檢查仍成立時最多重試一次；使用**同一個 `eventId`**，`ALREADY_EXISTS` 接著讀原事件。無 SDK 離線佇列。
3. 每秒讀自己的事件，遇終態、`uncertain` 或等待達上限即停止；建立結果不明與等待逾時統一顯示「尚未收到櫃台回覆，請到櫃台確認是否已訂餐」。本次互動後不再送、不再查，不補送。事件不帶營業日或本機時間。

**櫃台 consumer**（只在伺服器確認持有租約且持有 `easyorder-face-consumer` Web Lock 時派送）

1. 一筆一筆處理。固定推導兩個 UUIDv5，先向伺服器讀 `readCommand(commandId)`，對帳須走下列 receipt 核對；讀失敗不派送、不寫否定結果。已 claim 的事件一律只對帳，不能被任何分頁、epoch 或重啟再送。
2. 無 claim 時，使用伺服器心跳讀回值＋自該次心跳請求**開始前**記下的 `performance.now()` 經過時間，當保守的伺服器時間上界（不得扣掉網路延遲或用較晚讀回時間當錨）（超過 45 秒未校正則 fail closed；不授予權限）。估計超過 TTL 或不是伺服器台北今日則不派送，待伺服器 Rules 確認 `request.time > createdAt + 10s` 後才可寫 `EXPIRED`；之後任何前置拒絕也只可用 **`claim == null` 的 Rules 比對**寫成 `rejected`。若另一個 consumer 已搶到 claim，拒絕寫入失敗、重讀後只對帳。
3. 依序伺服器讀綁定、裝置、營業日、學生，檢查 §3.6 條件（臉／裝置／事件所見的綁定版本不符用 `BINDING_NOT_BOUND`；裝置停用用 `DEVICE_INACTIVE`；營業日無菜單、期初日晚於今日等用 `DAY_NOT_READY`）。**先讀學生版本再查當天交易**：用既有 index `(studentId, businessDate, createdAt, __name__)`、`limit(51)`，先確認不超過 50。**每人一份（v3）**：同一步再以伺服器查詢 `faceBindings` `where('studentId', '==', 綁定的 studentId)`、`limit(101)`，嚴格解碼後計算 `state == 'bound'` 的筆數（即「綁到該帳戶的人數」）；不使用「刷臉平板」頁手動重讀的清單快照。帳戶當天 active bento 訂單數（含櫃台點的）**大於等於**這個人數即 `ALREADY_ORDERED`，小於才繼續。這個查詢只有等值條件，由單欄自動索引服務，不新增複合索引，查詢形狀登記到 `docs/ops/face-bridge-query-shapes.json`。判定函式收到的計數尚未載入時回傳等待、不派送（比照當天交易未載入）；回 101 筆時以 `REJECTED_OTHER` fail closed（比照交易超過 50 筆）；查詢結果不含本事件自己的 `bound` 綁定（讀取期間被取消綁定或改綁）時以 `BINDING_NOT_BOUND` 拒絕。其後若有櫃台加單，學生版本變動使既有 command 拒絕舊版本；不以查詢結果取代帳務圍欄。
4. 啟動 guard 要求 online、作用域（db／UID／epoch／dataset）已確認、既有 recovery 沒有阻擋。準備不可變 claim（§3.3），以 `runTransaction` 讀事件確認為 `pending` 且無 claim，然後只寫該文件；以 §3.4 Rules 再驗之。**只有在本次交易取得伺服器成功回應的那次執行**可繼續；交易 callback 不得派送命令；無回應、失敗、已見 claim、事後讀回相同 claim 均不授權派送。不得新增 SDK／環境的延遲重送入口或放寬 TTL。
5. **緊接 `createOrder` 前**，以 server-only 並行重讀裝置、綁定和 `getPendingRecoveryContext`，要求 active、同裝置、同 studentId、同 `bindingRevision`、同 `faceRevision` 且仍 `bound`，並再檢查 scope／原 epoch／停止旗標／Web Lock／TTL，最後檢查與呼叫之間不得有另一個 await。只呼叫一次既有 `createOrder`：`mealKind: 'bento'`、`mealPrice: day.menu.price`、`paidAmount: 0`、`menuRevision: day.menu.revision`、`otherItemName: null`、`note: '刷臉訂餐'`、兩個 expected revisions 用步驟 3 版本；使用 claim 的 IDs 與當時租約 epoch。**已發起的提交與稍後取消綁定／改綁／移除／停用競賽仍可能入帳**；不承諾原子撤銷。第 3 步的人數不在此重讀：若其間同帳戶其他人的綁定被取消或移除，可能多入帳一份（份數上限是使用規則而非帳務圍欄，由櫃台在 F1 取消）；其間若櫃台對同帳戶加單，學生版本變動會讓本次 `createOrder` 依既有圍欄被拒。consumer 一次處理一筆，兄弟姊妹先後刷臉時，第二筆在第一筆提交後才讀交易與人數。已啟動的提交也可能跨過平板等待期限；未在有效 consumer 與 TTL 內啟動的事件不能事後補送。
6. 成功也走伺服器 receipt 核對。`REVISION_CONFLICT`、`DAY_CLOSED`、`UNKNOWN_RESULT`、其他提交錯誤或最後重讀不符：**不再派送，不寫終態否定**；只對帳。達 settle 時閾且無相符 receipt → `uncertain`／`OUTCOME_UNKNOWN`；保留 claim。任何已 claim 的事件，即使 `uncertain`，日後查到相符 receipt 可升為 `accepted`。異常／不相關 receipt 不得被當成成功，顯示待核對原因，保留事件。

**Receipt 與復原**

- 驗 `receipt.kind == 'CreateOrder'`、`receipt.commandId == UUIDv5(NS_FACE_COMMAND, eventId)`、`receipt.targets.transactionId == UUIDv5(NS_FACE_TRANSACTION, eventId)`、`targets.studentId` 為合法 UUID 且其 fingerprint 等於 claim 中「派送前已綁帳戶」的 fingerprint。須與 claim 的 dataset／當前已確認 scope 一致；已改綁／已取消綁定／已移除不抹去已入帳的歷史事實。無 claim 或 scope 不符不可補成功。對帳走相同驗證，不回送原 payload，也不要求原 receipt epoch 等於現行 epoch。
- **每事件嘗試記憶**：伺服器持久化 claim 是唯一的 one-shot 權利；行程內以 eventId 合併同時處理的 Promise，在 `finally` 移出。重啟／接手只讀 claim，不重建提交權；已 claim 且當時未送出的事件也保守顯示不確定。每個 eventId 固定 commandId，既有 Rules 另拒絕相同 ID 重複命令。
- **Journal**：沿用實際 `CloudPendingRecoveryBoundary` 掃描／監聽，不把 query-only 的 `confirmPending` 當清除 API、不直接刪 storage、不默認放行。consumer 不另建 journal，也不在 scope 不明時新送；由既有 Boundary 負責 journal：同一 db／UID／dataset、現行 epoch、同 generation、完整快照、無本機 in-flight 的記錄經 `confirmPendingPage` 確認 matched，走既有 `journal.removeIf(record, guard)`；異常與清除失敗留原 gate。receipt 跨 UID 時只補事件，不碰原 UID 的 journal。若伺服器查無 receipt，仍顯示 `not-found` 且保留原 journal；由操作員核對後透過既有 `handleDismiss`（`dismiss`／`removeIf`，帶相同 scope、generation、線上及非 in-flight 守門）人工清除，或依既有規則 `manualContinue` 繼續，不把這兩個動作視為沒入帳的證明。錯資料集、讀取錯誤、另一筆非本事件命令、換範圍的遲到回應絕不由 consumer 自行清除。Boundary 若在重啟時鎖住外殼，matched 先由 Boundary 清掉；not-found 先走原人工流程，外殼掛載後繼續事件對帳。清 journal 不刪 claim 或停止後續補 receipt，也不更動既有 `commitCommand`。
- 不靠心跳證明分頁存活：最後成功心跳起最多 45 秒可能仍允許平板送件；若真無活著且有效租約的 consumer，就不會開始扣款，平板最晚在本次等待截止提示確認。接手只在尚未 claim 且仍在 TTL 內可開始派送；同 UID 舊 epoch 的心跳、claim、結果與帳務寫入均被拒。落地已完成的命令仍由新 epoch 對帳。
- **輪巡／公平性**：新 `pending` 用 `createdAt` 下界的即時查詢搭配 `where(state == pending)`、`limit(20)`；處理完每頁後向後推 cursor，翻頁仍每頁重查 TTL。另以每 60 秒最多一頁（5 筆）、兩種狀態交替輪巡過往 `pending` 和 `uncertain`（依 `createdAt` 與文件 ID 穩定排序、保留 cursor 至頁尾再重頭；最多一個 sweep 同時執行），前者安全收尾未 claim 或做 claim 對帳，後者只對帳；不能反覆取同一批前 20 而餓死後續。上述 60 秒是基準間隔：連續兩次空頁起、或每次讀取錯誤，間隔加倍，最長 10 分鐘（§3.10 的退避）；輪巡讀到事件即恢復 60 秒，即時查詢收到新 `pending` 則在已排定的那次輪巡之後才恢復。超出額度時停止輪巡並提示；不承諾舊事件即時對帳。查詢所需索引必須驗證，`firestore.indexes.json` 僅加必要索引（不改帳務索引）。

### 3.6 結果碼與平板訊息

| `result.code` | `state` | 平板顯示 |
|---|---|---|
| `ORDERED` | `accepted` | 「{顯示名稱} 訂餐成功」；有可顯示的帳戶編號時加註（§3.7 第 8 點） |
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
| 送出前讀到綁定仍為 `bound`，但帳戶與確認畫面顯示的不同（剛被改綁，§3.7 第 8 點） | 「帳戶資料剛更新，請重新刷臉」 |
| 送出前發現沒有可用綁定（確認畫面本來就沒有帳戶、已取消綁定） | 「這張臉還沒綁定帳戶，請到櫃台」 |

**維護中或資料集不符時平板只看到逾時，這是預期行為。** 尚未 claim、且通過時限、裝置與綁定檢查的事件，若 `dataHead.maintenance` 為 `true`，或 `datasetId` 與 consumer 目前作用域不同，consumer 不 claim、不入帳、也不寫結果（時限、裝置、綁定的拒絕仍照常寫結果）；平板等到上限後顯示「等結果逾時」的文字。沒有入帳也沒有誤報，不要改成回傳成功或確定失敗。

結果只含狀態碼、命令／交易編號、租約 epoch、時間；不含價格、餘額、交易明細、帳戶名稱。

### 3.7 身分綁定流程

1. 平板註冊（拍照＋輸入顯示名稱；v3 起不輸入編號，顯示名稱在同一台平板上不可重複，讓櫃台在待綁定清單分辨）成功後建立 `faceBindings/{enrollmentId}`（`pending`）。離線時先留在本機，之後由同步補建（建立缺的、更新標籤不同的；**同步不自動刪除雲端多出來的綁定**）。
2. 櫃台在「今日設定 › 刷臉平板」看到待綁定清單（平板輸入的名稱；v2 以前的文件才可能有編號提示），選一個帳戶後確認 → `bound`，同時寫入該帳戶當下的 `studentCode`。可改綁（換 `studentId`）、取消綁定（`bound → pending`，清 `studentId`，項目回到待綁定清單；不再有「已停用」狀態或區塊）、移除（保留不含名稱的最小 tombstone；平板下次同步時會刪除本機註冊，確認文案須說明「平板下次同步時會一併刪除這個人的照片與註冊資料，無法復原；要再刷臉須在平板重新註冊」）。既有 v1 `revoked` 項目在櫃台併入待綁定顯示，可綁定、取消綁定或移除。
3. 多張臉可綁同一帳戶（共用帳戶，例如同父母的兄弟姊妹）。**v3 起每個已綁定的人每天一份**：依 §3.5 consumer 第 3 步，帳戶當天 active bento 數（含櫃台點的）小於綁到該帳戶的 `bound` 人數才入帳，否則「今天已訂，加訂請到櫃台」。例：兩人共用帳戶，兩人各刷一次都入帳，之後任一人再刷（第三份）被擋；櫃台已先點一份時，只剩一份可刷臉入帳。不追蹤是哪個人訂的。
4. 平板改名、編號提示與雲端不同，或者重新註冊／更換照片／以新裁切取代 embedding，都重設為 `pending`。可辨識資料有變更時同一筆本機交易遞增 `faceRevision`；重新產生辨識用 embedding 也要先持久化新版本再發布。同步失敗不得讓新版臉訂餐；只接受伺服器回報目前臉版本已 `bound`，不使用舊成功快取。
5. 兩邊移除一致：平板刪除註冊 → 盡力將雲端綁定改為 `removed`；離線留下的孤兒由櫃台移除（不做自動清理：平板資料遺失或日後備份還原前同步會誤刪全部雲端綁定）。櫃台移除 → 平板同步時讀自己的綁定，看到 `deviceUid` 等於自己且 `enrollmentId` 相符的 `removed`，即刪除本機註冊（照片、embedding、身分列、訊號），**不論本機是否有尚未同步的編輯**（tombstone 不可復活，那些編輯永遠同步不上去），且不回寫雲端；雲端「沒有這筆」不是刪除訊號。何時同步沿用既有觸發點（不新增常駐監聽）；同步前該人已因非 `bound` 無法訂餐。不存在的本機註冊不能建立新事件；之前已提交的事件仍依 §3.5 的 TTL 與取消綁定／撤銷競賽界線。
6. （歷史，v1 首次串接時的遷移）既有平板註冊在升級後各自得到新的 `enrollmentId`，全部從 `pending` 開始，由櫃台逐一確認；不依 `orderCode` 自動對應。
   **v3 升級（Owner 決定所有既有註冊回到待綁定；`enrollmentId` 不變，重設同一份文件）**：v3 平板第一次啟動時做一次本機遷移：以單一本機交易把當下每筆既有註冊的 `faceRevision` 加 1（並標記同步待辦，沿用既有欄位）；交易提交後才在裝置設定寫入「v3 遷移完成」旗標（不改 Room schema），旗標寫入前不得開始綁定同步。旗標寫入前當機只會在下次啟動再加一次，無害。之後由既有規則「本機臉版本較新 → CAS 重設為 `pending`」完成重設（同步觸發點不變：App 啟動、註冊／編輯後、設定頁重新同步、進入已註冊管理），CAS 失敗或結果不明時依既有規則重試，且冪等。不以編號提示判斷，所以舊文件提示本來就是 `""` 也會被重設。重設是否已套用由平板掌握：只有平板能提高雲端 `faceRevision`（§3.4，平板寫 `pending` 時 `faceRevision` 只能不變或變大），櫃台確認／改綁必須保持 `faceRevision` 不變。因此：(a) 平板的 CAS 輸給重設前的櫃台重綁時，雲端臉版本仍小於本機，下次同步會再重設；(b) 重設已成功但回應不明、之後櫃台重綁時，雲端臉版本已等於本機，不會再被重設。重設完成並重綁前，送單依既有規則被擋（要求雲端 `bound` 且臉版本等於本機）。沒有新 embedding 也遞增 `faceRevision` 是 v3 刻意的語意：之後的事件帶新的臉版本，consumer 與 Rules 核對事件和綁定的臉版本相同（§3.4），重設前建立的事件無法相符。被覆寫的就是原本那份 `bound` 文件，不會留下舊綁定，也不再計入第 3 點的人數。不再同步的平板（例如已退役）留下的 `bound` 文件仍會計入人數，由櫃台取消綁定或移除。
   相關 Ruling（Coordinator 2026-12-09 接受／裁定）：v3 重設用本機 `faceRevision` 遞增遷移，不另設完成標記；平板本機 `orderCode` 保留為隱藏內部鍵、新註冊自動產生，不改 Room schema 與 `facecore`；`codeHint` 欄位在 v3 期間保留（平板建立文件受 `exactMap` 限制，刪欄會破壞相容），平板恆寫 `""`。
7. **櫃台清單的業務上限為 100 筆未移除綁定。** 查詢在套用 `limit(101)` 前先限 `state in ['pending', 'bound', 'revoked']`（`revoked` 只為列出 v1 舊資料）；`removed` 保留作版本防護，不可占名額，也不可先截斷再於 UI 排除。若回來 101 筆，明確顯示超限，不將前 100 筆當完整清單；如需複合索引，在綁定管理實作中一併新增。Rules 的查詢上限仍獨立適用。
8. **平板顯示帳戶編號（v3）**：綁定 `state == 'bound'` 且 `studentCode` 存在並符合 `validStudentCode` 格式時，平板顯示「帳號 {studentCode}」。來源依畫面而定：**掃描確認畫面**用最近一次成功同步的值；**訂餐成功訊息**只用送出前檢查（§3.5 平板送出第 1 步）從伺服器讀到並據以送單的那份綁定，不用快取；**已註冊管理清單**用快取值，因為進入管理即觸發同步，停留在畫面期間櫃台的改綁或取消綁定要到下次同步才反映。掃描確認畫面建立時，連同顯示的帳戶記下其 `studentId`（確認快照）；送出前讀到的 `studentId` 與確認快照不同（或快照沒有帳戶）時，不送出，關閉確認畫面，走既有「需重新同步」的阻擋路徑並重新同步，須重新刷臉再按確認；顯示文字依 §3.6 平板本機狀況表區分「剛被改綁」與「沒有可用綁定」。不用「最近一次同步」比對，因為同步可能在確認畫面開著時更新；櫃台只改同一帳戶的編號時沿用舊值顯示（§3.3）。欄位缺漏、`null`、型別錯、格式不符或狀態不是 `bound` 時**不顯示、不報錯**，也不影響綁定狀態、同步與送單判定。平板解碼綁定時接受「有」或「沒有」`studentCode` 兩種欄位集合，其他未知欄位仍視為無效回應。帳戶編號只是提醒，不是身分驗證，文案不得暗示已驗證本人。

### 3.8 隱私邊界

| 方向 | 內容 |
|---|---|
| 平板 → 雲端 | `enrollmentId`、顯示名稱（人員輸入的文字）、編號提示（v3 起恆為空字串）、訂餐事件（`enrollmentId`、`faceRevision`、`bindingRevision`＋伺服器時間） |
| 雲端 → 平板 | 自己的裝置文件、櫃台心跳時間、自己的綁定（含狀態、已綁的 `studentId` UUID 與 v3 的帳戶編號 `studentCode`）、自己的事件結果 |
| **永不跨通道** | 照片、embedding、相似度分數、影格、診斷 CSV；餘額、價格、交易、命令、學生名冊、其他裝置的資料 |

`studentId` 是不透明 UUID，平板讀得到自己綁定上的值（Rules 無法只遮一個欄位）；它不能拿來讀任何學生資料。帳戶編號不是秘密（Owner 2026-12-09 確認），平板只多知道已綁帳戶的編號，仍讀不到姓名、餘額、交易或名冊。

### 3.9 帳務語意

刷臉訂單就是一筆櫃台持有人帳號建立的 `CreateOrder`：`type: 'order'`、`mealKind: 'bento'`、餐費＝當天菜單價、`paidAmount: 0`、`cashEffect` 無現金、`sourceDevice: 'pc'`、`operatorUid`＝當時持有租約的操作員、`note: '刷臉訂餐'`。學生餘額減餐費（允許負數，沿用既有規則）。取消、更正、撤回都走櫃台既有流程。可追溯：事件 `result.commandId` → `commands/{commandId}`；反向由備註與 `UUIDv5` 對映。

### 3.10 容量估計（不改 P16 容量門檻）

以櫃台開 8 小時、每天 100 筆訂餐估：心跳 1,440 寫＋1,440 次讀回；平板背景輪詢仍每 60 秒（480 次）＋每筆送出前的 station、binding 讀各一次。事件／claim／結果約 300 寫；正常 consumer 每筆約 10–14 文件讀＋交易查詢實際命中（≤51）＋v3 綁定人數查詢實際命中（至少 1），不含既有帳務提交。另有 Rules 存取、listener、poll 與歷史 sweep（常態重大項之一：合計每分鐘最多 5 筆、不掃已終態；8 小時最多掃到 2,400 筆，receipt 和 scope 讀取另計）。新寫入正常約 1,740／日；24 小時心跳 4,320 寫／日。實作需量測正常與堆積日的文件讀／寫和 Rules 相依讀，將基礎量、既有用量、上限場景分列；以增量退避控制 sweep（量測任何日預估合計接近 Spark 50,000 讀／20,000 寫就縮減背景 sweep 而不放寬 TTL、租約或前景對帳）。不改 P16 gate，不承諾背景掃描的固定收斂時間。

### 3.11 v3 部署順序（硬性 gate）

平板解碼綁定時嚴格比對欄位集合；未升級的平板讀到帶 `studentCode` 的綁定會視為無效回應而無法刷臉訂餐（fail closed，不會錯扣，但整台停擺）。因此：

1. EasyOrder #761（本契約 v3）先合併。
2. EasyOrder #763（每人一份）只依賴第 1 步，可獨立實作、合併、部署；不改綁定欄位，與平板版本無關。
3. FaceOrder talented-faceorder#16 合併，且由 Owner 把該版 APK 安裝到每台使用中的平板。它必須同時接受有、無 `studentCode` 的綁定文件。
4. 第 3 步經 Owner 確認後，EasyOrder #762（Rules 與櫃台寫入 `studentCode`）才可合併，之後才部署。因為之後任何從 `main` 的部署都會帶上它，合併本身就受此 gate 限制。`firebase-test` 與 `firebase-production` 各自都要先完成對應平板的第 3 步。
5. **切換作業**：第 3 步安裝後，既有註冊會依 §3.7 第 6 點回到待綁定；應先完成第 4 步的合併與部署，櫃台再開始重綁。若櫃台在第 4 步部署前就重綁，得到的是沒有 `studentCode` 的 `bound` 文件：仍可正常訂餐，只是平板不顯示帳號編號。第 4 步部署後，由櫃台對這些項目再改綁一次（可選同一帳戶）補上編號，這就是對帳步驟。平板不得因綁定缺 `studentCode` 而重設或阻擋訂餐，避免訂餐可用性依賴 #762 是否正確。

若誤序部署：未升級平板無法訂餐，改到櫃台點餐；安裝第 3 步的 APK 後，既有註冊依 §3.7 第 6 點回到待綁定，櫃台重綁後即恢復。

**回退限制**：任一環境已有帶 `studentCode` 的綁定後，EasyOrder 與平板都不能直接退回 v3 之前的版本（舊版嚴格比對欄位，讀不到這些綁定）。優先往前修；要修改環境資料須另外取得使用者核准。

### 3.12 改動橋接行為時的平板端測試

改動四個橋接集合的 Rules、結果碼、時限常數或契約 fixture 時，要在平板 repo 以 `EASYORDER_EMULATOR=1` 執行 `EasyOrderEmulatorContractTest`，並把結果貼在 PR。它用真的平板用戶端打本 repo 這次改動後的 Rules，所以先從本 repo 啟動 `demo-easyorder` 的 Auth 與 Firestore Emulator。本 repo 的 CI 不跑這個測試；測試命令見平板 repo 的[連線層指引](https://github.com/cheerc/talented-faceorder/blob/main/easyorderlink/CLAUDE.md)。

## 4. 維護者設定及復原

### 4.1 建立／停用裝置帳號

1. 開發及自動測試使用 `demo-easyorder` Emulator 與合成資料；整合驗證時，由維護者在 `firebase-test` 的 Firebase console 啟用 Email/Password，若可停用自助註冊就停用。以下是維護步驟，不是部署或正式環境操作的授權。
2. 在 Auth 建立專用平板帳號，取得其 UID；不得共用櫃台 Google 帳號，也不加入 `operators`。在同一 Firebase 專案的 Firestore 建立 `faceDevices/{deviceUid}`：`uid` 等於文件 ID 與 Auth UID，`email` 精確對應 Auth 帳號，`active` 為 `true`，`label` 使用裝置標籤（1–40 字）。
3. 設定平板連線、在平板輸入帳號與密碼。不要把憑證、真實帳號、專案設定或個資放進版本控制、文件、測試 fixture 或交接訊息。櫃台持有租約後，透過綁定頁確認待核准設備的註冊，不因登入完成就允許訂餐。
4. 停用時先將 `faceDevices/{deviceUid}.active` 改為 `false`，必要時再停用 Auth 帳號。停用影響新事件及未進入帳務提交的事件；已開始提交的競賽邊界依 §3.5。

### 4.2 備份與還原

既有帳務備份仍把刷臉訂單當一般 `CreateOrder` 匯出與重播。四個橋接集合不在帳務備份內，不由 receipt 或交易回填事件及核准。從帳務備份復原到新 Firebase 專案後，維護者須重新建立裝置 Auth 帳號及 `faceDevices`，讓平板以新的 UID 登入，重新建立 pending 綁定並由櫃台確認；心跳由有效 consumer 重新建立。若在原專案切換資料集，舊 claim 不得沿用到新資料集：依 dataset 圍欄僅保留待核對，不重新派送已 claim 的事件。照片及 embedding 不靠帳務備份移轉；平板無本機移轉資料時重新註冊。
