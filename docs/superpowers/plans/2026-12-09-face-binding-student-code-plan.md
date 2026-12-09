# EasyOrder #762 執行計畫：刷臉綁定寫入帳號編號 `studentCode`（契約 v3）

狀態：**執行計畫，待 Gate 1 核對此分支的確切 commit**。範圍已檢視；尚未實作、測試或部署。計畫只保存於 `plan/762-face-binding-student-code`，不納入 `main`；此文件本身不授權實作、合併或部署。

- 基準：`origin/main` `1f20efe65c1927a96303c6060a68c885b6f515e8`（下文行號皆指此版本）。
- 權威來源：[Issue #762](https://github.com/cheerc/talented-easyorder/issues/762) 本文與 2026-12-09 留言；[串接契約](../specs/faceorder-handoff-spec.md) §3.3、§3.4、§3.5、§3.7、§3.11；本計畫 §3 的裁定（2026-12-09）。不新增 spec。
- FaceOrder 對照：`cheerc/talented-faceorder` @ `412eb0fb29c551d1958e94052acfa981eadd3a2d`（唯讀）。FaceOrder `main` 其後為 `59196ee8be83ea4603e3525e365fb9e78a095545`（#21 合併）；`easyorderlink/src/test/resources/contract/` 在 `412eb0f..59196ee` 之間無差異（`git diff --stat` 空），fixture 來源不變。

## 1. 目標、範圍與不處理事項

### 目標
1. 櫃台確認綁定或改綁（寫入 `bound`）時，同時寫入該帳戶**當下**的 `studentCode`；Rules 要求它等於 `students/{studentId}.studentCode`，以一次 `get` 取代原本的 `exists`（Rules 存取次數不變）。
2. 取消綁定、移除，以及所有平板寫入都**不得**帶 `studentCode`；Rules 一律拒絕。
3. EasyOrder Web 解碼器同時接受舊（12 欄）與 v3（13 欄、只在 `bound`）文件；`listBindings`、`readBinding`、`readStudentBindings`（#765）及 consumer 面對新舊混合文件時，訂餐行為不變。
4. 櫃台可對**已綁同一帳戶**、但存的帳號編號缺漏或與帳戶目前編號不同的項目「改綁」一次來補上（§3.11 第 5 點的對帳步驟）。
5. 契約 fixture 換成 FaceOrder 的 `contract-v3.json`，逐位元相同；`FACE_CONTRACT_VERSION` 改為 `3`。

### 不處理
- 不改 command kind、command payload、帳務投影、`cloudBackup`、索引、`docs/ops/face-bridge-query-shapes.json`（沒有新查詢）。
- 不放寬授權或查詢範圍；不改 `exactFaceMap`（事件／claim 共用）。
- 不顯示「缺帳號編號」的額外 UI 提示，也不做其他無關 UI 調整（見 §7 後續候選）。
- 不強制取消綁定；不自動遷移舊 `bound` 文件。
- 不部署、不做平板工作；FaceOrder 端（talented-faceorder#16／#21）不在本計畫範圍。

## 2. 現況（已讀 source 確認）

| 區域 | 位置 | 現況 |
|---|---|---|
| Rules 欄位集合 | `firestore.rules:2249` `validFaceBindingBase` | `exactFaceMap` 鎖 12 欄 → 任何帶 `studentCode` 的寫入被拒 |
| Rules 呼叫者 | `:2268` Create、`:2285` DeviceUpdate、`:2317` StaffUpdate；`match /faceBindings` `:2697-2707` | Staff `bound` 分支 `:2334-2338` 用 `exists(students/…)` |
| Rules 不受影響 | 事件建立 `:2351`、claim context `:2430` | 只 `get` 綁定欄位，不比對欄位集合 |
| 帳號編號格式 | Rules `validStudentCode` `:70`；TS `STUDENT_CODE_REGEX` `frontend/src/domain/student.ts:26` | 兩者同一 regex |
| 解碼器 | `frontend/src/domain/faceBridge.ts`：`FACE_CONTRACT_VERSION = 2` `:4`、`FaceBindingRecord` `:79`、`BINDING_KEYS` `:142`、`hasExactKeys` `:186`、`decodeFaceBinding` `:271` | 嚴格 12 欄 → **今天讀到 v3 文件就拋錯** |
| 解碼器呼叫者 | `frontend/src/firebase/faceBridgeRepository.ts` `:316`（diagnose）、`:418`／`:436`（`commitStaffBindingUpdate` 預檢與交易）、`:489` `listBindings`、`:516` `readBinding`、`:1044` `readStudentBindings` | 間接：`faceOrderConsumer.ts` `:627`／`:861` `readBinding`、`:705` `readStudentBindings`；`CloudFaceBridgePage.tsx:237` `listBindings` |
| 櫃台寫入 | `commitStaffBindingUpdate` `:400-457`（交易內已 `tx.get(student)`，再 `tx.update(payload)`）；`bindEnrollment` `:526`、`unbindBinding` `:564`、`removeBinding` `:599` | payload 不碰 `studentCode`；`tx.update` 是部分更新 → 取消綁定／移除時**會保留**舊欄位 |
| Consumer 第 5 步 | `faceOrderConsumer.ts:892-897` | 逐欄比對 state／deviceUid／studentId／bindingRevision／faceRevision；不看 `studentCode`（保持） |
| 人數計算 | `faceBridge.ts:866` | 只看 `state`、`studentId`（保持） |
| UI 改綁 | `frontend/src/components/cloud/CloudFaceBridgePage.tsx:402` `canRebind = canBind && selectedStudentId !== binding.studentId` | **UI 擋掉同帳戶改綁**（Rules 本身允許 `bound → bound` 同 `studentId`） |
| fixture | `frontend/src/firebase/__tests__/fixtures/faceBridge/contract-v2.json`（sha256 `6fe0d911…`） | 引用處：`faceBridgeRules.spec.ts:48`、`faceOrderConsumer.spec.ts:107`、`faceBridgeRepository.spec.ts:56`、`domain/__tests__/faceBridge.test.ts:1,3,40`（另 `docs/DEVELOPMENT-HANDOFF.md` 歷史敘述，不改） |
| FaceOrder v3 fixture | `easyorderlink/src/test/resources/contract/contract-v3.json` @ `412eb0f`（sha256 `aaa063d82d29c24239187211b3674b3ca5c71ed740dc2846f11e35eda8c314a3`，由 talented-faceorder#17 `b10b798` 加入） | 相對 v2：`contractVersion: 3`；`codeHint: ""`；`faceBinding.bound` 加 `studentCode: "012"`（`studentId` `11111111-…`）；新增 `boundWithoutStudentCode`（`codeHint: "001"`、無 `studentCode`，代表舊文件，只供解碼） |
| CI | `.github/workflows/ci.yml:175-182`（face bridge Emulator 步驟，測試數下限 38、0 skip）；`:107` `npx tsc --noEmit`；`:109` lint；`:111` `npx vitest run`；`:160` Rules matrix；`:656` FaceOrder E2E 探索檢查 | 無須改 CI |
| 其他既有種子 | `cloudRulesMatrix.spec.ts:535`、`e2e/cloud-face-bridge.spec.ts:249` 以 admin 種舊 12 欄 `bound` | 保留，當作舊文件回歸 |

## 3. Rulings（本計畫內）

- **Ruling（Coordinator）**：單一整合 PR — Rules、解碼器、寫入端（含 #765 `readStudentBindings`）必須相容地一起上；先寫 Rules 而解碼器未升級，EasyOrder 自己的清單與 consumer 會 fail closed。
- **Ruling（Coordinator）**：只在「存的帳號編號缺漏或與該帳戶目前編號不同」時允許同帳戶改綁；不強制取消綁定，不做無關 UI。
- **Ruling（Coordinator）**：FaceOrder v3 fixture 逐位元採用；舊文件可讀、訂餐行為不變；不放寬授權或查詢範圍。
- Ruling：櫃台每次寫 `bound` 都**必須**帶 `studentCode` — §3.4「要求 `studentCode` 等於該學生目前的 `studentCode`」。代價：部署前開著的舊版櫃台分頁綁定會被拒（fail closed），重新整理即可。
- Ruling：`studentCode` 不由 UI 傳入；repository 在既有交易內從已讀的學生快照取得（不增加讀寫），格式不符就在寫入前 fail closed。`BindEnrollmentInput`、`FaceBindingMutationResult` 不變。
- Ruling：EasyOrder 解碼器保持嚴格 — `studentCode` 只允許出現在 `state == 'bound'`，且須符合 `STUDENT_CODE_REGEX`；其餘情況維持 `UNSUPPORTED_SCHEMA`（Rules 已保證形狀，例外即資料損毀）。平板端「不顯示、不報錯」是 FaceOrder 的行為，不套用到 EasyOrder。
- Ruling：Rules §10 fixture 測試把 fixture 用的學生（`STUDENT_A` = `11111111-…`）帳號編號種成 fixture 的 `012`，只在該測試內處理，不改其他測試的種子。

## 4. Phase／PR 拆分

**只有一個 Phase = 一個 PR（P1）。** 理由：先上新 Rules 會拒絕舊寫入端；先上新寫入端會被舊 Rules 拒絕；若 Web 解碼器未同步更新，寫入後自己的查詢與訂餐流程會 fail closed。先放寬解碼器雖可單獨部署，卻不能交付 #762 的寫入驗收，無須拆成另一個 PR。PR 內以 commit 區分 RED／GREEN。

建議 branch：`feat/762-face-binding-student-code`（從最新 `origin/main`）。

### P1 — Rules、解碼器、寫入、UI 條件與 fixture

**前置**：#761（契約 v3，`f1b7ea9`）、#763／#765（`1f20efe`）已在 `main`。實作與審查**不**依賴 FaceOrder 安裝；**merge** 依賴 §6 G2。

#### Task A — fixture 與契約版本（測試資料，放 RED commit）
- 新增 `frontend/src/firebase/__tests__/fixtures/faceBridge/contract-v3.json`，內容直接取自 `cheerc/talented-faceorder` 已釘選的 blob（見 §5 的 `git show`），不轉碼、不格式化，逐位元相同；刪除 `contract-v2.json`；四個 spec 的路徑與描述字串改指 v3。

#### Task B — Rules（`firestore.rules`）
- 新 helper 取代 `validFaceBindingBase` 開頭的 `exactFaceMap`（`exactFaceMap` 本身不動）：
  ```
  data is map
    && data.keys().hasOnly([<原 12 欄>, 'studentCode'])
    && ((data.size() == 12 && !('studentCode' in data))
        || (data.size() == 13 && 'studentCode' in data))
  ```
- `validFaceBindingCreate`、`validFaceBindingDeviceUpdate`：加 `!('studentCode' in after)`。
- `validFaceBindingStaffUpdate`：
  - `bound` 分支：`'studentCode' in after && validStudentCode(after.studentCode) && get(/databases/$(database)/documents/students/$(after.studentId)).data.studentCode == after.studentCode`，**取代** `exists(...)`（同一份文件存取，次數不變；學生不存在時 `get` 出錯即拒絕，與現在相同）。
  - `pending`、`removed` 分支：加 `!('studentCode' in after)`。
- 不新增 `match`、不改其他 helper；事件建立與 claim 不變。

#### Task C — 解碼器（`frontend/src/domain/faceBridge.ts`）
- `FACE_CONTRACT_VERSION = 3`。
- `FaceBindingRecord` 加 `studentCode: string | null`。
- `decodeFaceBinding`：接受 `BINDING_KEYS` 或 `BINDING_KEYS + 'studentCode'`；有 `studentCode` 時只允許 `bound` 且符合 `STUDENT_CODE_REGEX`（自 `domain/student.ts` 匯入），否則拋 `FaceBridgeDecodeError`；沒有時回 `null`。
- 受型別影響需補欄位的建構處（TS）：`CloudFaceBridgePage.test.tsx:122` `makeBinding`，以及其他直接建構 `FaceBindingRecord` 的測試 builder（實作時以 `npx tsc -p tsconfig.app.json --noEmit --pretty false` 找全）。

#### Task D — Repository（`frontend/src/firebase/faceBridgeRepository.ts`）
- `commitStaffBindingUpdate`：`bound` 寫入時於交易內由 `studentSnap` 取 `studentCode`，以 `STUDENT_CODE_REGEX` 檢查（不符 → `FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', …)`，不寫入），併入 `tx.update`。形式（payload builder 或旗標）由 Implementer 決定。
- `unbindBinding`、`removeBinding` 的 payload 加 `studentCode: deleteField()`。
- 讀取路徑（`listBindings`、`readBinding`、`readStudentBindings`）不改程式，靠 Task C 接受新舊形狀。
- 不新增讀寫、不改重試／診斷流程。

#### Task E — UI 條件（`CloudFaceBridgePage.tsx:402`）
- `canRebind` 改為：選不同帳戶，**或**選同一帳戶且 `binding.studentCode !== boundStudent.studentCode`（`boundStudent` 為頁面已載入的該帳戶；找不到帳戶時維持停用）。文案、對話框與其他 UI 不變。

#### Task F — 文件（GREEN 之後、開 PR 前）
- 依 `project-docs-maintain` 做 docs-check：`docs/DEVELOPMENT-HANDOFF.md` 新增 #762 接手點（未部署、merge 受 §3.11 限制）；spec §3 開頭「v3 尚未實作」的狀態句只做事實更新（#763 已由 #765 實作、#762 本 PR），不改契約內容。handoff 中「v2 仍未部署 `firebase-test`」的敘述與 deploy 歷史不一致（見 §8），在 G3 核實前不改寫。

## 5. TDD 與驗證

### RED commit（只含測試與 Task A fixture）
在 Emulator 實際跑，預期下列測試因行為原因失敗、其他既有測試仍通過。TypeScript 型別錯誤（`studentCode` 尚未在型別上）不算 RED 證據；RED 以 vitest 執行期的斷言失敗為準。

1. `frontend/src/firebase/__tests__/faceBridgeRules.spec.ts`（真 Rules）
   - 櫃台以正確 `studentCode` 綁定、改綁到其他學生 → 成功 **[RED：今天被拒]**。
   - 舊 12 欄 `bound`（admin 種）→ 同帳戶改綁並補上 `studentCode` → 成功 **[RED]**。
   - 櫃台寫 `bound` 不帶 `studentCode` → 拒絕 **[RED：今天允許]**。
   - 拒絕（守護）：其他學生的編號、admin 改過學生編號後用舊編號、`'1'`、`''`、`null`、整數 `12`、`'0001'`、學生不存在、非持有人／過期 epoch 帶正確編號。
   - 取消綁定／移除時保留 `studentCode` → 拒絕；以 `deleteField()` 清除 → 允許（守護）。
   - 平板建立或更新帶 `studentCode`（任何 state）→ 拒絕；平板把 v3 `bound` 重設為 `pending`（整份寫入、欄位消失）→ 允許（守護）。
   - 既有 Rules 測試中，凡預期櫃台 `bound` 寫入成功，更新為合法 v3 payload；凡測其他守門條件（例如 revision、epoch 或篡改平板欄位），應給正確編號，避免因漏欄而誤判測到了原守門。保留 admin 種入的舊資料以測讀取相容。
   - §10 fixture：v3 `bound` 樣本由櫃台寫入成功 **[RED]**；admin 種 `boundWithoutStudentCode` 後，平板建立事件與 claim 仍成功；櫃台寫 `boundWithoutStudentCode` 形狀被拒；既有 staff／device 授權案例全部保持。
2. `frontend/src/firebase/__tests__/faceBridgeRepository.spec.ts`（repository 入口＋真 Rules）
   - `bindEnrollment` 寫入的 `studentCode` 等於學生文件目前值（admin 讀回）**[RED]**；改綁到其他學生會更新；admin 改學生編號後同帳戶改綁會刷新 **[RED]**。
   - 完整生命週期：綁定 → 改綁 → 取消綁定 → 移除；另從含編號的 v3 `bound` 直接移除，分別驗證取消綁定與直接移除後 `studentCode` 欄位不存在 **[RED：舊版本不寫入編號，也無法解碼預先種入的 v3 文件]**。
   - `listBindings`、`readBinding` 讀新舊混合文件 **[RED]**；`readStudentBindings` 讀同一學生的舊＋v3 `bound` → 回 2 筆 **[RED]**。
   - 嚴格解碼（`decodeFaceBinding`）：接受 v3 `bound` 與 `boundWithoutStudentCode`；拒絕 `pending`／`unboundByStaff`／`removed`／`revoked` 帶 `studentCode`、格式錯、`null`、數字、多餘欄位。
3. `frontend/src/firebase/__tests__/faceOrderConsumer.spec.ts`（consumer 入口＋真 Rules）
   - 共用帳戶：一筆舊 `bound`、一筆 v3 `bound`（`studentCode` 刻意與帳戶目前編號不同）→ 兩次刷臉皆 `ORDERED`、第三次 `ALREADY_ORDERED` **[RED：今天解碼失敗而 fail closed]**。
   - 單人 v3 `bound` → `ORDERED`，`studentCode` 不影響結果。
4. `frontend/src/domain/__tests__/faceBridge.test.ts`：分別斷言 `FACE_CONTRACT_VERSION` 與 `fixture.contractVersion` 均為 `3` **[RED]**。
5. `frontend/src/components/cloud/CloudFaceBridgePage.test.tsx`（UI flow，mock repository）：同帳戶、`studentCode` 為 `null` 或與帳戶目前編號不同 → 「改綁帳戶」可按，送出時以同一 `studentId`、原 `bindingRevision` 呼叫 `bindEnrollment` 恰一次 **[RED]**；編號相同 → 停用（守護）。

RED 命令（工作目錄 `frontend/`；只用 `demo-easyorder`）：
```bash
npm run test:face-bridge-rules
npx vitest run src/domain/__tests__/faceBridge.test.ts src/components/cloud/CloudFaceBridgePage.test.tsx
```
預期：新行為斷言與改用 v3 payload 的正向案例因實際行為不符而失敗（例如 Rules 拒絕合法 v3、接受缺欄寫入、舊解碼器拒讀或 UI 未開放改綁）。逐項辨識預期失敗與非預期回歸；若失敗原因是 runner、編譯、fixture 路徑或測試種子錯誤，先修正測試再跑，不能當 RED 證據。未執行前一律寫「預期」。

### GREEN commit（Task B–E）＋ 文件 commit（Task F）
命令（`frontend/`）：
```bash
npm run test:face-bridge-rules          # 等同 CI ci.yml:179；CI 另檢查 total>=38、0 failed、0 skipped
npm run test:cloud-rules-matrix         # Rules 有改；含 cloudRulesMatrix.spec.ts:535 的舊文件種子
npx vitest run src/domain/__tests__/faceBridge.test.ts src/components/cloud/CloudFaceBridgePage.test.tsx
npx tsc --noEmit                         # CI 的根設定檢查
npx tsc -p tsconfig.app.json --noEmit --pretty false
npm run lint
npx vitest run
npm run build
npx firebase emulators:exec --project demo-easyorder --only auth,firestore "npx playwright test --config playwright.config.ts e2e/cloud-face-bridge.spec.ts"
```
- App TypeScript：在基準及 GREEN 執行相同 App 專案命令，保留 exit 和完整 diagnostics；要求相對基準無新增診斷，不把既有非零 exit 或根設定通過寫成 App TSC 通過。參考 [App baseline](../../ops/baselines/75e7a96-tsc-app.txt)。
- fixture 逐位元檢查（EasyOrder repo 根目錄）：將 `FACEORDER_REPO` 設為可讀取釘選 commit 的 `cheerc/talented-faceorder` 本機 clone 路徑。使用 Bash，確保上游 `git show` 失敗也會讓命令失敗。
  ```bash
  set -o pipefail
  git -C "$FACEORDER_REPO" show 412eb0fb29c551d1958e94052acfa981eadd3a2d:easyorderlink/src/test/resources/contract/contract-v3.json \
    | cmp - frontend/src/firebase/__tests__/fixtures/faceBridge/contract-v3.json
  ```
- Rules 存取預算：以 diff 證明 `exists` → `get` 一對一替換、helper 無新增 `get`／`exists`；櫃台改綁仍最多 3 次（§3.4）。
- 完整 E2E 八組與 Hosting smoke 以 PR 的 CI 為準；本機未跑的組別在 PR 標為未執行。
- PR body 依 handoff：base/head SHA、RED／GREEN SHA、命令／exit／測試數、CI run、未部署、merge 受 §3.11 限制。

## 6. 各階段與 gate（分開判斷）

| 階段 | 內容 | 前提 | 誰 |
|---|---|---|---|
| G0 計畫交付 | Plan branch；Gate 1 核對確切 commit | Gate 1 尚未通過 | Planner／Coordinator |
| G1 實作與審查 | P1 RED／GREEN、開 PR、獨立審查（依 `REVIEW.md`，屬 🔴 第 2、3 類必查區）、CI | Coordinator 派工；**不需**等 FaceOrder | Implementer／Reviewer |
| G2 合併 | exact-head 審查通過、required CI 全綠，且滿足 §3.11 第 3、4 點。**`firebase-test` 安裝前提已滿足**：FaceOrder #16 已關閉、#21 已合併；Owner 確認由 `59196ee8be83ea4603e3525e365fb9e78a095545` 建置、以同簽章安裝並啟動的平板，就是 `firebase-test` 唯一一台使用中的平板。不必重問平板數量。此證據僅涵蓋安裝，不是執行期驗收、線上後端版本證明或 `firebase-production` 授權 | 仍待實作 PR 的 exact-head 審查、required CI 和合併核可 | Coordinator 判定、作者 merge |
| G3 環境核實 | 在任何部署或實機清單之前，核實目標環境現況（見 §8 第 1 點）；不為了解除 #21 的阻擋而部署較舊版本 | G2 完成 | Coordinator／Owner |
| G4 部署 `firebase-test` | 依 CLAUDE.md，agent 事前告知 target、commit、方式後以 `gh` 觸發並核准 `Deploy to Firebase` | G2、G3 | Coordinator 指派 |
| G4' `firebase-production` | **本案未授權**。該環境須獨立滿足 §3.11 的相容 APK 前提並核實環境；部署授權依 `CLAUDE.md`，不能沿用 `firebase-test` 的確認 | 獨立於 G4 | Owner |
| G5 部署後實機檢查（Owner） | 部署後先重新整理所有櫃台分頁；新綁定在平板顯示「帳號 {編號}」；部署前已重綁、無編號的項目仍可訂餐、不顯示編號；同帳戶改綁補上編號；取消綁定／移除後無編號；共用帳戶新舊文件混合時份數正確；v2 取消綁定與移除行為（以 G3 核實的基準區分新驗收與回歸） | G4 | Owner |

## 7. 風險與回歸防護

- **舊版櫃台分頁**：部署後仍開著的舊 bundle 讀到 v3 文件會解碼失敗（清單顯示格式異常，consumer 對該帳戶 fail closed、不扣款）；寫 `bound` 不帶編號會被新 Rules 拒絕。處置：部署後重新整理櫃台分頁（列入 G5 第一步與 PR 說明）。
- **Rollback 不乾淨**：回退到舊 Rules／舊解碼器後，已寫入 `studentCode` 的文件會讓舊程式解碼失敗、櫃台無法以 UI 取消綁定或移除。優先以 forward fix 處理；若需資料修復，由 Owner 另行核准與規劃；不在本 PR 直接操作部署環境資料。PR 與 handoff 需寫明。
- **未升級平板**：#762 上線後，未裝 v3 APK 的平板讀到帶編號的綁定會停擺（§3.11）；靠 G2 防護。
- **訂餐可用性不依賴 `studentCode`**：consumer 第 5 步與人數計算都不讀它，以 §5 第 3 項的混合文件測試守住。
- **授權不放寬**：既有 staff／device 授權拒絕案例全數保留並新增 `studentCode` 相關拒絕案例；不新增 `match`、不改 `listWithinLimit` 或查詢。
- 後續候選（不在本 PR）：在「刷臉平板」頁標示哪些已綁項目缺帳號編號，方便櫃台對帳。

## 8. 未知與待確認

1. **`firebase-test` 目前部署版本（未核實）**：handoff 寫「v2 仍未部署 `firebase-test`」，但 GitHub Actions 歷史顯示 run `48238567146`（Deploy to Firebase，job「Deploy firebase-test」success，2026-12-09T05:46Z）部署了 `51f2899`（v2，#760）。兩者都只是紀錄，不代表線上現況。G3 須在部署或實機清單前核實：`gh run list --repo cheerc/talented-easyorder --workflow deploy.yml` 對照 head SHA，並由 Owner 在櫃台頁確認是否已是「取消綁定」（v2）而非「停用綁定」（v1）。核實前不改寫 handoff 的該句。
2. **安裝證據已齊，不等於實機驗收**：#16 已關閉、#21 已合併；Owner 2026-12-09 確認 `firebase-test` 使用中的唯一平板已安裝並啟動相容 APK（見 G2）。不需再次確認台數。Owner 之後執行 G5 實機驗收；G3 另行核實實際連線環境與後端現況。沒有 `firebase-production` 的安裝確認或部署授權。
3. 部署後 `firebase-test` 既有 `bound` 文件的數量與來源（v3 APK 重設後櫃台是否已在 #762 部署前重綁）：決定 G5 需要補改綁的項目，由 Owner 在櫃台頁觀察。
4. Implementer 若發現 `commitStaffBindingUpdate` 的 payload 型別不便於交易內組裝，可調整內部 helper 形狀，但不得改 public 輸入／輸出或增加讀取；若需要，回報 Coordinator。
