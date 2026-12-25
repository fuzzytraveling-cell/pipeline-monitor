/**
 * keep.mjs —— 儀表板兩次刷新之間,留著「對話都結案了」的資料夾問過的 git 答案(規格:儀表板變快)
 *
 * ⚠️ 上一次優化刻意不做這件事:「要講清楚什麼時候過期,講錯一次畫面就說謊」(規格:儀表板刷新少等git)。
 *    所以這裡**不猜什麼時候過期**:每次刷新都先問 git「這個資料夾跟上次一樣嗎」,說一樣才用上次的答案;
 *    有變、問不到、分不出來,一律從頭算。「結案」只決定哪些資料夾可以省(lib/collect.mjs 挑),答案對不對不靠它。
 * ⚠️ 只留 git 的原始答案,不留算好的卡片——卡片裡有「N 分鐘前」、有中英文,留了就會錯。
 *    問失敗的從來不在裡面(lib/git.mjs 的 asked 只記問到的),所以那幾題每次都真的再問。
 * ⚠️ 只有儀表板的服務用。收工 hook、終端機照舊每題現問(AC-6;scripts/keepGuard.test.mjs 釘住它們載入不到這一支)。
 * 只放在記憶體裡:重啟就從頭來,不會有「上一版程式留下的舊答案」。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gitRaw, withGitMemo } from './git.mjs';
import { SPOT_MARK } from './service.mjs';
import { zhEn } from './lang.mjs';

const digest = (parts) => createHash('sha1').update(JSON.stringify(parts)).digest('hex');

/** 這個資料夾的 git 住哪:自己那一份(dot)與整個專案共用的那一份(common)。git 給的有時相對、有時絕對,一律 resolve(老毛病 P13)。
 *  主資料夾兩個是同一個地方 → null:它照舊每次從頭算(AC-1)。不是 git 專案、問不到也是 null。 */
function placeOf(path) {
  const out = gitRaw(['rev-parse', '--git-dir', '--git-common-dir'], path);
  if (out === null) return null;
  const [dot, common] = out.trim().split('\n').map((p) => resolve(path, p));
  return dot === common ? null : { dot, common };
}

/** 一條線的移動紀錄(reflog)。直接讀檔,比問 git 省;沒有檔(app 開的新資料夾,第一次存檔前沒有)就問 git,也問不到回 null。 */
function movesOf(cwd, dir, ref) {
  try { return readFileSync(join(dir, 'logs', ref), 'utf8'); } catch { /* 沒有檔 */ }
  return gitRaw(['reflog', 'show', '--date=unix', '--format=%H %gd %gs', ref], cwd);
}

/** 整個專案共用的那一半:main 在哪、GitHub 那邊的那一條在哪、網址。
 *  資料夾自己沒動,main 一往前走,「併了沒、推了沒」的答案也會變(AC-2)。問不到回 null。 */
