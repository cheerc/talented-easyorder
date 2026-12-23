// 文件檢查，CI 與本機共用：node scripts/check-docs.mjs [repo 目錄]
// 1. Markdown 的相對連結與錨點指得到東西。
// 2. 反引號裡的 repo 路徑存在。
// 3. 每份 CLAUDE.md 不超過 24 KB。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLAUDE_MD_LIMIT = 24576;

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url));

function git(...args) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status === null || r.status > 1) throw new Error(`git ${args.join(' ')} 失敗：${r.error ?? r.stderr}`);
  return r;
}

// 以 git 的檔案清單判斷存在與否（含尚未 add 的新檔）：本機與 CI 結果一致，大小寫也要相符。
const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').stdout
  .split('\0')
  .filter((name) => name && existsSync(posix.join(root, name)));
const fileSet = new Set(files);
const dirSet = new Set(['.']);
for (const file of files) {
  for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) dirSet.add(dir);
}

const normalize = (path) => posix.normalize(path).replace(/(?<=.)\/$/, '');
const exists = (path) => fileSet.has(path) || dirSet.has(path);
const insideRepo = (path) => path !== '..' && !path.startsWith('../') && !posix.isAbsolute(path);
// 本機才有的檔案（如 frontend/.env、node_modules）允許在反引號裡提到，但不能當連結目標。
const ignored = (path) => git('check-ignore', '-q', '--', path).status === 0;

// 開頭可帶清單記號（`1. ```bash`）；結尾只有記號本身。
const FENCE_OPEN = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;

// 程式區塊外的每一行與行號。
function proseLines(text) {
  const lines = [];
  let fence = null;
  text.split(/\r?\n/).forEach((line, index) => {
    if (fence) {
      const close = line.match(FENCE_CLOSE)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      return;
    }
    const open = line.match(FENCE_OPEN);
    // ``` 後面同一行還有反引號的是行內程式碼，不是區塊開頭。
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) fence = open[1];
    else lines.push([index + 1, line]);
  });
  return lines;
}

const CODE_SPAN = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;

// GitHub 為標題產生的錨點；重複的依序加 -1、-2。
const anchorCache = new Map();
function anchors(file) {
  if (anchorCache.has(file)) return anchorCache.get(file);
  const found = new Set();
  const seen = new Map();
  for (const [, line] of proseLines(readFileSync(posix.join(root, file), 'utf8'))) {
    for (const [, id] of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) found.add(id.toLowerCase());
    const heading = line.match(/^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/);
    if (!heading) continue;
    const slug = heading[1]
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .split('`')
      .map((part, i) => (i % 2 ? part : part.replace(/<[^>]*>/g, '')))
      .join('')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
      .replaceAll(' ', '-');
    let unique = slug;
    while (seen.has(unique)) {
      seen.set(slug, seen.get(slug) + 1);
      unique = `${slug}-${seen.get(slug)}`;
    }
    seen.set(unique, 0);
    found.add(unique);
  }
  anchorCache.set(file, found);
  return found;
}

const decode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

const INLINE_LINK = /\]\(\s*(<[^>]*>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const REFERENCE_LINK = /^ {0,3}\[(?!\^)[^\]]+\]:\s*(<[^>]*>|\S+)/g;

function linkProblem(file, url) {
  const target = url.replace(/^<|>$/g, '');
  if (/^([A-Za-z][A-Za-z0-9+.-]*:|\/\/)/.test(target)) return null;
  const hash = target.indexOf('#');
  const path = decode(hash < 0 ? target : target.slice(0, hash));
  const anchor = hash < 0 ? '' : decode(target.slice(hash + 1)).toLowerCase();
  let resolved = file;
  if (path) resolved = normalize(path.startsWith('/') ? `.${path}` : posix.join(posix.dirname(file), path));
  if (!exists(resolved)) return `失效連結 ${url}`;
  if (anchor && resolved.endsWith('.md') && !anchors(resolved).has(anchor)) return `失效錨點 ${url}`;
  return null;
}

// 反引號內容看起來是 repo 路徑時回傳要檢查的位置，否則 null（例如 Firestore 路徑、命令、分支名）。
// 只認兩種寫法：從 repo 根目錄的頂層資料夾起算，或從文件所在資料夾起算（`./`、`../`、子資料夾）。
function codePathTarget(file, span) {
  const text = span.trim().replace(/#.*$/, '').replace(/(:\d+(-\d+)?)+$/, '');
  if (!/^[\p{L}\p{N}_.@\-*?[\]/]+$/u.test(text) || !text.includes('/') || text.startsWith('/')) return null;
  const segments = text.split('/');
  if (segments.includes('...')) return null;
  const glob = segments.findIndex((s) => /[*?]/.test(s));
  const literal = (glob < 0 ? segments : segments.slice(0, glob)).join('/');
  if (!literal) return null;
  const here = posix.dirname(file);
  const [first] = segments;
  let resolved;
  if (first === '.' || first === '..') resolved = posix.join(here, literal);
  else if (dirSet.has(first)) resolved = literal;
  else if (dirSet.has(posix.join(here, first))) resolved = posix.join(here, literal);
  else return null;
  return normalize(resolved);
}

function codePathProblem(file, span) {
  const resolved = codePathTarget(file, span);
  if (resolved === null || exists(resolved)) return null;
  if (insideRepo(resolved) && ignored(resolved)) return null;
  return `失效路徑 \`${span}\``;
}

const problems = [];
for (const file of files.filter((name) => name.endsWith('.md')).sort()) {
  for (const [number, line] of proseLines(readFileSync(posix.join(root, file), 'utf8'))) {
    const report = (problem) => problem && problems.push(`${file}:${number} ${problem}`);
    for (const [, , span] of line.matchAll(CODE_SPAN)) report(codePathProblem(file, span));
    const prose = line.replace(CODE_SPAN, ' ');
    for (const pattern of [INLINE_LINK, REFERENCE_LINK]) {
      for (const [, url] of prose.matchAll(pattern)) report(linkProblem(file, url));
    }
  }
}
for (const file of files.filter((name) => posix.basename(name) === 'CLAUDE.md').sort()) {
  const { size } = statSync(posix.join(root, file));
  if (size > CLAUDE_MD_LIMIT) {
    const format = (n) => n.toLocaleString('en-US');
    problems.push(`${file} 超過 ${format(CLAUDE_MD_LIMIT)} bytes（目前 ${format(size)}）`);
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`文件檢查通過（${files.filter((name) => name.endsWith('.md')).length} 份 Markdown）`);
}
