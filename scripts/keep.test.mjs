/**
 * keep.test.mjs —— 儀表板兩次刷新之間留著的 git 答案:什麼時候不准用上次的(規格:儀表板變快 AC-1、AC-2、AC-5)
 *
 * ⚠️ 用錯一次,畫面就把舊的答案講成剛查的(R1),而且看不出來。規格那張表的每一列,這裡都真的做一次。
 * 問不到、算到一半有變、抽查、別台電腦的樣子、收工 hook 碰不到它:在 keepGuard.test.mjs(分兩支才同時跑得完)。
 */
import { section, check, eq, summary } from './_harness.mjs';
import { mkdirSync, writeFileSync, readFileSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { S, DAY, iso, tmp, transcriptsDir, page, fresh, step, after, usual, cleanup } from './_keepWorld.mjs';

const p = usual(), { W, g } = p, ALL = 'aa bb cc';

section('AC-1 對話都結案了的資料夾:第一次從頭算,沒變之後就用上次的答案');
{
  after('第一次', ALL);
  after('什麼都沒變', '');
  const n = (f) => S.asked.filter((q) => !q.failed && f(q)).length;
  S.asked = []; page(S.keep);
  eq('每個資料夾只問一題:有沒有變', S.settled.map((d) => n((q) => q.dir === d)).join(' '), '1 1 1');
  eq('main 在哪、GitHub 那一條在哪,整個專案只問一次(兩題)', n((q) => q.args.includes('for-each-ref')), 2);
  const whole = () => { S.asked = []; page(); return S.asked.length; };
  const one = whole();
  check('不給 keep(終端機的 --todo)就整頁從頭問,一題都不省(AC-6)', whole() === one && fresh() === ALL, `${one} 題`);
}

section('AC-2 有還沒存的檔:新檔、用 Bash 改的都算,到存好或還原為止每次都從頭算', 'P1');
{
  after('用 Bash 多一個新檔', 'bb', () => p.put(W('bb'), 'src/new.js', 'x\n'));
  step('那個檔還在', 'bb');
  after('同一個檔再改一次', 'bb', () => p.put(W('bb'), 'src/new.js', 'x\ny\n'));
  after('刪掉、回到乾淨', 'bb', () => rmSync(join(W('bb'), 'src/new.js')));
  step('乾淨之後', '');
  after('用 Bash 改既有的檔', 'bb', () => p.put(W('bb'), 'src/a.js', '改\n'));
  after('刪掉既有的檔', 'bb', () => rmSync(join(W('bb'), 'src/a.js')));
  after('還原', 'bb', () => g(W('bb'), 'checkout', '--', 'src/a.js'));
}

section('AC-2 有新的存檔、改寫上一次存檔、換分支;繞一圈回到原點也發現得到');
{
  after('新的存檔', 'bb', () => p.commit(W('bb'), 'src/b2.js', 'x\n'));
  after('改寫上一次存檔', 'bb', () => g(W('bb'), 'commit', '-q', '--amend', '-m', '改寫'));
  after('換一條新分支', 'cc', () => g(W('cc'), 'checkout', '-qb', 'claude/cc-new'));
  after('切走又切回來(版本、分支都一樣)', 'cc', () => { g(W('cc'), 'checkout', '-q', '--detach'); g(W('cc'), 'checkout', '-q', 'claude/cc-new'); });
  after('存了又退回去', 'bb', () => { p.commit(W('bb'), 'src/b3.js', 'x\n'); g(W('bb'), 'reset', '-q', '--hard', 'HEAD~1'); });
  after('主線退一步又走回來', ALL, () => { const h = g(p.root, 'rev-parse', 'HEAD'); g(p.root, 'reset', '-q', '--hard', 'HEAD~1'); g(p.root, 'reset', '-q', '--hard', h); });
}

section('AC-2 資料夾自己沒動,main 或 GitHub 那邊變了:那個專案結案的資料夾全部從頭算');
{
  after('main 往前走', ALL, () => p.commit(p.root, 'src/m.js', 'm\n'));
  after('結案的分支併進去', ALL, () => g(p.root, 'merge', '-q', '--no-edit', 'claude/bb'));
  after('推上 GitHub', ALL, () => g(p.root, 'push', '-q'));
  const other = join(tmp, 'other');
  after('別台電腦推了、這裡抓下來', ALL, () => { g(tmp, 'clone', '-q', p.hub, other); p.commit(other, 'o.txt', 'o\n'); g(other, 'push', '-q'); g(p.root, 'fetch', '-q'); });
  after('換了 GitHub 的網址', ALL, () => g(p.root, 'remote', 'set-url', 'origin', 'https://example.com/x.git'));
  after('改寫網址的設定', ALL, () => g(p.root, 'config', 'url.ssh://y/.insteadOf', 'https://example.com/'));
  after('main 不再連到 GitHub', ALL, () => g(p.root, 'branch', '--unset-upstream'));
  // 畫面問的是短名字,同名的標記會搶走它(魔鬼教官 2026-12-24 亂數試出來的)
  after('有人把標記取名叫 master', ALL, () => g(p.root, 'tag', 'master', 'HEAD~2'));
  after('那個標記刪掉', ALL, () => g(p.root, 'tag', '-d', 'master'));
}

section('AC-2 分支改名、被刪;章、資料夾照舊每次重讀;章的版本不在這條分支上就不留');
{
  after('分支改名', 'cc', () => g(W('cc'), 'branch', '-m', 'claude/cc-new', 'claude/cc2'));
  const tip = g(W('cc'), 'rev-parse', 'HEAD');
  after('還在用的分支被刪', 'cc', () => g(p.root, 'update-ref', '-d', 'refs/heads/claude/cc2'));
  after('接回來', 'cc', () => g(p.root, 'update-ref', 'refs/heads/claude/cc2', tip));
  after('蓋了新的章:要問的是新問題,當場問', '', () => p.stamp('bb'));
  after('章被刪', '', () => rmSync(p.stampFile('bb')));
  after('資料夾被刪', '', () => renameSync(W('cc'), join(tmp, 'cc-away')));
  after('資料夾又回來', 'cc', () => renameSync(join(tmp, 'cc-away'), W('cc')));
  after('章的版本不在這條分支上(歷史被改寫)', 'bb', () => { p.stamp('bb'); g(W('bb'), 'commit', '-q', '--amend', '-m', '又改寫'); });
  step('那個資料夾沒再動,照樣不留', 'bb');
  g(p.root, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all'); page(S.keep);
  after('那個版本被 git 清掉(資料夾一點都沒變)', 'bb', () => g(p.root, 'prune', '--expire=now'));
  after('章收掉', 'bb', () => rmSync(p.stampFile('bb')));
}

section('AC-1、AC-2 對話又有動靜、開了新對話、取消結案、在 app 裡刪掉:紀錄每次重讀,照現在的樣子分', 'P2');
{
  after('結案的對話又有動靜', 'aa', () => p.say('sa', W('aa')));
  step('還沒再結案', 'aa');
  after('再按結案', 'aa', () => p.press('session_closed', 'sa', W('aa')));
  step('結案之後', '');
  after('同一個資料夾開了新對話', 'aa', () => p.say('sz', W('aa')));
  // app 刪掉對話時會留一個記號檔(lib/appSessions.mjs 的 deletedAt)
  const dir = join(transcriptsDir, W('aa').replace(/[^A-Za-z0-9]/g, '-'));
  after('新對話在 app 裡被刪掉(算結案)', 'aa', () => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'sz.desktop-released.json'), JSON.stringify({ reason: 'delete', releasedAt: iso(S.when) })); });
  step('刪掉之後', '');
  after('取消結案', 'bb', () => p.press('session_reopened', 'sb', W('bb')));
  after('又按結案', 'bb', () => p.press('session_closed', 'sb', W('bb')));
}

section('AC-2、AC-5 分級設定、中英、90 天清理不是 git 的答案:照舊每次重算,留著的答案照樣能用');
{
  after('主資料夾的分級設定改了', '', () => p.put(p.root, '.claude/pipeline-stages.json', '{"tiers":{"code":["src/","lib/"],"danger":["src/b.js"]}}\n'));
  after('切成英文', '', () => { S.lang = 'en'; });
  after('切回中文', '', () => { S.lang = 'zh'; });
  // 過期的紀錄讀到就當場從檔案裡清掉(lib/events.mjs):先讀一次讓它清完,兩頁才是同一份;比完把檔案放回去
  const saved = readFileSync(p.log, 'utf8');
  S.T += 91 * DAY; page();
  after('紀錄滿 90 天清掉、只剩還原點的(aa)', '');
  check('劇本成立:紀錄真的清掉了', readFileSync(p.log, 'utf8').trim() === '');
  S.T -= 91 * DAY; writeFileSync(p.log, saved);
}

cleanup();
process.exit(summary());
