// mirror-static.js —— 镜像静态服务（M1-C 切换前提）
// 职责：把 server/mirror/hls/<流名>/ 以 HTTP 暴露，作为观众端的 HTTP 兜底源。
// 要点：
//   1. 自带 MIME 表（.m3u8/.ts），不依赖 IIS/nms 的映射配置；
//   2. ACAO=*（观众页跨域拉切片必需，nms CORS 补丁的同类问题在这里从源头规避）；
//   3. m3u8 no-cache（播放列表必须每次拉新），ts 允许短缓存；
//   4. 路径白名单正则 + resolve 前缀校验，双重防路径穿越。
const fs = require('fs/promises');
const path = require('path');

const MIME = {
  '.m3u8': 'application/vnd.apple.mpegurl; charset=utf-8',
  '.ts': 'video/mp2t',
};

// <流名>/<文件名>：流名与文件名都不允许 .. 与分隔符，防穿越
const PATH_RE = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/;

function createMirrorStatic({ mirrorDir }) {
  const root = path.resolve(mirrorDir);

  return async function mirrorStatic(ctx, next) {
    const prefix = '/mirror/hls/';
    const isGet = ctx.method === 'GET' || ctx.method === 'HEAD';
    if (!isGet || !ctx.path.startsWith(prefix)) return next();

    let rel;
    try {
      rel = decodeURIComponent(ctx.path.slice(prefix.length));
    } catch (e) {
      ctx.status = 400;
      ctx.body = 'bad path';
      return;
    }
    if (!PATH_RE.test(rel)) {
      ctx.status = 400;
      ctx.body = 'bad path';
      return;
    }
    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep)) {
      ctx.status = 400;
      ctx.body = 'bad path';
      return;
    }

    let data;
    try {
      data = await fs.readFile(full);
    } catch (e) {
      ctx.status = 404;
      ctx.body = 'not found';
      return;
    }

    const ext = path.extname(full).toLowerCase();
    ctx.set('Access-Control-Allow-Origin', '*');
    ctx.set('Cache-Control', ext === '.m3u8' ? 'no-cache' : 'public, max-age=3600');
    ctx.status = 200;
    ctx.type = MIME[ext] || 'application/octet-stream';
    ctx.body = data; // HEAD 请求由 koa 自动剥离 body
  };
}

module.exports = { createMirrorStatic };
