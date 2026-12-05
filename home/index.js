// home-origin 入口 —— 家宽源站（阶段一：本地切片）
// 职责：NMS 本地收流(1935) + FFmpeg 本地切片 + 分片窗口观测。
// 不含：同步上云 / RTMP 转推 / Seeder（后续里程碑按 lab/开发路线 挂载）。
// 复用来源：切片循环与 NMS 配置来自 p2p/live.hls.js，日志来自 p2p/logger.js。
const fs = require('fs');
const path = require('path');
const NodeMediaServer = require('node-media-server');

const CFG = require('../config'); // 全局统一配置（lab/config.js）
require('./core/logger').init(path.join(__dirname, CFG.home.paths.logDir));

const { startFfmpegLoop } = require('./ingest/ffmpeg');
const { startHlsManager } = require('./ingest/hls-manager');

// 路径全部由 ../config.js 相对路径解析（禁止散落硬编码绝对路径）
const hlsRoot = path.join(__dirname, CFG.home.paths.htmlDir, 'hls');
const hlsDir = path.join(hlsRoot, CFG.stream.key);
fs.mkdirSync(hlsDir, { recursive: true });

// ---- 缓存清理（脏数据治理：直播已过期的分片即为脏数据）----
const CACHE_MAX_AGE_MS = 10 * 60 * 1000; // 分片缓存保留 10 分钟，更早的视为直播脏数据
function sweepDir(dir, maxAgeMs) {
	let entries = [];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (e) {
		return 0;
	}
	const cutoff = Date.now() - maxAgeMs;
	let n = 0;
	for (const e of entries) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) {
			n += sweepDir(p, maxAgeMs);
			continue;
		}
		try {
			const st = fs.statSync(p);
			if (st.mtimeMs < cutoff) {
				fs.rmSync(p, { force: true });
				n++;
			}
		} catch (err) {
			/* 被占用等：下轮再试 */
		}
	}
	return n;
}
// 启动清理：上一轮运行残留的分片与播放列表全清（此刻 ffmpeg/nms 尚未启动，无并发风险）
{
	const n = sweepDir(hlsDir, 0);
	if (n) console.log(`[home] 启动清理：移除 ${n} 个历史缓存文件`);
}
// 周期清理：每 60s 清理超过 10 分钟的分片缓存（跨重启孤儿/异常残留的兜底）
setInterval(() => {
	const n = sweepDir(hlsDir, CACHE_MAX_AGE_MS);
	if (n) console.log(`[home] 周期清理：移除 ${n} 个超龄缓存文件`);
}, 60000);

// 1) 分片窗口观测（后续同步器复用 added/removed 事件作为上传队列触发源）
const hls = startHlsManager(hlsDir, { pollMs: 1000 });
hls.on('added', (s) => console.log(`[hls] 新分片 ${s}`));
hls.on('removed', (s) => console.log(`[hls] 移除分片 ${s}`));

// 1.5) 分片同步器（M1-A）：本地切片 → 镜像目标（先 ts 后 m3u8，详见 lab/任务流程.md）
const { startSyncManager } = require('./sync/sync-manager');
startSyncManager({ hls, hlsDir, streamKey: CFG.stream.key, sync: CFG.sync });

// 2) NMS：收 OBS 本地推流(1935) + HTTP 静态服务(8000，本地验证 m3u8 用)
const nms = new NodeMediaServer({
	rtmp: {
		port: CFG.home.rtmpPort,
		chunk_size: 4096,
		gop_cache: true,
		ping: 30,
		ping_timeout: 10,
	},
	http: { port: CFG.home.httpPort, allow_origin: '*' },
	static: { router: '/hls', root: hlsRoot },
});
nms.run();
console.log(`[nms] 就绪 RTMP:${CFG.home.rtmpPort} HTTP:${CFG.home.httpPort} ` + `（推流地址 rtmp://127.0.0.1:${CFG.home.rtmpPort}/live/${CFG.stream.key}）`);

// 3) FFmpeg 保活切片循环（全系统唯一切片点；红线参数见 ../config.js 与技术实现文档 §3.1）
startFfmpegLoop(
	{
		rtmp: { localPort: CFG.home.rtmpPort },
		streamKey: CFG.stream.key,
		ffmpegPath: CFG.home.ffmpegPath,
		hls: CFG.home.hls,
	},
	{ hlsDir },
);
console.log('[home-origin] 启动完成');
