# 刷臉綁定生命週期簡化與等待 10 秒（契約 v2）執行計畫

日期：2026-12-08。對應 issue：EasyOrder #751、#752、#753（FaceOrder 端一併實作）。本計畫只放在 `claude/*` 分支，不進 `main`；契約本身由 Phase 1 的 Spec Docs PR 修訂[刷臉訂餐串接契約](../specs/faceorder-handoff-spec.md)。

基準：EasyOrder `main` @ `e761ae1`、FaceOrder `main` @ `aa3ad33`。

## 1. 擁有者決定（2026-12-08，CheerC）

| Issue | 決定 | 本計畫的讀法 |
|---|---|---|
| #751 | 停用後啟用本來就要重選帳戶，乾脆合併成「取消綁定」 | 櫃台「停用綁定」改為「取消綁定」：`bound → pending`、清 `studentId`，項目回到「待綁定」清單；不再寫入 `revoked`，「已停用」區塊取消。 |
| #752 | 移除要連平板的資料一起刪，兩邊才一致；做不到就整個拿掉移除功能 | 做得到：平板同步時本來就會讀自己的綁定，看到 `removed` 就刪掉本機那筆註冊（照片、embedding、身分列、訊號）。照片與 embedding 仍不上雲，雲端只留不含名稱的最小 tombstone（UI 不顯示）。 |
| #753 | 改成 10 秒 | 平板最長等待 `FACE_RESULT_WAIT_MS` 25 → **10 秒**，並把櫃台可接手期限 `FACE_EVENT_TTL_MS` 15 → **10 秒**，讓平板放棄等待後櫃台幾乎不可能再替這筆事件入帳。心跳間隔 20 秒、新鮮窗 45 秒、`FACE_EVENT_SETTLE_MS` 25 秒不變。 |

## 2. Goals

1. 櫃台只剩三個動作：綁定／改綁、取消綁定、移除；沒有「已停用」狀態。
2. 移除任一邊的註冊，兩邊最後都看不到這個人：平板刪除 → 雲端 `removed`（既有，盡力）；櫃台移除 → 平板下次同步時自動刪除本機註冊（新）。
3. 關閉櫃台分頁後，平板刷臉最晚約 10 秒給出回覆。
4. 不放寬任何安全邊界：`removed` 仍不可復活（防版本 ABA）、換臉仍須櫃台重核、平板不能指定帳戶、只有 `accepted` 顯示成功。

## 3. Scope & Exclusions

**包含**：Spec 修訂（契約 v2）、EasyOrder `firestore.rules`／domain 常數／repository／「刷臉平板」頁、共享 contract fixture、FaceOrder `:easyorderlink` 常數與綁定同步規劃、`CloudLink` 同步後刪除本機註冊、`GalleryRepository` 依 `enrollmentId` 刪除、平板管理清單顯示。

**不包含**：

- 不改心跳間隔、新鮮窗、settle 時閾、Firestore 文件欄位（`schemaVersion` 維持 1）、command／帳務／備份格式、`firebase-production`、P8、P9、billing、簽章金鑰。
- 不新增平板常駐監聽或新的背景同步排程；何時同步沿用現有觸發點，管理頁進頁刷新由 FaceOrder #9 另案處理（見 §7）。
- 不做「平板離線刪除後，自動把雲端多出來的綁定改為 `removed`」（維持既有 Ruling R15，見 §6 R4）。
- 不做 Room schema 變更。

## 4. Rulings

