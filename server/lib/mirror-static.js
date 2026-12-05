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

  // 动态生成播放列表（连续纪元段规则，修两个实战病根）：
  //   1. ffmpeg 片长 1.7~2.0s ⇒ 分片纪元跳号是常态；若 MEDIA-SEQUENCE=最老文件纪元，
  //      则 hls.js 的 sn=位置序号 ≠ 文件纪元 ⇒ 观众 P2P 请求的 externalId 与 seeder 文件名错位（供片全落空）。
  //      ⇒ 改为：以「最新分片纪元」为终点向回取最长连续段（跳号处截断），段内 sn = MEDIA-SEQUENCE + 下标 = 纪元；
  //      跳号旧片（如重启后对账补传的历史片）永不进列表 ⇒ 补传不会把列表拉回退。
  //   2. 补传插入更老文件会让 MEDIA-SEQUENCE 倒退 ⇒ hls.js 判直播列表回退而停摆。
  //      ⇒ MEDIA-SEQUENCE 单调钳制（进程内 floor）：任何情况不倒退。
  //   - 段长上限 90 片（180s），列表长度稳定，观众起播延迟回到 20~34s 设计区间。
  const PLAYLIST_MAX_SEGMENTS = 90;
  let mediaSeqFloor = 0;
  async function generatePlaylist(streamName) {
    const dir = path.join(root, streamName);
    const files = await fs.readdir(dir).catch(() => []);
    const byEpoch = new Map();
    for (const f of files) {
      const m = /^seg_(\d+)\.ts$/i.exec(f);
      if (m) byEpoch.set(Number(m[1]), f);
    }
    if (!byEpoch.size) return null;
    const newest = Math.max(...byEpoch.keys());
    const segs = [];
    for (let e = newest; byEpoch.has(e) && segs.length < PLAYLIST_MAX_SEGMENTS; e--) {
      segs.unshift(byEpoch.get(e));
    }
    if (!segs.length) return null;
    const firstEpoch = Number(segs[0].replace(/^seg_/i, '').replace(/\.ts$/i, ''));
    let mediaSeq = firstEpoch;
    if (mediaSeq < mediaSeqFloor) mediaSeq = mediaSeqFloor; // 钳制：段首早于历史水位时抬高（此刻 sn≠纪元，观众重连后自动重新对齐）
    mediaSeqFloor = Math.max(mediaSeqFloor, mediaSeq); // floor = 历史段首：段首不变+尾部追加是合法直播滚动
    let body = '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n';
    body += `#EXT-X-MEDIA-SEQUENCE:${mediaSeq}\n`;
    for (const f of segs) {
      const ep = Number(f.replace(/^seg_/i, '').replace(/\.ts$/i, ''));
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