function projectMark(common) {
  const refs = (...names) => gitRaw(['for-each-ref', '--format=%(refname) %(objectname) %(upstream)', ...names], common);
  const mains = refs('refs/heads/main', 'refs/heads/master');
  if (mains === null) return null;
  const rows = mains.split('\n').filter(Boolean).map((l) => l.split(' '));
  // main 的上游照它真正的名字問,不假設叫 origin;origin 那兩條另外問——「併進來的算不算這一輪」直接看它(lib/origin.mjs)。
  // 標記(tag)也問:畫面問的是短名字 main,有人把標記取成同一個名字,git 就先認標記(魔鬼教官抓到)
  const far = refs(...rows.map(([, , up]) => up).filter(Boolean), 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/tags/main', 'refs/tags/master');
  const moves = rows.map(([ref]) => movesOf(common, common, ref));
  if (far === null || moves.includes(null)) return null;
  // 網址用畫面問的同一句(改寫網址的設定才發現得到)。沒有 origin 就是 null,照樣算「現在的樣子」:問失敗的答案不留,畫面每次都會再問
  return digest([mains, far, moves, gitRaw(['remote', 'get-url', 'origin'], common)]);
}

/** 這個資料夾現在的樣子,濃縮成一串。比內容,不比時間(老毛病 P9)。
 *  null = 這次不能留:問不到,或有還沒存的檔——新檔、用 Bash 改的都算,看的是檔案本身,不是感測器的紀錄(LESSONS L8)。 */
function markOf(path, place, project) {
  // --no-optional-locks:git status 平常會順手更新索引、搶一下鎖。別的對話可能正在存檔,不跟它搶
  const out = gitRaw(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-uall', '-z'], path);
  if (out === null || project === null) return null;
  const lines = out.split('\0').filter(Boolean);
  if (lines.some((l) => !l.startsWith('# '))) return null;
  const branch = lines.find((l) => l.startsWith('# branch.head '))?.slice('# branch.head '.length);
  // 切走又切回來、存了又退回去:版本、分支都跟原本一樣,只有移動紀錄多了幾行
  const moves = [movesOf(path, place.dot, 'HEAD'), branch === '(detached)' ? '' : movesOf(path, place.common, `refs/heads/${branch}`)];
  return moves.includes(null) ? null : digest([lines, moves, project]);
}

/** 看一批資料夾現在的樣子;同一個專案共用的那一半只看一次。
 *  ⚠️ 自己開一份全新的記憶(withGitMemo):吃到這次刷新記著的答案,「算完之後再看一次」就永遠是「沒變」(AC-3)。 */
function looker() {
  const projects = new Map();
  return (path, place) => withGitMemo(() => {
    if (!projects.has(place.common)) projects.set(place.common, projectMark(place.common));
    return markOf(path, place, projects.get(place.common));
  });
}

/** 這次刷新問過的答案,只挑出這幾個資料夾的。鑰匙的樣子見 lib/git.mjs 的 asked:在哪個資料夾問的 = `-C` 後面那個,沒有就是 cwd。
 *  clean:這次問過「還沒存的檔」、每次都是空的。算之前、算之後都乾淨,中間卻看到過 → 那次的答案不能留(AC-3);沒問到也不算乾淨(R1)。 */
function answersOf(answers, folders) {
  const mine = new Map([...folders].map((p) => [p, new Map()]));
  const clean = new Map();
  for (const [key, value] of answers) {
    const q = JSON.parse(key), args = q.at(-1), at = args.indexOf('-C');
    const folder = at >= 0 ? args[at + 1] : q[1];
    if (!mine.has(folder)) continue;   // 別的資料夾的、在主資料夾問的、分不出是哪裡的:不留
    mine.get(folder).set(key, value);
    if (args.includes('status') || args.includes('--others')) clean.set(folder, value === '' && clean.get(folder) !== false);
  }
  return { mine, clean };
}

/** warn:抽查對不上時寫一行(預設進服務自己的紀錄檔)。
 *  pick:這一趟抽查哪一個,預設留最久的;測試關得掉它,才分得出是「發現有變」還是「剛好抽到」。 */
export function createKeep({ warn = (line) => console.error(line), pick = (folders) => folders.next().value } = {}) {
  let kept = new Map();   // 資料夾 → { place, mark, answers }。照留下來的先後排,第一個就是留最久的

  return {
    /**
     * 一次刷新。用法(lib/collect.mjs 的 collectAll):answers 給 withGitMemo 當這一次的記憶 → 算卡片之前叫 reuse → 記憶丟掉之後叫 finish。
     * ⚠️ 一開始就把留著的整包拿走,finish 才放回去:中途出錯的話什麼都沒留,下一次整頁從頭來(AC-3)。
     */
    round() {
      const before = kept;
      kept = new Map();
      const answers = new Map(), same = new Set(), fresh = new Map(), look = looker();
      // 輪流抽查(AC-4):留最久的那一個,沒變也從頭算,算完跟留著的對一次。
      // 「有沒有變」發現不了的(這台電腦的 git 設定改了、檔案在刷新那幾秒改了又改回去)與沒想到的,靠它自己改對
      const spot = pick(before.keys());
      return {
        answers,
        /** 這幾個資料夾可以省:沒變的,把上次的答案放進這次的記憶;其他的記下現在的樣子,照舊從頭算 */
        reuse(folders) {
          for (const path of folders) {
            if (!existsSync(path)) continue;   // 資料夾不在了,留著的也不放回去
            const old = before.get(path);
            if (old && path !== spot && look(path, old.place) === old.mark) {
              same.add(path);
              for (const [k, v] of old.answers) answers.set(k, v);
              continue;
            }
            // 第一次、有變、輪到抽查:一律當成第一次看到,連它的 git 住哪都重新問。跟留著的一樣才對得了答案(old)
            const place = withGitMemo(() => placeOf(path));
            const mark = place && look(path, place);
            if (mark) fresh.set(path, { place, mark, old: old?.mark === mark ? old.answers : [] });
          }
        },
        /** unsure:章的版本不在這條分支上、或找不到了的資料夾,不留——那個版本哪天被 git 清掉,資料夾一點都沒變,該講的話卻變了(試作時真的發生) */
        finish(unsure = []) {
          const { mine, clean } = answersOf(answers, fresh.keys());
          const lookAgain = looker();
          for (const [path, entry] of before) if (same.has(path)) kept.set(path, entry);   // 原樣放回去;這次才問的新問題(例如新的章)不收進來,下次再當場問
          for (const [path, { place, mark, old }] of fresh) {
            if (unsure.includes(path) || !clean.get(path) || lookAgain(path, place) !== mark) continue;
            const got = mine.get(path);
            const wrong = [...old].filter(([k, v]) => got.has(k) && got.get(k) !== v).map(([k]) => `git ${JSON.parse(k).at(-1).join(' ')}`);
            if (wrong.length) {
              const when = new Date().toISOString(), what = wrong.join(' | ');
              warn(zhEn(`${when} ${SPOT_MARK.zh},已換成剛問到的:${path}:${what}`, `${when} ${SPOT_MARK.en}, switched to the fresh answers: ${path}: ${what}`));
            }
            kept.set(path, { place, mark, answers: got });
          }
        },
      };
    },
  };
}
