// chat.js —— 聊天路由（自生产 p2p/koa.js 移植并现代化：koa3 + @koa/bodyparser + fs/promises）
// API 与数据落盘格式与生产**完全一致**（data/YYYY/MM/DD/<毫秒时间戳>.json），
// 数据目录可与生产互换，迁移时零数据改造。
const fs = require('fs/promises');
const path = require('path');
const Router = require('@koa/router');
const presence = require('./presence');
const visitorLog = require('./visitor-log');

function createChatRoutes(DATA_DIR) {
  const router = new Router();

  // 与生产一致：毫秒时间戳 → data/年/月/日 目录
  function getDateDir(timestamp) {
    const d = new Date(timestamp);
    const ymd = [
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0'),
    ];
    return path.join(DATA_DIR, ...ymd);
  }

  // POST /submit  { uname, text } → 201 { success, datetime }
  router.post('/submit', async (ctx) => {
    const { uname, text } = ctx.request.body || {};
    if (!uname || !text) {
      ctx.status = 400;
      ctx.body = { error: 'Both "uname" and "text" are required' };
      return;
    }
    const datetime = Date.now();
    const dir = getDateDir(datetime);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, `${datetime}.json`),
      JSON.stringify({ uname, text, datetime }),
      'utf8'
    );
    ctx.status = 201;
    ctx.body = { success: true, datetime };
  });

  // GET /messages?timestamp=... → 该时刻之后的消息（升序）
  // 顺带当在线心跳：请求头 x-viewer-id 记一次活跃，响应头 X-Viewers 回当前在线观众数
  router.get('/messages', async (ctx) => {
    presence.touch(ctx.get('x-viewer-id') || ctx.query.vid);
    ctx.set('X-Viewers', String(presence.count()));
    const ts = Number(ctx.query.timestamp);
    if (!ctx.query.timestamp || isNaN(ts)) {
      ctx.status = 400;
      ctx.body = { error: 'Missing or invalid "timestamp" query parameter' };
      return;
    }
    const dir = getDateDir(ts);
    let files;
    try {
      files = await fs.readdir(dir);
    } catch (e) {
      ctx.body = []; // 目录不存在 = 当天无消息
      return;
    }
    const msgs = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const num = Number(file.replace(/\D/g, ''));
      if (!(num > ts)) continue; // 与生产语义一致：严格大于查询时间戳
      try {
        const m = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
        if (
          typeof m.uname === 'string' &&
          typeof m.text === 'string' &&
          typeof m.datetime === 'number'
        ) {
          msgs.push(m);
        }
      } catch (e) {
        // 忽略损坏或无效文件（与生产行为一致）
      }
    }
    msgs.sort((a, b) => a.datetime - b.datetime);
    ctx.body = msgs;
  });

  // GET /viewers → 在线人数（两种口径一起给，便于对照）
  //   viewers      = per-浏览器会话（lib/presence.js，vid 心跳）——同 NAT 多设备也分得清
  //   visitorsByIp = per-来源 IP（lib/visitor-log.js 的 sessions）——同 NAT 会合成 1 个
  router.get('/viewers', async (ctx) => {
    presence.touch(ctx.get('x-viewer-id') || ctx.query.vid);
    const activeMs = Number(ctx.query.activeMs) || 15000;
    ctx.body = {
      viewers: presence.count(),
      visitorsByIp: visitorLog.snapshot(activeMs).activeCount,
      activeMs,
      ttlMs: presence.TTL_MS,
    };
  });

  return router;
}

module.exports = { createChatRoutes };
