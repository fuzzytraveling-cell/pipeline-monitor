/**
 * service.test.mjs —— 背景服務只釘 plist 的內容與查狀態那一句(問的東西換成假的)。launchctl 不在測試裡跑:它會動真的系統。
 */
import process from 'node:process';
import { plistXml, describeService, LABEL } from '../lib/service.mjs';
import { section, check, eq, summary } from './_harness.mjs';

section('launchd 的 plist:路徑要進去、KeepAlive 要開、特殊字元要跳脫');
{
  const xml = plistXml({ node: '/usr/local/bin/node', script: '/Users/o/Desktop/pipeline-monitor/server.mjs',
    cwd: '/Users/o/Desktop/pipeline-monitor', log: '/Users/o/Library/Logs/pm/dashboard.log', path: '/usr/local/bin:/usr/bin', port: 4319 });
  check('有 Label', xml.includes(`<string>${LABEL}</string>`));
  check('node 與 server.mjs 都在 ProgramArguments', xml.includes('<string>/usr/local/bin/node</string>') && xml.includes('server.mjs</string>'));
  check('KeepAlive 與 RunAtLoad 都開', xml.includes('<key>KeepAlive</key><true/>') && xml.includes('<key>RunAtLoad</key><true/>'));
  check('PATH 有寫進去(launchd 的 PATH 很短,不寫 node/git 會找不到)', xml.includes('<key>PATH</key><string>/usr/local/bin:/usr/bin</string>'));
  eq('埠寫進環境變數', xml.includes('<key>PIPELINE_MONITOR_PORT</key><string>4319</string>'), true);
  const weird = plistXml({ node: '/n', script: '/a & b/<x>.mjs', cwd: '/a & b', log: '/l', path: '/p', port: 1 });
  check('& 與 < > 有跳脫(不然 plist 讀不懂,服務安靜地起不來)', weird.includes('/a &amp; b/&lt;x&gt;.mjs') && !weird.includes('& b/<x>'));
}

section('查服務狀態:問不到 macOS 的時候照講問不到,不講成沒載入、不叫人重裝', 'P5');
{
  const say = async (loaded, alive) => (await describeService({ facts: () => ({ installed: true, loaded }), ask: async () => alive })).out.join('\n');
  const q = await say(null, true);
  check('必抓:問不到 → 不講沒載入、不叫重裝', q.includes('問不到') && !q.includes('沒載入') && !q.includes('重裝'), q);
  check('……網址有沒有在回應照講', q.includes('有在回應') && (await say(null, false)).includes('沒回應'), q);
  check('必放:真的沒載入 → 照舊叫你重裝;活著的照舊講活著', (await say(false, false)).includes('重裝') && (await say(true, true)).includes('活著'));
}

process.exit(summary());
