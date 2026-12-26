// `build-and-test` 彙總：change-scope 成功，且每個工作的結果符合分類才通過。
// 完整 CI 時每個工作都要 success；只改文件時每個工作都要 skipped。失敗、取消、缺少一律不通過。
import { fileURLToPath } from 'node:url';

const JOBS = ['static-and-unit', 'capacity', 'restore-and-matrix', 'emulator-commands', 'emulator-records'];

export function gateProblems(needs) {
  const scope = needs?.['change-scope'];
  if (scope?.result !== 'success') return [`change-scope: ${scope?.result || 'missing'}`];
  const docsOnly = scope.outputs?.docs_only;
  if (docsOnly !== 'true' && docsOnly !== 'false') return [`change-scope: invalid docs_only "${docsOnly ?? ''}"`];
  const expected = docsOnly === 'true' ? 'skipped' : 'success';
  const names = new Set([...JOBS, ...Object.keys(needs).filter(name => name !== 'change-scope')]);
  return [...names].filter(name => needs[name]?.result !== expected)
    .map(name => `${name}: ${needs[name]?.result || 'missing'}, expected ${expected}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let problems;
  try {
    problems = gateProblems(JSON.parse(process.env.NEEDS ?? ''));
  } catch (error) {
    problems = [`cannot read the job results (${error.message})`];
  }
  if (problems.length) {
    console.error(`::error::CI gate failed: ${problems.join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('All required CI jobs passed.');
  }
}
