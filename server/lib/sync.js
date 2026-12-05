// sync.js —— 云端同步接收路由（M1-A）：接收 home-origin 推来的切片镜像
// 安全策略（M0-解答2 §7.3）：
//   独立 Token + HMAC-SHA256(时间戳:流名) 双重校验（正式 HTTPS 前的过渡保护）
//   仅白名单后缀 .ts/.m3u8；文件名白名单正则；单文件大小上限
//   临时文件写入 + 原子替换；日志不输出 Token
// 语义（红线）：TS 先于其 m3u8 由客户端保证顺序；本端按名覆盖写（幂等）
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const Router = require('@koa/router');

function createSyncRoutes({ mirrorDir, token, hmacSecret, maxFileMB = 16, streamKey = 'jakEa6sUOi' }) {
  const router = new Router({ prefix: '/sync' });
  const MAX = maxFileMB * 1024 * 1024;

  function safeName(ctx) {
    const raw = ctx.query.name || '';
    // 仅允许 字母/数字/下划线/连字符 + .ts 或 .m3u8（seg_1796450121.ts / index.m3u8）
    return /^[A-Za-z0-9_-]+\.(ts|m3u8)$/i.test(raw) ? raw : null;
  }

  function authFail(ctx) {
    const ts = Number(ctx.get('X-Sync-Timestamp'));
    if (ctx.get('X-Sync-Token') !== token) return 'token';
    if (!ts || Math.abs(Date.now() - ts) > 5 * 60000) return 'timestamp';
    const expect = crypto
      .createHmac('sha256', hmacSecret)
      .update(String(ts) + ':' + (ctx.query.stream || streamKey))
      .digest('hex');
    if (ctx.get('X-Sign') !== expect) return 'sign';
    return null;
  }

  function targetDir(ctx) {
    const sk = /^[A-Za-z0-9_-]+$/.test(ctx.query.stream || '') ? ctx.query.stream : streamKey;
    return path.join(mirrorDir, sk);
  }

  // POST /sync/upload?name=seg_x.ts&stream=xxx  （body = 文件原始字节）
  router.post('/upload', async (ctx) => {
    const name = safeName(ctx);
    if (!name) {
      ctx.status = 400;
      ctx.body = { error: 'bad name' };
      return;
    }
    const fail = authFail(ctx);
    if (fail) {
      ctx.status = 401;
      ctx.body = { error: 'auth failed: ' + fail };
      return;
    }
    const len = Number(ctx.headers['content-length'] || 0);
    if (!len || len > MAX) {
      ctx.status = 413;
      ctx.body = { error: 'invalid size' };
      return;
    }
    const dir = targetDir(ctx);
    await fs.mkdir(dir, { recursive: true });
    const chunks = [];
    let size = 0;
    await new Promise((resolve, reject) => {
      ctx.req.on('data', (c) => {
        size += c.length;
        if (size > MAX) {
          reject(new Error('payload too large'));
          ctx.req.destroy();
          return;
        }
        chunks.push(c);
      });
      ctx.req.on('end', resolve);
      ctx.req.on('error', reject);
    });
    const tmp = path.join(dir, '.' + name + '.tmp'); // 临时文件 → 原子替换（防半截文件）
    await fs.writeFile(tmp, Buffer.concat(chunks));
    await fs.rename(tmp, path.join(dir, name));
    ctx.body = { ok: true, name };
  });

  // DELETE /sync/upload?name=...&stream=...  （删除跟随源站清理）
  router.delete('/upload', async (ctx) => {
    const name = safeName(ctx);
    if (!name) {
      ctx.status = 400;
      ctx.body = { error: 'bad name' };
      return;
    }
    const fail = authFail(ctx);
    if (fail) {
      ctx.status = 401;
      ctx.body = { error: 'auth failed: ' + fail };
      return;
    }
    await fs.unlink(path.join(targetDir(ctx), name)).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    ctx.body = { ok: true, name };
  });

  // GET /sync/manifest?stream=...  → { names: [...] }（客户端对账/断线补传）
  router.get('/manifest', async (ctx) => {
    const fail = authFail(ctx);
    if (fail) {
      ctx.status = 401;
      ctx.body = { error: 'auth failed: ' + fail };
      return;
    }
    let names = [];
    try {
      names = await fs.readdir(targetDir(ctx));
    } catch (e) {
      ctx.body = { stream: ctx.query.stream || streamKey, names: [] };
      return;
    }
    ctx.body = {
      stream: ctx.query.stream || streamKey,
      names: names.filter((n) => /\.(ts|m3u8)$/i.test(n)),
    };
  });

  return router;
}

module.exports = { createSyncRoutes };
