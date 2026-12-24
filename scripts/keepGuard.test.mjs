/**
 * keepGuard.test.mjs —— 儀表板兩次刷新之間留著的 git 答案:出狀況時不准拿舊的頂(規格:儀表板變快 AC-3、AC-4、AC-6)
 *
 * 平常的情況(規格那張表)在 keep.test.mjs。這裡是問不到、算到一半有變、中途出錯、輪流抽查,
 * 別台電腦的樣子(分支叫 main、GitHub 那邊不叫 origin、沒有移動紀錄;老毛病 P8),與收工 hook、終端機碰不到它。
 */
import { section, check, eq, summary } from './_harness.mjs';
import { writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import process from 'node:process';
import { S, ROOT, tmp, transcriptsDir, collectAll, createKeep, page, world, fresh, step, after, usual, cleanup } from './_keepWorld.mjs';

const p = usual(), { W, g } = p, ALL = 'aa bb cc';

section('AC-3 問不到有沒有變、算到一半有變、中途出錯:一律從頭算,不拿舊的答案頂');
{
  page(S.keep);
  const v2 = (dir, args) => dir === W('bb') && args.includes('--porcelain=v2');
  S.onAsk = (dir, args) => { if (v2(dir, args)) throw new Error('git 被占住'); };
  after('問不到有沒有變', 'bb');
  step('還是問不到', 'bb');
  S.onAsk = null;
  after('問得到了', 'bb');
  step('之後', '');

  // 剛好在「數還沒存的檔」的時候多一個檔,算完之前就刪掉:算之前、算完之後看都是乾淨的
  const flash = join(W('bb'), 'src/flash.js'); let seen = 0;
  S.onAsk = (dir, args) => {
    if (dir !== W('bb')) return;
    if (v2(dir, args)) rmSync(flash, { force: true });
    else if (args.includes('status')) { writeFileSync(flash, 'x\n'); seen++; }
  };
  p.commit(W('bb'), 'src/b4.js', 'x\n'); page(S.keep); S.onAsk = null; rmSync(flash, { force: true });
  check('劇本真的走到了(數檔的那一刻多了一個檔)', seen > 0);
  after('一個檔在刷新途中出現又消失,那次的答案不留', 'bb');

  // 「還沒存的檔」那幾題問不到:不能當成沒有(R1)
  S.onAsk = (dir, args) => { if (dir === W('bb') && !v2(dir, args) && (args.includes('status') || args.includes('--others'))) throw new Error('git 答不出來'); };
  p.commit(W('bb'), 'src/b6.js', 'x\n'); page(S.keep); S.onAsk = null;
  after('沒問到有沒有還沒存的檔,那次的答案不留', 'bb');

  // 數完還沒存的檔之後才改既有的檔,下一次刷新之前還原:「還沒存的檔」那幾題是空的,改動的那幾題卻看到了它。
  // 只有「算完再看一次」發現得到——不看的話,乾淨的樣子配著改過的答案留下來,還原之後一直被當真
  let late = 0;
  S.onAsk = (dir, args) => { if (dir === W('bb') && args.includes('diff')) { writeFileSync(join(W('bb'), 'src/b.js'), '算到一半改的\n'); late++; } };
  p.commit(W('bb'), 'src/b5.js', 'x\n'); const mixed = page(S.keep); S.onAsk = null;
  g(W('bb'), 'checkout', '--', 'src/b.js');
  check('劇本真的走到了(那一次的答案跟還原之後的不一樣)', late > 0 && mixed !== page());
  after('算到一半改了一個檔、還原之後,那次的答案不留', 'bb');

  let threw = false;
  try { collectAll({ monitorDir: ROOT, transcriptsDir, skillHome: tmp, keep: S.keep, appTitles: { get() { throw new Error('算到一半壞掉'); } } }); } catch { threw = true; }
  check('劇本真的走到了(那一次刷新出錯)', threw);
  after('中途出錯的下一次:整頁從頭算', ALL);
  step('再下一次', '');
}

section('AC-4 輪流抽查:每次刷新抽一個從頭算;發現不了的變化靠它自己改對,並留一行');
{
  const lines = []; S.keep = createKeep({ warn: (l) => lines.push(l) });
  const turn = () => { S.asked = []; const got = page(S.keep); return { got, who: fresh() }; };
  // 換一種數行數的方法,同樣的檔改動行數不一樣,「有沒有變」那一題卻看不出來(規格 AC-4 的①):先造一個會不一樣的檔
  p.commit(W('aa'), 'src/lines.txt', 'a\nb\nc\na\nb\nb\na\n'); p.stamp('aa'); p.commit(W('aa'), 'src/lines.txt', 'c\nb\na\nb\na\nc\n');
  page(S.keep);
  const lap = [turn().who, turn().who, turn().who];
  eq('一圈剛好每個一次', [...lap].sort().join(' '), ALL);
  eq('下一圈照同樣的順序', [turn().who, turn().who, turn().who].join(' '), lap.join(' '));
  while (turn().who !== 'aa');   // 剛抽過 aa:接下來要等另外兩個抽完才又輪到它
  eq('都對得上,一行都不寫', lines.length, 0);
  g(p.root, 'config', 'diff.algorithm', 'histogram');
  const right = page(), after1 = turn(), after2 = turn(), after3 = turn(), after4 = turn();
  check('劇本成立:這種變化真的發現不了,還沒輪到它之前行數是舊的', after1.got !== right && after2.got !== right);
  check('輪到它就改對了,跟從頭算的一字不差', after3.who === 'aa' && after3.got === right);
  check('之後用的是新的答案,不是換回舊的', after4.who !== 'aa' && after4.got === right);
  check('留了一行,講得出是哪個資料夾、哪一題', lines.length === 1 && lines[0].includes(W('aa')) && lines[0].includes('--shortstat'), JSON.stringify(lines));
  g(p.root, 'config', '--unset', 'diff.algorithm');
}

section('別台電腦的樣子:分支叫 main、GitHub 那邊不叫 origin、資料夾沒有移動紀錄', 'P8');
{
  S.when = 600; S.keep = createKeep({ pick: () => undefined });
  const q = world('second', { branch: 'main', remote: 'upstream' });
  const x = q.tree('xx'), logs = join(q.root, '.git/worktrees/xx/logs'), sub = join(x, 'src');
  S.settled = [x, sub];
  S.when = 500; q.say('sx', x); q.say('sx', sub); q.say('sm', q.root); S.when = 400; q.press('session_closed', 'sx', sub); q.press('session_closed', 'sm', q.root);
  rmSync(logs, { recursive: true, force: true }); rmSync(join(q.root, '.git/logs/refs/heads/claude/xx'), { force: true });
  after('第一次(連子資料夾也有自己的一張卡)', 'xx src');
  check('劇本成立:真的沒有移動紀錄檔', !existsSync(join(logs, 'HEAD')));
  step('沒有移動紀錄也留得住', '');
  check('主資料夾的對話就算都結案了,照舊每次從頭算(AC-1)', S.asked.filter((a) => a.dir === q.root).length > 10);
  const other = join(tmp, 'other2');
  after('別台電腦推上 upstream、這裡抓下來', 'xx src', () => { q.g(tmp, 'clone', '-q', q.hub, other); q.commit(other, 'o.txt', 'o\n'); q.g(other, 'push', '-q'); q.g(q.root, 'fetch', '-q', 'upstream'); });
  after('切走又切回來', 'xx src', () => { q.g(x, 'checkout', '-q', '--detach'); q.g(x, 'checkout', '-q', 'claude/xx'); });
  after('子資料夾外面多一個還沒存的檔', 'xx src', () => q.put(x, 'top.txt', 'x\n'));
}

section('git 換一種存法(reftable):移動紀錄不是檔案,要問 git 才看得到', 'P8');
{
  S.when = 600; S.keep = createKeep({ pick: () => undefined });
  let q = null; try { q = world('third', { init: ['--ref-format=reftable'] }); } catch { /* 舊的 git 沒有這種存法 */ }
  if (!q) console.log('  ・這台電腦的 git 還沒有這種存法:這一段沒測到(不是通過)');
  else {
    const y = q.tree('yy'), back = (dir) => { const h = q.g(dir, 'rev-parse', 'HEAD'); q.g(dir, 'reset', '-q', '--hard', 'HEAD~1'); q.g(dir, 'reset', '-q', '--hard', h); };
    S.settled = [y]; S.when = 500; q.say('sy', y); S.when = 400; q.press('session_closed', 'sy', y);
    after('第一次', 'yy');
    step('沒變', '');
    after('退一步又走回來', 'yy', () => back(y));
    after('主線退一步又走回來', 'yy', () => back(q.root));
  }
}

section('AC-6 收工 hook、終端機載入不到這一支;服務的每一處都用同一份');
{
  const reach = (entry) => {
    const seen = new Set(), todo = [join(ROOT, entry)];
    while (todo.length) {
      const f = todo.pop(); if (seen.has(f)) continue; seen.add(f);
      for (const m of readFileSync(f, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+\.mjs)['"]/g)) todo.push(resolve(dirname(f), m[1]));
    }
    return [...seen].map((f) => basename(f));
  };
  check('找得到檔(劇本成立:收工 hook 走得到 collect.mjs、git.mjs)', ['collect.mjs', 'git.mjs'].every((f) => reach('gate.mjs').includes(f)));
  check('收工 hook 走不到 keep.mjs', !reach('gate.mjs').includes('keep.mjs'));
  check('終端機走不到 keep.mjs', !reach('status.mjs').includes('keep.mjs'));
  check('服務走得到', reach('server.mjs').includes('keep.mjs'));
  eq('只有服務載入它', readdirSync(join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs') && /['"]\.\/keep\.mjs['"]/.test(readFileSync(join(ROOT, 'lib', f), 'utf8'))).join(' '), '');
  const server = readFileSync(join(ROOT, 'server.mjs'), 'utf8');
  eq('服務只有一處直接叫 collectAll(其他都從那一處拿,才不會有一處安靜地慢)', server.match(/collectAll\(/g).length, 1);
}

section('服務:第二次刷新真的用到留著的答案(抽查照常開著)');
{
  const { createApp } = await import('../server.mjs');
  const s = createApp({ monitorDir: ROOT, statusShareMs: 0 });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  S.settled = [W('bb'), W('cc')];
  const ask = async () => { S.asked = []; const r = await fetch(`http://127.0.0.1:${s.address().port}/api/status`); return { ok: r.ok, projects: (await r.json()).projects?.length, who: fresh() }; };
  const one = await ask(), two = await ask(), three = await ask();
  check('三次都答得出來,專案一樣多', one.projects >= 2 && [one, two, three].every((x) => x.ok && x.projects === one.projects), JSON.stringify([one, two, three]));
  eq('第一次兩個都從頭算', one.who, 'bb cc');
  check('之後每次最多抽查一個', [two, three].every((x) => x.who.split(' ').filter(Boolean).length <= 1), JSON.stringify([two, three]));
  s.closeAllConnections?.(); await new Promise((r) => s.close(r));
}

cleanup();
process.exit(summary());
