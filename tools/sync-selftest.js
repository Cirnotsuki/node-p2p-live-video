// sync-selftest.js —— v2 阶段1 验证脚本（2026-12-05，新服务工作区运行版）
// 用法：node tools/sync-selftest.js    （默认打 http://127.0.0.1:<config.server.port>；可用 SYNC_BASE 覆盖）
// 凭据：读仓库根 config.js（dev 值，.gitignore 内，不入库不打印）
// 覆盖：health(0) → 聊天 submit/messages(1,2) → 合法上传 200(3) → 镜像落盘(4)
//       → 缺签名 401(5) → 错签名 401(6) → manifest(7) → DELETE 联动(8) → 清理测试目录(9)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CFG = require(path.join(ROOT, 'config.js'));
const BASE = (process.env.SYNC_BASE || `http://127.0.0.1:${CFG.server.port}`).replace(/\/$/, '');
const MIRROR_DIR = path.resolve(ROOT, 'server', CFG.sync.mirrorDir);
const STREAM = 'test-key';
const NAME = 'curltest.ts';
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

(async () => {
  let failed = 0;
  const body = Buffer.from('0123456789ABCDEF'); // 16 字节假分片

  // 0) 探活
  const r0 = await fetch(`${BASE}/health`);
  const b0 = await r0.json().catch(() => ({}));
  const ok0 = r0.status === 200 && b0.ok === true;
  console.log('[0] GET /health ->', r0.status, ok0 ? 'OK' : 'FAIL ' + JSON.stringify(b0));
  if (!ok0) failed = 1;

  // 1,2) 聊天语义（与生产 API 一致：201 {success,datetime}；/messages 严格大于时间戳）
  const r1 = await fetch(`${BASE}/submit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uname: 'selftest', text: 'v2 阶段1 自验' }),
  });
  const b1 = await r1.json().catch(() => ({}));
  const ok1 = r1.status === 201 && b1.success === true && typeof b1.datetime === 'number';
  console.log('[1] POST /submit ->', r1.status, ok1 ? 'OK(201,success)' : 'FAIL ' + JSON.stringify(b1));
  if (!ok1) failed = 1;

  const r2 = await fetch(`${BASE}/messages?timestamp=${(b1.datetime || Date.now()) - 1}`);
  const list2 = await r2.json().catch(() => null);
  const ok2 = r2.status === 200 && Array.isArray(list2) && list2.some((m) => m.datetime === b1.datetime);
  console.log('[2] GET /messages ->', r2.status, ok2 ? `OK(array 含自验消息)` : 'FAIL ' + JSON.stringify(list2));
  if (!ok2) failed = 1;

  // 3) 合法签名上传 → 200
  const r3 = await fetch(`${BASE}/sync/upload?name=${NAME}&stream=${STREAM}`, {
    method: 'POST', headers: authHeaders(STREAM), body,
  });
  console.log('[3] POST /sync/upload 合法签名 ->', r3.status, '(期望 200)', await r3.text());
  if (r3.status !== 200) failed = 1;

  // 4) 镜像落盘且字节一致（工作区 server/mirror/hls/test-key/）
  const mirrorFile = path.join(MIRROR_STREAM_DIR, NAME);
  const ok4 = fs.existsSync(mirrorFile) && fs.readFileSync(mirrorFile).equals(body);
  console.log('[4] 镜像落盘 ->', ok4 ? 'OK' : 'FAIL', mirrorFile);
  if (!ok4) failed = 1;

  // 5) 缺签名 → 401
  const ts5 = Date.now().toString();
  const r5 = await fetch(`${BASE}/sync/upload?name=${NAME}&stream=${STREAM}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Sync-Token': CFG.sync.token, 'X-Sync-Timestamp': ts5 },
    body,
  });
  console.log('[5] 缺 X-Sign ->', r5.status, '(期望 401)');
  if (r5.status !== 401) failed = 1;

  // 6) 错流名签名 → 401
  const ts6 = Date.now().toString();
  const badSign = crypto.createHmac('sha256', CFG.sync.hmacSecret).update(ts6 + ':other-stream').digest('hex');
  const r6 = await fetch(`${BASE}/sync/upload?name=${NAME}&stream=${STREAM}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Sync-Token': CFG.sync.token,
      'X-Sync-Timestamp': ts6,
      'X-Sign': badSign,
    },
    body,
  });
  console.log('[6] 错误签名 ->', r6.status, '(期望 401)');
  if (r6.status !== 401) failed = 1;

  // 7) manifest 对账 → 200 且含 curltest.ts
  const r7 = await fetch(`${BASE}/sync/manifest?stream=${STREAM}`, { headers: authHeaders(STREAM) });
  const b7 = await r7.json().catch(() => ({}));
  const ok7 = r7.status === 200 && Array.isArray(b7.names) && b7.names.includes(NAME);
  console.log('[7] GET /sync/manifest ->', r7.status, ok7 ? 'OK ' + JSON.stringify(b7) : 'FAIL ' + JSON.stringify(b7));
  if (!ok7) failed = 1;

  // 8) DELETE 联动（附加项，参照实现自带）
  const r8 = await fetch(`${BASE}/sync/upload?name=${NAME}&stream=${STREAM}`, {
    method: 'DELETE', headers: authHeaders(STREAM),
  });
  const b8 = await r8.json().catch(() => ({}));
  const goneAfterDelete = !fs.existsSync(mirrorFile);
  const ok8 = r8.status === 200 && b8.ok === true && goneAfterDelete;
  console.log('[8] DELETE /sync/upload ->', r8.status, goneAfterDelete ? 'OK(镜像文件已删)' : 'FAIL');
  if (!ok8) failed = 1;

  // 9) 清理测试目录
  fs.rmSync(MIRROR_STREAM_DIR, { recursive: true, force: true });
  const cleaned = !fs.existsSync(MIRROR_STREAM_DIR);
  console.log('[9] 清理 test-key 测试目录 ->', cleaned ? 'done' : 'FAIL');
  if (!cleaned) failed = 1;

  console.log(failed ? 'RESULT: FAIL（存在未通过项）' : 'RESULT: ALL PASS');
  process.exit(failed);
})().catch((e) => {
  console.error('SELFTEST ERROR:', e.message);
  process.exit(2);
});
