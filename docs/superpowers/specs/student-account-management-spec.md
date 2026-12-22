# Student Account Management Spec

> **2026-09-29 範圍更新：** 本檔保留為既有設計／實作基線。當時目標見 [Frontend prototype workflow spec](https://github.com/cheerc/talented-easyorder/blob/999169a5f4e2e2a07fed1a1e8cdb6704f0f1b89d/docs/superpowers/specs/frontend-prototype-workflow-spec.md)（已移除，僅供追溯）；現行行為以[後端 spec](2026-10-13-free-production-backend-spec.md) 為準。本輪手動名單建檔、獨立期初與停用行為以後端 spec 為準；領域型別或 Firebase CRUD 存在不代表管理 UI 已完成。

> **P3 簡化（學生刪除計畫第三階段）：** 雲端學生頁新增學生只填學員編號（預填最小未使用號碼，已刪除帳號的號碼可再用）與姓名，期初一律 `{ amount: 0, asOfDate: goLiveDate, note: '' }`；要讓學生從非 0 的金額開始，到櫃台記收款、訂餐或退款。畫面不再有「停用」、期初欄位、「更正期初」與缺號列。舊資料中已停用的帳戶仍顯示「已停用」，可「恢復使用」（`SetStudentStatus` → `active`，需原因）或「刪除帳號」。`SetStudentStatus` 與 `CorrectOpening` 命令、Rules 與命令種類都保留，以相容既有資料與回執恢復。

## 功能描述

Student Account Management 定義學員主檔、帳戶餘額、搜尋、匯入驗證流程，以及 Phase 2 人臉辨識 enrollment 所需的學員端資料邊界。

已實作完整的學員領域層（`domain/student.ts`）：`StudentAccount` 型別含 studentId、displayName、status、currentBalance、aliases、className、groupName、faceProfileId、faceEnrollmentStatus。學員編號正規化（`normalizeStudentCode`／`normalizeStudentCodeOrThrow`）。櫃台搜尋支援學號/姓名/別名（`components/ui/studentSearch.ts` 的 `filterStudents`）。名冊匯入驗證、本機建帳與缺號清單函式已於 P3 移除（無呼叫端）。Firebase 整合層（`firebase/studentRepository.ts`（已於 P13d3 刪除）；雲端路徑改走 `cloudStudentRepository` 與不可變命令）處理 CRUD。

核心原則：學員基本資料可以修正，但歷史交易保留當下快照（`StudentSnapshot`）；餘額只能透過可稽核交易改變，不能被一般表單直接覆寫。

## 使用者故事

- As an admin, I want to add a student with only a code and a name, starting from a balance of 0, so that any other starting amount goes through the counter's audited payment, order or refund records.
- As an admin, I want to edit a student's display name and aliases so that operators can find the right student when names change or nicknames are used.
- As an admin, I want to delete an account that has left (after settling its balance to 0) while its tombstone keeps historical ledgers and reports auditable; a student on leave simply keeps the account.
- As an admin, I want a legacy deactivated account to be restorable (恢復使用, with a reason) so that old data stays usable without a deactivate action on screen.
- As a counter operator, I want search results to show id, name, and balance status so that I can confidently pick the correct account during a queue.
- As a counter operator, I want a legacy inactive account to stay searchable but blocked from new meals (payment and refund only) so that old accounts do not get accidental new orders.
- [PLANNED] As an enrollment admin, I want to link one face profile to one active student so that Phase 2 recognition can hand off a stable student id to the PC.
- As an accounting user, I want every balance correction to create an auditable record so that unexplained balance drift is impossible.

## 驗收標準

### Account Creation（P3）

Given the cloud student page has loaded the server list
When the operator opens 新增學生
Then the form has only 學員編號 (prefilled with the smallest code no live account uses; a deleted account's code counts as free) and 姓名, plus a note that a new student's balance starts at $0.

Given the operator submits a valid, unused code and a 1–100 character name
When the page sends `CreateStudent`
Then the payload has `aliases: []` and `openingBalance: { amount: 0, asOfDate: goLiveDate, note: '' }` (the Rules allow exactly the go-live date), and the page waits for the server list re-read before showing the account.

Given the code is already used by a live account
When the operator submits
Then the page rejects it before sending (`學員編號 {code} 已存在。`).

### Student Maintenance

Given a student has existing transactions
When an admin edits the student's `displayName`
Then future search and admin screens show the new name, and existing transactions keep their original `studentNameSnapshot` (captured via `createStudentSnapshot`).

Given a student has existing ledger history
When an admin removes the account
Then there is no hard delete; 刪除帳號 (P2) refunds any positive balance, removes face bindings and writes a `deleted` tombstone. The page offers no deactivate action (P3).

Given a legacy account is `inactive`
When the student page lists it
Then it shows 已停用 with 恢復使用 (a `SetStudentStatus` → `active` command with a 1–500 character reason) and 刪除帳號; the counter search still finds it; selecting it opens payment mode, where payment and refund are allowed and new meals are blocked.

Given an account's opening needs a different amount
When the operator looks for a way to change it
Then the page offers no 更正期初 (P3); the difference is recorded at the counter as a payment, an order or a refund. The `CorrectOpening` command stays for existing data and receipt recovery.

### Account Deletion（雲端 `DeleteStudent`，P1 已交付資料與 Rules 契約；畫面入口為 P2）

Given a cloud account is `active` or `inactive` and its `currentBalance` is 0
When a `DeleteStudent` command commits with a 1–500 character reason
Then the student document stays (status becomes `deleted`; code, name, aliases, balance and opening are unchanged), its `studentCodes/{code}` index is deleted in the same transaction, and the code can be given to a new account.

Given a cloud account's `currentBalance` is not 0
When a `DeleteStudent` command is attempted
Then the client rejects it (`INVALID_INPUT`) and the Rules deny it; the balance must be settled first.

Given a cloud account is `deleted`
When any student write is attempted (order, payment, refund, transaction correction/void/undo, opening correction, rename, code change, status change, a second delete) or a face binding points to it
Then the Rules deny it and the client rejects it (`INVALID_INPUT`); deletion is terminal and has no restore command.

Given a deleted account has transactions
When reports, account history, backup or restore read the data
Then the tombstone is still read and its transactions still resolve to it (report snapshots keep the name at the time); backup replay and restore treat the tombstone's code as free (no index), so a reused code belongs to the new account.

### Balance Integrity

Given an order, payment, or expense transaction is committed
When `recalculateStudentBalances` runs
Then the student's `currentBalance` equals the prior balance plus all transaction amounts, deterministically computed.

Balance is derived from ledger transactions. Direct UI mutation of `currentBalance` is forbidden outside audited migration/correction flows.

### Face Profile Linkage [PLANNED]

The `StudentAccount` type includes `faceProfileId` (optional string) and `faceEnrollmentStatus` (`'none' | 'enrolled' | 'disabled' | 'needs_review'`). These fields are defined but the enrollment UI and face profile management are Phase 2 planned features.

## 技術約束

- Vite 8 + React 19 + TypeScript 6 + Zustand 5.
- Domain model is plain serializable TypeScript data.
- Student ids are stable business identifiers. UI list keys must not depend on array index.
- Historical transactions store `studentNameSnapshot` via `createStudentSnapshot`.
- `currentBalance` is derived/current-state cache updated by ledger operations.
- Student code normalization is deterministic and testable as pure functions (`normalizeStudentCode`).
- Face metadata stores profile references and enrollment status only. Raw biometric data is not stored.
- Test chain: `npx tsc --noEmit`, `npm run lint`, `npx vitest run`, `npm run build`.

## 實際型別（對齊 `domain/student.ts`）

```ts
export type StudentStatus = 'active' | 'inactive' | 'deleted';
export type FaceEnrollmentStatus = 'none' | 'enrolled' | 'disabled' | 'needs_review';

export interface StudentAccount {
  studentId: string;
  studentCode?: string;
  displayName: string;
  status: StudentStatus;
  currentBalance: number;
  aliases: string[];
  className?: string;
  groupName?: string;
  faceProfileId?: string;
  faceEnrollmentStatus: FaceEnrollmentStatus;
  faceCount?: number;
  openingBalance?: OpeningBalance;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export interface OpeningBalance {
  amount: number;
  asOfDate: string;
  note: string;
  createdAt: string;
}

export interface StudentSnapshot {
  studentId: string;
  studentNameSnapshot: string;
}
```

## 與其他模組的介面

### 輸入

- Manual account creation on the cloud student page (code and name; opening 0 on the go-live date).
- Balance-changing events from [訂餐契約](2026-10-16-cloud-orders-contract.md) and [日結契約](2026-10-17-cloud-day-close-contract.md).
- Sync status updates from Firebase (`firebase/studentRepository.ts`, deleted in P13d3).
- Face enrollment link/unlink: the original iPad plan was replaced; see [刷臉契約](faceorder-handoff-spec.md).

### 輸出

- `StudentAccount` records for POS search, admin list/detail, ledger joins, and sync serialization.
- `StudentSnapshot` for transactions: `studentId` and `studentNameSnapshot`.
- Counter search results via `filterStudents` (`components/ui/studentSearch.ts`).

### 依賴關係

- [訂餐契約](2026-10-16-cloud-orders-contract.md) depends on active-student search and current balance display.
- [日結契約](2026-10-17-cloud-day-close-contract.md) depends on stable ids and name snapshots for historical reporting.
- Firebase layer depends on flat serializable student rows and stable revision/update fields.
- Face binding rules (including shared accounts) are defined only in [刷臉契約](faceorder-handoff-spec.md).

## 不在本模組範圍

- Transaction creation UI and keyboard flow; covered by [訂餐契約](2026-10-16-cloud-orders-contract.md).
- Settlement and closeout approval; covered by [日結契約](2026-10-17-cloud-day-close-contract.md).
- Firebase transport, retry, and conflict handling.
- Camera capture and face matching implementation; covered by [刷臉契約](faceorder-handoff-spec.md).
