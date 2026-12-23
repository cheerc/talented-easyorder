# Rules 存取次數與 expression 預算

`firestore.rules` 有兩道各自獨立的上限：一次請求的文件存取次數，以及每份文件規則的 expression 數。本檔記錄有逐項盤點的命令用掉多少（`RecordBackup`、`StartBackfill` 沒有，容量模型用上限 20）、還剩多少，以及改 Rules 時要守的排法。各節標題被 spec、Rules 註解與容量測試引用，改名前先搜尋引用。

容量模型用的逐命令次數在 [`cloudCapacity.spec.ts`](../../frontend/src/firebase/__tests__/cloudCapacity.spec.ts) 的 `P05_COMMIT_ACCESS_CALLS`；改存取次數時兩邊一起改。

## 量法

**存取次數（靜態盤點，不是執行期計數；Emulator 沒有逐次計數器）**

- Rules 裡每個 `get`、`exists`、`getAfter` 都算一次；同一路徑再讀也另計，不扣快取。前端 SDK 的 `tx.get()` 不算在寫入規則裡。
- SDK 對「transaction 讀了但沒寫」的文件會在 commit 加 `VerifyMutation`：租約那份多讀一次 operator（+1），operator 那份不讀（+0）。
- 上限：單一寫入 10 次、整筆請求 20 次。
- 讀取 RPC 自己的授權讀取另外計費，不併入下面的整筆數字。

**expression 餘裕（probe）**

- 在單一規則條件開頭插入 N 個 `1 == 1 &&`，對一個既有的 Emulator 正向案例二分，找出通過與失敗的分界。下文的 `+11` 表示插 11 個仍通過、12 個失敗。`EASYORDER_TEST_RULES_PATH` 可讓測試改用 probe 版的 Rules。
- 1,000 expression 上限是**每份文件的規則各自計算**，不是整筆 commit 合計。
- 約 +93 到 +97 的失敗通常是 Rules 編譯邊界（`Expression is too complex to evaluate safely`，測試沒有執行），不是執行期上限。
- 被拒絕的負向案例 log 裡常出現上限診斷；「拒絕且資料不變」不代表每個防護條件各自在上限內。

## 目前餘裕

各列是該探測點最後一次量到的值。之後的 Rules 改動（`DeleteStudent`、供應商便當清單等）沒有把舊探測點全部重量，**要在某條規則加檢查前先重量**。

| 規則 | 案例 | 餘裕 |
|---|---|---:|
| command create | 寫入 `CreateStudent` 的收據鏈（P14 匯出重播） | **+3** |
| day update（`dayWriteCommand`） | 今日 `CreateOrder`（`P08.8`） | **+11** |
| transaction create | 補登訂餐（`P11c2a.14`） | +17 |
| command create | 每種交易更正命令（`P10.17`） | +19 |
| command create | 退款最大 payload（`P09b.9`） | +19 |
| command create | `SetDayMenu` 直接指定供應商（`P07.8`） | +19 |
| command create | 今日 `CreateOrder`、補登訂餐 | +20 |
| `dataHead` update | `RecordBackup` 收據（其他命令約 +95，不要拿它當整條規則的餘裕） | +41 |
| `vendors` update | `SaveVendor` 改成十個便當 | +20 |
| day update | `SetDayMenu` 沿用前一日（`P07.9a`） | +23（量測後 `validVendorCore` 又多了 2–6 個 expression） |
| transaction create | 今日 `CreateOrder` | +43 |
| student update | 任意別名數的訂餐、繳費、更正 | +52 |

## P05 — EnsureDay、CreateOrder、CreatePayment

### EnsureDay

| 寫入文件 | Rules 存取 | 小計 |
|---|---|---:|
| `commands/{commandId}` create | operator、租約、head 前後、day `exists`／`getAfter` | 6 |
| `system/dataHead` update | 命令 `getAfter`、`exists` | 2 |
| `days/{dayId}` create | 命令 `getAfter`、`exists` | 2 |
| 租約 `VerifyMutation` | operator `get` | 1 |
| **整筆** | 單一寫入最多 6 | **11/20** |

讀取 RPC 授權讀取：7。

### CreateOrder 與 CreatePayment