- **R1 `revoked` 退為只讀舊值。** 新寫入一律不產生 `revoked`；Rules、decoder、平板仍接受舊文件的 `revoked`，並允許櫃台把它改綁、取消綁定（→ `pending`）或移除。櫃台頁把舊 `revoked` 併入「待綁定」顯示；平板把它當 `pending` 顯示。理由：`firebase-test` 已有測試資料，不寫 migration。
- **R2 取消綁定是櫃台決策。** `bound → pending` 時寫 `decisionLeaseEpoch`＝當時 epoch、`decidedAt == request.time`、`studentId: null`，`label`／`codeHint`／`faceRevision`／`requestedAt` 不變，`bindingRevision` +1。
- **R3 平板看到自己的 `removed` 就刪本機註冊**，不論本機是否有尚未同步的編輯（tombstone 不可復活，那些編輯永遠同步不上去）。只認 `deviceUid` 等於自己且 `enrollmentId` 相符的文件；雲端「沒有這筆」不是刪除訊號。刪除不再回寫雲端。
- **R4 TTL 與等待都 10 秒，逾時文案不變。** 平板的等待預算從送出前檢查開始計，事件建立較晚，所以平板放棄後最多只剩前置讀取那一小段（約 1 秒內）可被接手；逾時仍顯示「尚未收到櫃台回覆，請到櫃台確認是否已訂餐」。平板不依自己的常數推論「確定沒訂到」，因此兩端任意先後部署都安全。
- **R5 `contractVersion` 1 → 2**，fixture 改名 `contract-v2.json`，兩個 repo 的副本內容相同。文件 `schemaVersion` 不變。
- **R6 移除確認文案要講清楚不可復原**：「平板下次同步時會一併刪除這個人的照片與註冊資料，無法復原；要再刷臉須在平板重新註冊。」

## 5. Phases（1 Phase = 1 PR，依序合併）

### Phase 1 — Spec 修訂（EasyOrder Docs PR，非 High-Risk 程式，但為契約）

改 `docs/superpowers/specs/faceorder-handoff-spec.md`：

- §3 開頭：`contractVersion = 2`，列出相對 v1 的三項差異。
- §3.3 `faceBindings.state`：`pending`／`bound`／`removed`；`revoked` 標為 v1 舊值（只讀、可轉出、不再寫入）。
- §3.4：櫃台動作改為確認／改綁／取消綁定／移除；刪掉「UI 不列移除項；誤移除須重新註冊取得新 ID」中與新流程衝突的部分，改寫為「櫃台移除後平板同步會刪除本機註冊，要再使用須在平板重新註冊（新 ID）」。
- §3.5 常數表：`FACE_EVENT_TTL_MS` 10,000、`FACE_RESULT_WAIT_MS` 10,000；§3.5 文中所有 15 秒／25 秒平板等待的敘述同步更新（settle 25 秒、心跳 45 秒不動）。
- §3.7 第 2、5 點：取消綁定回到待綁定；櫃台移除 → 平板同步刪除本機註冊；第 7 點查詢狀態加註舊 `revoked`。
- `docs/DEVELOPMENT-HANDOFF.md`：新增一行接手點指向本計畫分支，註明 #751–#753 由此計畫處理、未授權 production。

驗收：docs-only；`git diff --check`、repo docs-check（若有連結檢查腳本則執行）。無 RED/GREEN（文件豁免）。

### Phase 2 — EasyOrder Rules／常數／取消綁定 UI（High-Risk：REVIEW.md 🔴，獨立 Reviewer thread）

前置：#754 已合併（同改 `CloudFaceBridgePage.tsx`），Phase 1 已合併。

改動：

- `firestore.rules` `validFaceBindingStaffUpdate`：移除 `after.state == 'revoked'` 分支，新增 `after.state == 'pending'`（R2）；`before.state` 仍可為舊 `revoked`。claim 與 `EXPIRED` 兩處 `duration.value(15, 's')` → `10`。
- `frontend/src/domain/faceBridge.ts`：`FACE_CONTRACT_VERSION = 2`、`FACE_EVENT_TTL_MS = 10_000`、`FACE_RESULT_WAIT_MS = 10_000`；decoder 仍接受 `revoked`。
- `frontend/src/firebase/faceBridgeRepository.ts`：`revokeBinding` 改為 `unbindBinding`（寫 `pending`），沿用 CAS 與錯誤診斷；`listBindings` 查詢形狀不變（仍含 `revoked` 以列出舊資料）。
- `frontend/src/components/cloud/CloudFaceBridgePage.tsx`：「停用綁定」→「取消綁定」（只在已綁定項目）；刪除「已停用」區塊與計數，舊 `revoked` 併入「待綁定」；移除對話框文案依 R6。
- fixture：`frontend/src/firebase/__tests__/fixtures/faceBridge/contract-v1.json` → `contract-v2.json`，`contractVersion: 2`、兩個常數、`faceBinding.revoked` 樣本改為 `unboundByStaff`（`state: pending`、`studentId: null`、有 `decisionLeaseEpoch`／`decidedAt`）。

