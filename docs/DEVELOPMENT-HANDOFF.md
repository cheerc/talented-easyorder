# 開發交接

本頁只記錄**目前**接手點與 PR 交接要求。整體進度見 [PROJECT-STATUS](PROJECT-STATUS.md)；驗證證據見 [ops evidence](ops/free-production-evidence.md)。2026-12-15 以前的逐 PR 接手紀錄（後端 P00–P17、#586–#741、FaceOrder P0a–P4）已自本頁移除，請查本檔的 git 歷史，例如 [`d663ee7` 版本](https://github.com/cheerc/talented-easyorder/blob/d663ee71e1249737bc306738a53dadae34ed6d36/docs/DEVELOPMENT-HANDOFF.md)。

## 權威文件

- [正式後端規格](superpowers/specs/2026-10-13-free-production-backend-spec.md)：雲端帳務契約與資料安全邊界。
- [刷臉訂餐串接契約](superpowers/specs/faceorder-handoff-spec.md)：EasyOrder 與 FaceOrder 平板的串接契約（目前 v3）。
- [部署指南](ops/DEPLOYMENT-GUIDE.md)：`firebase-test`／`firebase-production` 部署方式與授權。

## 目前接手點（2026-12-19）

- main `6eb97ca`。`firebase-test` 目前是 `5495239`（2026-12-16 以 Deploy to Firebase 部署，[run 49799497514](https://github.com/cheerc/talented-easyorder/actions/runs/49799497514)，含 #774–#776）；之後合併的 #778、#779、#781 **尚未部署**。
- 開啟中的 issue：#780（nightly e2e 2026-12-17 在 `99a99ca` 失敗，`cloud-production.spec.ts` A12 背景分頁 lease 重新證明時多掛一次 auth-gate）。同一 SHA 的 2026-12-18 nightly 通過；#778、#779 的 PR CI 也各有一次同一個測試失敗，之後的執行通過。這幾個 PR 沒有改 auth／lease 程式，但根因尚未查明，待分派調查。
- **供應商直接刪除、便當清單、開帳先選供應商（2026-12-17 – 12-19，#778、#779、#781，plan `plan/vendor-menu`）：**
  - #778：供應商直接刪除，不填理由（`RemoveVendor` payload `{}`、`reason` null；舊收據的 `{reason}` 仍可讀）；不再停用，舊的已停用供應商可「恢復使用」或刪除；刪除後編號不重用；菜單用過的供應商不擋刪除。
  - #779：供應商文件可帶 `menuItems`（0–10 道 `{name 1–100 字, price 整數 1..1,000,000}`），舊的 10 欄供應商照常可讀、可用、可刪，第一次存檔時才加上清單。`vendors` 更新改用 `validVendorUpdate`（清單沒變不逐項重驗、不重驗 before），否則 10 道便當的刪除與儲存會超過 Rules 1,000 運算上限；量測與剩餘空間見 [Rules 預算 P2 段](ops/p05-rules-budget.md)。
  - #781：「菜單與開帳」先選供應商，再選這家的便當或「其他」（臨時菜單）；換供應商清空草稿；原供應商已刪除或停用時提示改選。`SetDayMenu` 與 Rules 不變。
  - **部署：** #778、#779 改了 Rules，Rules 與前端要一起部署到 `firebase-test`。只部署前端會讓新的 `RemoveVendor`（無理由）與帶清單的 `SaveVendor` 被舊 Rules 拒絕。部署由 Owner 自行執行。
  - **未重新量測：** P07.8／P07.9a 的 `pad10()` margin 沒有在新 Rules 上重新二分；由 CI 的 `cloudCommands.spec.ts` P2.7／P2.8（10 道 100 字便當的最壞路徑）證明仍通過。
  - **待清理的遠端分支（刪除被環境擋下，需 Owner 刪）：** `feat/vendor-menu-items`（#779 rebase 前的舊分支）、`diag/vendor-menu-rules`（只做 CI 診斷，不合併）、`plan/vendor-menu`（計畫完成，依規定連同分支刪除）。
  - 已知小問題（#781 審查 🟡）：已關帳的日子若菜單用的供應商後來被刪除，停用中的表單仍顯示「…已無法選用，請改選」。
- **刪除帳號與學生名單簡化（2026-12-16，#774、#775、#776）：** 新增 `DeleteStudent` 命令（第 28 種）：結餘 0、理由 1–500 字，寫入 `deleted` 墓碑並刪除代號索引，代號可重用；已刪除帳戶的舊交易不能更正。學生頁「刪除帳號」依序全額退款（記入今日帳戶退款）、移除刷臉綁定、刪除；欠款不能刪。新增學生只填編號與姓名、結餘從 0 開始；移除停用、期初、更正期初與缺號列，欠費改在櫃台記未付的其他餐點；舊的停用帳戶可「恢復使用」。Rules 與前端已於 2026-12-16 一起部署到 `firebase-test`（`5495239`）。墓碑仍計入 500 份學生文件上限（學生頁顯示「學生文件 N／500（含已刪除 M）」）。
- **帳號管理（2026-12-15）：** 「今日設定 → 帳號」以 Google email 邀請、被邀請者首次登入自動加入、可刪除他人不能刪自己；沒有 RBAC。Rules 新增 `operatorInvites/{email}` 並開放持有者列出／刪除 `operators`（spec §4.1、§5）。已於 2026-12-15 部署到 `firebase-test`（`fa1fc18`）。
- **環境：** 只有 `firebase-test`；`firebase-production` 尚未設定，未授權部署。
- **FaceOrder 契約 v3：** EasyOrder #765（共用帳戶每個已綁定的人每天一份）、#767（綁定寫入帳號編號快照）與 FaceOrder FO-1 #17–#21 均已合併；v3 已部署至 `firebase-test`（[run 48454248643](https://github.com/cheerc/talented-easyorder/actions/runs/48454248643)，`31d7e84`）。契約 v2（#760）已於 2026-12-09 部署（run 48238567146，`51f2899`）。
- **待做：v3 實體平板驗收。** `firebase-test` 的 §3.11 平板安裝步驟已完成：#767 合併前 Owner 已確認使用中的平板裝有相容版本（安裝確認不等於實機驗收）。驗收時先確認平板是 FaceOrder `main` `59196ee`（FO-1 P5）之後的建置，不是就以 `./install-apk.sh` 覆蓋安裝；櫃台分頁要重新整理（舊 bundle 讀不到 v3 綁定），再於「刷臉平板」頁重綁回到待綁定的既有註冊（[契約 §3.11](superpowers/specs/faceorder-handoff-spec.md#311-v3-部署順序硬性-gate)）。已產生帶帳號編號的綁定後，直接回退舊版仍會讀取失敗；優先向前修復，環境資料修復另行核准。
- 2026-12-08 已以契約 v1 在實體平板完成 `firebase-test` 端到端驗收（綁定、入帳、重複刷臉、斷網、關閉櫃台分頁、換臉、停用裝置）；v2、v3 變更後尚未重驗。

## 2026-12-10 Owner 決定：暫緩 FaceOrder P8／P9

以下僅記錄理由與重評條件，不是設計核准或開工授權。

- **P8（終態事件清理）：** 舊的 `accepted`／`rejected` 不會進入 `pending`／`uncertain` 復原輪巡，櫃台最近事件也只查今日；訂餐 TTL 是處理期限，不是資料保存期限。
  有具體的資料保留、隱私或儲存需求才重評；若有需要，優先考慮經 Owner 核准的人工預覽、小批處理，限終態事件，不碰 `pending`／`uncertain`、綁定墓碑、帳本或回執，不放寬應用程式用戶端的刪除權限。
- **P9（平板備份／還原）：** 目前只有一台平板，綁定用於測試；同簽章覆蓋更新可保留資料。若換機，優先重新註冊、重新綁定，並由櫃台處理舊綁定；僅停用舊裝置不會讓舊綁定退出共用帳號的份數計算。還原舊 `enrollmentId`、版本與綁定會帶來資料過時、版本不符及隱私風險。
  只有證實重建名冊成本高才重評：僅評估離線加密搬移照片與顯示名稱，再重建註冊與 embedding 並重新綁定；不移轉 token 或金鑰、不復用舊綁定、不合併名冊，維持停用 OS 備份。

## 接手時的第一步

先確認最新遠端與工作區，保留使用者或前一位作者尚未提交的內容；不要用 reset、checkout 覆寫或清除它：

```bash
git fetch origin
git status --short --branch
git branch --show-current
git log -1 --oneline --decorate
```

## 每個 PR 的協作與交接要求

- 每次只開一個小 PR；作者做程式／文件與自我驗證。合併條件：最新 head 經獨立 review 無未解 🔴、required CI 通過，以 squash merge 到 `main`；未經使用者授權的流程核可不得合併。一般合併不使用 `--admin`；required CI 由分支保護強制。`--admin` 只在使用者對該 PR 另行授權時使用。由誰執行合併、採用哪些角色與 effort，屬各環境自己的工作流程，不寫進本 repo。
- commit 與 PR body 用中文，不寫真實個資，也不複製任何角色或 effort 設定。
- 執行計畫只放在 `plan/*` 分支，不併入 `main`；完成後連同分支刪除。
- 接手點改變時更新本頁「目前接手點」，里程碑改變時更新 [PROJECT-STATUS](PROJECT-STATUS.md)；不把未知標成已完成。
- PR body 至少記錄 base/new head SHA、對應 spec／案例、精確命令／exit／測試數、RED 與 GREEN 證據、CI run、known limitations、是否部署。Rules suite 不能用 Vitest skip 冒充成功。
