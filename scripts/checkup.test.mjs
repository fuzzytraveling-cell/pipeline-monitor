/**
 * checkup.test.mjs —— 定時體檢(規格:定時體檢,路徑看 CLAUDE.md 的表)
 *
 * 釘的是會安靜說謊的地方:問不到的被算進「沒有要處理的」、沒問到被講成壞了、只看掛著沒看在不在記、只查的東西順手改了什麼。
 * GitHub 與儀表板的服務是假的(不碰網路);git 倉庫、紀錄、轉錄檔是真的造出來的。
 * 時鐘與時區寫死(老毛病 P14、P8):2027/1/3 星期日下午 2:10。最後那一段真的跑 pipeline-status --checkup,用真的時鐘。
 */
import { section, check, eq, summary, makeRepo, reach } from './_harness.mjs';   // 要排第一個:它給假的資料家
import { execFileSync, execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, readdirSync, rmSync, symlinkSync, realpathSync, existsSync, statSync, lstatSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import * as C from '../lib/checkup.mjs';
import { doCheckup, lastReportAt } from '../lib/cliCheckup.mjs';
import { transcriptDirName } from '../lib/appSessions.mjs';
import { withLang } from '../lib/lang.mjs';

process.env.TZ = 'Asia/Taipei';
const RealDate = Date, NOW = RealDate.parse('2027-01-03T06:10:00Z'), DAY = 86400_000;
globalThis.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } };
const iso = (daysAgo) => new RealDate(NOW - daysAgo * DAY).toISOString();
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'pm-checkup-')));
const trash = [];
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/* ── 假的一台電腦 ── */

