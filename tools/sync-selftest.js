// sync-selftest.js —— v2 阶段验证脚本（2026-12-05；含镜像静态路由检查）
// 用法：node tools/sync-selftest.js    （默认打 http://127.0.0.1:<config.server.port>；可用 SYNC_BASE 覆盖）
// 凭据：读仓库根 config.js（真实值，.gitignore 内，不入库不打印）
// 覆盖：health(0) → 聊天(1,2) → 合法上传 200(3) → 镜像落盘(4) → 静态 ts MIME/ACAO(5)
//       → 缺签名 401(6) → 错签名 401(7) → m3u8 上传+静态 MIME/no-cache(8) → 防穿越 400/404(9)
//       → manifest(10) → DELETE 联动(11) → 清理(12)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CFG = require(path.join(ROOT, 'config.js'));
const BASE = (process.env.SYNC_BASE || `http://127.0.0.1:${CFG.server.port}`).replace(/\/$/, '');
const MIRROR_DIR = path.resolve(ROOT, 'server', CFG.sync.mirrorDir);
const STREAM = 'test-key';
const NAME_TS = 'curltest.ts';
const NAME_M3U8 = 'index.m3u8';
const MIRROR_STREAM_DIR = path.join(MIRROR_DIR, STREAM);

function authHeaders(streamKey) {
  const ts = Date.now().toString();
  return {
    'Content-Type': 'application/octet-stream',
    'X-Sync-Token': CFG.sync.token,
    'X-Sync-Timestamp': ts,
    'X-Sign': crypto.createHmac('sha256', CFG.sync.hmacSecret).update(ts + ':' + streamKey).digest('hex'),
  };
}

function signedUpload(name, body) {
  return fetch(`${BASE}/sync/upload?name=${name}&stream=${STREAM}`, {
    method: 'POST', headers: authHeaders(STREAM), body,
  });
}

