// mirror-static.js —— 镜像静态服务（M1-B/C：观众端 HTTP 兜底源）
// 职责：
//   1. GET /mirror/hls/<流名>/index.m3u8 → **动态生成播放列表**（扫描镜像目录现有分片实时拼装，
//      不依赖 home 上传的 m3u8 文件——镜像播放列表是派生态，永不冻结/过期）；
//   2. GET /mirror/hls/<流名>/seg_*.ts → 直接供片（自带 .ts MIME）。
// 要点：
//   - 自带 MIME 表 + ACAO=*（观众页跨域必需），m3u8 no-cache / ts 短缓存；
//   - 路径白名单正则 + resolve 前缀校验，双重防路径穿越；
//   - MEDIA-SEQUENCE = 窗口最老分片的纪元秒（随窗口滑动自动前移，hls.js 语义正确）；
//   - PDT 行 = 分片纪元的墙钟时间（hls.js latency 计算可用且跨重启连续——纪元即墙钟）。
const fs = require('fs/promises');
const path = require('path');

const MIME = {
  '.m3u8': 'application/vnd.apple.mpegurl; charset=utf-8',
  '.ts': 'video/mp2t',
};

// <流名>/<文件名>：流名与文件名都不允许 .. 与分隔符，防穿越
const SEG_PATH_RE = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/;
const SEG_FILE_RE = /^seg_\d+\.ts$/i;

function createMirrorStatic({ mirrorDir }) {
  const root = path.resolve(mirrorDir);

  // 动态生成播放列表：扫描流目录现有 seg_*.ts，按纪元排序拼装
  async function generatePlaylist(streamName) {
    const dir = path.join(root, streamName);
    const files = await fs.readdir(dir).catch(() => []);
    const segs = files.filter((f) => SEG_FILE_RE.test(f)).sort();
    if (!segs.length) return null;
    const firstEpoch = parseInt(segs[0].replace(/^seg_/i, '').replace(/\.ts$/i, ''), 10);
    let body = '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n';
    body += `#EXT-X-MEDIA-SEQUENCE:${firstEpoch}\n`;
    for (const f of segs) {
      const ep = parseInt(f.replace(/^seg_/i, '').replace(/\.ts$/i, ''), 10);
      body += `#EXT-X-PROGRAM-DATE-TIME:${new Date(ep * 1000).toISOString()}\n`;
      body += `#EXTINF:2.0,\n${f}\n`;
    }
    return body;
  }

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
    if (!SEG_PATH_RE.test(rel)) {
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

    // index.m3u8 → 动态生成（派生态：镜像目录里有什么就列什么，永不冻结）
    if (/(^|\/)index\.m3u8$/i.test(rel)) {
      const streamName = rel.replace(/(^|\/)index\.m3u8$/i, '').replace(/(^|\/)/, '');
      if (!/^[A-Za-z0-9_-]+$/.test(streamName)) {
        ctx.status = 400;
        ctx.body = 'bad stream';
        return;
      }
      let body;
      try {
        body = await generatePlaylist(streamName);
      } catch (e) {
        ctx.status = 500;
        ctx.body = 'playlist error';
        return;
      }
      if (body === null) {
        ctx.status = 404;
        ctx.body = 'no segments';
        return;
      }
      ctx.set('Access-Control-Allow-Origin', '*');
      ctx.set('Cache-Control', 'no-cache');
      ctx.type = 'application/vnd.apple.mpegurl; charset=utf-8';
      ctx.body = body;
      return;
    }

    // 其余 = 分片文件直供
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
