# EasyOrder 工作指引

晚餐櫃台訂餐與現金帳的雲端正式版（React + Vite + Firebase），另由 Android 平板 [talented-faceorder](https://github.com/cheerc/talented-faceorder) 刷臉送單。這是簡單的小系統，取捨時優先用減法（好維護、簡單、低成本）；減法不凌駕 Rules 授權邊界、下面的「資料相容」與「安全與操作邊界」，以及 [`REVIEW.md`](REVIEW.md) 的 🔴 項目。本檔是工作指引，不能代替 Rules、CI 或權限控管。

## 先讀哪裡

只讀和這次變更有關的那一列，不整包載入。

| 要做的事 | 先讀 |
|---|---|
| 帳務、命令、Rules、租約、備份 | [後端 spec](docs/superpowers/specs/2026-10-13-free-production-backend-spec.md) 對應章節，再讀它連到的功能契約 |
| 平板串接（四個橋接集合、consumer） | [刷臉訂餐契約](docs/superpowers/specs/faceorder-handoff-spec.md) 與下面「跨 repo」 |
| 前端程式、測試命令 | [`frontend/CLAUDE.md`](frontend/CLAUDE.md)；改畫面再讀 [UI 規範](docs/FRONTEND-UI-STYLE.md) |
| `firestore.rules`、`scripts/`、CI workflow | 對應的 spec 章節，再讀 [`frontend/CLAUDE.md`](frontend/CLAUDE.md)（改根目錄檔案時不會自動載入） |
| 部署、備份、還原 | [部署指南](docs/ops/DEPLOYMENT-GUIDE.md)、`docs/ops/` 的 runbook |
| 為什麼當初這樣決定、什麼還不能做 | [決策紀錄](docs/decisions.md) |
| 目前部署到哪、還有什麼待辦 | [目前狀態](docs/STATUS.md)；程式版本以 `git log` 和 Deploy workflow 的 run 為準 |
| commit、開 PR、審查、合併 | [CONTRIBUTING.md](CONTRIBUTING.md)；reviewer 另讀 [REVIEW.md](REVIEW.md)（兩份都不會自動載入，派工時要明說） |

## 資料相容（不要改壞既有資料）

雲端已有的資料和已匯出的備份，永遠要能被新版讀取、重播、還原。唯一例外是使用者決定、並寫進[決策紀錄](docs/decisions.md)的項目。

1. **帳本只增不改**：命令、收據、日結版本、補登標記、關帳後補記、使用權事件寫入後不改不刪。交易只能經命令更正或作廢，錯帳用新的命令修正。
2. **命令種類與 payload 只擴充**：畫面拿掉某個功能時，保留它的命令、Rules 分支、收據解碼與備份重播。改 payload 時，新寫入可以只收新形狀，讀取與重播必須同時接受舊形狀。
3. **文件新欄位一律可缺**：舊文件沒有該欄位時照常讀取、使用、備份，並有測試證明。
4. **不改已寫入資料的識別字**：集合名、欄位名、命令種類、CSV 欄名都不改；要換說法只改畫面文字。
5. **金額只有一套算式**：貢獻值與應有現金照 spec §7；Rules、前端、報表、備份用同一口徑，不新增第二套，也不提供直接指定餘額的入口。
6. **只接受已知的舊形狀**：解碼與重播遇到未知、損毀或不相容的資料要拒絕並停下（fail closed），不為了讀得進去而放寬檢查。
7. **動到以上任一項的 PR**：資料在備份範圍內時（新增或改變命令種類一定算），同時更新 `frontend/src/firebase/cloudBackup.ts` 的解碼／重播和 `cloudBackup.spec.ts`；並在 PR 寫明舊資料怎麼讀、Rules 與前端的部署順序、回退後會怎樣。

## 規格和程式不一致時

不預設哪一邊是對的，也不要順手改任何一邊。查清兩邊各自的理由（決策紀錄、`git log -S`、測試），列出位置、差異、影響和建議，交給使用者決定；決定後同一個 PR 改好該改的那邊，並記進決策紀錄。

## 安全與操作邊界

- agent 測試只用 `demo-easyorder` Emulator 與合成資料。Production credentials、資源、bootstrap 及正式 smoke test 由使用者在自己的電腦操作。agent 不接收或寫入正式 secret。
- 部署 target 只有 `firebase-test`、`firebase-production`（不同 Firebase 專案）：
  - `firebase-test`：agent 可自行以 `gh` 觸發並核准 `Deploy to Firebase` workflow，或用 repo 的非互動 firebase-test 本機入口。開始前先在對話告知 target、commit 與方式，不必等回覆。
  - `firebase-production`：由使用者在本機部署；或使用者在當次對話明確要求時，由 agent 觸發 workflow，回報 run URL、target、commit，並在使用者對該次 run 明確允許後才核准。不得推定或延用前一次允許。
- 不論哪個環境，都不得以模擬終端或代輸入確認字串繞過互動確認。
- 功能完成、部署、使用者實機驗收是三件事，分開回報；skipped、pending、未執行都不能寫成通過。
- 不碰 payroll、billing／Blaze。Android 只限[刷臉訂餐串接](docs/superpowers/specs/faceorder-handoff-spec.md)，自用研究、非商業、不上架。
- 本 repo 是公開的。任何環境的憑證、API key、service account 檔案與正式設定都不提交；真實姓名、餘額、紙本／Excel、瀏覽器截圖或其他個資也不提交。
- 不可自行推進下一階段。待做、未啟動、暫緩的項目（含 `firebase-production` 啟用與真實資料營運），只有使用者明確授權才能開始；文件把它列出來、歷史紀錄或舊的 setup／deploy 命令，都不是授權。
- 開工先看 `git status --short --branch`，保留既有未提交變更，不用 reset／checkout 覆寫。

## 跨 repo（FaceOrder 平板）

契約的唯一來源在本 repo，平板 repo 只釘住一個 commit。改到四個橋接集合、結果碼、時限常數或 `contract-v*.json` 時：

1. 先改契約與 fixture（本 repo），經使用者同意後再改兩邊程式。
2. fixture 兩邊逐位元相同；平板 repo 的 CI 會比對。
3. 新欄位要讓已安裝的舊平板與已開著的舊櫃台分頁都不會壞；部署順序寫在契約 §3.11。

## High-Risk 範圍

符合下面任一項的 PR 就是 High-Risk：出錯會影響錢、授權或既有資料，需要更嚴格的獨立審查。開 PR 或派工時先對照這一節；審查標準見 [`REVIEW.md`](REVIEW.md)，由誰審查、誰合併依 [CONTRIBUTING.md](CONTRIBUTING.md#合併)。

**看路徑**，改到以下檔案就算：

| 範圍 | 路徑 | 風險 |
|---|---|---|
| 帳務與命令 | `frontend/src/domain/**`、`frontend/src/firebase/**` | 餘額或現金算錯、重複收款、結果未知卻當成失敗重送 |
| Rules、登入與使用權 | `firestore.rules`、`firestore.indexes.json`、`frontend/src/auth/**`、`frontend/src/providers/**`、`frontend/src/appMode.ts` | 授權放寬、兩台裝置同時操作、缺設定時沒有停下 |
| 備份、還原與資料維護 | `frontend/src/firebase/cloudBackup*.ts`、`frontend/src/maintenance/**`、`scripts/easyorder-data-maintenance.mjs` | 舊資料或已匯出的備份讀不回來 |
| 平板橋接 | `frontend/src/domain/faceBridge.ts`、`frontend/src/firebase/faceBridgeRepository.ts`、`frontend/src/firebase/faceOrderConsumer.ts`、`frontend/src/hooks/useFaceOrderConsumer.ts`、`frontend/src/firebase/__tests__/fixtures/faceBridge/**`、`docs/superpowers/specs/faceorder-handoff-spec.md` | 已安裝的平板或已開著的櫃台分頁壞掉、送錯帳戶 |
| 部署、機密與 CI | `deploy.sh`、`firebase.json`、`vercel.json`、`frontend/index.html`（CSP）、`.github/workflows/**`、`.github/actions/**`、`scripts/**` | 正式環境被誤部署、機密外洩、CI 檢查被削弱 |

**看行為**，路徑不在上表也算：

- `frontend/src/` 其他檔案（例如 `App.tsx`、`components/`、`hooks/`、`store/`）中，改到送出、防連按、結果未知的復原、金額計算、缺設定時停下或登出清除資料的部分。
- 刪除、放寬或略過上述範圍的測試或 CI 檢查，包含改測試、型別與 lint 的設定檔。

**不列入**（即使路徑在上表）：純版面、樣式與文案，不改規則的文件，只新增測試。無法確定時，視為 High-Risk。

## 文件

- 一件事只寫一處，其他地方用連結。命令與路徑寫之前先核對存在；`node scripts/check-docs.mjs` 會檢查連結、錨點與路徑。
- 本檔、`frontend/CLAUDE.md` 和規格只寫現在的規則，不寫日期、PR 編號、階段代號、進度或測試數字。
- 每份 `CLAUDE.md` 不超過 24 KB（24,576 bytes），`check-docs.mjs` 會擋；快滿時把細節移到規格或子目錄的 `CLAUDE.md`，不刪安全規則。
- 規格寫系統現在怎麼運作；為什麼這樣決定寫進[決策紀錄](docs/decisions.md)；做了什麼留在 PR；執行計畫與派工 brief 只放 `plan/*` 分支，不併入 `main`，完成後連同分支刪除。
- 規格的章節編號被程式註解引用，刪內容可以，不重新編號。
- 各層 `CLAUDE.md` 是串接補充，子目錄那份不會蓋掉本檔。只有穩定且該區域專屬的規則，才新增子目錄的 `CLAUDE.md`。
