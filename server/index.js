// server 入口 —— koa 3.3 + @koa/router 15（新版模板，生产 koa.js 的迁移参照）
// 现有路由：聊天（POST /submit、GET /messages，与生产 API/数据格式完全一致）
// 计划路由（M1）：POST /sync/upload、GET /sync/manifest 等（见 lab开发文档.md §四）
// 环境变量：PORT（默认 3000）、DATA_DIR（聊天数据目录，默认 ./data）
const path = require('path');
const fs = require('fs/promises');
const Koa = require('koa');
const cors = require('@koa/cors');
const { bodyParser } = require('@koa/bodyparser');
const { createChatRoutes } = require('./lib/chat');

const CFG = require('../config');
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '..', CFG.server.dataDir);
const PORT = Number(process.env.PORT) || CFG.server.port;

const app = new Koa();

// 观众/客户端连入记录（独立文件夹 logs/visitors/，按天 JSONL；新 IP 记 connect，活跃按分钟汇总）
const { initVisitorLog, visitorMiddleware } = require('./lib/visitor-log');
initVisitorLog(path.join(__dirname, 'logs', 'visitors'));
app.use(visitorMiddleware());

// 与生产一致：开发期全源放行（注意 origin=* 时不可带 credentials）
// exposeHeaders：跨源下浏览器才能读到 X-Viewers（在线观众数，见 lib/presence.js）
app.use(cors({ origin: '*', credentials: false, exposeHeaders: ['X-Viewers'] }));

// 镜像静态服务（M1-C 切换前提）：观众端 HTTP 兜底源（自带 .m3u8/.ts MIME + ACAO）
const { createMirrorStatic } = require('./lib/mirror-static');
app.use(
	createMirrorStatic({
		mirrorDir: path.resolve(__dirname, CFG.sync.mirrorDir),
	}),
);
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
const { createSyncRoutes } = require('./lib/sync');
app.use(
	createSyncRoutes({
		mirrorDir: path.resolve(__dirname, CFG.sync.mirrorDir),
		token: CFG.sync.token,
		hmacSecret: CFG.sync.hmacSecret,
		maxFileMB: CFG.sync.maxFileMB,
		streamKey: CFG.stream.key,
	}).routes(),
);

// ---- 镜像缓存清理（脏数据治理：直播已过期的分片即为脏数据）----
const MIRROR_ROOT = path.resolve(__dirname, CFG.sync.mirrorDir);
const MIRROR_MAX_AGE_MS = 10 * 60 * 1000; // 镜像分片保留 10 分钟，更早的视为直播脏数据
async function sweepMirror(maxAgeMs) {
	let entries = [];
	try {
		entries = await fs.readdir(MIRROR_ROOT, { withFileTypes: true });
	} catch (e) {
		return 0;
	}
	const cutoff = Date.now() - maxAgeMs;
	let n = 0;
	for (const e of entries) {
		const dir = path.join(MIRROR_ROOT, e.name);
		let files = [];
		try {
			files = await fs.readdir(dir);
		} catch (err) {
			continue;
		}
		for (const f of files) {
			const p = path.join(dir, f);
			try {
				const st = await fs.stat(p);
				if (st.mtimeMs < cutoff) {
					await fs.unlink(p);
					n++;
				}
			} catch (err) {
				/* 占用/已删：忽略 */
			}
		}
	}
	return n;
}
sweepMirror(MIRROR_MAX_AGE_MS).then((n) => {
	if (n) console.log(`[mirror] 启动清理：移除 ${n} 个超龄缓存文件`);
});
setInterval(
	() =>
		sweepMirror(MIRROR_MAX_AGE_MS).then((n) => {
			if (n) console.log(`[mirror] 周期清理：移除 ${n} 个超龄文件`);
		}),
	60000,
);

app.on('error', (err) => {
	console.error('[server] 未捕获错误：', err);
});

const server = app.listen(PORT, () => {
	console.log(`[server] koa 3 就绪 http://localhost:${PORT}（数据目录 ${DATA_DIR}）`);
});

module.exports = server;
