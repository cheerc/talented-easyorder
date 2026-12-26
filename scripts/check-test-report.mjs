// CI 測試證明步驟的共用檢查：Vitest JSON 報告要存在、至少有一項測試、全部通過且沒有略過；
// 另可指定最低測試數（--min）、必須執行的測試檔（--file）、必須存在且通過的案例（--case 檔名=字串）。
// 用法：node check-test-report.mjs <report.json> --label <名稱> [--min N] [--file 檔名]... [--case 檔名=字串]...
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export function checkReport(report, { min = 1, files = [], cases = [] } = {}) {
  const counts = [report?.numTotalTests, report?.numPassedTests, report?.numFailedTests, report?.numPendingTests];
  if (!counts.every(Number.isInteger)) return { counts, problems: ['report has no test counts'] };
  const [total, passed, failed, skipped] = counts;
  const results = report.testResults ?? [];
  const resultFor = (file) => results.find(r => r.name?.endsWith(`/${file}`));
  const problems = [];
  if (total < Math.max(1, min)) problems.push(`expected at least ${Math.max(1, min)} tests, got ${total}`);
  if (failed !== 0) problems.push(`${failed} failed`);
  if (skipped !== 0) problems.push(`${skipped} skipped`);
  if (passed !== total) problems.push(`only ${passed} of ${total} passed`);
  for (const file of files) if (!resultFor(file)) problems.push(`${file} did not run`);
  for (const { file, text } of cases) {
    const matched = (resultFor(file)?.assertionResults ?? []).filter(c => (c.fullName || c.title || '').includes(text));
    if (matched.length === 0) problems.push(`${file} has no case "${text}"`);
    else if (matched.some(c => c.status !== 'passed')) problems.push(`${file} case "${text}" did not pass`);
  }
  return { counts, files: results.length, problems };
}

function main(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      label: { type: 'string' },
      min: { type: 'string', default: '1' },
      file: { type: 'string', multiple: true, default: [] },
      case: { type: 'string', multiple: true, default: [] },
    },
  });
  const [path, ...extra] = positionals;
  if (!path || extra.length || !values.label) throw new Error('usage: check-test-report.mjs <report.json> --label <name>');
  if (!/^\d+$/.test(values.min)) throw new Error(`--min must be a whole number, got "${values.min}"`);
  const cases = values.case.map(spec => {
    const at = spec.indexOf('=');
    if (at < 1 || at === spec.length - 1) throw new Error(`--case must be <file>=<text>, got "${spec}"`);
    return { file: spec.slice(0, at), text: spec.slice(at + 1) };
  });
  let report;
  try {
    report = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Vitest JSON report is missing or unreadable (${error.message}); ${values.label} cannot be confirmed.`);
  }
  const { counts: [total, passed, failed, skipped], files, problems } = checkReport(report, { min: Number(values.min), files: values.file, cases });
  console.log(`${values.label}: total=${total}, passed=${passed}, failed=${failed}, skipped=${skipped}, files=${files}`);
  if (problems.length) throw new Error(`${values.label}: ${problems.join('; ')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
