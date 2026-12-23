# Project Status — Talented EasyOrder

> **最後檢視：2026-12-19，main `6eb97ca`。** 本文只記錄整體進度與里程碑；當前接手點與授權以 [DEVELOPMENT-HANDOFF](DEVELOPMENT-HANDOFF.md) 為準，決策理由與重評條件以[決策紀錄](decisions.md)為準。2026-10-28 以前的逐批 checkpoint 見本檔的 git 歷史。

## 1. 產品與範圍

PC 晚餐櫃台雲端正式版：鍵盤為主、滑鼠為輔，每天一餐（晚餐）。支援 1920×1080 PC 及 MacBook Pro 13 吋，按可用視窗重排。另有自用研究、非商業、不上架的 Android 刷臉平板 [talented-faceorder](https://github.com/cheerc/talented-faceorder)，透過 Firestore 與櫃台串接。

環境只有 `firebase-test`（agent 可依 `CLAUDE.md` 部署）與尚未設定的 `firebase-production`；本機與 CI 只用 `demo-easyorder` Emulator。

**邊界：功能完成 ≠ 部署 ≠ 本人營運驗收。** 自動化測試與審查通過只是技術交付基準。

## 2. 里程碑

| 期間 | 內容 | 狀態 |
| --- | --- | --- |
| 2026-10-13 – 10-28 | 正式後端 P00–P17（雲端帳務命令、Rules、關帳、報表、每日備份、容量 gate、部署準備）。契約見[後端 spec](superpowers/specs/2026-10-13-free-production-backend-spec.md)。 | 已合併；P17 工程收尾 2026-10-28 |
| 2026-10-29 – 11-15 | 櫃台操作收斂與 UI 統一（#585–#587、#648、#691 等）；拆除紙本號（#600）、重開日可補登（#601）、開帳補記（#734）；PC POS prototype 移除（#709，程式只留 tag `pc-pos-prototype-final`）。 | 已合併 |
| 2026-11-03 – 11-05 | GitHub Actions 部署與 `deploy-test` 本機非互動部署；`firebase-test` 首次以 GitHub Actions 部署成功（首次部署為 P17 的 2026-10-27 本機部署）。 | 已上線 `firebase-test` |
| 2026-12-03 – 12-08 | FaceOrder 刷臉訂餐串接 P0a–P7（[串接契約](superpowers/specs/faceorder-handoff-spec.md)；EasyOrder #742–#749，FaceOrder #5–#8）。 | 已合併；2026-12-08 實體平板於 `firebase-test` 驗收通過（契約 v1） |
| 2026-12-08 – 12-09 | 契約 v2：取消綁定、櫃台移除連帶刪平板註冊、等待 10 秒（#760；FaceOrder #15）。 | 已合併並部署 `firebase-test` |
| 2026-12-09 – 12-10 | 契約 v3：平板免輸入編號、綁定帶帳號編號、共用帳戶每人一份（#765、#767；FaceOrder FO-1 #17–#21）。 | 已合併並部署 `firebase-test`（`31d7e84`）；**v3 實機驗收待做** |
| 2026-12-16 | 刪除帳號（退款、移除刷臉綁定、墓碑、代號可重用）與學生名單簡化（新增學生從 0 開始，移除停用、期初與缺號列）（#774、#775、#776）。 | 已合併並部署 `firebase-test`（`5495239`，2026-12-16） |
| 2026-12-17 – 12-19 | 供應商直接刪除（不填理由、不再停用）、供應商便當清單（最多 10 道）、開帳先選供應商再選便當或「其他」（#778、#779、#781）。 | 已合併；**尚未部署**，Rules 與前端要一起部署，Owner 自行部署 `firebase-test` |

## 3. 未完成與暫緩

- **待做：** FaceOrder 契約 v3 實體平板驗收。EasyOrder 端已部署 `firebase-test`；驗收前確認平板是 FO-1 P5 之後的建置，再由櫃台重綁既有註冊。部署順序見[串接契約 §3.11](superpowers/specs/faceorder-handoff-spec.md#311-v3-部署順序硬性-gate)，FaceOrder 端契約見 FaceOrder repo 的 docs/SPEC.md；驗收清單由 Owner 自行執行，不放在 repo。
- **未啟動：** `firebase-production` 設定、部署與 P18 真實資料營運簽收。
- **暫緩（2026-12-10 Owner 決定）：** FaceOrder P8 終態事件清理、P9 平板備份／還原；重評條件見[決策紀錄](decisions.md#1-未啟動與暫緩)。

## 4. 維護方式

- 每批交付或里程碑改變時更新本檔的檢視日期、main commit 與里程碑表；不複製測試數字或逐 PR 細節。
- 新的行為寫入對應 spec，決策理由寫入[決策紀錄](decisions.md)；`main` 只保留 spec 與現行文件，執行計畫只放在 `plan/*` 分支，完成後刪除。
