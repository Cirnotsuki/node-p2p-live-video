// tools/cloud-selftest.mjs —— 云端新服务自检工具（在云端 clone 目录内运行）
// 目标：http://127.0.0.1:3000（本机新服务）；凭据自动读取 ../config.js，密钥不出服务器。
// 验证项：健康 / 上传(HMAC) / 对账清单 / 镜像静态(MIME+ACAO) / 负向 401 / 清理
// 用法: node tools/cloud-selftest.mjs [--base=http://127.0.0.1:3000] [--stream=selftest]
// 退出码：0=全部通过，1=存在失败项
import crypto from 'node:crypto';
import CFG from '../config.js';

const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => {
    const [k, v = ''] = a.slice(2).split('=');
    return [k, v];
  })
);
const base = args.base || 'http://127.0.0.1:3000';
const stream = args.stream || 'selftest';
const s = CFG.sync;
const sign = (ts) => crypto.createHmac('sha256', s.hmacSecret).update(ts + ':' + stream).digest('hex');
const authHeaders = (ts) => ({
  'Content-Type': 'application/octet-stream',
  'X-Sync-Token': s.token,
  'X-Sync-Timestamp': ts,
  'X-Sign': sign(ts),
});

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  ' + detail : ''));
}

const out = [];

async function main() {
  // 1) 健康
  try {
    const r = await fetch(base + '/health');
    record('健康检查 /health', r.status === 200, 'HTTP ' + r.status);
  } catch (e) {
    record('健康检查 /health', false, e.message);
    return finish();
  }

  // 2) 上传 ts（HMAC 鉴权）
  let ts = Date.now().toString();
  try {
    const r = await fetch(`${base}/sync/upload?name=selftest.ts&stream=${stream}`, {
      method: 'POST', headers: authHeaders(ts), body: Buffer.from('SELFTEST0123'),
    });
    record('上传 selftest.ts（HMAC）', r.status === 200, 'HTTP ' + r.status + ' ' + (await r.text()));
  } catch (e) { record('上传 selftest.ts（HMAC）', false, e.message); }

  // 3) 上传 m3u8
  ts = Date.now().toString();
  try {
    const r = await fetch(`${base}/sync/upload?name=selftest.m3u8&stream=${stream}`, {
      method: 'POST', headers: authHeaders(ts), body: Buffer.from('#EXTM3U\n#EXT-X-ENDLIST'),
    });
    record('上传 selftest.m3u8（HMAC）', r.status === 200, 'HTTP ' + r.status);
  } catch (e) { record('上传 selftest.m3u8（HMAC）', false, e.message); }

  // 4) 对账清单
  ts = Date.now().toString();
  try {
    const r = await fetch(`${base}/sync/manifest?stream=${stream}`, { headers: authHeaders(ts) });
    const j = await r.json();
    const has = (j.names || []).includes('selftest.ts') && (j.names || []).includes('selftest.m3u8');
    record('对账清单 /sync/manifest', r.status === 200 && has, 'HTTP ' + r.status + ' names=' + JSON.stringify(j.names || []));
  } catch (e) { record('对账清单 /sync/manifest', false, e.message); }

  // 5) 镜像静态拉取（关键：MIME + ACAO）
  try {
    const r = await fetch(`${base}/mirror/hls/${stream}/selftest.ts`);
    const ct = r.headers.get('content-type') || '';
    const acao = r.headers.get('access-control-allow-origin');
    record('镜像静态 ts', r.status === 200 && ct.startsWith('video/mp2t') && acao === '*',
      `HTTP ${r.status} MIME=${ct} ACAO=${acao}`);
  } catch (e) { record('镜像静态 ts', false, e.message); }
  try {
    const r = await fetch(`${base}/mirror/hls/${stream}/selftest.m3u8`);
    const ct = r.headers.get('content-type') || '';
    record('镜像静态 m3u8', r.status === 200 && ct.includes('mpegurl'),
      `HTTP ${r.status} MIME=${ct}`);
  } catch (e) { record('镜像静态 m3u8', false, e.message); }

  // 6) 负向 401（无签名）
  try {
    const r = await fetch(`${base}/sync/upload?name=neg.ts&stream=${stream}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'x',
    });
    record('负向：无签名上传被拒', r.status === 401, 'HTTP ' + r.status + '（期望 401）');
  } catch (e) { record('负向：无签名上传被拒', false, e.message); }

  // 7) 清理测试文件
  ts = Date.now().toString();
  try {
    for (const n of ['selftest.ts', 'selftest.m3u8']) {
      await fetch(`${base}/sync/upload?name=${n}&stream=${stream}`, {
        method: 'DELETE', headers: authHeaders(ts),
      });
    }
    record('清理测试文件', true);
  } catch (e) { record('清理测试文件', false, e.message); }

  finish();
}

function finish() {
  const fails = results.filter((r) => !r.ok).length;
  console.log(`\n== 自检结果：${results.length - fails}/${results.length} 通过${fails ? '，' + fails + ' 项失败' : '，全部通过'} ==`);
  process.exit(fails ? 1 : 0);
}

main();
