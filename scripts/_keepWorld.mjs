/**
 * _keepWorld.mjs —— keep.test.mjs、keepGuard.test.mjs 共用的假專案與「刷新一次」(規格:儀表板變快)
 *
 * 每一種情況都真的做一次,看兩件事:
 *   ① 該從頭算的資料夾真的從頭算了——不是答案剛好一樣。數的是真的叫了 git 沒有,不是程式自己說的;
 *   ② 留著答案算的整頁＋「還差什麼」白板,跟從頭算的一字不差(AC-5)。
 * 抽查平常關掉(pick),不然分不出是「發現有變」還是「剛好抽到」。
 */
import { check, eq } from './_harness.mjs';   // 要排第一個:它給假的資料家
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = process.env.PIPELINE_MONITOR_HOME;

// 程式每叫一次 git 就記一筆;onAsk 可以在「正要問這一題」的那一刻動手腳(改檔、讓它問不到)
const realExec = cp.execFileSync;
cp.execFileSync = function (file, args, opts) {
  if (Array.isArray(args) && /git$/.test(String(file))) {
    const at = args.indexOf('-C'), dir = at >= 0 ? args[at + 1] : opts?.cwd;
    const q = { dir, args, failed: true };   // 問不到的(分支不存在、沒有 origin…)從來不留,每次都會再問:數「省了幾題」時不算它們
    S.asked.push(q);
    S.onAsk?.(dir, args);
    const out = realExec.apply(this, arguments);
    q.failed = false;
    return out;
  }
  return realExec.apply(this, arguments);
};
syncBuiltinESMExports();
export const { collectAll } = await import('../lib/collect.mjs');
export const { createKeep } = await import('../lib/keep.mjs');
const { todoBoard } = await import('../lib/todo.mjs');
const { withLang } = await import('../lib/lang.mjs');

/* ── 時間:「現在」只取一次(老毛病 P14),每一頁都用同一個凍住的現在 ── */
export const MIN = 60_000, DAY = 1440 * MIN, NOW = Date.now(), RealDate = Date;
export const iso = (min) => new RealDate(NOW - min * MIN).toISOString().replace(/\.\d+Z$/, 'Z');
class Frozen extends RealDate { constructor(...a) { if (a.length) super(...a); else super(S.T); } static now() { return S.T; } }

/** 兩支測試都會改的狀態。T:每一頁凍住的「現在」;when:下一個動作是幾分鐘前做的,一路往現在走;settled:要看哪幾個資料夾 */
export const S = { asked: [], onAsk: null, T: NOW + MIN, when: 600, lang: 'zh', settled: [], keep: createKeep({ pick: () => undefined }) };

export const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'pm-keep-')));
export const transcriptsDir = join(tmp, 'transcripts');
mkdirSync(join(HOME, 'logs'), { recursive: true }); mkdirSync(join(HOME, 'checkpoints'), { recursive: true });

export function page(keep = null) {
  globalThis.Date = Frozen;
  try {
    return withLang(S.lang, () => {
      const all = collectAll({ monitorDir: ROOT, appTitles: new Map(), transcriptsDir, skillHome: tmp, ...(keep ? { keep } : {}) });
      return JSON.stringify({ all, todo: todoBoard(all) });
    });
  } finally { globalThis.Date = RealDate; }
}

