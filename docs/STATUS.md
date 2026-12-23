# 目前狀態

只寫各環境能不能用、還有什麼沒做完。部署到哪個 commit 看 [Deploy to Firebase 的執行紀錄](https://github.com/cheerc/talented-easyorder/actions/workflows/deploy.yml)，做過什麼看 `git log`，為什麼這樣決定看[決策紀錄](decisions.md)。

**列在這裡不等於授權開工**，見根目錄 [`CLAUDE.md`](../CLAUDE.md)「安全與操作邊界」。

## 環境

| 環境 | 狀態 |
|---|---|
| `demo-easyorder` Emulator | 可用；本機與 CI 測試 |
| `firebase-test` | 可用；合成資料，已接實體刷臉平板 |
| `firebase-production` | 尚未設定、未部署、未授權 |

## 未完成

- **刷臉契約 v3 的實體平板驗收**（使用者操作）。櫃台端已部署到 `firebase-test`，平板端已合併；契約 v1 驗收過，v2、v3 之後還沒重驗。
  - 開始前：確認平板裝的是支援 v3 的建置（FaceOrder #21 之後），不是就用該 repo 的 `install-apk.sh` 覆蓋安裝；櫃台分頁重新整理，再到「刷臉平板」頁把回到待綁定的註冊重綁。順序與原因見[契約 §3.11](superpowers/specs/faceorder-handoff-spec.md#311-v3-部署順序硬性-gate)。
  - 已有帶帳號編號的綁定後，不能直接退回 v3 之前的版本（舊版讀不到）；優先往前修，要修環境資料須另外核准。
- **正式啟用前要完成的項目**：備份還原收緊（[#784](https://github.com/cheerc/talented-easyorder/issues/784)）、重新決定備份頻率、補做延後的驗收。清單在[決策紀錄 §1、§2](decisions.md#1-未啟動與暫緩)。
- **待使用者刪除的遠端分支**：`feat/vendor-menu-items`、`diag/vendor-menu-rules`、`plan/vendor-menu`（工作都已完成，agent 的刪除被環境擋下）。

## 未啟動與暫緩

- **未啟動**：`firebase-production` 設定與部署、真實資料營運簽收（P18）。
- **暫緩**：清理已完成的刷臉事件（FaceOrder P8）、平板備份／還原（FaceOrder P9）。

理由與重新討論的條件見[決策紀錄 §1](decisions.md#1-未啟動與暫緩)。

## 已知小問題

- 已關帳的日子若菜單用的供應商後來被刪除，停用中的開帳表單仍顯示「…已無法選用，請改選」。

## 維護方式

環境可用狀態、未完成或暫緩項目改變時才更新本頁。不寫 commit SHA、逐 PR 紀錄或測試數字；不確定的事不寫成已完成。