| 寫入文件 | Rules 存取 | 小計 |
|---|---|---:|
| `commands/{commandId}` create | operator、租約、head／day／student 前後、transaction `getAfter`／`exists` | 10 |
| `dataHead`、day、student、transaction 各一 | 每份：命令 `getAfter`、`exists` | 8 |
| 租約 `VerifyMutation` | operator `get` | 1 |
| **整筆** | 單一寫入最多 10 | **19/20** |

讀取 RPC 授權讀取：11。過去日的補登交易多查一次補登標記，整筆 20（[後端 spec §6.3](../superpowers/specs/2026-10-13-free-production-backend-spec.md)）。

## P06 student write budget

`CreateStudent`／`EditStudent`／`SetStudentStatus` 各寫命令、`dataHead`、一份學生文件。中央命令規則 6（operator、租約、head 前後、student 前後）＋兩個投影各 2 ＋租約 `VerifyMutation` 1＝**11/20**，單一寫入最多 6。`CreateStudent` 後來加寫 `studentCodes`，次數見下一節。

學生完整 schema（含別名）只在學生文件的規則檢查一次；中央命令規則只比對 payload 與 `getAfter(student)`，重複檢查會超過 1,000 expression。

## P06b student stable keys and changeable code write budget — static design & call graph

| 命令 | 中央命令規則 | 投影規則 | `VerifyMutation` | 整筆 | 單一寫入最多 |
|---|---:|---:|---:|---:|---:|
| `CreateStudent`（學生＋`studentCodes`） | 8 | 6 | 1 | **15/20** | 8/10 |
| `ChangeStudentCode`（學生、建新代號、刪舊代號） | 10 | 9 | 1 | **20/20** | 10/10 |
| `EditStudent`／`SetStudentStatus` | 6 | 4 | 1 | **11/20** | 6/10 |

`ChangeStudentCode` 兩個上限都用滿，不能再加任何存取。

刪舊代號時 `request.resource` 是 null，規則從 `getAfter(student).lastCommandId` 找到授權命令（3 次存取：學生 `getAfter`、命令 `getAfter`、命令 `exists`），不信任 client 傳入的 ID。

## P07 day/vendor write budget

每個命令寫命令收據、`dataHead`、一份供應商或營業日文件。

| 命令 | 中央命令規則 | 投影規則 | `VerifyMutation` | 整筆 | 單一寫入最多 | 讀取 RPC |
|---|---:|---:|---:|---:|---:|---:|
| `SaveVendor`／`RemoveVendor` | 6 | 4 | 1 | **11/20** | 6/10 | 7 |
| `SetOpeningCash` | 6 | 4 | 1 | **11/20** | 6/10 | 7 |
| `SetDayMenu` 直接指定供應商 | 7 | 4 | 3 | **14/20** | 7/10 | 9 |
| `SetDayMenu` 沿用前一日 | 6 | 7 | 5 | **18/20** | 6/10 | 11 |

沿用路徑的投影規則含 `dataHead` 規則讀一次來源日（`headInheritedMenuSourceDay`）。

移動的原因：同一條 day 規則放不下目標日、完整來源日與供應商三項檢查（超過 1,000 expression）。`dataHead` 是每個命令 commit 必寫的文件，三個寫入同屬一個原子 commit，任一拒絕整筆就拒絕。Rules 無法證明引用的來源日是最新的可用菜單，這由 repository 分頁與 `expectedRevisions.headSeq` 負責。

## P09a cloud payments and counter cash movement — budget and probe receipt

[契約](../superpowers/specs/2026-10-16-cloud-payments-cash-contract.md)。

| 命令 | 中央命令規則 | 投影規則 | `VerifyMutation` | 整筆 | 單一寫入最多 |
|---|---:|---:|---:|---:|---:|
| `CreateCashMovement`（`dataHead`、day、新 transaction；不寫學生） | 8 | 6 | 1 | **15/20** | 8/10 |

