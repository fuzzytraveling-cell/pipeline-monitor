/**
 * cliCheckup.mjs —— --checkup:跑一次體檢、存一份報告、印出來(規格:定時體檢,路徑看 CLAUDE.md 的表)。六項怎麼查在 lib/checkup.mjs。
 *
 * 排程的薄殼只看兩樣(AC-1):第一行(原封不動推播出去)、最後一行 `RESULT: notify`。沒有最後那一行 = 這支死在半路,殼推「體檢本身出錯了」——
 * 所以 RESULT 一定是最後一個印的,報告存不成也照印。
 * 唯一寫的東西(AC-4):~/.pipeline-monitor/checkups/ 底下一份新報告,和那裡的「不要記」記號——排程的對話就在這個資料夾裡跑,
 * 感測器看到記號就不記,儀表板才不會每個月多一個「進行中」的對話(AC-3)。
 */
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeHome, dataHome, makeDataDir } from './paths.mjs';
import { OFF_MARKER, optOut } from './mount.mjs';
import { LOG_DIR, sessionFromEnv } from './cliFacts.mjs';
import { reportText, runCheckup } from './checkup.mjs';
import { zhEn } from './lang.mjs';

const pad = (n) => String(n).padStart(2, '0');
/** 報告檔名:本機時間,看檔名就知道是哪一天。不用檔案的修改時間(P9:搬過、碰過就不是那個時間了) */
const nameAt = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; };
const NAME = /^(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?\.md$/;

/** 上一份報告是什麼時候(「上次體檢之後」從這裡算);沒有就是 0 = 從紀錄檔開頭算 */
export function lastReportAt(dir) {
  let names = [];
  try { names = readdirSync(dir); } catch { return 0; }
  const times = names.map((n) => n.match(NAME)).filter(Boolean).map((m) => Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
}

/** 存一份新的,不蓋掉舊的(兩個一起跑就各寫各的)。回檔案路徑,存不成回 null */
function save(dir, text, at) {
  try {
    makeDataDir(dir);
    if (!existsSync(join(dir, OFF_MARKER))) optOut(dir, 'checkup');
  } catch { return null; }
  for (let i = 1; i < 100; i++) {
    const file = join(dir, `${nameAt(at)}${i > 1 ? `-${i}` : ''}.md`);
    try { writeFileSync(file, text, { flag: 'wx' }); return file; } catch (e) { if (e?.code !== 'EEXIST') return null; }
  }
  return null;
}

/** reports:報告放哪(程式在哪是另一件事,那是 codeHome)。測試換得掉它與 runCheckup 的參數;平常照這台電腦的 */
export async function doCheckup({ reports = join(dataHome(), 'checkups'), print = (l) => console.log(l), ...more } = {}) {
  const r = await runCheckup({ dir: codeHome(), logDir: LOG_DIR, since: lastReportAt(reports), self: sessionFromEnv(), ...more });
  const text = reportText(r);
  const file = save(reports, text, r.at);
  print(text.trimEnd());
  print('');
  print(file ? zhEn(`報告：${file}`, `Report: ${file}`) : zhEn(`⚠️ 報告沒存成（${reports}）——上面這一份就是全部，下次會從更早的報告算起。`, `⚠️ The report couldn't be saved (${reports}). What's above is all of it; next time counts from an earlier report.`));
  print('RESULT: notify');
  return 0;
}
