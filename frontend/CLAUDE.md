# Frontend 指引

適用於 `frontend/`；改 root 的 `firestore.rules`、`scripts/` 或 CI 時也要讀。Node 版本以 [`../.nvmrc`](../.nvmrc) 與 [`package.json`](package.json) 的 engines 為準。安全邊界與資料相容規則在[根目錄指引](../CLAUDE.md)，這裡只寫前端怎麼做。

## 命令

工作目錄皆為 `frontend/`：

```bash
npm run dev                 # 需要 .env（範本 .env.example）
npm run lint                # 含模組界線、漏接 Promise、switch 漏分支
npx knip --production       # 死碼檢查，必須 0；例外寫法見 knip.jsonc
npm run build
npx vitest run              # 單元測試；Emulator 專用的 suite 會 skip
npm run test:cloud-backup   # 備份與重播，用 Firestore Emulator
npm run test:e2e            # 完整 E2E，用 Auth／Firestore Emulator
```

其他 Emulator suite 見 [`package.json`](package.json) 的 `test:*`；PR 必跑哪些以 [CI workflow](../.github/workflows/ci.yml) 為準。

- **帳務、command、Rules 的證明要在 Emulator 實際執行。** 一般 Vitest 會把這些 suite 標成 skip，skip 不是通過。
- **型別檢查用 `npx tsc -b`**（CI 同一個命令），涵蓋 `tsconfig.json` 參照的每個 project，必須 0 錯誤。不帶 `-b` 或 `-p` 的 `npx tsc --noEmit` 不會檢查任何檔案，Vite build 也不做型別檢查，兩者都不能代替。`e2e/`、`playwright*.config.ts`、`vite.p13a-no-config.config.ts` 不在任何 project 內。
- **依賴帶 install script 時 `npm ci` 會失敗**（`.npmrc` 的 `strict-allow-scripts`，刻意如此）：先 `npm ci --ignore-scripts`，用 `npm install-scripts ls` 列出，以 `npm install-scripts approve|deny <pkg>` 判定並在 PR 寫理由，再重跑 `npm ci`。

## 程式導航

| 位置 | 內容 |
|---|---|
| `src/appMode.ts`、`src/App.tsx` | 判定 Firebase 設定、組裝應用 |
| `src/providers/`、`src/auth/` | Firebase 初始化、登入、使用權 |
| `src/domain/` | 領域契約與算式 |
| `src/firebase/` | 雲端 repository、command、備份 |
| `src/store/`、`src/components/` | 狀態與畫面 |

沿用附近的分層與測試寫法。

## 動到下列行為前，先讀規格

規則全文在[後端 spec](../docs/superpowers/specs/2026-10-13-free-production-backend-spec.md)，這裡只列一句提醒：

- **寫入**（§6、§8）：業務寫入只經 typed command／repository，UI 不直接寫 Firestore，也不離線排隊；授權由 Rules 決定，不是登入畫面。
- **使用權**（§4.2）：是否有效由伺服器與 Rules 判定，不用本機倒數。
- **結果未知**（§6.2、§8、[命令復原契約](../docs/superpowers/specs/2026-10-21-cloud-command-recovery-contract.md)）：保留原 command ID，先查 receipt；不可當成失敗換 ID 重送或再收一次款。
- **讀取**（§8）：以伺服器確認過的資料為準；過期、不完整或讀不到時停下來，不猜。
- **缺 Firebase 設定**（§5、§8）：只顯示標題與錯誤訊息（`main` 的 aria-label 為「Firebase 設定錯誤」），不得退回或新增任何本機業務資料模式。
