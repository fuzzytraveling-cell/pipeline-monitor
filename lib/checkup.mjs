/**
 * checkup.mjs —— 定時體檢的六項與報告(規格:定時體檢,路徑看 CLAUDE.md 的表)。只查、不改:存報告、放記號是 lib/cliCheckup.mjs 的事。
 *
 * 每一項只有三種答案(AC-2):ok 沒有要處理的、look 要看、unknown 問不到。
 * ⚠️ 問不到的不准算進 ok,也不准講成壞了(R1、P5):網路斷了、登入過期、儀表板在忙,都不是「有問題」,更不是「沒問題」。
 * ⚠️ ok 要有憑據(R2):感測器 ok 是「最近一個對話有記到」,不是「設定看起來掛著」(P3);憑什麼一起寫進報告。
 * ⚠️ 不自己訂「幾天沒跑就算壞」(R3):每週排程照它自己寫的時間算、感測器與收工 hook 跟最近一個對話比、抽查對不上跟上一份報告比。
 * 一項自己出錯只有那一項變成問不到,其他照查。句子有現成的就用現成的(故障、要重啟、感測器沒掛上那幾句),不另寫一份(P2)。
 * 每一項要問的東西都可以注入,測試不碰網路、不碰這台電腦真的服務與紀錄。
 * 收工 hook 一路載入的那些 lib 這支只讀不改;收工 hook 也不准載入這支(AC-5,測試釘住)。
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, openSync, readSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, delimiter } from 'node:path';
import process from 'node:process';
import { StringDecoder } from 'node:string_decoder';
import { git, gitExit, gitContext, ago } from './git.mjs';
import { RETAIN_DAYS } from './events.mjs';
import { SENSOR_FILE, GATE_FILE, faultsNow, faultBanner, gateHeartbeat, gateLine, sensorParts } from './faults.mjs';
import { mountState, mountFix, optOutState } from './mount.mjs';
import { moveState } from './paths.mjs';
import { sessionStartOf, transcriptDirName } from './appSessions.mjs';
import { restartLine, serveOldLine } from './todo.mjs';
import { serveStateOf } from './cliTodo.mjs';
import { serviceFacts, serviceLog, SPOT_MARK, THROTTLE_SECONDS } from './service.mjs';
import { zhEn, plural } from './lang.mjs';

/** 等儀表板多久。剛重啟的第一次最久量到 16 秒,前面還可能排著別的分頁;到了還沒回答就講「沒回答」,不講壞了 */
const SERVE_WAIT_MS = 60_000;
/** 等 GitHub 一題多久。到了就是「太久沒回答」,同樣不是壞了 */
const GITHUB_WAIT_MS = 30_000;

/* ────────────── 小工具 ────────────── */

const short = (sha) => String(sha ?? '').slice(0, 7);
const pad = (n) => String(n).padStart(2, '0');
/** 本機時間 M/D HH:MM。日期給人看的,所以照這台電腦的時區 */
export function when(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? zhEn('時間不明', 'time unknown') : `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const tilde = (p) => (p.startsWith(`${homedir()}/`) ? `~${p.slice(homedir().length)}` : p);
/** GitHub 給的字(警告、存檔的標題):收成一行、截短 */
const oneLine = (s, max = 120) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max)}…` : t; };

/** 一項的結果。short:推播那一行用的短句;why:問不到的原因(代號,推播要把同一個原因合成一句);say:可以直接跟 Claude 說的話 */
const res = (state, short, lines, more = {}) => ({ state, short, lines, why: null, say: null, ...more });

/** 同一項裡有好幾個檢查:講最該講的那一個(要看 > 問不到 > 沒事),每一個的憑據照樣都寫 */
const worstOf = (out) => out.find((o) => o.state === 'look') ?? out.find((o) => o.state === 'unknown') ?? out[0];

/** 問不到的原因。每一種都講得出是什麼、不講成壞了 */
const WHY = {
  'no-gh': () => zhEn('這台電腦找不到 GitHub 的指令（gh）', 'this computer has no GitHub command (gh)'),
  login: () => zhEn('GitHub 登入過期或沒登入', 'the GitHub login expired or is missing'),
  offline: () => zhEn('連不上 GitHub', 'couldn\'t reach GitHub'),
  slow: () => zhEn('GitHub 太久沒回答', 'GitHub took too long to answer'),
  denied: () => zhEn('GitHub 說這個登入沒有權限看', 'GitHub says this login isn\'t allowed to see it'),
  missing: () => zhEn('GitHub 說找不到（也可能是這個登入看不到）', 'GitHub says it can\'t find it (or this login can\'t see it)'),
  limit: () => zhEn('GitHub 說問太多次了，晚點才肯回答', 'GitHub says too many questions; it\'ll answer later'),
  server: () => zhEn('GitHub 那邊自己出錯了', 'GitHub itself had an error'),
  format: () => zhEn('GitHub 回答了，但看不懂（可能改了格式）', 'GitHub answered, but it couldn\'t be read (the format might have changed)'),
  failed: () => zhEn('問 GitHub 的時候出錯了', 'asking GitHub ran into an error'),
  self: () => zhEn('檢查這一項的程式自己出錯了', 'the program checking this item ran into an error'),
};
const whyText = (code) => (WHY[code] ?? WHY.failed)();
const LOGIN_SAY = () => zhEn('GitHub 登入過期了，教我重新登入', 'My GitHub login expired; walk me through logging in again');

const unknownGitHub = (code) => res('unknown', whyText(code), [zhEn(`問不到：${whyText(code)}。`, `Couldn't check: ${whyText(code)}.`)],
  { why: code, say: code === 'login' ? LOGIN_SAY() : null });

/* ────────────── 問 GitHub(只查) ────────────── */

/** gh 在哪:先看 PATH;排程的環境不一定載了使用者的 PATH,再看 Homebrew 裝的那兩個位置(gate.sh 找 node 同一個道理) */
function ghBin() {
  const dirs = [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin'];
  return dirs.map((d) => join(d, 'gh')).find((p) => existsSync(p)) ?? 'gh';
}

/** 失敗是哪一種。認不得的一律「問的時候出錯了」,不猜 */
export function whyOf({ code = null, killed = false, text = '' } = {}) {
  if (killed) return 'slow';
  if (code === 'ENOENT') return 'no-gh';
  const http = Number(text.match(/(?:HTTP|returned error:) (\d{3})\b/)?.[1]);   // gh 寫「HTTP 403」,git 寫「returned error: 403」——後者的開頭跟連不上一模一樣,先看代碼
  if (/rate limit/i.test(text) || http === 429) return 'limit';
  if (code === 4 || http === 401 || /Bad credentials|gh auth login|Authentication failed|could not read Username|terminal prompts disabled|Permission denied \(publickey/i.test(text)) return 'login';
  // 找不到跟不准看分開:檔案找不到,是真的不在 main 上了;不准看,是沒問到(R1)
  if (http === 404 || /Repository not found/i.test(text)) return 'missing';
  if (http === 403) return 'denied';
  if (http >= 500) return 'server';
  if (/error connecting|could ?n.t resolve|no such host|dial tcp|network|connection (refused|reset)|timed? ?out|unable to access/i.test(text)) return 'offline';
  return 'failed';
}

function run(bin, args, { cwd, ms, env = {} } = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, timeout: ms, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, ...env } },
      (err, stdout, stderr) => resolve(err ? { ok: false, why: whyOf({ code: err.code, killed: err.killed, text: `${stderr}\n${stdout}` }) } : { ok: true, out: stdout }));
  });
}

