# 開 PR、審查與合併

commit、PR、審查、合併的規則只寫在這裡。開發環境見 [README](README.md#getting-started)，安全與操作邊界見 [CLAUDE.md](CLAUDE.md)，前端與測試命令見 [frontend/CLAUDE.md](frontend/CLAUDE.md)。

## 分支與 commit

- 從最新的 `main` 開分支，PR 目標也是 `main`。外部貢獻者先 fork。
- 一個 PR 只做一件事，盡量小。
- commit 與 PR 的標題、內文用中文，描述使用者看得到的效果或修正；可加 `docs:`、`fix:` 等前綴，不強制。
- 有對應 issue 時在標題末尾加編號，例如 `日結頁備份後不再誤報「其他裝置已更新資料」（#596）`；squash merge 會用 PR 標題當 commit 標題。

## 程式與測試

- TypeScript 維持 strict，不用 `any`；型別不明時用 `unknown` 加型別檢查，測試假資料用 `Record<string, unknown>`。
- 新功能與行為變更要有測試，且驅動實際入口；沿用附近 `__tests__/` 的寫法。先 commit 會失敗的測試（RED），再 commit 實作（GREEN）；純文件與不改行為的重構除外。
- 不以 skip、停用測試或重開 PR 的方式換取綠燈。

## PR 內文

依 [PR template](.github/PULL_REQUEST_TEMPLATE.md) 填寫，不刪欄位：

- 如實記錄 base／head SHA、對應的 spec 章節或驗收案例、精確命令與結果、RED／GREEN、CI run、已知限制、是否部署。沒跑的就寫沒跑。
- `docs-check: arch=? adr=? area=?`：這次變更有沒有讓規格（arch）、[決策紀錄](docs/decisions.md)（adr）或該區域的 `CLAUDE.md`（area）過期；有就在同一個 PR 更新。環境狀態或待辦改變時更新 [STATUS](docs/STATUS.md)。
- 不複製角色、模型或 effort 等工作流程設定。

## CI

必跑項目以 [CI workflow](.github/workflows/ci.yml) 為準。

- **只改文件的 PR**：所有變更都是 Markdown、`.graphifyignore`，或 `docs/` 下的 `pdf|png|jpg|jpeg|gif|svg|txt`（改名算刪除加新增；其他檔案如 `docs/**/*.json` 會跑完整 CI）。這種 PR 跳過 build、lint 與測試，綠燈**不代表**跑過 app 檢查，PR 也不能這樣寫。
- **合併到 `main` 的文件變更**：前一個 `main` commit 已有成功的 push run 時，繼承它的結果，不重跑。
- **文件檢查永遠會跑**：`node scripts/check-docs.mjs`（相對連結、錨點、反引號裡的 repo 路徑、每份 `CLAUDE.md` 24 KB 上限）。
- **E2E 不在 PR 上跑**：[E2E workflow](.github/workflows/e2e-tests.yml) 每天在 `main` 執行，也可手動執行，不是合併條件。所有分組都成功，`e2e` 彙總才通過；分組失敗、取消或缺少都不算通過。
- **要手動跑 E2E 的 PR**：改到 E2E 檔案，或改到送出與結果不明的復原流程時，作者合併前跑一次 `gh workflow run e2e-tests.yml --ref <PR 分支>`，把 run 連結放進 PR。
- **有未關閉的 `nightly-e2e` issue 時**：先處理它，再合併其他改到程式的 PR。

## 審查

- 由獨立的 reviewer（subagent 或另開的 session，不是作者）依 [REVIEW.md](REVIEW.md) 審查最新 head。`REVIEW.md` 不會自動載入，派工時要明說先讀它和變更區域的 `CLAUDE.md`。
- 外部貢獻者的 PR 另需 maintainer 同意。

## 合併

- 條件：最新 head 的審查沒有未解的 🔴，且 required CI 通過。
- 合併前，該 PR 的最新 head 要取得「使用者授權的工作流程」核可（不是 GitHub Actions 或 Environment 的核准）；沒有核可不得合併。作者不自行決定合併，除非使用者對該 PR 明確指示。
- 用 squash merge 合併到 `main`，不用 `--admin`；只有使用者對該 PR 另行授權時才能用。
- 由誰執行合併、採用哪些角色，由各環境自己的工作流程決定，不寫進本 repo。

有問題請開 [GitHub Issue](https://github.com/cheerc/talented-easyorder/issues)。