RED（先失敗、經真入口）：

- `faceBridgeRules.spec.ts`（Emulator＋真 Rules）：櫃台寫 `revoked` 被拒；櫃台 `bound → pending` 成功；舊 `revoked → bound`／`→ pending` 成功；建立後 10–15 秒之間 claim 被拒、`EXPIRED` 可寫；fixture v2 斷言。
- `faceBridgeRepository.spec.ts`：`unbindBinding` 後伺服器文件為 `pending`、`studentId: null`、`bindingRevision` +1；舊版 revision 寫入回 `REVISION_CONFLICT`。
- `CloudFaceBridgePage.test.tsx`：已綁定項目顯示「取消綁定」、確認後項目出現在待綁定；舊 `revoked` 出現在待綁定且可綁定；沒有「已停用」區塊；移除對話框含 R6 文案。
- `faceOrderConsumer.spec.ts`／`faceOrderConsumerMount.test.tsx`／`domain/__tests__/faceBridge.test.ts`：TTL 相關案例以新常數仍成立（多數引用常數，只需確認）。

驗證命令（`frontend/`）：

```bash
npm run lint
npx tsc --noEmit      # 與 CI typecheck 相同
npx vitest run src/components/cloud/CloudFaceBridgePage.test.tsx src/domain/__tests__/faceBridge.test.ts src/firebase/__tests__/faceOrderConsumerMount.test.tsx
npm run test:face-bridge-rules
npm run test:cloud-rules-matrix
```

`frontend/e2e/cloud-face-bridge.spec.ts` 由 CI 跑。合併後 agent 可依 `CLAUDE.md` 自行部署 `firebase-test`（先告知 target、commit 與方式）。

### Phase 3 — FaceOrder 同步刪除與常數（High-Risk：CLAUDE.md 第 1、2 類，獨立 Reviewer thread）

前置：Phase 2 已合併（不必已部署；見 R4）。

改動：

- `easyorderlink/.../FaceBridgeModels.kt`：`CONTRACT_VERSION = 2`、`FACE_EVENT_TTL_MS = 10_000L`、`FACE_RESULT_WAIT_MS = 10_000L`；仍解碼 `revoked`。`FaceOrderSubmitter.kt` 註解 25 秒 → 10 秒。
- `easyorderlink/.../BindingSync.kt`：`removed`（同裝置）的決策帶「刪除本機」指示（例如新 status `REMOVED_BY_STATION` 或 `shouldDeleteLocal = true`，由作者選最小形狀）；舊 `revoked` 視同 `PENDING_APPROVAL`；刪掉 `EffectiveBindingStatus.REVOKED`。
- `app/.../data/GalleryRepository.kt`：新增依 `enrollmentId` 刪除（在既有 `mutex` 內重用 `dao.deleteEnrollment` 與提交後刪加密檔），不回寫雲端。
- `app/.../data/CloudLink.kt`：`syncBindingsLocked` 完成後，對「刪除本機」的項目呼叫上述刪除，從 `bindingSnapshots` 移除，`lastSyncMessage` 顯示「櫃台已移除 N 位，已從平板刪除」；不呼叫 `removeBindingBestEffort`。`resolveBindingStatus` 不再產生 `REVOKED`。
- `app/.../ui/ListRows.kt`：刪掉「已停用」顯示分支（`BindingDisplayStatus.REVOKED`）。
- fixture：`easyorderlink/src/test/resources/contract/contract-v1.json` → `contract-v2.json`，與 Phase 2 版本逐位元相同。
- `docs/PLAN.md` §3：契約 v2 的三項差異與本計畫連結。