/** 問 GitHub 的一題(gh api,只有 GET)。回 {ok, data} 或 {ok:false, why} */
export async function askGitHub(path, { bin = ghBin(), ms = GITHUB_WAIT_MS } = {}) {
  const r = await run(bin, ['api', path], { ms, env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' } });
  if (!r.ok) return r;
  try { return { ok: true, data: JSON.parse(r.out) }; } catch { return { ok: false, why: 'format' }; }
}

/**
 * GitHub 上的那條分支現在是哪一個存檔。ls-remote 只問、不改這台記的版本(AC-4:不 fetch)。
 * 不准停下來問帳號密碼:排程跑的時候沒有人在(混沌推導:權限)。LC_ALL=C:失敗的原因照英文認
 */
export async function askRemoteBranch(dir, remote, ref) {
  const r = await run('git', ['ls-remote', remote, ref], { cwd: dir, ms: GITHUB_WAIT_MS, env: { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } });
  if (!r.ok) return r;
  const sha = r.out.trim().split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? { ok: true, sha } : { ok: false, why: 'format' };
}

/** 答案的樣子不對(GitHub 改了格式)→ 丟這個,呼叫端講看不懂,不當成 0(混沌推導:輸入畸形) */
class BadShape extends Error {}
const must = (ok) => { if (!ok) throw new BadShape(); };
async function ask(gh, path, shape) {
  const r = await gh(path);
  if (r.ok) must(shape(r.data));
  return r;
}

/** 從網址認 GitHub 的 owner/repo;不是 GitHub 回 null */
export function repoOf(url) {
  const m = String(url ?? '').trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/* ────────────── 1. GitHub 最近一次檢查 ────────────── */

const RESULT_WORDS = {
  success: () => zhEn('通過', 'passed'), failure: () => zhEn('沒過', 'failed'), cancelled: () => zhEn('被取消', 'cancelled'),
  timed_out: () => zhEn('跑太久被停掉', 'timed out'), startup_failure: () => zhEn('沒能開始跑', 'failed to start'),
  skipped: () => zhEn('被跳過', 'skipped'), neutral: () => zhEn('沒有結論', 'no conclusion'), stale: () => zhEn('過期作廢', 'went stale'),
  action_required: () => zhEn('在等人處理', 'waiting for someone to act'),
};
const resultWord = (c) => (RESULT_WORDS[c] ?? (() => zhEn('一個沒見過的結果', 'an unfamiliar result')))();
const startedAt = (r) => Date.parse(r?.run_started_at ?? r?.created_at);

/** main 最新那一筆的檢查:每一種檢查各看最近一次(每週自己跑的也算——同一筆存檔,上禮拜過、這禮拜可能就過期了,L18) */
export async function checkCI({ gh, repo, branch }) {
  const c = await ask(gh, `repos/${repo}/commits/${encodeURIComponent(branch)}`, (d) => typeof d?.sha === 'string');
  if (!c.ok) return unknownGitHub(c.why);
  const sha = c.data.sha, title = oneLine(c.data.commit?.message?.split('\n')[0], 60), head = zhEn(`${short(sha)}「${title}」`, `${short(sha)} "${title}"`);
  const r = await ask(gh, `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`, (d) => Array.isArray(d?.workflow_runs) && d.workflow_runs.every((x) => typeof x?.status === 'string' && x.head_branch !== undefined));
  if (!r.ok) return unknownGitHub(r.why);
  const latest = new Map();
  for (const x of r.data.workflow_runs.filter((x) => x.head_branch === branch)) {
    const cur = latest.get(x.workflow_id);
    if (!cur || startedAt(x) > startedAt(cur)) latest.set(x.workflow_id, x);
  }
  if (!latest.size) {
    return res('look', zhEn('main 最新那一筆 GitHub 沒檢查過', 'GitHub hasn\'t checked main\'s latest commit'),
      [zhEn(`${branch} 最新那一筆（${head}）在 GitHub 上沒有任何檢查——可能剛推上去還沒開始，也可能檢查被關掉了。`,
        `${branch}'s latest commit (${head}) has no checks on GitHub: it might have just been pushed, or the checks might be turned off.`)],
      { say: zhEn('GitHub 沒有檢查 main 最新那一筆，幫我看為什麼', 'GitHub didn\'t check main\'s latest commit; find out why') });
  }
  const out = [];
  for (const x of latest.values()) out.push(await oneRun(gh, repo, x));
  const lines = [zhEn(`查的是 GitHub 上 ${branch} 最新那一筆：${head}`, `Checked the latest commit on GitHub's ${branch}: ${head}`), ...out.flatMap((o) => o.lines)];
  return { ...worstOf(out), lines };
}

async function oneRun(gh, repo, x) {
  const at = when(x.run_started_at ?? x.created_at), link = typeof x.html_url === 'string' ? x.html_url : null;
  const name = x.name ? zhEn(`${oneLine(x.name, 30)}：`, `${oneLine(x.name, 30)}: `) : '';
  if (x.status !== 'completed') {
    return res('unknown', zhEn('GitHub 還在檢查', 'GitHub is still checking'), [zhEn(`${name}${at} 開始的，還在跑，還沒有結果。`, `${name}started ${at}, still running, no result yet.`)], { why: 'running' });
  }
  const word = resultWord(x.conclusion);
  if (x.conclusion !== 'success') {
    return res('look', zhEn(`GitHub 檢查${word}`, `GitHub check: ${word}`), [zhEn(`${name}${at} 那一次${word}。${link ? `看哪裡：${link}` : ''}`, `${name}the run at ${at}: ${word}.${link ? ` See: ${link}` : ''}`)],
      { say: zhEn('GitHub 的檢查沒過，幫我看為什麼、怎麼修', 'The GitHub check didn\'t pass; find out why and how to fix it') });
  }
  // 警告不會讓檢查變紅,不特地問就不知道(11/4 那次:通過,但帶著一個警告)
  const warns = [];
  const jobs = await ask(gh, `repos/${repo}/actions/runs/${x.id}/jobs?per_page=100`, (d) => Array.isArray(d?.jobs) && d.jobs.length > 0 && d.jobs.every((j) => j?.id));   // 一個工作都沒有,就沒有地方問警告:不准講成沒有警告(P5)
  if (!jobs.ok) return warningsUnknown(name, at, jobs.why);
  for (const j of jobs.data.jobs) {
    const a = await ask(gh, `repos/${repo}/check-runs/${j.id}/annotations?per_page=100`, (d) => Array.isArray(d) && d.every((w) => typeof w?.annotation_level === 'string'));
    if (!a.ok) return warningsUnknown(name, at, a.why);
    warns.push(...a.data.filter((w) => w?.annotation_level === 'warning' || w?.annotation_level === 'failure'));
  }
  if (!warns.length) return res('ok', null, [zhEn(`${name}${at} 通過，沒有警告。`, `${name}passed at ${at}, no warnings.`)]);
  return res('look', zhEn(`GitHub 檢查通過，但有 ${warns.length} 個警告`, `GitHub check passed with ${plural(warns.length, 'warning')}`),
    [zhEn(`${name}${at} 通過，但 GitHub 給了 ${warns.length} 個警告，第一個是：「${oneLine(warns[0].message)}」${link ? `看哪裡：${link}` : ''}`,
      `${name}passed at ${at}, but GitHub gave ${plural(warns.length, 'warning')}. The first: "${oneLine(warns[0].message)}"${link ? ` See: ${link}` : ''}`)],
    { say: zhEn('GitHub 的檢查有警告，幫我看要不要處理', 'The GitHub check has warnings; see whether they need handling') });
}
const warningsUnknown = (name, at, why) => res('unknown', whyText(why), [zhEn(`${name}${at} 通過，但問不到有沒有警告：${whyText(why)}。`, `${name}passed at ${at}, but couldn't check for warnings: ${whyText(why)}.`)], { why });

/* ────────────── 2. 每週自己跑的那個排程 ────────────── */

const DOW = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function field(src, lo, hi, names = [], base = 0) {
  const out = new Set();
  const num = (s) => { const i = names.indexOf(s.toUpperCase()); return i !== -1 ? i + base : /^\d+$/.test(s) ? Number(s) : NaN; };
  for (const part of src.split(',')) {
    const [range, step = '1'] = part.split('/');
    const [a, b = null] = range === '*' ? [String(lo), String(hi)] : range.split('-');
    const from = num(a), to = b === null ? (part.includes('/') ? hi : from) : num(b), by = Number(step);
    if (![from, to, by].every(Number.isInteger) || by < 1 || from < lo || to > hi || from > to) return null;
    for (let v = from; v <= to; v += by) out.add(v);
  }
  return out;
}

/** GitHub 排程的那一行(5 格,UTC)→ 比對用的東西;看不懂回 null */
export function cronOf(expr) {
  const p = String(expr ?? '').trim().split(/\s+/);
  if (p.length !== 5) return null;
  const min = field(p[0], 0, 59), hour = field(p[1], 0, 23), dom = field(p[2], 1, 31), mon = field(p[3], 1, 12, MON, 1), dow = field(p[4], 0, 7, DOW);
  if (![min, hour, dom, mon, dow].every(Boolean)) return null;
  if (dow.has(7)) dow.add(0);
  return { min, hour, dom, mon, dow, anyDom: p[2] === '*', anyDow: p[4] === '*' };
}
const onDay = (c, d) => c.mon.has(d.getUTCMonth() + 1)
  && (c.anyDom && c.anyDow ? true : c.anyDom ? c.dow.has(d.getUTCDay()) : c.anyDow ? c.dom.has(d.getUTCDate()) : c.dom.has(d.getUTCDate()) || c.dow.has(d.getUTCDay()));

/** 從 now 往前(dir -1)或往後(dir 1)數,最近的 n 次該跑的時間。最多找 400 天(一年一次的也找得到兩次裡的一次) */
export function cronTimes(c, now, n = 2, dir = -1) {
  const out = [], day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  const hours = [...c.hour].sort((a, b) => dir * (a - b)), mins = [...c.min].sort((a, b) => dir * (a - b));
  for (let i = 0; i <= 400 && out.length < n; i++, day.setUTCDate(day.getUTCDate() + dir)) {
    if (!onDay(c, day)) continue;
    for (const h of hours) for (const m of mins) {
      const t = day.getTime() + (h * 60 + m) * 60_000;
      if (out.length < n && (dir < 0 ? t <= now : t > now)) out.push(t);
    }
  }
  return out;
}

const OFF_WORDS = {
  disabled_inactivity: () => zhEn('太久沒有人推東西，GitHub 自動停掉了', 'GitHub turned it off because nothing was pushed for a long time'),
  disabled_manually: () => zhEn('有人手動停掉了', 'someone turned it off by hand'),
};

/** 每週自己跑的那個排程還開著嗎、最近該跑的有沒有跑(AC-2)。該跑的時間照那個檔自己寫的算,不自己訂幾天(R3) */
export async function checkSchedule({ gh, repo, branch, now = Date.now() }) {
  const w = await ask(gh, `repos/${repo}/actions/workflows?per_page=100`, (d) => Array.isArray(d?.workflows) && d.workflows.every((x) => typeof x?.path === 'string' && typeof x.state === 'string'));
  if (!w.ok) return unknownGitHub(w.why);
  const out = [];
  for (const wf of w.data.workflows) {
    const f = await ask(gh, `repos/${repo}/contents/${encodeURI(wf.path)}?ref=${encodeURIComponent(branch)}`, (d) => typeof d?.content === 'string');
    if (!f.ok) { if (f.why === 'missing') continue; return unknownGitHub(f.why); }   // 檔案不在 main 上了:它不會再自己跑
    const src = Buffer.from(f.data.content, 'base64').toString('utf8').replace(/(^|\s)#.*$/gm, '$1');   // 註解不算
    if (!/\bschedule\s*:/.test(src)) continue;
    const crons = [...src.matchAll(/^\s*(?:-\s*)?cron:\s*['"]?([^'"\n]+)/gm)].map((m) => cronOf(m[1]));
    // 換了一種寫法、或指定了時區(GitHub 預設照 UTC,也可以另外指定):算不出該跑的時間。講看不懂,不講成沒有(R1)、也不照 UTC 硬算(R3)
    const readable = crons.length > 0 && crons.every(Boolean) && !/\btimezone\s*:/.test(src);
    out.push(await oneSchedule({ gh, repo, branch, wf, crons: readable ? crons : null, now }));
  }
  if (!out.length) {
    return res('look', zhEn('GitHub 上沒有每週自己跑的檢查了', 'GitHub no longer has a check that runs by itself'),
      [zhEn(`GitHub 上的 ${branch} 沒有任何排好時間自己跑的檢查。`, `GitHub's ${branch} has no check set to run by itself.`)],
      { say: zhEn('GitHub 每週自己跑的檢查不見了，幫我看怎麼回事', 'The weekly GitHub check is gone; find out what happened') });
  }
  return { ...worstOf(out), lines: out.flatMap((o) => o.lines) };
}

async function oneSchedule({ gh, repo, branch, wf, crons, now }) {
  const name = oneLine(wf.name ?? basename(wf.path ?? ''), 30);
  if (wf.state !== 'active') {
    const how = (OFF_WORDS[wf.state] ?? (() => zhEn('被停掉了', 'it\'s turned off')))();
    return res('look', zhEn('每週自己跑的檢查被停掉了', 'the weekly check is turned off'), [zhEn(`${name}：${how}。`, `${name}: ${how}.`)],
      { say: zhEn('GitHub 每週自己跑的檢查被停掉了，幫我打開', 'The weekly GitHub check is turned off; turn it back on') });
  }
  if (!crons) return res('unknown', zhEn('看不懂每週排程寫的時間', 'can\'t read the weekly schedule\'s time'), [zhEn(`${name}：開著，但看不懂它排的時間，算不出該跑的那次。`, `${name}: on, but its schedule can't be read, so when it should have run can't be worked out.`)], { why: 'cron' });
  const times = [...new Set(crons.flatMap((c) => cronTimes(c, now)))].sort((a, b) => b - a);
  const runs = await ask(gh, `repos/${repo}/actions/workflows/${wf.id}/runs?event=schedule&per_page=1`, (d) => Array.isArray(d?.workflow_runs) && d.workflow_runs.every((x) => Number.isFinite(Date.parse(x?.created_at))));
  if (!runs.ok) return unknownGitHub(runs.why);
  const r = runs.data.workflow_runs[0] ?? null;
  const ranAt = r ? Date.parse(r.created_at) : null;
  const did = r ? zhEn(`最近一次自己跑是 ${when(ranAt)}（${r.status === 'completed' ? resultWord(r.conclusion) : zhEn('還在跑', 'still running')}）`,
    `it last ran by itself at ${when(ranAt)} (${r.status === 'completed' ? resultWord(r.conclusion) : 'still running'})`) : zhEn('還沒有自己跑過', 'it hasn\'t run by itself yet');
  if (ranAt !== null && ranAt >= times[0]) return res('ok', null, [zhEn(`${name}：開著，${did}，就是最近該跑的那一次。`, `${name}: on, ${did}, which was the latest scheduled time.`)]);
  // 最近那次沒看到,才要問那個檔最後一次改是什麼時候:改動之前的不算「該跑」,排程可能那時候才加上去。
  // ⚠️ GitHub 給的是存檔(commit)的時間,不是推上去的時間:在分支上放了幾週才併進 main 的,會把還沒上線的那幾次也算成該跑。
  // 錯的方向是多講一次「要看」,不是漏講;推上去的時間這個查詢沒有給,不猜
  const last = await ask(gh, `repos/${repo}/commits?path=${encodeURIComponent(wf.path)}&sha=${encodeURIComponent(branch)}&per_page=1`, (d) => Array.isArray(d));
  if (!last.ok) return unknownGitHub(last.why);
  const since = Date.parse(last.data[0]?.commit?.committer?.date);
  must(Number.isFinite(since));
  const due = times.filter((t) => t > since).slice(0, 2);
  if (!due.length) {
    const next = when(Math.min(...crons.flatMap((c) => cronTimes(c, now, 1, 1))));
    return r ? res('unknown', zhEn('每週排程改過之後還沒輪到', 'the weekly schedule hasn\'t come due since its file changed'),
      [zhEn(`${name}：開著，${did}；它的設定檔 ${when(since)} 改過，之後還沒到該跑的時間（下一次 ${next}）。`, `${name}: on, ${did}; its file changed at ${when(since)} and no scheduled time has come since (next: ${next}).`)], { why: 'first' })
      : res('unknown', zhEn('每週排程還沒到第一次', 'the weekly schedule hasn\'t had its first run yet'),
        [zhEn(`${name}：開著，${did}；還沒到第一次該跑的時間（下一次 ${next}）。`, `${name}: on, ${did}; its first scheduled time hasn't come yet (next: ${next}).`)], { why: 'first' });
  }
  if (due.length > 1 && !(ranAt >= due[1])) {
    return res('look', zhEn('每週自己跑的檢查連兩次沒跑', 'the weekly check missed its last two times'),
      [zhEn(`${name}：開著，但 ${when(due[1])}、${when(due[0])} 該跑的都沒看到；${did}。`, `${name}: on, but it didn't run at ${when(due[1])} or ${when(due[0])}; ${did}.`)],
      { say: zhEn('GitHub 每週自己跑的檢查連兩次沒跑，幫我看為什麼', 'The weekly GitHub check missed its last two times; find out why') });
  }
  // 只差最近一次:GitHub 的文件說忙的時候會晚跑、甚至不跑——寫出來,不算要看(AC-2)
  return res('ok', null, [zhEn(`${name}：開著；${when(due[0])} 該跑的那一次還沒看到（GitHub 忙的時候會晚跑，偶爾會跳過）；${did}。`,
    `${name}: on; the run due at ${when(due[0])} hasn't shown up yet (GitHub runs late when busy, and sometimes skips one); ${did}.`)]);
}

/* ────────────── 3. 儀表板 ────────────── */

/** 紀錄檔裡「抽查對不上」那幾行(lib/keep.mjs 寫的,開頭就是時間),只要 since 之後的 */
export function spotMisses(file, since = 0) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return null; }
  return raw.split('\n').filter((l) => (l.includes(SPOT_MARK.zh) || l.includes(SPOT_MARK.en)) && Date.parse(l.slice(0, 24)) > since);
}

export async function checkDashboard({ askServe = () => serveStateOf({ ms: SERVE_WAIT_MS }), facts = serviceFacts, logFile = serviceLog(), since = 0, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const f = facts();
  let s = await askServe();
  // 剛好碰到它自己重啟的那幾秒:launchd 隔 THROTTLE_SECONDS 秒才會再拉起來,等一次再問
  if (s.state === 'down' && f.installed && f.loaded !== false) { await wait((THROTTLE_SECONDS + 1) * 1000); s = await askServe(); }
  const notLoaded = zhEn('服務的設定檔在，但 macOS 沒載入它', 'the service\'s settings file is there, but macOS hasn\'t loaded it');
  let out;
  if (s.state === 'slow') {
    out = res('unknown', zhEn('儀表板沒回答', 'the dashboard didn\'t answer'), [zhEn(`等了 ${s.seconds} 秒沒回答：在忙還是卡住，分不出來。`, `No answer within ${s.seconds} seconds: it might be busy or stuck, can't tell.`)], { why: 'serve-slow' });
  } else if (s.state === 'down') {
    const why = !f.installed ? zhEn('沒裝背景服務', 'the background service isn\'t installed')
      : f.loaded === false ? notLoaded
      : f.loaded === null ? zhEn('背景服務裝了，問不到 macOS 有沒有載入它', 'the background service is installed, but couldn\'t check whether macOS loaded it')
      : zhEn(`服務載入了，但隔 ${THROTTLE_SECONDS} 秒再問一次還是連不上`, `the service is loaded, but it still couldn't be reached after waiting ${THROTTLE_SECONDS} seconds and asking again`);
    out = res('look', zhEn('儀表板沒在跑', 'the dashboard isn\'t running'), [zhEn(`沒有人在回應：${why}。`, `Nothing is answering: ${why}.`)],
      { say: zhEn('儀表板沒在跑，幫我看怎麼回事', 'The dashboard isn\'t running; find out what happened') });
  } else if (s.state === 'old' || (Array.isArray(s.changed) && s.changed.length)) {
    out = res('look', zhEn('儀表板在跑舊的程式', 'the dashboard is running old code'), [s.state === 'old' ? serveOldLine() : restartLine(s)], { say: zhEn('重啟儀表板', 'Restart the dashboard') });
  } else if (!Array.isArray(s.changed)) {
    out = res('unknown', zhEn('問不到儀表板是不是在跑舊的程式', 'couldn\'t check whether the dashboard is running old code'), [restartLine(s)], { why: 'serve-changed' });
  } else if (f.installed && f.loaded === false) {
    // 有回答,但不是背景服務在回答:那一份一關,儀表板就跟著沒了
    out = res('look', zhEn('儀表板的背景服務沒載入', 'the dashboard\'s background service isn\'t loaded'), [zhEn(`${notLoaded}；現在回答的是另外開的那一份，關掉就沒了。`, `${notLoaded}; what's answering now was opened some other way and goes away when that closes.`)],
      { say: zhEn('儀表板的背景服務沒載入，幫我看怎麼回事', 'The dashboard\'s background service isn\'t loaded; find out what happened') });
  } else {
    out = res('ok', null, [zhEn(`在跑，${s.bootAt ? `${ago(s.bootAt)}啟動，` : ''}之後它用到的程式沒改過。`, `Running${s.bootAt ? `, started ${ago(s.bootAt)}` : ''}; the program it uses hasn't changed since.`)]);
  }
  if (!f.installed) {
    return s.state === 'down' ? out : { ...out, lines: [...out.lines, zhEn('背景服務沒裝，現在回答的是另外開的那一份，關掉就沒了；它的紀錄不在固定的地方，沒查「抽查對不上」。',
      'The background service isn\'t installed; what\'s answering now was opened some other way and goes away when that closes. Its log isn\'t in a fixed place, so spot checks weren\'t looked at.')] };
  }
  const misses = spotMisses(logFile, since), log = tilde(logFile);
  if (misses === null) {
    const line = zhEn(`它的紀錄讀不到（${log}），問不到有沒有「抽查對不上」。`, `Its log can't be read (${log}), so couldn't check for spot checks that didn't match.`);
    return { ...out, lines: [...out.lines, line], ...(out.state === 'ok' ? { state: 'unknown', short: zhEn('儀表板的紀錄讀不到', 'the dashboard\'s log can\'t be read'), why: 'serve-log' } : {}) };
  }
  if (!misses.length) return { ...out, lines: [...out.lines, zhEn(`${since ? '上次體檢之後，' : ''}紀錄裡沒有「抽查對不上」（開著儀表板的時候才會抽查）。`, `The log has no spot check that didn't match${since ? ' since the last checkup' : ''} (it only spot-checks while the dashboard is open).`)] };
  const n = misses.length, last = when(Date.parse(misses.at(-1).slice(0, 24)));
  const line = zhEn(`${since ? '上次體檢之後，' : ''}它留著的舊答案有 ${n} 次跟重新問的對不上（當場換成對的了），最近一次 ${last}；是哪幾個，寫在 ${log}。`,
    `${since ? 'Since the last checkup, its' : 'Its'} saved answers didn't match a fresh check ${plural(n, 'time')} (it switched to the fresh ones right away), most recently ${last}; which ones is in ${log}.`);
  return { ...out, lines: [...out.lines, line], ...(out.state === 'look' ? {} : { state: 'look', short: zhEn(`儀表板抽查對不上 ${n} 次`, `the dashboard's spot check didn't match ${plural(n, 'time')}`), why: null,
    say: zhEn('儀表板抽查對不上，幫我看為什麼', 'The dashboard\'s spot check didn\'t match; find out why') }) };
}

/* ────────────── 4、5. 感測器與收工 hook ────────────── */

/**
 * 感測器寫過的每一筆(有 hook 欄位的):哪個對話、在哪、最後一筆是什麼時候。
 * 不走 readEvents——那裡會順手清掉過期的(AC-4)。有一個檔讀不了就整個丟錯:少看一份,就會把記到的講成沒記到(R1)
 */
function sensorRecords(logDir) {
  const out = { sessions: new Set(), cwds: new Set(), lastTs: null, lastCwd: null };
  if (!existsSync(logDir)) return out;
  for (const f of readdirSync(logDir)) {
    if (f.startsWith('.') || f === SENSOR_FILE || !f.endsWith('.jsonl')) continue;
    for (const l of readFileSync(join(logDir, f), 'utf8').split('\n')) {
      let e; try { e = JSON.parse(l); } catch { continue; }
      if (typeof e?.hook !== 'string') continue;
      if (typeof e.session === 'string') out.sessions.add(e.session);
      if (typeof e.cwd === 'string') out.cwds.add(e.cwd);
      const t = Date.parse(e.ts);
      if (Number.isFinite(t) && (out.lastTs === null || t > out.lastTs)) { out.lastTs = t; out.lastCwd = typeof e.cwd === 'string' ? e.cwd : null; }
    }
  }
  return out;
}

/**
 * 這個對話什麼時候開始的:你說第一句話的時間,而且檔案建立(born)之後 Claude 回過話才算。不算的拿來比是冤枉感測器,它本來就不會有新的紀錄:
 *   剛開還沒講話的、只打了一個 app 自己的指令的(混沌推導:併發);
 *   很久以前的對話被重新打開、從別的對話分支出來還沒講新的——檔案是新的,裡面的話是舊的(P9:檔案的時間不是事情發生的時間)。
 * 只看每一行的種類與時間,不看內容;一段一段讀,看到 Claude 回的第一句新的就停——檔案可能很大,第一句話也可能貼了圖
 */
function talkedAt(file, born) {
  let fd;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    const buf = Buffer.alloc(1024 * 1024), text = new StringDecoder('utf8');
    let rest = '', said = null;
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) {
      const lines = (rest + text.write(buf.subarray(0, n))).split('\n');
      rest = lines.pop();   // 還沒寫完的那一行,留到下一段接起來
      for (const l of lines) {
        let e; try { e = JSON.parse(l); } catch { continue; }
        if (said === null && e?.type === 'user' && Number.isFinite(Date.parse(e.timestamp))) said = Date.parse(e.timestamp);
        else if (said !== null && e?.type === 'assistant' && Date.parse(e.timestamp) >= born) return said;
      }
    }
    return null;
  } catch { return null; } finally { closeSync(fd); }
}

/** 對話的資料夾屬於哪個專案。worktree 可能已經收掉了、問不到 git:照 app 放 worktree 的位置認 */
function placeOf(cwd) {
  const ctx = existsSync(cwd) ? gitContext(cwd) : null;
  return ctx?.isGit ? { root: ctx.root, main: ctx.mainRoot } : { root: cwd, main: cwd.match(/^(.+?)\/\.claude\/worktrees\/[^/]+/)?.[1] ?? cwd };
}
/** 跟感測器同一條規則:那個資料夾、專案根目錄、主資料夾,任何一個有「不要記」的記號 */
const isOptedOut = (cwd) => { const p = placeOf(cwd); return optOutState(cwd) !== null || optOutState(p.root, p.main) !== null; };

/**
 * 最近一個對話:感測器記過的資料夾裡,轉錄檔最新建立、而且真的有來有往的那一個。「不要記」的資料夾不算——體檢自己的對話就在那種資料夾裡。
 * ⚠️ 從沒記過的新資料夾看不到(報告裡要講)。轉錄檔的檔名就是對話代號,跟感測器記的是同一個。
 * ⚠️ 滿 90 天以前開始的不拿來比:它的紀錄可能已經照規矩清掉了,「沒有」分不出是清掉的還是沒記到(P5)。skip:這個代號的對話不算
 */
function newestConversation({ records, home, bornOf, now, skip = null }) {
  const root = join(home, '.claude', 'projects'), seen = new Map();
  const startOf = bornOf ?? ((x) => sessionStartOf(x.id, x.cwd, root));   // 測試換掉它:檔案的建立時間不是每種系統都改得動(P8)
  for (const cwd of records.cwds) {
    let files = [];
    try { files = readdirSync(join(root, transcriptDirName(cwd))); } catch { continue; }   // 對話被刪了
    for (const f of files) {
      const id = f.match(/^([0-9a-f-]{36})\.jsonl$/)?.[1];
      if (!id || seen.has(id)) continue;
      const born = Date.parse(startOf({ id, cwd }));
      if (Number.isFinite(born)) seen.set(id, { id, cwd, born });   // 拿不到建立時間:排不出先後,不拿來比
    }
  }
  for (const c of [...seen.values()].sort((a, b) => b.born - a.born)) {
    if (c.born < now - RETAIN_DAYS * 86_400_000) break;
    if (c.id === skip || isOptedOut(c.cwd)) continue;
    const said = talkedAt(join(root, transcriptDirName(c.cwd), `${c.id}.jsonl`), c.born);
    // 開頭是抄來的那種,第一句話的時間是舊的:不准比檔案建立的時間早,不然收工 hook 那一項會拿很久以前的那次當憑據
    if (said !== null) return { ...c, at: Math.max(said, c.born) };
  }
  return null;
}
const folderName = (cwd) => { const p = placeOf(cwd); return p.root === p.main ? basename(p.main) : `${basename(p.main)}/${basename(p.root)}`; };
const nameOf = (c) => zhEn(`${folderName(c.cwd)}，${when(c.at)} 開始`, `${folderName(c.cwd)}, started ${when(c.at)}`);
const only = () => zhEn('（只看得到感測器記過的資料夾；從沒記過的新資料夾看不到。）', ' (Only folders the sensor has recorded can be seen; new folders it never recorded can\'t.)');

/** 有沒有故障記號。壞過、已經好了的不算要看,但不准說「沒有故障記號」(R1) */
function marksOf(kinds, days) {
  const back = kinds.filter((x) => x?.state === 'recovered');
  if (!back.length) return zhEn('沒有故障記號', 'no fault marks');
  const n = back.reduce((a, x) => a + x.count, 0), last = back.map((x) => x.to).sort().at(-1);
  return zhEn(`壞過 ${n} 次（${days} 天內，最近一次 ${ago(last)}）、之後又好了`, `it broke ${plural(n, 'time')} in the last ${days} days (most recently ${ago(last)}) and has worked since`);
}

/** 故障記號有一行看不懂:不知道是哪一種、是不是還在壞——兩項都是問不到,不當成沒有(P5) */
const marksUnreadable = (faults) => res('unknown', zhEn('有看不懂的故障記號', 'there are fault marks that can\'t be read'),
  [zhEn(`故障記號有 ${faults.unreadable} 行看不懂，不知道是哪一種、是不是還在壞（記在 ${tilde(join(faults.logDir ?? '', SENSOR_FILE))}）。`,
    `${plural(faults.unreadable, 'fault mark')} can't be read, so it's unknown which kind it is or whether it's still broken (recorded in ${tilde(join(faults.logDir ?? '', SENSOR_FILE))}).`)],
  { why: 'marks', say: zhEn('故障記號有看不懂的一行，幫我看是什麼', 'A fault mark can\'t be read; find out what it is') });

/** mount:感測器掛在「最近一個對話」那個資料夾的樣子(lib/mount.mjs 的 mountState);records:null = 紀錄讀不到 */
function checkSensor({ logDir, faults, mount, records, newest = null }) {
  const bad = faultBanner({ ...faults, gateNode: null, gateError: null });
  if (bad.length) {
    const short = faults.sensor?.state === 'broken' ? zhEn('感測器記不到東西', 'the sensor can\'t record anything')
      : faults.sensor?.state === 'flaky' ? zhEn('感測器時好時壞', 'the sensor works on and off') : zhEn('舊的紀錄還沒搬完', 'old records haven\'t finished moving');
    return res('look', short, bad.map((b) => b.text), { say: zhEn('感測器有問題，幫我看怎麼修', 'The sensor has a problem; find out how to fix it') });
  }
  // 先看掛著沒:最近一個對話記到了、之後才被拆掉或搬走的話,光看紀錄會說沒事(L13)
  if (mount.state === 'broken') {
    return res('look', zhEn('感測器掛壞了，紀錄停了', 'the sensor hookup is broken, recording stopped'), [sensorParts().broken, mountFix(mount)], { say: zhEn('感測器掛壞了，幫我重新掛上', 'The sensor hookup is broken; hook it up again') });
  }
  if (mount.state === 'off' && !mount.optedOut) {
    return res('look', zhEn('感測器沒掛上', 'the sensor isn\'t hooked up'), [sensorParts({ notMountedHow: zhEn('（裝回去：pipeline-status --install）', ' (to put it back: pipeline-status --install)') }).notMounted],
      { say: zhEn('感測器沒掛上，幫我裝回去', 'The sensor isn\'t hooked up; put it back') });
  }
  if (faults.unreadable) return marksUnreadable(faults);
  if (!records) return res('unknown', zhEn('感測器的紀錄讀不到', 'the sensor\'s records can\'t be read'), [zhEn(`紀錄讀不到（${tilde(logDir)}），不知道它有沒有在記。`, `The records can't be read (${tilde(logDir)}), so it's unknown whether it's recording.`)], { why: 'records' });
  const last = records.lastTs === null ? zhEn('感測器一筆紀錄都沒有', 'the sensor has no records at all')
    : zhEn(`感測器最後一筆是 ${ago(new Date(records.lastTs).toISOString())}${records.lastCwd ? `（${folderName(records.lastCwd)}）` : ''}`, `the sensor's last record was ${ago(new Date(records.lastTs).toISOString())}${records.lastCwd ? ` (${folderName(records.lastCwd)})` : ''}`);
  if (!newest) {
    return res('unknown', zhEn('找不到最近的對話可以比', 'no recent conversation to compare with'), [zhEn(`找不到最近的對話可以比，看不出它有沒有在記；${last}。${only()}`, `No recent conversation was found to compare with, so it's unknown whether it's recording; ${last}.${only()}`)], { why: 'no-talk' });
  }
  if (records.sessions.has(newest.id)) {
    return res('ok', null, [zhEn(`掛著、${marksOf([faults.sensor], faults.retainDays)}，最近一個對話（${nameOf(newest)}）有記到。${only()}`,
      `Hooked up; ${marksOf([faults.sensor], faults.retainDays)}; the most recent conversation (${nameOf(newest)}) was recorded.${only()}`)]);
  }
  return res('look', zhEn('感測器沒記到最近一個對話', 'the sensor didn\'t record the most recent conversation'),
    [records.lastTs !== null && records.lastTs >= newest.at
      ? zhEn(`最近一個對話（${nameOf(newest)}）一筆都沒記到，但那之後別的對話有記到：有些對話記不到。${last}。`, `The most recent conversation (${nameOf(newest)}) has no records, but others after it do: some conversations aren't recorded; ${last}.`)
      : zhEn(`最近一個對話（${nameOf(newest)}）一筆都沒記到，那之後也沒有別的紀錄；${last}。`, `The most recent conversation (${nameOf(newest)}) has no records, and nothing was recorded after it; ${last}.`)],
    { say: zhEn('感測器沒記到最近一個對話，幫我看為什麼', 'The sensor didn\'t record the most recent conversation; find out why') });
}

/**
 * beat:收工 hook 最後一次跑({ts}),沒有紀錄 = null,紀錄看不懂 = {ts:null}。
 * mine:最近的其實是叫體檢的這個對話(它還沒收工,沒得比),newest 是往前找的另一個——要照實講跳過了,
 * 不准也叫它「最近一個對話」:感測器那一項講的是這個對話,同一份報告就有兩個不同的「最近」(P11)
 */
function checkGate({ faults, beat, newest = null, mine = false }) {
  const bad = faultBanner({ ...faults, sensor: null, move: null }).map((b) => b.text);
  if (faults.gateNode?.state === 'broken' || faults.gateError?.state === 'broken') {
    return res('look', zhEn('收工 hook 出錯了', 'the closing hook ran into errors'), bad, { say: zhEn('收工 hook 出錯了，幫我看怎麼修', 'The closing hook ran into errors; find out how to fix it') });
  }
  if (bad.length) return res('unknown', zhEn('看不出收工 hook 出錯之後好了沒', 'can\'t tell whether the closing hook recovered'), bad, { why: 'gate-unclear' });
  if (faults.unreadable) return marksUnreadable(faults);
  if (!beat) return res('unknown', zhEn('沒有收工 hook 跑過的紀錄', 'there\'s no record of the closing hook running'), [gateLine(null)], { why: 'gate-none' });
  const t = Date.parse(beat.ts);
  if (!Number.isFinite(t)) return res('unknown', zhEn('收工 hook 的紀錄看不懂', 'the closing hook\'s record can\'t be read'), [zhEn('它跑過的紀錄看不懂，不知道最後一次是什麼時候。', 'Its record can\'t be read, so it\'s unknown when it last ran.')], { why: 'gate-format' });
  if (!newest) {
    const none = mine ? zhEn('除了現在這個對話，找不到別的可以比', 'no conversation other than this one to compare with') : zhEn('找不到最近的對話可以比', 'no recent conversation to compare with');
    return res('unknown', none, [zhEn(`${none}；最後一次跑是 ${ago(beat.ts)}。`, `${none[0].toUpperCase()}${none.slice(1)}; it last ran ${ago(beat.ts)}.`)], { why: mine ? 'no-other-talk' : 'no-talk' });
  }
  const who = mine ? zhEn(`除了現在這個對話，最近一個（${nameOf(newest)}）`, `the most recent conversation other than this one (${nameOf(newest)})`)
    : zhEn(`最近一個對話（${nameOf(newest)}）`, `the most recent conversation (${nameOf(newest)})`);
  const marks = marksOf([faults.gateNode, faults.gateError], faults.retainDays);
  if (t > newest.at) return res('ok', null, [zhEn(`${marks}，${who}之後它跑過，最後一次是 ${ago(beat.ts)}。`, `${marks[0].toUpperCase()}${marks.slice(1)}; it ran after ${who}; last run ${ago(beat.ts)}.`)]);
  return res('unknown', mine ? zhEn('收工 hook 在前一個對話開始之後還沒跑過', 'the closing hook hasn\'t run since the previous conversation started')
    : zhEn('收工 hook 在最近一個對話開始之後還沒跑過', 'the closing hook hasn\'t run since the most recent conversation started'),
    [zhEn(`${who}之後它還沒跑過：可能只是那個對話還沒收工，分不出來。最後一次跑是 ${ago(beat.ts)}（${when(beat.ts)}）。`,
      `It hasn't run since ${who}: that one might just not have finished a turn yet, can't tell. Last run: ${ago(beat.ts)} (${when(beat.ts)}).`)], { why: 'gate-wait' });
}

/* ────────────── 6. main 推了沒 ────────────── */

/** main、它推到哪裡(遠端的名字、那邊的分支)、GitHub 的 owner/repo。跟主任推上 GitHub 那一步看同一組設定(lib/cliWrap.mjs) */
function mainOf(dir) {
  const branch = ['main', 'master'].find((m) => git(['rev-parse', '--verify', '-q', `refs/heads/${m}`], dir)) ?? null;
  const remote = branch ? settingOf(dir, `branch.${branch}.remote`) : null, ref = branch ? settingOf(dir, `branch.${branch}.merge`) : null;
  return { branch, remote, ref, repo: remote ? repoOf(git(['remote', 'get-url', remote], dir)) : null };
}
/** git 設定的一格。沒設(git 用離開碼 1 回答)回 null;問不到就丟錯——那一項變成問不到,不准當成沒設(R1) */
function settingOf(dir, key) {
  const v = git(['config', '--get', key], dir);
  if (v === null && gitExit(['config', '--get', key], dir) !== 1) throw new Error('git config');
  return v;
}

async function checkPushed({ dir, main, askRemote = askRemoteBranch }) {
  const { branch, remote, ref } = main;
  if (!branch) return res('unknown', zhEn('找不到 main', 'can\'t find main'), [zhEn('主資料夾找不到 main（也沒有 master）。', 'The main folder has no main (and no master) branch.')], { why: 'no-main' });
  if (!remote || !ref) return res('look', zhEn(`${branch} 沒有連到 GitHub`, `${branch} isn't connected to GitHub`), [zhEn(`${branch} 沒有設定要推到哪裡，存檔只在這台電腦上。`, `${branch} isn't set up to push anywhere; its commits are only on this computer.`)],
    { say: zhEn(`${branch} 沒有連到 GitHub，幫我看怎麼處理`, `${branch} isn't connected to GitHub; see what to do`) });
  const local = git(['rev-parse', `refs/heads/${branch}`], dir);
  const r = await askRemote(dir, remote, ref);
  if (!r.ok || !local) return unknownGitHub(r.ok ? 'self' : r.why);
  // 儀表板的「推了沒」用這台電腦記的那一份(不連網);跟 GitHub 不一樣就講,兩邊才對得起來
  const known = git(['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${ref.replace(/^refs\/heads\//, '')}`], dir);
  const stale = known && known !== r.sha ? [zhEn('這台電腦記的 GitHub 版本是舊的，儀表板的「推了沒」照的是那一份。', 'This computer\'s record of GitHub\'s version is old; the dashboard\'s push status goes by that one.')] : [];
  if (local === r.sha) return res('ok', null, [zhEn(`${branch} 跟 GitHub 上的一樣（${short(local)}）。`, `${branch} is the same as on GitHub (${short(local)}).`), ...stale]);
  const count = (range) => { const n = git(['rev-list', '--count', range], dir); return n !== null && /^\d+$/.test(n) ? Number(n) : null; };
  // GitHub 那一筆這台沒有的話,git 數不出來(null):照講分不出來,不編成 0
  const ahead = count(`${r.sha}..refs/heads/${branch}`), behind = count(`refs/heads/${branch}..${r.sha}`);
  const pushSay = zhEn(`${branch} 還沒推上 GitHub，幫我推`, `${branch} isn't pushed to GitHub yet; push it`);
  const theirs = zhEn(`GitHub 上的 ${branch} 有這台沒有的存檔`, `GitHub's ${branch} has commits this computer doesn't`);
  if (ahead === null || behind === null) {
    return res('look', theirs, [zhEn(`${theirs}；這台有沒有還沒推的，分不出來。`, `${theirs}; can't tell whether this computer has unpushed ones.`), ...stale], { say: zhEn(`GitHub 的 ${branch} 比這台新，幫我看怎麼處理`, `GitHub's ${branch} is newer than this computer's; see what to do`) });
  }
  const mine = zhEn(`${branch} 有 ${ahead} 筆存檔還沒推`, `${branch} has ${plural(ahead, 'commit')} not pushed yet`);
  if (!behind) return res('look', mine, [zhEn(`${mine}：最新的是 ${short(local)}，GitHub 上是 ${short(r.sha)}。`, `${mine}: the latest is ${short(local)}, GitHub has ${short(r.sha)}.`), ...stale], { say: pushSay });
  return res('look', ahead ? zhEn(`${branch} 跟 GitHub 各有對方沒有的存檔`, `${branch} and GitHub each have commits the other doesn't`) : theirs,
    [zhEn(`這台有 ${ahead} 筆還沒推，GitHub 上有 ${behind} 筆這台沒有的。`, `This computer has ${plural(ahead, 'commit')} not pushed, and GitHub has ${plural(behind, 'commit')} this computer doesn't.`), ...stale],
    { say: ahead ? zhEn(`${branch} 跟 GitHub 分岔了，幫我看怎麼合`, `${branch} and GitHub have diverged; see how to combine them`) : zhEn(`GitHub 的 ${branch} 比這台新，幫我看怎麼處理`, `GitHub's ${branch} is newer than this computer's; see what to do`) });
}

/* ────────────── 六項一起跑、推播那一行、報告 ────────────── */

export const ITEMS = [
  { key: 'ci', name: () => zhEn('GitHub 最近一次檢查', 'Latest GitHub check') },
  { key: 'schedule', name: () => zhEn('每週自己跑的檢查', 'The weekly check') },
  { key: 'dashboard', name: () => zhEn('儀表板', 'The dashboard') },
  { key: 'sensor', name: () => zhEn('感測器', 'The sensor') },
  { key: 'gate', name: () => zhEn('收工 hook', 'The closing hook') },
  { key: 'pushed', name: () => zhEn('main 推了沒', 'Is main pushed') },
];

/** 一項出錯只壞那一項(AC-2)。GitHub 回的樣子不對 → 看不懂;其他 → 程式自己出錯。錯誤原文不印 */
async function guard(fn) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof BadShape) return unknownGitHub('format');
    return res('unknown', whyText('self'), [zhEn(`問不到：${whyText('self')}。`, `Couldn't check: ${whyText('self')}.`)],
      { why: 'self', say: zhEn('體檢有一項自己出錯了，幫我看為什麼', 'One checkup item ran into an error itself; find out why') });
  }
}

/** 幾項共用的事只問一次。問的時候出錯,用到它的那幾項各自變成問不到,其他照查 */
const once = (fn) => { let v = null; return () => (v ??= (async () => fn())()); };

/**
 * dir:程式的主資料夾(main 在那裡);logDir:感測器的紀錄;since:上一份報告的時間;self:叫這支的對話(代號,沒有就是 null);
 * home:轉錄檔與 plugin 捷徑所在(測試換掉)。
 * 其他的都是問誰(GitHub、儀表板的服務),測試換成假的
 */
export async function runCheckup({ dir, logDir, since = 0, self = null, now = Date.now(), home = homedir(), gh = askGitHub, askRemote = askRemoteBranch, dashboard = {}, bornOf = null } = {}) {
  const main = once(() => mainOf(dir));
  const project = once(async () => ask(gh, `repos/${(await main()).repo}`, (d) => typeof d?.default_branch === 'string'));
  const github = (fn) => async () => {
    const { repo } = await main();
    if (!repo) return res('unknown', zhEn('main 沒有連到 GitHub', 'main isn\'t connected to GitHub'), [zhEn('問不到：main 沒有連到 GitHub。', 'Couldn\'t check: main isn\'t connected to GitHub.')], { why: 'no-repo' });
    const p = await project();
    // 看 GitHub 上預設的那條分支:排好時間的檢查只在那裡跑
    return p.ok ? fn({ gh, repo, branch: p.data.default_branch, now }) : unknownGitHub(p.why);
  };
  const faults = once(() => faultsNow(logDir, { retainDays: RETAIN_DAYS, now, move: moveState() }));
  const talk = once(() => {
    let records = null;
    try { records = sensorRecords(logDir); } catch { return { records, newest: null, ended: null, mine: false }; }
    const ask = { records, home, bornOf, now }, newest = newestConversation(ask), mine = Boolean(self) && newest?.id === self;
    // 叫這支的對話自己還沒收工:拿它跟收工 hook 比永遠是問不到,往前找一個(報告要講跳過了)。感測器那一項照樣拿它比
    return { records, newest, mine, ended: mine ? newestConversation({ ...ask, skip: self }) : newest };
  });
  const doers = {
    ci: github(checkCI),
    schedule: github(checkSchedule),
    dashboard: () => checkDashboard({ since, ...dashboard }),
    sensor: async () => {
      const t = await talk(), at = placeOf(t.newest?.cwd ?? dir);
      return checkSensor({ logDir, faults: await faults(), mount: mountState(at.root, at.main, home), ...t });
    },
    // 心跳的檔案在、讀不懂,跟從來沒跑過是兩件事
    gate: async () => {
      const t = await talk();
      return checkGate({ faults: await faults(), beat: gateHeartbeat(logDir) ?? (existsSync(join(logDir, GATE_FILE)) ? { ts: null } : null), newest: t.ended, mine: t.mine });
    },
    pushed: async () => checkPushed({ dir, main: await main(), askRemote }),
  };
  const items = await Promise.all(ITEMS.map(async (i) => ({ key: i.key, name: i.name(), ...(await guard(doers[i.key])) })));
  const branch = await main().then((m) => m.branch, () => null);
  return { items, at: now, branch, head: branch ? git(['log', '-1', '--format=%h %s', `refs/heads/${branch}`], dir) : null };
}

const LIMIT = 200;   // 推播一行最多這麼長(PushNotification 的說明),超過手機會截掉
const join2 = (xs) => zhEn(xs.join('；'), xs.join('; '));

/** 報告第一行=推播那一句(AC-1)。要看的排前面;有問不到的,絕不說「都」、也不說沒問題 */
export function headline({ items, at }) {
  const d = new Date(at), day = `${d.getMonth() + 1}/${d.getDate()}`;
  const name = zhEn(`產線監視器體檢（${day}）：`, `Pipeline Monitor checkup (${day}): `);
  const look = items.filter((i) => i.state === 'look'), unk = items.filter((i) => i.state === 'unknown'), ok = items.length - look.length - unk.length;
  if (!look.length && !unk.length) return name + zhEn('六項都查到了，沒有要處理的。', 'all six items were checked, nothing to handle.');   // 加減一項,測試會要你改這個數字
  if (!look.length) {
    const same = unk.every((i) => i.why && i.why === unk[0].why) ? unk[0].short : null;
    return name + zhEn(`沒查完，${unk.length} 項問不到${same ? `（${same}）` : '（原因見報告）'}，不是沒問題。${ok ? `其他 ${ok} 項沒有要處理的。` : ''}`,
      `not finished: ${plural(unk.length, 'item')} couldn't be checked${same ? ` (${same})` : ' (reasons in the report)'}, which doesn't mean no problem. ${ok ? `The other ${ok} have nothing to handle.` : ''}`);
  }
  const tail = unk.length ? zhEn(`另有 ${unk.length} 項問不到。`, ` ${plural(unk.length, 'item')} couldn't be checked.`) : '';
  const line = (shorts, more) => name + zhEn(`要看 ${look.length} 件——${join2(shorts)}${more ? `；另外 ${more} 件見報告` : ''}。${tail}`,
    `${plural(look.length, 'thing')} to look at: ${join2(shorts)}${more ? `; ${more} more in the report` : ''}.${tail}`);
  const shorts = look.map((i) => i.short);
  for (let n = shorts.length; n > 0; n--) { const l = line(shorts.slice(0, n), look.length - n); if (l.length <= LIMIT) return l; }
  return line([oneLine(shorts[0], 60)], look.length - 1);
}

const STATE_WORD = { ok: () => zhEn('沒有要處理的', 'nothing to handle'), look: () => zhEn('要看', 'look at this'), unknown: () => zhEn('問不到', 'couldn\'t check') };

/** 整份報告。第一行就是推播那一句;每一項:答案、憑什麼、可以跟 Claude 說哪一句 */
export function reportText(r) {
  const d = new Date(r.at), full = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const L = [headline(r), '',
    zhEn(`查的時間：${full}${r.head ? `；這台電腦的 ${r.branch}：${oneLine(r.head, 80)}` : ''}`, `Checked at ${full}${r.head ? `; ${r.branch} on this computer: ${oneLine(r.head, 80)}` : ''}`),
    zhEn('只查、不改。要處理的，把「跟 Claude 說」那一句貼給 Claude；做不做由你。', 'This only checks and changes nothing. To handle something, paste the "Tell Claude" line to Claude; whether to do it is up to you.')];
  if (r.items.some((i) => i.state === 'unknown')) L.push(zhEn('問不到的想再問一次，跟 Claude 說：「再跑一次產線監視器體檢」。', 'To ask again about what couldn\'t be checked, tell Claude: "Run the Pipeline Monitor checkup again".'));
  for (const i of r.items) {
    L.push('', `■ ${i.name}${zhEn('——', ' — ')}${STATE_WORD[i.state]()}`, ...i.lines.map((l) => `  ${l}`));
    if (i.say && i.state !== 'ok') L.push(zhEn(`  跟 Claude 說：「${i.say}」`, `  Tell Claude: "${i.say}"`));
  }
  return L.join('\n') + '\n';
}
