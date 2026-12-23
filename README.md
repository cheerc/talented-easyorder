# Talented EasyOrder

晚餐櫃台訂餐與現金帳的雲端正式版：在 PC 上操作，前端是 React、Vite 與 Zustand，後端是 Firebase（Firestore、Auth、Hosting）。另有自用研究的 Android 平板 [talented-faceorder](https://github.com/cheerc/talented-faceorder)，刷臉後送單到櫃台。

正式環境尚未啟用，各環境的狀態見 [docs/STATUS.md](docs/STATUS.md)。

## Getting Started

需要 Node.js 24（見 `.nvmrc`）。

```bash
cd frontend
npm ci
cp .env.example .env    # 填入 Firebase Web config
npm run dev
```

缺少 Firebase 設定時畫面只顯示錯誤訊息，不會退回本機模式。測試命令見 [frontend/CLAUDE.md](frontend/CLAUDE.md)；自動化測試用 Emulator，不需要 `.env`。

## 文件

| 想知道 | 看哪裡 |
|---|---|
| 工作規則、哪些事不能做（agent 從這裡開始） | [CLAUDE.md](CLAUDE.md) |
| 開 PR、審查、合併 | [CONTRIBUTING.md](CONTRIBUTING.md)、[REVIEW.md](REVIEW.md) |
| 系統怎麼運作 | [後端 spec](docs/superpowers/specs/2026-10-13-free-production-backend-spec.md)、[刷臉訂餐契約](docs/superpowers/specs/faceorder-handoff-spec.md)、[其他規格](docs/superpowers/specs/) |
| 為什麼這樣決定 | [決策紀錄](docs/decisions.md) |
| 畫面規範 | [前端 UI 規範](docs/FRONTEND-UI-STYLE.md) |
| 部署、備份、還原 | [部署指南](docs/ops/DEPLOYMENT-GUIDE.md)、[備份](docs/ops/firebase-backup-runbook.md)、[還原](docs/ops/firebase-restore-runbook.md) |
