// server 入口 —— koa 3.3 + @koa/router 15（新版模板，生产 koa.js 的迁移参照）
// 现有路由：聊天（POST /submit、GET /messages，与生产 API/数据格式完全一致）
// 计划路由（M1）：POST /sync/upload、GET /sync/manifest 等（见 lab开发文档.md §四）
// 环境变量：PORT（默认 3000）、DATA_DIR（聊天数据目录，默认 ./data）
const path = require('path');
const Koa = require('koa');
const cors = require('@koa/cors');
const { bodyParser } = require('@koa/bodyparser');
const { createChatRoutes } = require('./routes/chat');

const CFG = require('../config');
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '..', CFG.server.dataDir);
const PORT = Number(process.env.PORT) || CFG.server.port;

const app = new Koa();

// 与生产一致：开发期全源放行（注意 origin=* 时不可带 credentials）
app.use(cors({ origin: '*', credentials: false }));

// 镜像静态服务（M1-C 切换前提）：观众端 HTTP 兜底源（自带 .m3u8/.ts MIME + ACAO）
const { createMirrorStatic } = require('./mirror-static');
app.use(createMirrorStatic({ mirrorDir: path.resolve(__dirname, CFG.sync.mirrorDir) }));
app.use(bodyParser({ enableJson: true, enableForm: false, enableText: false }));

app.use(async (ctx, next) => {
  if (ctx.path === '/health') {
    ctx.body = { ok: true, ts: Date.now() }; // 实验区新增：探活
    return;
  }
  await next();
});

const chat = createChatRoutes(DATA_DIR);
app.use(chat.routes());
app.use(chat.allowedMethods());

// M1-A：分片同步接收（镜像写入 server/mirror/hls/<流名>/）
const { createSyncRoutes } = require('./routes/sync');
app.use(
  createSyncRoutes({
    mirrorDir: path.resolve(__dirname, CFG.sync.mirrorDir),
    token: CFG.sync.token,
    hmacSecret: CFG.sync.hmacSecret,
    maxFileMB: CFG.sync.maxFileMB,
    streamKey: CFG.stream.key,
  }).routes()
);

app.on('error', (err) => {
  console.error('[server] 未捕获错误：', err);
});

const server = app.listen(PORT, () => {
  console.log(`[server] koa 3 就绪 http://localhost:${PORT}（数据目录 ${DATA_DIR}）`);
});

module.exports = server;