(async () => {
  let failed = 0;
  const tsBody = Buffer.from('0123456789ABCDEF'); // 16 字节假分片
  const m3u8Body = Buffer.from(
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\n' + NAME_TS + '\n#EXT-X-ENDLIST\n',
    'utf8'
  );

  // 0) 探活
  const r0 = await fetch(`${BASE}/health`);
  const b0 = await r0.json().catch(() => ({}));
  const ok0 = r0.status === 200 && b0.ok === true;
  console.log('[0] GET /health ->', r0.status, ok0 ? 'OK' : 'FAIL ' + JSON.stringify(b0));
  if (!ok0) failed = 1;

  // 1,2) 聊天语义（与生产 API 一致）
  const r1 = await fetch(`${BASE}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uname: 'selftest', text: 'v2 自验（含静态路由）' }),
  });
  const b1 = await r1.json().catch(() => ({}));
  const ok1 = r1.status === 201 && b1.success === true && typeof b1.datetime === 'number';
  console.log('[1] POST /submit ->', r1.status, ok1 ? 'OK(201,success)' : 'FAIL ' + JSON.stringify(b1));
  if (!ok1) failed = 1;

  const r2 = await fetch(`${BASE}/messages?timestamp=${(b1.datetime || Date.now()) - 1}`);
  const list2 = await r2.json().catch(() => null);
  const ok2 = r2.status === 200 && Array.isArray(list2) && list2.some((m) => m.datetime === b1.datetime);
  console.log('[2] GET /messages ->', r2.status, ok2 ? 'OK(含自验消息)' : 'FAIL');
  if (!ok2) failed = 1;

  // 3) 合法签名上传 ts → 200
  const r3 = await signedUpload(NAME_TS, tsBody);
  console.log('[3] POST /sync/upload ts 合法签名 ->', r3.status, '(期望 200)');
  if (r3.status !== 200) failed = 1;

  // 4) 镜像落盘且字节一致
  const mirrorTs = path.join(MIRROR_STREAM_DIR, NAME_TS);
  const ok4 = fs.existsSync(mirrorTs) && fs.readFileSync(mirrorTs).equals(tsBody);
  console.log('[4] 镜像落盘 ts ->', ok4 ? 'OK' : 'FAIL', mirrorTs);
  if (!ok4) failed = 1;

  // 5) 静态服务 ts：200 + video/mp2t + ACAO=* + 字节一致
  const r5 = await fetch(`${BASE}/mirror/hls/${STREAM}/${NAME_TS}`);
  const ok5 =
    r5.status === 200 &&
    /video\/mp2t/i.test(r5.headers.get('content-type') || '') &&
    r5.headers.get('access-control-allow-origin') === '*' &&
    Buffer.from(await r5.arrayBuffer()).equals(tsBody);
  console.log('[5] GET 静态 ts ->', r5.status, (r5.headers.get('content-type') || ''), ok5 ? 'OK(含 ACAO)' : 'FAIL');
  if (!ok5) failed = 1;

  // 6) 缺签名 → 401
  const ts6 = Date.now().toString();
  const r6 = await fetch(`${BASE}/sync/upload?name=${NAME_TS}&stream=${STREAM}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Sync-Token': CFG.sync.token, 'X-Sync-Timestamp': ts6 },
    body: tsBody,
  });
  console.log('[6] 缺 X-Sign ->', r6.status, '(期望 401)');
  if (r6.status !== 401) failed = 1;

  // 7) 错流名签名 → 401
  const ts7 = Date.now().toString();
  const badSign = crypto.createHmac('sha256', CFG.sync.hmacSecret).update(ts7 + ':other-stream').digest('hex');
  const r7 = await fetch(`${BASE}/sync/upload?name=${NAME_TS}&stream=${STREAM}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Sync-Token': CFG.sync.token,
      'X-Sync-Timestamp': ts7,
      'X-Sign': badSign,
    },
    body: tsBody,
  });
  console.log('[7] 错误签名 ->', r7.status, '(期望 401)');
  if (r7.status !== 401) failed = 1;

  // 8) m3u8 上传 + 静态：200 + vnd.apple.mpegurl + no-cache + ACAO=*
  const r8a = await signedUpload(NAME_M3U8, m3u8Body);
  if (r8a.status !== 200) failed = 1;
  const r8 = await fetch(`${BASE}/mirror/hls/${STREAM}/${NAME_M3U8}`);
  const ok8 =
    r8a.status === 200 &&
    r8.status === 200 &&
    /application\/vnd\.apple\.mpegurl/i.test(r8.headers.get('content-type') || '') &&
    /no-cache/i.test(r8.headers.get('cache-control') || '') &&
    r8.headers.get('access-control-allow-origin') === '*';
  console.log('[8] 上传+GET 静态 m3u8 ->', r8a.status, '/', r8.status, (r8.headers.get('content-type') || ''), ok8 ? 'OK(no-cache, ACAO)' : 'FAIL');
  if (!ok8) failed = 1;

  // 9) 防穿越与 404：路径穿越 → 400；不存在文件 → 404
  const r9a = await fetch(`${BASE}/mirror/hls/${STREAM}/..%2F..%2F..%2Fconfig.js`);
  const r9b = await fetch(`${BASE}/mirror/hls/${STREAM}/nope.ts`);
  const ok9 = r9a.status === 400 && r9b.status === 404;
  console.log('[9] 防穿越 ->', r9a.status, '(期望 400)；不存在 ->', r9b.status, '(期望 404)', ok9 ? 'OK' : 'FAIL');
  if (!ok9) failed = 1;

  // 10) manifest 对账 → 200 且含两份测试文件
  const r10 = await fetch(`${BASE}/sync/manifest?stream=${STREAM}`, { headers: authHeaders(STREAM) });
  const b10 = await r10.json().catch(() => ({}));
  const ok10 =
    r10.status === 200 &&
    Array.isArray(b10.names) &&
    b10.names.includes(NAME_TS) &&
    b10.names.includes(NAME_M3U8);
  console.log('[10] GET /sync/manifest ->', r10.status, ok10 ? 'OK ' + JSON.stringify(b10) : 'FAIL ' + JSON.stringify(b10));
  if (!ok10) failed = 1;

  // 11) DELETE 联动：两份都删，静态随之 404
  const rd1 = await fetch(`${BASE}/sync/upload?name=${NAME_TS}&stream=${STREAM}`, { method: 'DELETE', headers: authHeaders(STREAM) });
  const rd2 = await fetch(`${BASE}/sync/upload?name=${NAME_M3U8}&stream=${STREAM}`, { method: 'DELETE', headers: authHeaders(STREAM) });
  const rs1 = await fetch(`${BASE}/mirror/hls/${STREAM}/${NAME_TS}`);
  const ok11 = rd1.status === 200 && rd2.status === 200 && rs1.status === 404;
  console.log('[11] DELETE x2 ->', rd1.status, '/', rd2.status, '；删后静态 ->', rs1.status, '(期望 404)', ok11 ? 'OK' : 'FAIL');
  if (!ok11) failed = 1;

  // 12) 清理测试目录
  fs.rmSync(MIRROR_STREAM_DIR, { recursive: true, force: true });
  const cleaned = !fs.existsSync(MIRROR_STREAM_DIR);
  console.log('[12] 清理 test-key 测试目录 ->', cleaned ? 'done' : 'FAIL');
  if (!cleaned) failed = 1;

  console.log(failed ? 'RESULT: FAIL（存在未通过项）' : 'RESULT: ALL PASS');
  process.exit(failed);
})().catch((e) => {
  console.error('SELFTEST ERROR:', e.message);
  process.exit(2);
});