- 新分支放在各 `||` 鏈最後，既有命令在走到它之前就停了；加這個分支時只有命令規則少 1 個探測單位。
- 表中是今日收支。補登日另在命令與 transaction 規則各查一次補登標記（見 [P11c2a](#p11c2a--gap-day-backfill--budget-and-probe-receipt)），這條路徑沒有另外盤點總數。
- transaction 文件用一個 24 鍵的 map 等式比對，不逐欄比：逐欄版本讓命令規則沒有餘裕。
- 最大 payload（`P09.8`）餘裕：day +39、transaction create +95、命令 +29、`dataHead` +80 以上。
- Mutant：改掉任一個期望欄位（`sourceDevice`），七個正向案例就失敗。

## P09b account refund — budget and probe receipt

[契約](../superpowers/specs/2026-10-16-cloud-refund-contract.md)。

| 命令 | 中央命令規則 | 投影規則 | `VerifyMutation` | 整筆 | 單一寫入最多 |
|---|---:|---:|---:|---:|---:|
| `CreateRefund`（`dataHead`、day、student、新 transaction） | 10 | 8 | 1 | **19/20** | 10/10 |

- `day.totals` 固定 8 個鍵（含 `accountRefunds`）；`validDayAdvance` 用整個 map 等式比對不變的合計，逐鍵版本會把訂餐的 day 餘裕壓到 +1。
- 最大 payload（`P09b.9`）餘裕：day +37、transaction create +95、student +88、命令 +19、`dataHead` +80 以上。
- Mutant（`cloudRefund.spec.ts`）：金額上限、`accountRefunds` 增加、學生餘額扣減、`cashEffect`、reason 一致、學生 diff 範圍、`studentId` 綁定都被測試抓到。day 狀態檢查在退款投影裡是重複防護（`affectedKeys` 與命令規則已擋）。

## P10a transaction mutations — budget and probe receipt

[契約](../superpowers/specs/2026-10-16-cloud-transaction-mutations-contract.md)。`CorrectTransaction`、`VoidTransaction`、`CancelKeepDeposit`、`CancelRefund`、`Undo`。

| 情況 | 中央命令規則 | 投影規則 | `VerifyMutation` | 整筆 | 單一寫入最多 |
|---|---:|---:|---:|---:|---:|
| 學生交易（`dataHead`、day、student、既有 transaction） | 10 | 8 | 1 | **19/20** | 10/10 |
| 櫃台收支（`__cashier__`，不寫學生） | 8 | 6 | 1 | **15/20** | 8/10 |

### Command dispatch rewrite

- `allow create` 呼叫 `validCommandCreate(commandId, command)`，只綁一次 `let kind = command.kind`；前面每個分支只花一次比較，不重查 `request.resource.data`，排在後面的更正分支才留得在 1,000 expression 內。
- `validTransactionMutationCommon` 不重查既有不變量已保證的項目：kind、`transactionId`／`dayId` 格式與 go-live（建立時已驗）、`txAfter.lastCommandId`（transaction 規則要求）、學生路徑的 `type != 'expense'`。

餘裕（最大 payload 與各正向案例）：命令 +19（`P10.17`、`P10.12`）、transaction update +96、`dataHead` +95。day 與 student 的數字在先建單的案例裡受建單那一步限制。

Mutant（`cloudTransactionMutation.spec.ts`）：`cashEffect`、reason 一致、學生餘額與日合計的差額算式、只限今日的取消與復原、只限建立者、指名建立命令、固定復原理由、只能取消訂餐、更正必須有變更、繳費更正下限、退款更正不得變負債、保留訂金清菜單快照，都被抓到。存活的都是重複防護：`Undo` 要求 revision 1、命令規則的 `status == 'active'`、transaction revision 遞增、`expectedRevisions.student`。「支出保持方向」在正向路徑有餘裕，但拒絕路徑是撞到 1,000 上限而拒絕，沒有單獨證明。

## P10b opening correction — budget and probe receipt

[契約](../superpowers/specs/2026-10-17-cloud-opening-correction-contract.md)。

| 命令 | 中央命令規則 | 投影規則 | `VerifyMutation` | 整筆 | 單一寫入最多 |
|---|---:|---:|---:|---:|---:|
| `CorrectOpening`（`dataHead`、student、期初日） | 8 | 6 | 1 | **15/20** | 8/10 |

- day 檢查是 `days/{dayId}` 上**獨立的 `allow update`**（`dayOpeningCorrectionCommand`），不是 `dayWriteCommand` 的新分支：後者讓訂餐的 day 路徑少 1 個單位。
- 最大 payload（`P10b.7`）餘裕：命令 +68、student +83、day +96、`dataHead` +95。
- Mutant（`cloudOpeningCorrection.spec.ts`）：日期與學生綁定、零現金效果、reason、payload 鍵集、day revision、新期初物件、餘額算式、變更鍵、before／after 綁定都被抓到。day 狀態、note 長度、revision 遞增三項是重複防護。

## P11 day close — budget and probe receipt

[契約](../superpowers/specs/2026-10-17-cloud-day-close-contract.md)。

| 命令 | 中央命令規則 | 投影規則 | `VerifyMutation` | 整筆 | 單一寫入最多 |
|---|---:|---:|---:|---:|---:|
| `CloseDay`／`ReopenDay`（`dataHead`、day、settlement n；n > 1 多讀 n−1） | 8 | 6 | 1 | **15/20** | 8/10 |

本節與下兩節關帳、補開帳的 `VerifyMutation` 只計租約那份；transaction 讀了但沒寫的其他文件（前一版日結、補登標記、對齊日）沒有盤點。`CloseDay` 加了補登日檢查後的次數見 [P11c3](#p11c3--aligned-close-of-a-back-filled-day--budget-and-probe-receipt)。

- 命令分支**巢狀在 `validCommandCreate` 最後一個 operand 內**，不新增頂層 `||`：頂層多一個 operand，之前的每種命令都少 1 個單位。不要改成三元式，格式錯誤的命令會變成可重試錯誤而不是拒絕。
- day 檢查用獨立的 `allow update`（`dayCloseCommand`）；settlement 版本只能建立（`settlementCreateCommand`，整份文件等於推導出的 map），不可改刪。
- 最大 payload（`P11.9`）餘裕：命令 +52、`dataHead` +95、day +96、settlement +96。
- Mutant（`cloudDayClose.spec.ts`，26 項）：20 項被抓到。6 項是重複防護：`targets.settlementRevision == last + 1`、`dayId` 日期格式、命令規則的 day 狀態（開帳／重開各一）、`openingCash is int`、day 規則的前狀態。

## P11 backfill opening — budget and probe receipt

`BackfillOpeningCash`（容量模型稱 P11b）。[契約 §10](../superpowers/specs/2026-10-17-cloud-day-close-contract.md#10-補開帳backfillopeningcash)。

| 命令 | 中央命令規則 | 投影規則 | `VerifyMutation` | 整筆 | 單一寫入最多 |
|---|---:|---:|---:|---:|---:|
| `BackfillOpeningCash`（`dataHead`、day） | 6 | 4 | 1 | **11/20** | 6/10 |

- day 檢查是第三個獨立的 `allow update`（`dayBackfillOpeningCommand`）；「早於台北今天」寫成 `dayId 00:00Z + 24h <= request.time + 8h`。
- 最大 payload（`P11.17`）餘裕：命令 +70、`dataHead` +95、day +96。
- Mutant：持有者與 envelope、日期早於今天、go-live、金額範圍、reason、day 投影欄位與變更鍵都被抓到。day 狀態與開帳欄位為 null 在命令、day 兩條規則各有一份，只拿掉一份仍擋得住。

## P11c1 — SetOpeningCash optional reason — budget and probe receipt

[契約 §11](../superpowers/specs/2026-10-17-cloud-day-close-contract.md#11-p11c1-帳務異常與開帳差額原因)。存取次數同 P07 的 `SetOpeningCash`。

- payload 只收 `{openingCash}`（命令 `reason == null`）或 `{openingCash, reason}`（理由 1–500 且與命令一致）。
- 「有差額要填理由」由畫面與寫入程式要求；Rules 查不到上一個關帳日。
- 餘裕：命令 +70（500 字理由 +62）、`dataHead` +95、day +80。
- Mutant：理由驗證、理由一致、兩種形狀的鍵集都被抓到。

## P11c2a — gap-day backfill — budget and probe receipt

`StartBackfill` 與 `backfillDays/{dayId}`。[契約 §12](../superpowers/specs/2026-10-17-cloud-day-close-contract.md#12-p11c2a-回填斷層日startbackfill)。

- `validTransactionDay(dayId, day)` = 台北今天，或 `exists(backfillDays/{dayId})`。今日寫入在第一個 operand 就短路，不多讀文件。已關帳的日子由每個呼叫端自己的 `status in ['open', 'reopened']` 擋；有標記的日子重開後可繼續補登。`CreateRefund`、`Undo`、`CancelRefund` 只限今日。
- `StartBackfill` 寫命令、`dataHead`、`backfillDays` 三份；逐項次數沒有另外盤點，容量模型用上限 20。`backfillDays` 只能建立，不可改刪。
- 不要在 `validTransactionPayload` 再查一次日期：`validTransactionDoc` 已固定 `businessDate`，重查在補登路徑多花 14 個 expression。
- 餘裕：補登訂餐 transaction create +17、命令 +20、day +11；補繳費 transaction create +57；`StartBackfill` 命令 +69、`backfillDays` create +96。
- Mutant：未關過帳的條件、標記存在、`backfillDays` 不可改刪、只能標記過去日、理由綁定都被抓到。第二次標記同一天本來就被 `update` 規則拒絕，所以 `!exists` 不算 mutant。

## P11c3 — aligned close of a back-filled day — budget and probe receipt

[契約 §14](../superpowers/specs/2026-10-17-cloud-day-close-contract.md#14-p11c3-回填日關帳對齊)。補登日的 `CloseDay` 必須帶 `alignWithDayId` 且沒有差額。

| 情況（settlement n > 1） | 中央命令規則 | 投影規則 | `VerifyMutation` | 整筆 | 單一寫入最多 |
|---|---:|---:|---:|---:|---:|
| 一般日 | 8 | 7（day 規則多查一次補登標記） | 1 | **16/20** | 8/10 |
| 補登日且指定對齊日 | 9（多讀對齊日） | 7 | 1 | **17/20** | 9/10 |

`ReopenDay` 不查補登標記也不讀對齊日，靜態次數是 15；容量模型沿用 `CloseDay` 的 17 當上界。

- 標記與 payload 形狀的連動放在 day 規則（`dayCloseCommand`），不放命令規則：放命令規則多花 3 個單位。
- Rules 無法證明沒有更近的開帳日，`null` 是否屬實也查不到；由寫入端掃描與異常頁把關。
- 餘裕：一般關帳命令 +52、對齊關帳命令 +36、day／settlement +96、重開後再關帳命令 +20。
- Mutant：實點等於應有、對齊日金額相符且已開帳、對齊日較晚、標記連動、寫入端與備份重播的檢查都被抓到。兩項等價：`validTaipeiDate` 換成 `is string`、備份重播拿掉 `align > dayId`（payload schema 先擋）。

## P11c4a — post-close entry — budget and probe receipt

[契約 §15](../superpowers/specs/2026-10-17-cloud-day-close-contract.md#15-p11c4-關帳後補記recordpostcloseentry)。`RecordPostCloseEntry` 只寫 `dataHead`、命令與一份不可改的 `postCloseEntries/{entryId}`（ID 等於命令 ID）。

| 命令 | 命令規則 | head | entry | 整筆（含 `VerifyMutation` 1） | 單一寫入最多 |
|---|---:|---:|---:|---:|---:|
| `RecordPostCloseEntry` | 6 | 2 | 2 | **11/20** | 6/10 |

- Rules 的 `trim()` 只去掉 ASCII U+0000–U+0020。全形空白等理由 Rules 會收，所以收據、讀取與備份驗證**不可更嚴**，否則一筆不能改的紀錄會卡住整個備份。
- 餘裕（20,000 元、500 字理由，`P11c4.3`）：命令 +64、`dataHead` +95、entry +96。
- Mutant：已關帳、settlement 版次、金額上限、方向、before 固定、go-live、理由一致與非空白、`entryId == commandId`、entry 只能經命令建立都被抓到。備份端有些檢查單獨拿掉仍存活，是因為收據語意驗證與重播比對另有一層。

## P12b — report-action head-only writes and Rules probe receipt

`RecordExport`、`RecordPrint` 只寫 `dataHead` 與命令。

| 命令 | 命令規則 | head | 整筆（含 `VerifyMutation` 1） | 單一寫入最多 |
|---|---:|---:|---:|---:|
| `RecordExport`／`RecordPrint` | 4 | 2 | **7/20** | 4/10 |

- payload 只是稽核資料；規則固定空 targets、日期範圍最多 31 天、`sourceSeq` 不超過寫入前的 `head.seq`、零現金效果。
- 最大 payload 餘裕：`RecordExport` 命令 +50、`RecordPrint` 命令 +44、`dataHead` +95。
- Mutant：來源序號、範圍綁定、actor、時間、head 前後綁定逐一拿掉後，畸形命令會被接受，證明拒絕不是只靠 expression 上限。

## P13c1 — accessEvents Rules budget

| 操作 | Rules 存取 |
|---|---|
| 換 `epoch` 的租約更新（取得、接手、釋放） | 3：operator `get`、`accessEvents/{epoch}` 的 `exists` 與 `existsAfter` |
| 續約 | 1：operator `get` |
| `accessEvents` create | 3：operator `get`、租約 `get`、租約 `getAfter` |

`!exists` 與 `existsAfter` 要一起：只用 `existsAfter`，一筆舊事件也會成立。接手仍在線的租約（`holderUid != request.auth.uid`）是一般 `takeover` 事件，次數不變。餘裕：租約更新 +93、事件 create +97（編譯邊界）。

## P16x — alias validation only when the aliases change

`validStudentUpdate` 只在別名有變時逐一驗別名（建立時、改別名時仍全驗），`validStudentAdvance` 用不含別名內容的 `validStudentCore`。原本學生規則跑兩次完整別名檢查，三個以上別名就讓訂餐、繳費超過 1,000 expression。student update 餘裕不再隨別名數變動（+52）；命令規則 +13（十個 100 字別名）。存取次數不變。測試在 `cloudRulesMatrix.spec.ts`，可用 `-t` 單獨當 probe 案例。

## P16c — every list query needs a limit of at most 500

每個可列出的集合都是 `allow list: if listWithinLimit() && <讀者檢查>`。寫入規則與命令語意不變；list 規則多 1 個 expression（`RecordBackup` 匯出的 `commands` list 餘裕 +96）。

## Student delete P1 — `DeleteStudent` (terminal tombstone)

[後端 spec §5、§6](../superpowers/specs/2026-10-13-free-production-backend-spec.md)。

| 寫入 | 次數 |
|---|---:|
| `commands/{id}` create（`commandHolder` 2、head 2、student 2、舊代號 `get` 1、`existsAfter` 1） | 8 |
| `dataHead` update | 2 |
| `students/{id}` update | 2 |
| `studentCodes/{oldCode}` delete | 3 |
| 租約 `VerifyMutation` | 1 |
| **整筆**（單一寫入最多 8/10） | **16/20** |

- 分支放在 `validCommandCreate` 最後，不新增頂層 `||`；`studentWriteCommand` 用 `before.status != 'deleted'` 讓刪除成為終態。
- expression 沒有用 probe 重量；依據是訂正、期初、退款、學生與 matrix 套件照常通過。

## Vendor bento list P2 — `menuItems` on `vendors` and SaveVendor

[供應商契約](../superpowers/specs/2026-10-15-cloud-day-vendors-contract.md)。存取次數不變（沒有新的 `get`／`exists`／`getAfter`）。

- `validVendorCore` 收舊的 10 欄或含最多 10 個便當的 11 欄。`exactMap` 只是 `hasOnly`，鍵是否存在靠 size 加欄位存取決定。
- 逐項檢查只在 `vendors` 寫入時付出（`validVendor`、`validVendorUpdate`）；清單沒變就不重驗，before 也不重驗。沒有這個捷徑時，`RemoveVendor` 從八個便當起、`SaveVendor` 改清單從九個起超過 1,000 expression。
- `validVendorMenuItem` 不寫 `item is map`（非 map 的值沒有 `name` 欄位，本來就會拒絕），省下的 expression 是必要的。
- 已知限制：Rules 視 `90` 與 `90.0` 相等，持租約者的原始寫入可在未變的清單裡存成整數值的 double；沒有現金效果（`SetDayMenu` 自己檢查 `price is int`）。
- 餘裕：改成十個 100 字便當 +20；刪除或原樣保存滿清單 +80 以上。`SetDayMenu` 兩條路徑指向滿清單供應商仍能 commit（`cloudCommands.spec.ts` P2.7／P2.8）。
