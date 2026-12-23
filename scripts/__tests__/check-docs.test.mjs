import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../check-docs.mjs', import.meta.url));
const made = [];
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// 每個案例都是一個真的 git repo，走 CI 用的同一個指令入口。
function run(files, { untracked = {}, remove = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'check-docs-'));
  made.push(root);
  const write = (entries) => {
    for (const [name, body] of Object.entries(entries)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), body);
    }
  };
  const git = (...args) => assert.equal(spawnSync('git', ['-C', root, ...args]).status, 0, args.join(' '));
  git('init', '-q');
  write(files);
  git('add', '-A');
  write(untracked);
  remove.forEach((name) => rmSync(join(root, name)));
  const r = spawnSync(process.execPath, [cli, root], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function passes(files, options) {
  const r = run(files, options);
  assert.equal(r.status, 0, r.stderr);
}

function fails(files, expected, options) {
  const r = run(files, options);
  assert.equal(r.status, 1, `應該失敗：${r.stdout}${r.stderr}`);
  const lines = r.stderr.trim().split('\n');
  assert.equal(lines.length, expected.length, r.stderr);
  expected.forEach((pattern, i) => assert.match(lines[i], pattern));
}

test('有效的相對連結、錨點與反引號路徑通過', () => {
  passes({
    '.gitignore': '.env*\nnode_modules\n',
    'README.md': [
      '# 說明',
      '[指南](docs/guide.md) [章節](docs/guide.md#31-v3-部署順序硬性-gate) [重複](docs/guide.md#章節-1)',
      '[本頁](#說明) [含標記](docs/guide.md#使用-npm-ci-與連結) [目錄](docs/) [根目錄起算](/docs/guide.md)',
      '![圖](docs/a%20b.svg) [標題](docs/guide.md "提示") [角括號](<docs/a b.svg>)',
      '[外部](https://example.com/missing.md) <mailto:a@example.com> [信](mailto:a@example.com)',
      '參考式 [指南][g]。',
      '',
      '[g]: docs/guide.md',
      '',
      '`docs/guide.md` `docs/` `docs/**` `docs/**/*.json` `docs/guide.md:3-5` `docs/guide.md#章節`',
      '被忽略的本機檔：`docs/.env`、`docs/node_modules/x/y.mjs`',
      '不是 repo 路徑：`students/{studentId}` `days/` `/tmp/x` `origin/main` `docs/<檔名>.md` `npm run docs/x`',
      '行內程式碼裡的連結不算：`[x](nope.md)`',
      '```',
      '[x](nope.md) `docs/nope.md`',
      '```',
      '~~~~md',
      '```',
      '[x](nope.md)',
      '~~~~',
    ].join('\n'),
    'docs/guide.md': [
      '## 3.1 v3 部署順序（硬性 gate）',
      '## 章節',
      '## 章節',
      '## 使用 `npm ci` 與[連結](../README.md)',
      '```bash',
      '# 不是標題',
      '```',
      '`../README.md` `./a b.svg`',
    ].join('\n'),
    'docs/a b.svg': '<svg/>',
    'app/CLAUDE.md': '`src/main.ts` `../docs/guide.md`\n',
    'app/src/main.ts': '',
  });
});

test('失效連結失敗，並指出檔案與行號', () => {
  fails({ 'README.md': '# x\n\n[壞](docs/nope.md)\n' }, [/README\.md:3 .*失效連結.*docs\/nope\.md/]);
  fails({ 'README.md': '![壞](nope.png)\n' }, [/README\.md:1 .*失效連結/]);
  fails({ 'README.md': '[壞][r]\n\n[r]: nope.md\n' }, [/README\.md:3 .*失效連結/]);
  fails({ 'docs/a.md': '[出界](../../issues)\n' }, [/docs\/a\.md:1 .*失效連結/]);
  fails({ 'README.md': '[大小寫](Docs.md)\n', 'docs.md': '' }, [/失效連結.*Docs\.md/]);
});

test('已刪除但仍在索引的檔案算失效；尚未 git add 的新檔算存在', () => {
  fails({ 'README.md': '[a](a.md)\n', 'a.md': '' }, [/失效連結/], { remove: ['a.md'] });
  passes({ 'README.md': '[b](b.md)\n' }, { untracked: { 'b.md': '' } });
});

test('被 .gitignore 忽略的檔案不能當連結目標', () => {
  fails({ '.gitignore': '.env\n', 'README.md': '[env](.env)\n' }, [/失效連結/], { untracked: { '.env': '' } });
});

test('失效錨點失敗', () => {
  fails({ 'README.md': '# 有\n[a](#沒有)\n' }, [/README\.md:2 .*失效錨點.*#沒有/]);
  fails(
    { 'CONTRIBUTING.md': '[setup](./README.md#fork--setup)\n', 'README.md': '## Getting Started\n' },
    [/CONTRIBUTING\.md:1 .*失效錨點.*fork--setup/],
  );
  // 程式區塊裡的 # 不產生錨點
  fails({ 'README.md': '```\n# 註解\n```\n[a](#註解)\n' }, [/失效錨點/]);
});

test('反引號裡不存在的 repo 路徑失敗', () => {
  fails({ 'README.md': '看 `docs/nope.md`。\n', 'docs/a.md': '' }, [/README\.md:1 .*失效路徑.*docs\/nope\.md/]);
  fails({ 'README.md': '`docs/gone/**` `docs/gone/`\n', 'docs/a.md': '' }, [/docs\/gone\/\*\*/, /docs\/gone\//]);
  fails({ 'app/CLAUDE.md': '`src/nope.ts`\n', 'app/src/main.ts': '' }, [/app\/CLAUDE\.md:1 .*src\/nope\.ts/]);
  fails({ 'docs/a.md': '`../nope.md`\n' }, [/失效路徑.*\.\.\/nope\.md/]);
});

test('清單項目裡的程式區塊與行首的行內程式碼，不能讓後面的內容漏檢', () => {
  fails({ 'README.md': '1. ```bash\n   npm ci\n   ```\n[壞](nope.md)\n' }, [/README\.md:4 .*失效連結/]);
  fails({ 'README.md': '- ~~~\n  x\n  ~~~\n[壞](nope.md)\n' }, [/README\.md:4 .*失效連結/]);
  fails({ 'README.md': '```npm ci``` 安裝。\n[壞](nope.md)\n' }, [/README\.md:2 .*失效連結/]);
  passes({ 'README.md': '- ```\n  [x](nope.md)\n  ```\n' });
});

test('CLAUDE.md 超過 24 KB 失敗，剛好 24,576 bytes 通過；子目錄也算', () => {
  passes({ 'CLAUDE.md': 'a'.repeat(24576), 'sub/CLAUDE.md': 'a'.repeat(24576), 'big.md': 'a'.repeat(30000) });
  fails({ 'CLAUDE.md': 'a'.repeat(24577) }, [/CLAUDE\.md .*24,576.*24,577/]);
  fails({ 'sub/CLAUDE.md': '中'.repeat(8193) }, [/sub\/CLAUDE\.md .*24,579/]);
});

test('CI 的必要 check 無條件執行文件檢查，只改文件的 PR 也會跑', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = workflow.split('\n  build-and-test:\n')[1]?.split(/\n  [\w-]+:\n/)[0] ?? '';
  const step = job.split(/\n      - /).find((s) => s.includes('run: node scripts/check-docs.mjs'));
  assert.ok(step, 'build-and-test 要有執行 check-docs 的步驟');
  assert.doesNotMatch(step, /^\s*(if|continue-on-error):/m);
  assert.match(step, /working-directory: \$\{\{ github\.workspace \}\}/);
});
