// 部署前檢查：要部署的 commit 必須跑過成功的 E2E；只差文件（分類同 ci-change-scope.mjs）時沿用那次結果。
// 查詢失敗、比對不了或找不到紀錄都停止。deploy.yml 與 `deploy.sh deploy-test` 共用。
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classify } from './ci-change-scope.mjs';

export function requireE2ePass({ repo, sha, cwd = process.cwd() }) {
  const run = (command, args) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const raw = run('gh', ['api', `repos/${repo}/actions/workflows/e2e-tests.yml/runs?branch=main&status=success&per_page=100`]);
  for (const { head_sha: passed } of JSON.parse(raw).workflow_runs) {
    if (passed === sha) return passed;
    let diff;
    try {
      diff = run('git', ['diff', '--name-only', '--no-renames', passed, sha, '--']);
    } catch {
      continue; // 本機沒有那個 commit，無法比對：不採用這次執行。
    }
    if (classify(diff.split('\n')).docsOnly) return passed;
  }
  throw new Error(`${sha} 沒有成功的 E2E 執行。先執行 gh workflow run e2e-tests.yml --ref main，成功後再部署。`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha } = process.env;
    if (!repo || !sha) throw new Error('缺少 GITHUB_REPOSITORY 或 GITHUB_SHA');
    console.log(`E2E success for this code (run commit ${requireE2ePass({ repo, sha })})`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
