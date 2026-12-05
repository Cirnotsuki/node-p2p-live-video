// tools/cloud-logs.mjs —— 云端实时日志拉取器
// 原理：生产日志在 C:\www\p2p\logs\，IIS 加 .log MIME 后可经 HTTP 直接读取（无需登录云端）。
// 用法: npm run logs:cloud [-- --date=20261205 --interval=3000 --once]
//   --date      指定日期（默认今天）
//   --interval  轮询间隔毫秒（默认 3000）
//   --once      只拉一次就退出
import CFG from '../config.js';

const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => {
    const [k, v = ''] = a.slice(2).split('=');
    return [k, v];
  })
);

const date = args.date || new Date().toISOString().slice(0, 10).replace(/-/g, '');
const interval = Number(args.interval) || 3000;
const url = `${CFG.server.cloud.baseUrl}/p2p/logs/live-${date}.log`;

let offset = 0;
let first = true;
let missing = false;

console.log(`[cloud-logs] 拉取 ${url}（每 ${interval}ms 增量尾随，Ctrl+C 退出）`);

async function poll() {
  try {
    const headers = first ? { Range: 'bytes=-8192' } : { Range: `bytes=${offset}-` };
    const res = await fetch(url, { headers });
    if (res.status === 404) {
      if (!missing) {
        console.log('[cloud-logs] 日志文件 404（云端今日未运行 / MIME 未加 / 文件不在预期路径）');
        missing = true;
      }
      return;
    }
    missing = false;
    if (res.status === 200 && !first) {
      console.log('[cloud-logs] 文件变小（滚动/重置），下轮从头读');
      offset = 0;
      return;
    }
    const cr = res.headers.get('content-range'); // 形如 bytes 0-123/456
    if (cr) {
      const m = /bytes (\d+)-(\d+)\/(\d+)/.exec(cr);
      if (m) offset = Number(m[3]);
    } else if (res.status === 200) {
      offset = Number(res.headers.get('content-length') || 0);
    }
    const text = (await res.text()).replace(/\r/g, '');
    if (first) {
      const lines = text.split('\n');
      console.log(lines.slice(-40).join('\n'));
      first = false;
    } else if (text.trim()) {
      process.stdout.write(text);
    }
  } catch (e) {
    console.log('[cloud-logs] 拉取失败: ' + e.message);
  }
}

await poll();
if (!('once' in args)) setInterval(poll, interval); // 仅显式传 --once 时单次退出
