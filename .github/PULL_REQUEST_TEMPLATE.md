<!-- 填寫規則見 CONTRIBUTING.md。用中文；不寫真實姓名、餘額或其他個資。不適用的欄位寫 N/A，不要刪掉。 -->

## 變更內容
<!-- 改了什麼；列出主要檔案或行為 -->

## 原因
<!-- 對應 issue（Closes #N）、spec 章節與驗收案例、plan phase 或使用者授權 -->

## 做法與範圍
<!-- 實作方式；明列沒改的部分（Rules、command kind、備份／replay 格式、讀取量）與偏離 plan 之處 -->
- RED commit：
- GREEN commit：
- 資料相容（動到 CLAUDE.md「資料相容」任一項時）：舊資料怎麼讀、Rules 與前端的部署順序、回退後會怎樣
- docs-check：arch=? adr=? area=?

## 驗證
<!-- 精確命令、exit／測試數。只改文件的 PR 只寫 check-docs 與 diff 核對 -->
- Base SHA：
- Head SHA：
- 已執行：
- 未執行／交給 CI：
- skipped 或失敗：
- CI run：

## 三分鐘 demo
<!-- 使用者可照著操作、確認效果的步驟；只改文件寫 N/A -->

## 部署與實機驗收
<!-- 誰可以部署哪個環境，見 CLAUDE.md「安全與操作邊界」 -->
- 部署：未部署
- 使用者實機驗收：尚未驗證

## Known limitations

## Checklist
- [ ] `npm run lint`、`npm run build`、`npx vitest run` 通過，或已寫明只跑了哪些
- [ ] 帳務、command、Rules 變更有 Emulator 證明，不以 skip 代替
- [ ] 新增或改變 command 時，已同步備份解碼／重播與相容測試
- [ ] 行為變更有測試，且驅動實際入口
- [ ] 沒有 secrets、正式 config 或個資
- [ ] 需要時已更新規格、決策紀錄、STATUS