RED（先失敗）：

- `BindingSyncTest`：同裝置 `removed` → 刪除本機指示；他裝置 `removed` 或雲端缺文件 → 不刪；舊 `revoked` → 待綁定、不可訂餐。
- `CloudLinkTest`（Robolectric＋FakeFirebaseServer，經 `syncBindings()` 真入口）：雲端為 `removed` 時同步後本機身分列、照片列與加密檔都不存在、gallery 不含該人、未送出任何雲端寫入；本機有未同步編輯時仍刪除；其他人不受影響。
- `ContractFixtureTest`：讀 `contract-v2.json`，常數與版本相符。
- `FaceOrderSubmitterTest`：預設預算為 10 秒（以假時鐘證明第 10 秒停止輪詢並回 `WAIT_TIMEOUT`）。

驗證命令：

```bash
./gradlew :easyorderlink:test
./gradlew :app:testDebugUnitTest
./gradlew :app:lintDebug
```

實機證據只能由擁有者提供；Reviewer 缺實機證據時結論為 `UNVERIFIED` 並列出 Phase 4 的檢查。

### Phase 4 — firebase-test 實機驗收與紀錄（擁有者實機＋Docs PR）

前置：Phase 2 已部署 `firebase-test`、Phase 3 已合併並由擁有者安裝 APK。

擁有者在平板確認：

1. 櫃台「取消綁定」→ 平板同步後顯示待綁定、刷臉被拒；櫃台重新綁定後可訂餐。
2. 櫃台「移除」→ 平板同步後該人從「已註冊人臉管理」消失、無法辨識；櫃台清單也看不到。
3. 平板刪除某人 → 櫃台清單看不到。
4. 關閉櫃台分頁後 45 秒內刷臉，約 10 秒內出現「尚未收到櫃台回覆…」，且櫃台重開後沒有這筆入帳。
5. 先前測試留下的 `removed` 人員，升級後第一次同步會從平板刪除（預期行為）。

紀錄：EasyOrder `docs/DEVELOPMENT-HANDOFF.md`、FaceOrder `docs/PLAN.md` §1.3 各一段驗收結果；關閉 #751、#752、#753。

## 6. Risks

- **R1 櫃台誤按移除會刪掉平板上的生物特徵資料，不可復原。** 緩解：R6 確認文案；只在已綁定／待綁定項目顯示，且沿用既有 CAS（畫面所見版本）。
- **R2 升級後第一次同步會刪除舊 tombstone 對應的本機註冊。** 這是擁有者要的結果，但在 Phase 4 第 5 點明確告知。
- **R3 TTL 縮短到 10 秒，櫃台慢網或背景分頁節流時較常出現 `EXPIRED`。** 正常情況 claim 在 1–2 秒內；consumer 判斷已用保守伺服器時間上界，不放寬。
- **R4 平板離線時刪除的人，雲端仍留 `pending`／`bound`（孤兒）。** 不自動清，因為平板資料遺失或日後 P9 還原前同步會誤刪全部雲端綁定；由櫃台「移除」處理。列為後續追蹤。
- **R5 移除不會即時反映在平板**：要等下一次同步（App 啟動、平板編輯註冊、設定頁重新同步，及 FaceOrder #9 加的管理頁刷新）。期間該人已無法訂餐（Rules 拒絕非 `bound`）。

## 7. 依賴與順序

```
#754 合併 ─┐
Phase 1 ───┴─> Phase 2（EasyOrder，High-Risk）─> 部署 firebase-test ─┐
FaceOrder #9 合併 ──────────────> Phase 3（FaceOrder，High-Risk）──────┴─> Phase 4
```

High-Risk 的 Phase 2、3 不平行進行。FaceOrder #9（管理頁進頁刷新）與 Phase 3 同改 `CloudLink.kt`，#9 先合併。

## 8. 後續追蹤（不在本計畫）

- 平板離線刪除的雲端孤兒自動清理（需要本機待送 tombstone 佇列，牽涉 Room schema）。
- `firebase-production` 部署與驗收（未授權）。