/** 主資料夾,跟它的「GitHub」:一個名字裡有 github.com/acme/demo.git 的資料夾,問它走的是真的 git */
function program({ connect = true } = {}) {
  const r = makeRepo({ files: { 'a.txt': '0\n' } }), hub = join(mkdtempSync(join(tmp, 'hub-')), 'github.com', 'acme', 'demo.git');
  trash.push(r.cleanup);
  sh(r.dir, 'branch', '-M', 'main');
  mkdirSync(hub, { recursive: true }); sh(hub, 'init', '-q', '--bare'); sh(hub, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  let n = 0;
  const save = (dir = r.dir) => { appendFileSync(join(dir, 'a.txt'), `${++n}\n`); sh(dir, 'commit', '-qam', `save ${n}`); };
  if (connect) { sh(r.dir, 'remote', 'add', 'origin', hub); sh(r.dir, 'push', '-q', '-u', 'origin', 'main'); }
  return { dir: r.dir, hub, save, sha: (dir = r.dir) => sh(dir, 'rev-parse', 'main') };
}

let ids = 0;
/** 一個人的家:外掛的捷徑、感測器的紀錄、Claude 的轉錄檔、儀表板的紀錄檔 */
function person() {
  const home = mkdtempSync(join(tmp, 'home-')), logs = join(home, '.pipeline-monitor', 'logs'), prog = join(home, 'program'), link = join(home, '.claude', 'skills', 'pipeline-monitor');
  for (const d of [logs, join(prog, '.claude-plugin'), dirname(link)]) mkdirSync(d, { recursive: true });
  writeFileSync(join(prog, '.claude-plugin', 'plugin.json'), '{"name":"pipeline-monitor"}'); writeFileSync(join(prog, 'hook.sh'), '');
  symlinkSync(prog, link);
  const serveLog = join(home, 'dashboard.log'); writeFileSync(serveLog, '產線監視器：http://127.0.0.1:4319\n');
  const born = new Map();
  const log = (e) => appendFileSync(join(logs, 'demo.jsonl'), `${JSON.stringify(e)}\n`);
  /** 一個對話,檔案 daysAgo 天前建立。recorded:感測器記到沒;words:裡面每一句是誰、幾天前說的(抄來的開頭比檔案早) */
  const talk = (cwd, daysAgo, { recorded = true, words = [['user', daysAgo], ['assistant', daysAgo]] } = {}) => {
    const id = `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`, dir = join(home, '.claude', 'projects', transcriptDirName(cwd));
    mkdirSync(dir, { recursive: true });
    const lines = [{ type: 'queue-operation', timestamp: iso(daysAgo) }, ...words.map(([type, d]) => ({ type, timestamp: iso(d), message: '秘密的內容' }))];
    writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
    born.set(id, iso(daysAgo));
    if (recorded) log({ ts: iso(daysAgo), hook: 'UserPromptSubmit', event: 'prompt', session: id, cwd });
    return id;
  };
  const mark = (x) => appendFileSync(join(logs, '_sensor.jsonl'), `${typeof x === 'string' ? x : JSON.stringify(x)}\n`);
  const beat = (daysAgo, cwd = '/w/demo') => writeFileSync(join(logs, '_gate.json'), JSON.stringify({ ts: iso(daysAgo), cwd }));
  return { home, logs, prog, link, serveLog, born, log, talk, mark, beat };
}
/** 平常的樣子:三天前有一個對話,記到了,之後收工 hook 跑過 */
function usualPerson() { const p = person(); p.talk('/w/demo', 3); p.beat(2); return p; }

const CI = { id: 7, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' };
const run = (o = {}) => ({ id: 1, workflow_id: 7, name: 'CI', head_branch: 'main', status: 'completed', conclusion: 'success', run_started_at: iso(1), created_at: iso(1), html_url: 'https://github.com/acme/demo/actions/runs/1', ...o });
const MONDAYS = ['2026-12-28T01:20:00Z', '2026-12-21T01:19:00Z'];   // 12/28、12/21 台灣早上 9:20 左右
/** 假的 GitHub。fail(path):這一題問不到的原因;其他的照平常的樣子答 */
function github({ sha = 'a'.repeat(40), runs = [run()], notes = [], workflows = [CI], cron = ['17 1 * * 1'], yaml = null, fileAt = iso(60), own = [{ status: 'completed', conclusion: 'success', created_at: MONDAYS[0] }], fail = () => null, raw = {} } = {}) {
  const asked = [];
  const answer = (p) => {
    if (p === 'repos/acme/demo') return { default_branch: 'main' };
    if (/\/commits\/main$/.test(p)) return { sha, commit: { message: 'save\n\n細節' } };
    if (/\/commits$/.test(p)) return [{ commit: { committer: { date: fileAt } } }];
    if (/\/workflows\/\d+\/runs$/.test(p)) return { workflow_runs: own };
    if (/\/actions\/runs$/.test(p)) return { workflow_runs: runs };
    if (/\/jobs$/.test(p)) return { jobs: [{ id: 11 }] };
    if (/\/annotations$/.test(p)) return notes;
    if (/\/actions\/workflows$/.test(p)) return { workflows };
    if (/\/contents\//.test(p)) return { content: Buffer.from(yaml ?? `on:\n  push:\n  # 註解裡寫 schedule: 不算\n${cron.length ? '  schedule:\n' : ''}${cron.map((c) => `    - cron: '${c}'   # 台灣早上\n`).join('')}jobs:\n`).toString('base64') };
    throw new Error(`沒準備的一題:${p}`);
  };
  const gh = async (path) => {
    asked.push(path);
    const p = path.split('?')[0], why = fail(p), key = Object.keys(raw).find((k) => p.endsWith(k));
    return why ? { ok: false, why } : { ok: true, data: key ? raw[key] : answer(p) };
  };
  return Object.assign(gh, { asked });
}
const alive = (p, o = {}) => ({ askServe: async () => ({ state: 'ok', bootAt: iso(1), changed: [] }), facts: () => ({ installed: true, loaded: true }), logFile: p.serveLog, wait: async () => {}, ...o });

const seen = [];   // 每一種結果都留著,最後一段一起對規矩
const keepAll = (items) => { seen.push(...items); return items; };
const HOME = program(), me = usualPerson();
async function checkup({ m = HOME, p = me, gh = github({ sha: m.sha() }), dashboard = {}, lang = 'zh', ...more } = {}) {
  return withLang(lang, async () => {
    const r = await C.runCheckup({ dir: m.dir, logDir: p.logs, now: NOW, home: p.home, gh, bornOf: (x) => p.born.get(x.id) ?? null, dashboard: alive(p, dashboard), ...more });
    if (lang === 'zh') keepAll(r.items);
    return { ...r, line: C.headline(r), text: C.reportText(r), of: (k) => r.items.find((i) => i.key === k), states: r.items.map((i) => i.state).join(' ') };
  });
}
const all = (i) => [i.short, ...i.lines].filter(Boolean).join('\n');

/* ══════════════════════════════════════════════════════════ */

section('AC-1 推播那一句:一眼就分得出是哪一種;有問不到的絕不說「都」(R1)', 'P5');
{
  const item = (state, short, why = null) => ({ state, short, why }), ok = item('ok', null), day = '產線監視器體檢（1/3）：';
  const say = (...items) => C.headline({ items, at: NOW });
  eq('六項都沒事', say(ok, ok, ok, ok, ok, ok), `${day}六項都查到了，沒有要處理的。`);
  eq('那一句寫死「六項」:加減一項,這裡會紅,要一起改', C.ITEMS.length, 6);
  eq('有要看的', say(item('look', 'GitHub 檢查沒過'), item('look', 'main 有 3 筆存檔還沒推'), ok, ok, ok, ok), `${day}要看 2 件——GitHub 檢查沒過；main 有 3 筆存檔還沒推。`);
  eq('有要看的、也有問不到的:要看的排前面,問不到的照講', say(item('unknown', '儀表板沒回答', 'serve-slow'), item('look', 'GitHub 檢查沒過'), ok, ok, ok, ok), `${day}要看 1 件——GitHub 檢查沒過。另有 1 項問不到。`);
  const off = item('unknown', '連不上 GitHub', 'offline');
  eq('只有問不到的,同一個原因', say(off, off, off, ok, ok, ok), `${day}沒查完，3 項問不到（連不上 GitHub），不是沒問題。其他 3 項沒有要處理的。`);
  eq('原因不只一種', say(off, item('unknown', '儀表板沒回答', 'serve-slow'), ok, ok, ok, ok), `${day}沒查完，2 項問不到（原因見報告），不是沒問題。其他 4 項沒有要處理的。`);
  eq('六項全都問不到:不講「其他」', say(off, off, off, off, off, off), `${day}沒查完，6 項問不到（連不上 GitHub），不是沒問題。`);
  const long = Array.from({ length: 6 }, (_, i) => item('look', `第 ${i + 1} 件${'很長的說明'.repeat(12)}`));
  for (const lang of ['zh', 'en']) {
    const l = withLang(lang, () => C.headline({ items: long, at: NOW }));
    check(`太長會被手機截掉:收在 200 字以內,講得出另外還有幾件(${lang})`, l.length <= 200 && (lang === 'zh' ? /要看 6 件.*另外 \d 件見報告/ : /6 things.*\d more in the report/).test(l), `${l.length}:${l}`);
  }
}

section('AC-2、AC-7 平常的樣子:六項都講得出憑什麼');
{
  const r = await checkup();
  eq('六項都沒有要處理的', r.states, 'ok ok ok ok ok ok');
  eq('推播那一句', r.line, '產線監視器體檢（1/3）：六項都查到了，沒有要處理的。');
  eq('報告第一行就是推播那一句', r.text.split('\n')[0], r.line);
  eq('報告一項一段', r.text.split('\n').filter((l) => l.startsWith('■ ')).length, 6);
  check('講得出哪一天、查的是 main 的哪一筆', r.text.includes('2027-01-03 14:10') && r.text.includes(HOME.sha().slice(0, 7)), r.text);
  check('每一項都有憑據', r.items.every((i) => i.lines.length && i.lines.every((l) => l.length > 5)), r.text);
  check('沒有要處理的時候,不叫你去跟 Claude 說什麼', !r.text.includes('跟 Claude 說：'), r.text);
  check('感測器那一項講明從沒記過的新資料夾看不到', r.of('sensor').lines[0].includes('從沒記過的新資料夾看不到'));
  check('對話的內容不上報告', !r.text.includes('秘密'));
}

section('AC-2 GitHub 最近一次檢查:沒過、有警告、沒檢查過要看;還在跑、問不到不算沒問題', 'P5');
{
  const ci = async (o) => keepAll([await C.checkCI({ gh: github(o), repo: 'acme/demo', branch: 'main' })])[0];
  eq('通過、沒有警告', (await ci({})).state, 'ok');
  const bad = await ci({ runs: [run({ conclusion: 'failure' })] });
  eq('沒過 → 要看', `${bad.state} ${bad.short}`, 'look GitHub 檢查沒過');
  check('……附得出去哪看', bad.lines.join().includes('https://github.com/acme/demo/actions/runs/1'));
  const warn = await ci({ notes: [{ annotation_level: 'notice', message: '小事' }, { annotation_level: 'warning', message: 'Node.js 20 is\ndeprecated' }] });
  eq('必抓:綠的、但帶著警告 → 要看(11/4 那次就是這樣)', `${warn.state} ${warn.short}`, 'look GitHub 檢查通過，但有 1 個警告');
  check('……警告寫了什麼照抄成一行', warn.lines.join().includes('Node.js 20 is deprecated'), warn.lines.join());
  eq('只是提醒(notice)不算警告', (await ci({ notes: [{ annotation_level: 'notice', message: '小事' }] })).state, 'ok');
  eq('必抓:最新那一筆沒檢查過 → 要看,不是沒事', (await ci({ runs: [] })).state, 'look');
  eq('……別的分支剛好同一筆的不算', (await ci({ runs: [run({ head_branch: 'claude/x' })] })).state, 'look');
  eq('還在跑 → 問不到', (await ci({ runs: [run({ status: 'in_progress', conclusion: null })] })).state, 'unknown');
  eq('必抓:同一筆,上次推的時候過、之後每週那次沒過 → 要看(L18:測試會自己過期)', (await ci({ runs: [run({ id: 1, run_started_at: iso(9) }), run({ id: 2, conclusion: 'failure', run_started_at: iso(6) })] })).state, 'look');
  eq('……反過來,重跑過了就算過', (await ci({ runs: [run({ id: 1, conclusion: 'failure', run_started_at: iso(9) }), run({ id: 2, run_started_at: iso(6) })] })).state, 'ok');
  eq('兩種檢查,一種沒過 → 要看', (await ci({ runs: [run(), run({ id: 3, workflow_id: 8, name: 'Lint', conclusion: 'failure' })] })).state, 'look');
  const odd = await ci({ runs: [run({ conclusion: 'brand_new' })] });
  check('沒見過的結果 → 要看,不把 GitHub 的代號印出來', odd.state === 'look' && !all(odd).includes('brand_new'), all(odd));
  const lost = await ci({ fail: (p) => (p.endsWith('/annotations') ? 'slow' : null) });
  check('必抓:通過、但問不到有沒有警告 → 問不到,不算沒事', lost.state === 'unknown' && lost.lines.join().includes('問不到有沒有警告'), all(lost));
}

section('AC-2 每週自己跑的檢查:照它自己排的時間算,不自己訂幾天(R3)', 'P5');
{
  const at = (c, now, n, dir) => C.cronTimes(C.cronOf(c), RealDate.parse(now), n, dir).map((t) => new RealDate(t).toISOString().slice(0, 16)).join(' ');
  eq('星期一 01:17,往回數兩次', at('17 1 * * 1', '2027-01-03T06:10:00Z', 2), '2026-12-28T01:17 2026-12-21T01:17');
  eq('……下一次', at('17 1 * * 1', '2027-01-03T06:10:00Z', 1, 1), '2027-01-04T01:17');
  eq('剛好那一分鐘:算該跑了', at('17 1 * * 1', '2027-01-04T01:17:00Z', 1), '2027-01-04T01:17');
  eq('每天兩次、每 20 分鐘、星期用名字', [at('0 3,15 * * *', '2027-01-03T06:10:00Z', 2), at('*/20 6 * * *', '2027-01-03T06:10:00Z', 1), at('5 4 * * MON-FRI', '2027-01-03T06:10:00Z', 1)].join(' | '), '2027-01-03T03:00 2027-01-02T15:00 | 2027-01-03T06:00 | 2027-01-01T04:05');
  eq('星期天寫成 7', at('0 0 * * 7', '2027-01-03T06:10:00Z', 1), '2027-01-03T00:00');
  eq('看不懂的回沒有,不猜', [C.cronOf('@weekly'), C.cronOf('61 1 * * 1'), C.cronOf('x y * * *'), C.cronOf('')].join(), ',,,');

  const week = async (o, now = NOW) => keepAll([await C.checkSchedule({ gh: github(o), repo: 'acme/demo', branch: 'main', now })])[0];
  const good = await week({});
  eq('開著、最近該跑的那次有跑', good.state, 'ok');
  const one = await week({ own: [{ status: 'completed', conclusion: 'success', created_at: MONDAYS[1] }] });
  check('只差最近一次 → 寫出來、不算要看', one.state === 'ok' && one.lines.join().includes('12/28 09:17 該跑的那一次還沒看到'), all(one));
  const two = await week({ own: [{ status: 'completed', conclusion: 'success', created_at: iso(20) }] });
  eq('必抓:連兩次沒跑 → 要看', `${two.state} ${two.short}`, 'look 每週自己跑的檢查連兩次沒跑');
  eq('必抓:加上去好幾個禮拜、一次都沒跑過 → 要看', (await week({ own: [] })).state, 'look');
  eq('同一個時間排了兩行,不算成兩次沒跑', (await week({ cron: ['17 1 * * 1', '17 1 * * 1'], own: [{ status: 'completed', conclusion: 'success', created_at: MONDAYS[1] }] })).state, 'ok');
  const first = await week({ own: [], fileAt: iso(2) });
  check('剛加上去、還沒到第一次 → 問不到(講下一次是什麼時候),不是沒跑', first.state === 'unknown' && first.lines.join().includes('1/4 09:17'), all(first));
  const edited = await week({ fileAt: iso(2) });
  check('必抓:最近該跑的那次跑過了、之後才改那個檔(換別的東西)→ 沒事,不講成「還沒到第一次」', edited.state === 'ok' && !all(edited).includes('第一次'), all(edited));
  const later = await week({ fileAt: iso(2), own: [{ status: 'completed', conclusion: 'success', created_at: MONDAYS[1] }] });
  check('……最近那次沒跑、之後才改那個檔 → 問不到,講改過之後還沒輪到,不說第一次(它跑過)', later.state === 'unknown' && !all(later).includes('第一次') && later.lines.join().includes('1/1 14:10 改過'), all(later));
  for (const s of ['disabled_inactivity', 'disabled_manually', 'disabled_somehow']) {
    const x = await week({ workflows: [{ ...CI, state: s }] });
    check(`必抓:被停掉了(${s})→ 要看,不把代號印出來`, x.state === 'look' && x.short === '每週自己跑的檢查被停掉了' && !all(x).includes('disabled'), all(x));
  }
  eq('main 上沒有任何自己跑的檢查 → 要看', (await week({ cron: [] })).state, 'look');
  eq('檔案不在 main 上的那種不算', (await week({ fail: (p) => (p.includes('/contents/') ? 'missing' : null) })).state, 'look');
  const denied = await week({ fail: (p) => (p.includes('/contents/') ? 'denied' : null) });
  check('必抓:GitHub 不准看那個檔 → 問不到,不准講成「沒有了」(R1)', denied.state === 'unknown', all(denied));
  eq('看不懂它排的時間 → 問不到', (await week({ cron: ['每週一'] })).state, 'unknown');
  eq('必抓:指定了時區 → 問不到,不照 UTC 硬算(R3)', (await week({ yaml: "on:\n  schedule:\n    - timezone: Asia/Taipei\n      cron: '17 9 * * 1'\njobs:\n" })).state, 'unknown');
  eq('必抓:換了一種寫法認不出來 → 問不到,不講成沒有了(R1)', (await week({ yaml: "on: { schedule: [{ cron: '17 1 * * 1' }] }\njobs:\n" })).state, 'unknown');
}

section('AC-2 GitHub 問不到:三項都是問不到、講得出原因,其他三項照查;回的格式變了不當成 0', 'P5');
{
  const cut = (why) => ({ gh: github({ fail: () => why }), askRemote: async () => ({ ok: false, why }) });
  const off = await checkup(cut('offline'));
  eq('連不上:三項問不到,其他照查', off.states, 'unknown unknown ok ok ok unknown');
  eq('推播那一句', off.line, '產線監視器體檢（1/3）：沒查完，3 項問不到（連不上 GitHub），不是沒問題。其他 3 項沒有要處理的。');
  const login = await checkup(cut('login'));
  check('登入過期:報告附得出接下來跟 Claude 說哪一句', login.text.includes('跟 Claude 說：「GitHub 登入過期了，教我重新登入」'), login.text);
  for (const [name, raw] of [['一整頁網頁', { 'acme/demo': '<html>' }], ['檢查清單不見了', { '/actions/runs': { total: 0 } }], ['檢查少了分支那一格', { '/actions/runs': { workflow_runs: [{ status: 'completed' }] } }], ['排程清單不見了', { '/actions/workflows': {} }], ['通過的那一次一個工作都沒有', { '/jobs': { jobs: [] } }]]) {
    const x = await checkup({ gh: github({ sha: HOME.sha(), raw }) });
    check(`必抓:GitHub 改了格式(${name})→ 看不懂,不當成沒有`, x.items.some((i) => i.why === 'format') && !x.items.some((i) => i.state === 'look'), x.text);
  }

}

section('AC-2 問不到的原因照 gh 與 git 真的會印的字認:每一種各拿一句', 'P4');
{
  const why = (text, more = {}) => C.whyOf({ code: 1, text, ...more });
  const cases = [
    ['login', why('gh: Bad credentials (HTTP 401)')], ['login', why('To get started with GitHub CLI, please run:  gh auth login', { code: 4 })],
    ['login', why("fatal: could not read Username for 'https://github.com': terminal prompts disabled")], ['login', why('remote: Invalid username or token.\nfatal: Authentication failed for ...')],
    ['offline', why('error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com')], ['offline', why("fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com")],
    ['limit', why('gh: API rate limit exceeded for user ID 1. (HTTP 403)')], ['denied', why('gh: Resource not accessible by personal access token (HTTP 403)')], ['missing', why('gh: Not Found (HTTP 404)')],
    ['server', why('gh: Server Error (HTTP 502)')], ['server', why("fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 503")],
    ['denied', why("fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 403")], ['limit', why("fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 429")], ['failed', why('something else entirely')], ['no-gh', C.whyOf({ code: 'ENOENT' })], ['slow', C.whyOf({ killed: true, code: null })],
  ];
  eq('每一種失敗認成對的原因', cases.map((c) => c[1]).join(' '), cases.map((c) => c[0]).join(' '));

  // 真的叫一支程式:沒有這支、太久沒回答、答的不是資料
  const bin = (name, body) => { const f = join(tmp, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };
  eq('沒有 gh', (await C.askGitHub('x', { bin: join(tmp, '沒有這支') })).why, 'no-gh');
  eq('太久沒回答就不等了', (await C.askGitHub('x', { bin: bin('slow', 'exec sleep 20'), ms: 200 })).why, 'slow');
  eq('答的不是資料', (await C.askGitHub('x', { bin: bin('html', 'echo "<html>"') })).why, 'format');
  eq('答得出來', JSON.stringify(await C.askGitHub('repos/a/b', { bin: bin('good', 'printf \'{"asked":"%s %s"}\' "$1" "$2"') })), '{"ok":true,"data":{"asked":"api repos/a/b"}}');
  eq('認得出 GitHub 的專案', ['https://github.com/a/b.git', 'git@github.com:a/b.git', 'https://github.com/a/b.c/', 'https://gitlab.com/a/b.git', null].map((u) => C.repoOf(u)).join(), 'a/b,a/b,a/b.c,,');
}

section('AC-2 儀表板:只有連不上才說沒在跑;等不到一律是問不到(以前把「在忙」講成「沒在跑」)', 'P5');
{
  const waited = [];
  const dash = async (o = {}, since = 0) => keepAll([await C.checkDashboard({ ...alive(me, o), wait: async (ms) => waited.push(ms), since })])[0];
  eq('有回答、程式沒改過', (await dash()).state, 'ok');
  check('沒有「抽查對不上」:講明開著儀表板才會抽查,沒有不等於抽查過都對(P5)', (await dash()).lines.at(-1).includes('開著儀表板的時候才會抽查'));
  const slow = await dash({ askServe: async () => ({ state: 'slow', seconds: 60 }) });
  check('必抓:等不到 → 問不到,不說沒在跑', slow.state === 'unknown' && !all(slow).includes('沒在跑') && slow.lines[0].includes('60 秒'), all(slow));
  const down = { askServe: async () => ({ state: 'down' }) };
  const gone = await dash(down);
  check('連不上、服務載入了:等它自己重啟、再問一次才說沒在跑', gone.state === 'look' && gone.short === '儀表板沒在跑' && waited.length === 1 && waited[0] > 10_000, `${all(gone)} ${waited}`);
  let n = 0;
  eq('剛好碰到它自己重啟 → 第二次問得到就沒事', (await dash({ askServe: async () => (n++ ? { state: 'ok', bootAt: iso(0), changed: [] } : { state: 'down' }) })).state, 'ok');
  const why = async (facts) => (await dash({ ...down, facts: () => facts })).lines[0];
  check('講得出是沒裝、沒載入、還是問不到有沒有載入', (await why({ installed: false, loaded: false })).includes('沒裝') && (await why({ installed: true, loaded: false })).includes('沒載入') && (await why({ installed: true, loaded: null })).includes('問不到'));
  const old = await dash({ askServe: async () => ({ state: 'ok', bootAt: iso(9), changed: ['lib/a.mjs'] }) });
  check('程式改過 → 在跑舊的程式,跟白板同一句', old.state === 'look' && old.say === '重啟儀表板' && old.lines[0].includes('lib/a.mjs 改過'), all(old));
  eq('舊到不會回答 → 一樣是舊的程式', (await dash({ askServe: async () => ({ state: 'old' }) })).short, '儀表板在跑舊的程式');
  eq('必抓:它自己也問不到程式改過沒有 → 問不到,不當成沒改過', (await dash({ askServe: async () => ({ state: 'ok', bootAt: iso(1), changed: null }) })).state, 'unknown');
  const other = await dash({ facts: () => ({ installed: true, loaded: false }) });
  check('必抓:背景服務沒載入、是別的東西在回答 → 要看(那一份一關就沒了)', other.state === 'look' && other.lines[0].includes('關掉就沒了'), all(other));
  const hand = await dash({ facts: () => ({ installed: false, loaded: false }), logFile: '/沒有' });
  check('沒裝服務、自己開的:沒事,但講明關掉就沒了、沒查抽查那一題', hand.state === 'ok' && hand.lines.join().includes('沒查「抽查對不上」'), all(hand));
  const log = join(tmp, 'spot.log'), line = (d) => `${iso(d)} 抽查對不上,已換成剛問到的:/w/x:git status\n`;
  writeFileSync(log, `產線監視器：http://127.0.0.1:4319\n${line(40)}${line(5)}`);
  const miss = await dash({ logFile: log }, NOW - 30 * DAY);
  check('抽查對不上 → 要看,只算上一份報告之後的', miss.state === 'look' && miss.short === '儀表板抽查對不上 1 次', all(miss));
  check('……不把問 git 的指令印給人看', !all(miss).includes('git status'), all(miss));
  eq('……上一份報告之前的不再講', (await dash({ logFile: log }, NOW - 2 * DAY)).state, 'ok');
  const both = await dash({ ...down, logFile: log });
  check('沒在跑又對不上:兩件都寫,標題講比較急的那件', both.short === '儀表板沒在跑' && both.lines.join().includes('對不上'), all(both));
  eq('必抓:紀錄讀不到 → 問不到,不說沒有對不上', (await dash({ logFile: join(tmp, '沒有這個檔') })).state, 'unknown');
}

section('AC-2 感測器:掛著不等於在記——要最近一個對話真的有記到', 'P3');
{
  const look = async (p, more = {}) => (await checkup({ p, ...more })).of('sensor');
  const quiet = usualPerson(); quiet.talk('/w/demo', 1, { recorded: false });
  const q = await look(quiet);
  check('必抓:設定好好的、記號也沒有,最近一個對話沒記到 → 要看', q.state === 'look' && q.short === '感測器沒記到最近一個對話' && q.lines[0].includes('那之後也沒有別的紀錄'), all(q));
  quiet.talk('/w/demo', 2);
  quiet.log({ ts: iso(0.5), hook: 'PostToolUse', event: 'tool', session: 'x', cwd: '/w/demo' });
  check('……那之後別的對話有記到 → 講有些對話記不到', (await look(quiet)).lines[0].includes('有些對話記不到'));
  const fake = usualPerson(); const lost = fake.talk('/w/demo', 1, { recorded: false });
  fake.log({ ts: iso(1), event: 'session_closed', session: lost, cwd: '/w/demo' });
  eq('必抓:儀表板的按鈕寫的那幾筆不算感測器記到', (await look(fake)).state, 'look');

  const fresh = usualPerson(); fresh.talk('/w/demo', 0.1, { recorded: false, words: [['user', 0.1]] });
  eq('剛開、Claude 還沒回過話的對話不算(不冤枉感測器)', (await look(fresh)).state, 'ok');
  const opted = mkdtempSync(join(tmp, 'opted-')), mine = usualPerson(); mine.talk(opted, 9); mine.talk(opted, 0.1, { recorded: false });
  eq('……劇本成立:沒有記號的話就是沒記到', (await look(mine)).state, 'look');
  mkdirSync(join(opted, '.claude')); writeFileSync(join(opted, '.claude', 'pipeline-monitor.off'), '{}');
  eq('「不要記」的資料夾裡的對話不算', (await look(mine)).state, 'ok');
  const tree = join(opted, '.claude', 'worktrees', 'gone-1'), wt = usualPerson(); wt.talk(tree, 9); wt.talk(tree, 0.1, { recorded: false });
  eq('……它的 worktree 已經收掉了也一樣認得', (await look(wt)).state, 'ok');

  const empty = person(), none = await look(empty);
  check('找不到最近的對話可以比 → 問不到', none.state === 'unknown' && none.short === '找不到最近的對話可以比', all(none));
  const noTime = usualPerson(); noTime.born.clear();
  eq('這台電腦拿不到檔案建立的時間 → 問不到,不亂排先後', (await look(noTime)).state, 'unknown');
  const oneMissing = person(); oneMissing.talk('/w/demo', 5); oneMissing.born.delete(oneMissing.talk('/w/demo', 3)); oneMissing.talk('/w/demo', 1, { recorded: false });
  eq('……只有一個拿不到 → 其他照時間排,最近那個沒記到照樣抓得到', (await look(oneMissing)).state, 'look');

  const moved = usualPerson(); rmSync(moved.prog, { recursive: true });
  const m = await look(moved);
  check('必抓:最近一個對話有記到,可是之後程式資料夾被搬走 → 掛壞了,附修法(L13)', m.state === 'look' && m.short.includes('掛壞了') && m.lines.join().includes('修法'), all(m));
  const off = usualPerson(); rmSync(off.link);
  eq('必抓:外掛整個被拆掉 → 沒掛上', (await look(off)).short, '感測器沒掛上');

  const jq = usualPerson(); jq.mark({ ts: iso(1), event: 'sensor_broken', why: 'jq 不存在' });
  const j = await look(jq);
  check('記號說還在壞 → 要看,跟畫面上方同一句', j.short === '感測器記不到東西' && j.lines[0].includes('找不到 jq'), all(j));
  jq.log({ ts: iso(0.5), hook: 'PostToolUse', event: 'tool', session: 'x', cwd: '/w/demo' }); jq.mark({ ts: iso(0.3), event: 'sensor_broken', why: 'jq 不存在' }); jq.log({ ts: iso(0.2), hook: 'PostToolUse', event: 'tool', session: 'x', cwd: '/w/demo' });
  eq('時好時壞 → 要看', (await look(jq)).short, '感測器時好時壞');
  const healed = usualPerson(); healed.mark({ ts: iso(5), event: 'sensor_broken', why: 'jq 不存在' });
  const h = await look(healed);
  check('必抓:壞過又好了 → 不算要看,但不准說「沒有故障記號」', h.state === 'ok' && !all(h).includes('沒有故障記號') && all(h).includes('壞過 1 次'), all(h));

  const odd = usualPerson(); odd.mark('{"ts":"看不懂');
  const o = await checkup({ p: odd });
  eq('必抓:故障記號有一行看不懂 → 感測器、收工 hook 都是問不到,不當成 0', `${o.of('sensor').state} ${o.of('gate').state}`, 'unknown unknown');
  check('……原文不印出來', !o.text.includes('"ts"'), o.text);
  const locked = usualPerson(); mkdirSync(join(locked.logs, 'x.jsonl'));   // 一個讀不了的「檔案」(是資料夾)
  eq('必抓:紀錄有一份讀不了 → 問不到,不拿剩下的說沒記到', (await look(locked)).short, '感測器的紀錄讀不到');
}

section('AC-2 收工 hook:最近一個對話開始之後跑過才算;沒跑過不說壞了', 'P3');
{
  const look = async (p) => (await checkup({ p })).of('gate');
  const wait = usualPerson(); wait.talk('/w/demo', 1);
  const w = await look(wait);
  check('最近一個對話開始之後還沒跑過 → 問不到,印出最後一次是什麼時候', w.state === 'unknown' && w.lines[0].includes('可能只是那個對話還沒收工') && w.lines[0].includes('1/1 14:10'), all(w));
  const asking = usualPerson(), self = asking.talk('/w/demo', 0.01);
  eq('叫體檢的那個對話自己還沒收工 → 不拿它比,往前找一個(不然在新對話裡叫,永遠問不到)', (await checkup({ p: asking, self })).states, 'ok ok ok ok ok ok');
  eq('……別的對話才開始 → 照舊問不到', (await checkup({ p: asking, self: 'x' })).of('gate').state, 'unknown');
  const never = person(); never.talk('/w/demo', 3);
  eq('沒有它跑過的紀錄 → 問不到', (await look(never)).state, 'unknown');
  writeFileSync(join(never.logs, '_gate.json'), '{壞掉');
  const n = await look(never);
  check('必抓:紀錄看不懂 → 講看不懂,不講成還沒跑過(R1)', n.state === 'unknown' && !all(n).includes('還沒跑過'), all(n));
  const node = usualPerson(); node.mark({ ts: iso(1), event: 'gate_broken', why: '找不到 node' });
  eq('找不到 node、之後沒再跑過 → 要看', (await look(node)).short, '收工 hook 出錯了');
  const err = usualPerson(); err.mark({ ts: iso(2.5), event: 'gate_broken', why: 'x', cwd: '/w/other' });
  const e = await look(err);
  check('出錯過,之後只看得到別的資料夾跑過 → 問不到,不說好了、也不說壞了', e.state === 'unknown' && e.short === '看不出收工 hook 出錯之後好了沒', all(e));
  const back = usualPerson(); back.mark({ ts: iso(2.5), event: 'gate_broken', why: '找不到 node' });
  const b = await look(back);
  check('壞過又好了 → 不算要看,照講壞過', b.state === 'ok' && all(b).includes('壞過 1 次'), all(b));
}

section('AC-2 「最近一個對話」是哪一個:檔案是新的、裡面的話是舊的,不算', 'P9');
{
  const look = async (p) => (await checkup({ p })).of('sensor');
  const reopened = usualPerson(); reopened.talk('/w/demo', 0.1, { recorded: false, words: [['user', 100], ['assistant', 100]] });
  eq('必抓:很久以前的對話被重新打開(檔案是新的、話是舊的)→ 不拿來比,不冤枉感測器', (await look(reopened)).state, 'ok');
  const fork = usualPerson(); fork.talk('/w/demo', 1, { words: [['user', 30], ['assistant', 30], ['user', 1], ['assistant', 1]] });
  eq('必抓:分支出來的對話帶著舊的開頭 → 照檔案建立的時間比,不拿很久以前那次當憑據', (await checkup({ p: fork })).of('gate').state, 'unknown');
}

section('AC-2 在新對話裡叫體檢:一份報告裡「最近一個對話」只准是同一個,跳過了自己要照實講', 'P11');
{
  /** 報告裡每一個「最近一個對話（誰）」是誰;超過一個就是同一個名字講兩件事 */
  const named = (r) => [...new Set([...r.text.matchAll(/最近一個對話（([^）]*)）/g)].map((m) => m[1]))];
  const asking = usualPerson(), self = asking.talk('/w/demo', 0.01), r = await checkup({ p: asking, self }), gate = r.of('gate');
  check('必抓:感測器講的是這個對話,收工 hook 比的是前一個 → 講明「除了現在這個對話」', named(r).length === 1 && named(r)[0].includes('1/3 13:55') && gate.lines[0].includes('除了現在這個對話，最近一個（') && gate.lines[0].includes('12/31 14:10'), r.text);
  const wait = usualPerson(); wait.talk('/w/demo', 1); const w = await checkup({ p: wait, self: wait.talk('/w/demo', 0.01) });
  check('……前一個也還沒收工 → 問不到,一樣講明', w.of('gate').state === 'unknown' && named(w).length === 1 && all(w.of('gate')).includes('除了現在這個對話') && !w.of('gate').short.includes('最近一個對話'), w.text);
  const alone = person(); alone.beat(2); const a = await checkup({ p: alone, self: alone.talk('/w/demo', 0.01) });
  check('必抓:只有這個對話 → 講沒有別的可以比,不說找不到最近的對話(感測器那一項才剛講過它)', a.of('gate').state === 'unknown' && all(a.of('gate')).includes('除了現在這個對話，找不到別的') && !a.text.includes('找不到最近的對話'), a.text);
  const usual = await checkup({ p: asking, self: 'x' });
  check('必放:不是這個對話的 → 照舊叫最近一個對話', named(usual).length === 1 && !usual.text.includes('除了現在這個對話'), usual.text);
  const en = await checkup({ p: asking, self, lang: 'en' });
  check('英文也講明', en.of('gate').lines[0].includes('other than this one ('), en.of('gate').lines[0]);
}

section('AC-2 滿 90 天的紀錄會照規矩清掉:更早的對話沒有紀錄,不講成沒記到', 'P5');
{
  const look = async (p) => (await checkup({ p })).of('sensor');
  const long = person(), first = long.talk('/w/demo', 100); long.talk('/w/demo', 95, { recorded: false });
  long.log({ ts: iso(10), hook: 'PostToolUse', event: 'tool', session: first, cwd: '/w/demo' });
  eq('必抓:三個月沒開新對話、只接著舊的做 → 問不到:更早的紀錄照規矩清掉了,不講成沒記到', (await look(long)).short, '找不到最近的對話可以比');
}

section('AC-2 main 推了沒:直接問 GitHub,不拿這台電腦記的那一份當答案', 'P5');
{
  const pushed = async (m, more = {}) => (await checkup({ m, askRemote: C.askRemoteBranch, ...more })).of('pushed');
  const a = program();
  eq('一樣', (await pushed(a)).state, 'ok');
  for (let i = 0; i < 3; i++) a.save();
  eq('有三筆還沒推', (await pushed(a)).short, 'main 有 3 筆存檔還沒推');
  const other = join(mkdtempSync(join(tmp, 'other-')), 'demo'); sh(tmp, 'clone', '-q', a.hub, other); sh(other, 'config', 'user.email', 't@t'); sh(other, 'config', 'user.name', 'T');
  const elsewhere = () => { a.save(other); sh(other, 'push', '-q'); };
  const b = program(); sh(b.dir, 'remote', 'set-url', 'origin', a.hub);
  elsewhere();
  const c = await pushed(a);
  check('必抓:別台推上去、這台沒抓下來(這台記的是舊的)→ 講 GitHub 上有這台沒有的,分不出來的不編數字', c.state === 'look' && c.short === 'GitHub 上的 main 有這台沒有的存檔' && c.lines.join().includes('分不出來'), all(c));
  check('……也講這台電腦記的是舊的', c.lines.join().includes('這台電腦記的 GitHub 版本是舊的'), all(c));
  sh(a.dir, 'fetch', '-q');
  eq('抓下來之後:兩邊各有對方沒有的', (await pushed(a)).short, 'main 跟 GitHub 各有對方沒有的存檔');
  sh(a.dir, 'reset', '-q', '--hard', 'origin/main~1');
  const d = await pushed(a);
  check('只有 GitHub 那邊多 → 不叫你推', d.short === 'GitHub 上的 main 有這台沒有的存檔' && !d.say.includes('推'), all(d));
  const alone = await checkup({ m: program({ connect: false }) });
  eq('沒有連到 GitHub → 前兩項問不到、這一項要看', alone.states, 'unknown unknown ok ok ok look');
  const hubGone = program(); rmSync(hubGone.hub, { recursive: true });
  eq('GitHub 那邊問不到 → 問不到,不說推了', (await pushed(hubGone)).state, 'unknown');
}

section('AC-2 一項自己出錯,只有那一項變成問不到;錯誤原文不上報告');
{
  const boom = () => { throw new Error('boom at /x/y.mjs:3'); };
  const one = await checkup({ dashboard: { facts: boom } });
  eq('儀表板那一項出錯', one.states, 'ok ok unknown ok ok ok');
  const gh = await checkup({ gh: boom });
  eq('問 GitHub 那一支出錯:前兩項問不到,其他照查', gh.states, 'unknown unknown ok ok ok ok');
  const born = await checkup({ bornOf: boom });
  eq('找最近一個對話那一步出錯:感測器、收工 hook 問不到,其他照查', born.states, 'ok ok ok unknown unknown ok');
  check('原文一個字都不印', [one, gh, born].every((r) => !/boom|\.mjs/.test(r.text)), one.text);
}

section('AC-3、AC-7 報告:一次一份不蓋掉、資料夾有「不要記」的記號;存不成也照樣講完', 'P9');
{
  const dir = join(mkdtempSync(join(tmp, 'rep-')), 'data', 'checkups'), out = [];
  const go = async (d = dir) => { out.length = 0; await doCheckup({ reports: d, print: (l) => out.push(...l.split('\n')), logDir: me.logs, now: NOW, home: me.home, gh: github({ sha: HOME.sha() }), askRemote: async () => ({ ok: true, sha: HOME.sha() }), bornOf: (x) => me.born.get(x.id) ?? null, dashboard: alive(me) }); return [...out]; };
  process.env.PIPELINE_MONITOR_CODE_HOME = HOME.dir;
  const first = await go();
  eq('第一行就是要推播的那一句', first[0], '產線監視器體檢（1/3）：六項都查到了，沒有要處理的。');
  eq('最後一行一定是 RESULT: notify', first.at(-1), 'RESULT: notify');
  const reports = () => readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  eq('檔名就是那一天(本機時間)', reports().join(), '2027-01-03-141000.md');
  check('存的跟印的是同一份', first.join('\n').startsWith(readFileSync(join(dir, reports()[0]), 'utf8').trimEnd()));
  check('資料夾裡有「不要記」的記號(感測器與儀表板認的是同一個檔)', existsSync(join(dir, '.claude', 'pipeline-monitor.off')));
  eq('資料夾只給自己讀', (statSync(dir).mode & 0o777).toString(8), '700');
  await go();
  eq('同一秒又跑一次:各寫各的', reports().length, 2);
  eq('上一份報告是什麼時候:看檔名,不看檔案時間', lastReportAt(dir), NOW);
  eq('還沒有任何一份', lastReportAt(join(tmp, '沒有這個資料夾')), 0);
  const block = join(tmp, 'file'); writeFileSync(block, '');
  const unsaved = await go(join(block, 'checkups'));
  check('必抓:存不成 → 照樣印完、講沒存成、最後一行還在', unsaved[0] === first[0] && unsaved.at(-2).includes('沒存成') && unsaved.at(-1) === 'RESULT: notify', unsaved.slice(-3).join('\n'));
}

/** 一個資料夾底下每個檔的內容(捷徑記它指到哪) */
function snap(dir, base = dir, out = {}) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f), st = lstatSync(p);
    if (st.isDirectory()) snap(p, base, out); else out[p.slice(base.length)] = st.isSymbolicLink() ? 'link' : createHash('sha1').update(readFileSync(p)).digest('hex');
  }
  return out;
}

section('AC-4 只查不改:跑完除了多一份報告,每個檔一個字不差(連過期的紀錄都不順手清)');
{
  const m = program(), p = usualPerson();
  p.log({ ts: iso(200), hook: 'PostToolUse', event: 'tool', session: 'old', cwd: '/w/demo' });   // 早就過了 90 天
  p.mark({ ts: iso(200), event: 'sensor_broken', why: 'jq 不存在' });
  m.save();
  const o = join(mkdtempSync(join(tmp, 'o-')), 'demo'); sh(tmp, 'clone', '-q', m.hub, o); sh(o, 'config', 'user.email', 't@t'); sh(o, 'config', 'user.name', 'T'); m.save(o); sh(o, 'push', '-q');
  process.env.PIPELINE_MONITOR_CODE_HOME = m.dir;
  const before = [snap(p.home), snap(m.dir), snap(m.hub)], gh = github({ sha: m.sha() });
  await doCheckup({ reports: join(p.home, '.pipeline-monitor', 'checkups'), print: () => {}, logDir: p.logs, now: NOW, home: p.home, gh, bornOf: (x) => p.born.get(x.id) ?? null, dashboard: alive(p) });
  const after = [snap(p.home), snap(m.dir), snap(m.hub)];
  const added = Object.keys(after[0]).filter((f) => !(f in before[0]));
  eq('家裡只多了報告與記號', added.sort().join(' '), '/.pipeline-monitor/checkups/.claude/pipeline-monitor.off /.pipeline-monitor/checkups/2027-01-03-141000.md');
  check('本來就有的一個字不差', Object.entries(before[0]).every(([f, h]) => after[0][f] === h));
  check('主資料夾跟 GitHub 那邊一個檔都沒動(沒有抓東西下來)', JSON.stringify([before[1], before[2]]) === JSON.stringify([after[1], after[2]]));
  check('問 GitHub 的只有查詢:每一題都只給網址', gh.asked.length > 5 && gh.asked.every((a) => /^repos\/acme\/demo(\/|$)/.test(a)), gh.asked.join('\n'));
  delete process.env.PIPELINE_MONITOR_CODE_HOME;
}

section('AC-5 收工 hook 載入不到這次動到的任何一支');
{
  const g = reach('gate.mjs');
  check('劇本成立:走得到 collect.mjs、faults.mjs', ['collect.mjs', 'faults.mjs'].every((f) => g.includes(f)));
  eq('走不到', ['checkup.mjs', 'cliCheckup.mjs', 'keep.mjs', 'service.mjs', 'status.mjs'].filter((f) => g.includes(f)).join(), '');
}

section('每一種結果都守規矩:要看的都講得出下一步,問不到的都有原因,程式的內部值不上報告');
{
  const bad = (f) => [...new Set(seen.filter(f).map((i) => `[${i.state}] ${all(i)}`))].join('\n').slice(0, 600);
  check('劇本成立:三種答案都看過很多次', ['ok', 'look', 'unknown'].every((s) => seen.filter((i) => i.state === s).length > 10), String(seen.length));
  eq('要看的:有短句、有可以跟 Claude 說的話', bad((i) => i.state === 'look' && !(i.short && i.say)), '');
  eq('問不到的:有短句、有原因', bad((i) => i.state === 'unknown' && !(i.short && i.why)), '');
  eq('問不到的短句不講成壞了、也不講成沒事', bad((i) => i.state === 'unknown' && /壞了|沒在跑|沒問題|沒有要處理/.test(i.short)), '');
  eq('沒有 undefined、null、NaN、看不懂的時間', bad((i) => /undefined|null|NaN|\[object|時間對不上|時間不明/.test(all(i))), '');
}

section('真的跑一次 pipeline-status --checkup:站在不是專案的資料夾、gh 在 PATH 上;中文與英文');
{
  globalThis.Date = RealDate;
  const m = program(), home = mkdtempSync(join(tmp, 'real-')), data = join(home, '.pipeline-monitor'), cwd = join(home, 'work'), id = '00000000-0000-4000-8000-0000000000aa';
  const dir = join(home, '.claude', 'projects', transcriptDirName(cwd)), bin = join(home, 'bin'), prog = join(home, 'program');
  for (const d of [join(data, 'logs'), cwd, dir, bin, join(prog, '.claude-plugin'), join(home, '.claude', 'skills')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(prog, '.claude-plugin', 'plugin.json'), '{"name":"pipeline-monitor"}'); writeFileSync(join(prog, 'hook.sh'), ''); symlinkSync(prog, join(home, '.claude', 'skills', 'pipeline-monitor'));
  const now = Date.now(), t = (min) => new Date(now + min * 60_000).toISOString();
  writeFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'user', timestamp: t(0) })}\n${JSON.stringify({ type: 'assistant', timestamp: new Date(now + 1000).toISOString() })}\n`);   // Claude 回話比檔案建立晚,跟真的一樣
  writeFileSync(join(data, 'logs', 'work.jsonl'), `${JSON.stringify({ ts: t(-9), hook: 'UserPromptSubmit', event: 'prompt', session: id, cwd })}\n`);
  writeFileSync(join(data, 'logs', '_gate.json'), JSON.stringify({ ts: new Date(Date.now() + 20).toISOString(), cwd }));
  // 假的 gh:照網址回一份準備好的答案
  const gh = github({ sha: m.sha(), runs: [run({ run_started_at: t(-60) })], fileAt: t(-60 * 24 * 40), own: [{ status: 'completed', conclusion: 'success', created_at: t(0) }] }), answers = {};
  await C.runCheckup({ dir: m.dir, logDir: join(data, 'logs'), home, gh: async (p) => { const r = await gh(p); answers[p] = r.data; return r; }, dashboard: alive(me) });
  writeFileSync(join(bin, 'answers.json'), JSON.stringify(answers));
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}\nconst a = require('./answers.json')[process.argv[3]];\nif (process.argv[2] !== 'api' || !a) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }\nconsole.log(JSON.stringify(a));\n`); chmodSync(join(bin, 'gh'), 0o755);
  const serve = createServer((q, s) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify(q.url === '/api/serve-state' ? { bootAt: t(-30), changed: [] } : {})); });
  await new Promise((r) => serve.listen(0, '127.0.0.1', r));
  const env = { ...process.env, HOME: home, PIPELINE_MONITOR_HOME: data, PIPELINE_MONITOR_CODE_HOME: m.dir, PIPELINE_MONITOR_PORT: String(serve.address().port), CLAUDE_CODE_SESSION_ID: '', PATH: `${bin}${delimiter}${process.env.PATH}` };
  const go = () => new Promise((r) => execFile(process.execPath, [join(ROOT, 'status.mjs'), '--checkup'], { cwd: home, env, encoding: 'utf8' }, (e, out, err) => r({ code: e?.code ?? 0, lines: out.trimEnd().split('\n'), out, err })));
  const zh = await go(), noDate = (l) => l.replace(/\d+\/\d+/, '日期');   // 剛好跨過半夜的話日期會差一天(P14);日期對不對,上面凍住時鐘的那幾段釘了
  // 檔案的建立時間有的系統不給(P8):那兩項就是問不到,不是紅
  const births = statSync(join(dir, `${id}.jsonl`)).birthtimeMs > 0;
  eq('跑得完', `${zh.code} ${zh.err}`, '0 ');
  eq('第一行', noDate(zh.lines[0]), births ? '產線監視器體檢（日期）：六項都查到了，沒有要處理的。' : '產線監視器體檢（日期）：沒查完，2 項問不到（找不到最近的對話可以比），不是沒問題。其他 4 項沒有要處理的。');
  eq('最後一行', zh.lines.at(-1), 'RESULT: notify');
  check('報告存在 ~/.pipeline-monitor/checkups,旁邊有「不要記」的記號', readdirSync(join(data, 'checkups')).filter((f) => f.endsWith('.md')).length === 1 && existsSync(join(data, 'checkups', '.claude', 'pipeline-monitor.off')));
  writeFileSync(join(data, 'lang.json'), '{"lang":"en"}');
  const en = await go();
  check('英文那一份:沒有中文、沒有全形標點', noDate(en.lines[0]).startsWith('Pipeline Monitor checkup (日期): ') && !/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/.test(en.out), en.out);
  eq('……最後一行一樣(排程的薄殼認的是同一個字)', en.lines.at(-1), 'RESULT: notify');
  serve.closeAllConnections?.(); await new Promise((r) => serve.close(r));
}

for (const f of trash) f();
rmSync(tmp, { recursive: true, force: true });
process.exit(summary());