/** 一個假專案:主資料夾、一個當 GitHub 的倉庫、幾個 worktree。name 就是專案名(紀錄檔、章檔照它取) */
export function world(name, { branch = 'master', remote = 'origin', init = [] } = {}) {
  const root = join(tmp, name), hub = join(tmp, `${name}.git`);
  const g = (cwd, ...a) => realExec('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_DATE: iso(S.when), GIT_COMMITTER_DATE: iso(S.when) } }).trim();
  const put = (dir, f, body) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), body); };
  const commit = (dir, f, body) => { put(dir, f, body); g(dir, 'add', '-A'); g(dir, 'commit', '-qm', `改 ${f}`); };
  mkdirSync(root);
  g(tmp, 'init', '-q', '--bare', '-b', branch, hub); g(root, 'init', '-q', '-b', branch, ...init);
  put(root, '.gitignore', '.claude/worktrees/\n'); put(root, 'package.json', '{"name":"p","version":"1.0.0"}\n');
  put(root, '.claude/pipeline-stages.json', '{"tiers":{"code":["src/"],"danger":["src/pay.js"]}}\n');
  for (let i = 0; i < 6; i++) commit(root, 'src/a.js', `${i}\n`);
  g(root, 'remote', 'add', remote, hub); g(root, 'push', '-qu', remote, branch);
  const W = (n) => join(root, '.claude/worktrees', n);
  const tree = (n) => { g(root, 'worktree', 'add', '-q', '-b', `claude/${n}`, W(n)); return W(n); };
  const log = join(HOME, 'logs', `${name}.jsonl`);
  const ev = (o) => appendFileSync(log, JSON.stringify({ ts: iso(S.when), ...o }) + '\n');
  const say = (session, cwd) => ev({ hook: 'UserPromptSubmit', session, cwd, prompt: '做一件事', head: g(cwd, 'rev-parse', '--short', 'HEAD') });
  const press = (event, session, cwd) => ev({ event, session, cwd, source: 'human' });
  const stampFile = (n) => join(HOME, 'checkpoints', `${name}__claude_${n}.json`);
  const stamp = (n) => writeFileSync(stampFile(n), JSON.stringify({ commit: g(W(n), 'rev-parse', 'HEAD'), branch: `claude/${n}`, worktree: W(n), at: iso(S.when), checks: ['test'] }));
  return { root, hub, log, g, put, commit, W, tree, say, press, stamp, stampFile };
}

/** 剛才那一次刷新,哪幾個資料夾是從頭算的(真的被問了「現在在哪個版本」) */
export const fresh = () => S.settled.filter((d) => S.asked.some((q) => q.dir === d && q.args.at(-1) === 'HEAD' && q.args.at(-2) === 'rev-parse')).map((d) => basename(d)).join(' ');
/** 做一件事、刷新一次。want:該從頭算的資料夾(照字母);沒列到的就是該用上次答案的 */
export function step(label, want, act = () => {}) {
  S.when -= 1; act(); S.asked = [];
  const got = page(S.keep);
  eq(`${label} → 從頭算的:${want || '沒有'}`, fresh(), want);
  return got;
}
/** 同上,再把整頁＋白板跟從頭算的逐字比(AC-5) */
export function after(label, want, act) {
  const got = step(label, want, act);
  const plain = page(); let i = 0; while (i < got.length && got[i] === plain[i]) i++;
  check(`${label}:整頁＋白板跟從頭算的一字不差`, got === plain, `留著的:${got.slice(Math.max(0, i - 60), i + 60)}\n      從頭算:${plain.slice(Math.max(0, i - 60), i + 60)}`);
}

/** 平常的專案:aa 做完、併進去了、蓋過章;bb 做完、還沒併;cc 開了沒存過檔。三個的對話都結案了 */
export function usual() {
  const p = world('proj'), { W, g } = p;
  for (const n of ['aa', 'bb', 'cc']) p.tree(n);
  S.settled = ['aa', 'bb', 'cc'].map(W);
  S.when = 500; for (const [s, n] of [['sa', 'aa'], ['sb', 'bb'], ['sc', 'cc']]) p.say(s, W(n));
  S.when = 400; p.commit(W('aa'), 'src/a.js', 'aa\n'); p.commit(W('bb'), 'src/b.js', 'bb\n'); g(p.root, 'merge', '-q', '--ff-only', 'claude/aa');
  S.when = 350; p.stamp('aa');
  S.when = 300; for (const [s, n] of [['sa', 'aa'], ['sb', 'bb'], ['sc', 'cc']]) p.press('session_closed', s, W(n));
  return p;
}

export const cleanup = () => { cp.execFileSync = realExec; syncBuiltinESMExports(); rmSync(tmp, { recursive: true, force: true }); };
