# Repository guidance

## 開始與交接

- 先看 `git status --short --branch`、branch 與近期 log；保留所有既有未提交變更，不用 reset／checkout 覆寫。再讀 [正式後端交接](docs/DEVELOPMENT-HANDOFF.md) 的目前接手點，以及本次最新使用者授權。handoff 是後端續作權威；歷史 receipt、舊 setup/deploy 指令都不是新授權。不可自行推進下一 phase。
- 設計原則：這是簡單的午餐訂餐系統，不是企業系統，取捨時優先用減法（好維護、簡單、低成本）；此原則不凌駕下方「安全與操作邊界」、Rules 授權邊界及 [`REVIEW.md`](REVIEW.md) 的 🔴 項目。
- 本 repo 只開發雲端正式版；PC POS prototype 已移除（#709，tag `pc-pos-prototype-final`，歷史在 git）。功能完成、部署、使用者營運驗收是不同 gate。部署 target 只有 `firebase-test`、`firebase-production`（不同 Firebase 專案／資料庫）；本機與 CI 測試只用 `demo-easyorder` Emulator。PR 必須如實記錄 revision、驗證範圍與未執行項目。

## 安全與操作邊界

- agent 測試只用 `demo-easyorder` Emulator 與合成資料。Production credentials、資源、bootstrap 及正式 smoke test 由使用者在自己的電腦操作；deploy：`firebase-test` 由 agent 自行以 `gh` 觸發並核准 GitHub `Deploy to Firebase` workflow，或以 repo 提供的非互動 firebase-test 本機部署入口執行；開始前先在對話告知使用者 target、commit 與方式，不必等回覆。不得以模擬終端或代輸入確認字串繞過互動確認。`firebase-production` 由使用者在本機部署，或在使用者於當次對話明確要求時由 agent 以 `gh` 觸發 workflow，並在使用者對該次 run 明確允許後才以 `gh` 核准；核准前先回報 run URL、target 與 commit，不得自行推定或延用前一次允許。agent 不接收或寫入正式 secret。
- 不碰 payroll、billing／Blaze；Android 只限 [FaceOrder 刷臉訂餐串接](docs/superpowers/specs/faceorder-handoff-spec.md)，用途為自用研究、非商業、不上架。文件中舊的 Firebase setup／deploy 命令不代表可用於正式環境或已獲授權。
- 不提交真實姓名、餘額、紙本／Excel、瀏覽器截圖或其他個資。`CLAUDE.md` 是工作指引，不是 Rules、CI、permission 或 security control 的替代品。

## 文件與 context

- [後端 spec](docs/superpowers/specs/2026-10-13-free-production-backend-spec.md) 是後端契約來源；[後端計畫](https://github.com/cheerc/talented-easyorder/blob/d663ee71e1249737bc306738a53dadae34ed6d36/docs/superpowers/plans/2026-10-13-free-production-backend-plan.md)已自 repo 移除，連結只供追溯；決策理由、暫緩與未啟動項目見[決策紀錄](docs/decisions.md)。2026-12-23 移除的歷史驗證紀錄看[固定版本](https://github.com/cheerc/talented-easyorder/blob/999169a5f4e2e2a07fed1a1e8cdb6704f0f1b89d/docs/ops/free-production-evidence.md)。當前接手與授權看 handoff，不在本檔複製進度、數字、schema 或公式。
- `main` 只保留 spec（`docs/superpowers/specs/`）與現行文件；執行計畫、派工 brief 只放在 `plan/*` 分支，完成後連同分支刪除，不併入 `main`（Owner 2026-12-15 決定）。
- 前端接手入口為 [frontend 局部指引](frontend/CLAUDE.md)與 [前端 UI 規範](docs/FRONTEND-UI-STYLE.md)；改 `frontend/` 時再讀。修改 root Rules、scripts 或 CI 時，也要依變更範圍閱讀前端雲端指引及對應 spec，nested 指引不會自動涵蓋 root 檔案。
- 各層 `CLAUDE.md` 指引會串接補充，不是子檔覆蓋父檔；讀／改某區域檔案時載入該區域指引。用 `/context` 的 Memory files 檢查啟動時載入項；nested 指引可按需載入，未必會列在啟動清單。
- 先由變更區域選讀對應 spec、ops 或驗收文件，不整包載入。Markdown 普通連結是導讀，不會自動 import 目標內容；避免複製同一規則到多份文件。
- 文件變更依 repo docs-check 做 arch／adr／area 判斷。文件命令與路徑須核對現況；docs-only 的 diff/link/path 檢查不等同 app 測試。標明 skipped、pending、failed 與未執行，不把 skipped 當通過。

## 常用入口

- Frontend 開發命令、mode 隔離與驗證範圍見 [`frontend/CLAUDE.md`](frontend/CLAUDE.md)；CI gate 見 [CI workflow](.github/workflows/ci.yml)。
- Commit 與 PR 使用中文，並依 handoff 與 repo PR template。
- PR review 的嚴重度、必查與略過項目見 [`REVIEW.md`](REVIEW.md)。它不會自動載入；派 subagent 或另開 session review 時，要明確要求 reviewer 先讀 `REVIEW.md` 與變更區域的 `CLAUDE.md`。
