import { HlsJsP2PEngine } from 'p2p-media-loader-hlsjs';

// ★ 默认指向云端新服务的镜像源；URL 参数可覆盖（不动代码）：
//   ?src=<m3u8地址>  ?swarm=<swarmId>  ?api=<聊天API基址>
// 本地/临时测试务必换 swarm（如 local-test），避免与公网 swarm 串包（红线 5.3）
const q = new URLSearchParams(location.search);
// 同机部署：web(IIS/serve.js) 与 API(3000)、tracker(8100) 都在同一台服务器 ⇒ 主机地址从页面 location 派生，
// 换 IP/域名零改动；本地预览（serve.js:8080）默认指向 localhost:3000，可用 ?api/?src 覆盖
const HOST = location.hostname;
const API_BASE = (q.get('api') || `${location.protocol}//${HOST}:3000`).replace(/\/$/, '');
const STREAM_URL = q.get('src') || `${location.protocol}//${HOST}:3000/mirror/hls/jakEa6sUOi/index.m3u8`;
const SWARM_ID = q.get('swarm') || 'node-p2p-live-video'; // 新栈专用 swarm（与旧生产 livejs-p2p-v1 隔离）；本地测试用 ?swarm=local-test 二级隔离
const TRACKERS = (q.get('trackers') || '').split(',').map((s) => s.trim()).filter(Boolean); // ?trackers= 覆盖 announceTrackers（内网/本地调试用）
const syncCount = 10 + Math.floor(Math.random() * 8); // 本端错位目标（片数 × 2s ≈ 20~34s 延迟）
let hlsInstance = null; // 延迟显示用引用（renderStatus 可能在实例创建前被定时器调用）

const statsEl = document.getElementById('stats');
document.getElementById('statsToggle').addEventListener('click', () => {
	const collapsed = statsEl.classList.toggle('collapsed');
	document.getElementById('container').classList.toggle('stats-collapsed', collapsed);
	document.getElementById('statsToggle').textContent = collapsed ? '日志 ▼' : '日志 ▲';
});
const statusEl = document.getElementById('status');
const log = (line) => {
	const t = new Date().toLocaleTimeString('zh-CN', {
		hour12: false,
	});
	statsEl.textContent += `[${t}] ${line}\n`;
	statsEl.scrollTop = statsEl.scrollHeight;
};

let peerCount = 0;
// 已连上的 P2P 对端：用「最近活动时间」记账，而不是只靠 connect/disconnect 事件。
// 旧写法（纯 Set）有两个坑：页面关闭时 SCTP 不一定发 disconnect，旧 peerId 会永远留着（偏多）；
// 观众重连换个 peerId 又会多算一个。这里以「5 分钟内有活动」为准，并在 2s 刷新时清理。
const peerLastSeen = new Map(); // peerId -> 最近活动时间
const PEER_STALE_MS = 5 * 60 * 1000;
const isSeederId = (id) => String(id).startsWith('-PM0400-SEED');
const refreshPeerCount = () => {
	const now = Date.now();
	for (const [id, t] of peerLastSeen) if (now - t > PEER_STALE_MS) peerLastSeen.delete(id);
	peerCount = peerLastSeen.size;
};
const markPeer = (id) => {
	if (!id || isSeederId(id)) return; // seeder 不算对端
	peerLastSeen.set(String(id), Date.now());
	refreshPeerCount();
};
// 观众数口径：服务端在线人数（server/lib/presence.js，页面轮询 /messages 即心跳）。
// 不用 peerCount 的原因：没连上任何 peer 的观众不计入、观众互相连又会重复计数，两头都会偏。
let serverViewers = null;
window.addEventListener('viewers', (e) => {
	const n = Number(e.detail);
	if (!Number.isFinite(n)) return;
	serverViewers = n;
	renderStatus();
});
let p2pChunks = 0;
let downBytes = 0,
	upChunks = 0,
	upBytes = 0; // P2P 收/传累计（字节）
let httpSegBytes = 0,
	p2pSegBytes = 0; // 分片字节分源统计（P2P 占比 = p2pSegBytes / (httpSegBytes + p2pSegBytes)）
let playState = '初始化…';
let lastFatal = ''; // 仅 fatal 错误后非空；恢复播放即清除

// 状态栏始终渲染「综合当前状态」，任何单条日志都不整体覆盖它；
// 错误以独立红色片段叠加，恢复播放后自动消失
const renderStatus = () => {
	const mood = lastFatal ? 'bad' : peerCount > 0 ? 'ok' : '';
	// 两种延迟口径独立采集：互不混用，负值不动播放逻辑
	let lat = '--',
		edgeLat = '--';
	try {
		if (hlsInstance) {
			if (typeof hlsInstance.latency === 'number') lat = hlsInstance.latency.toFixed(1); // 口径1：hls.js 内部 latency
			const b = video.buffered; // 口径2：媒体缓冲边缘与播放位置之差
			if (b && b.length) edgeLat = (b.end(b.length - 1) - video.currentTime).toFixed(1);
		}
	} catch (e) {
		/* 指标采集失败不影响状态栏 */
	}
	document.getElementById('viewerCount').textContent = serverViewers == null ? '—' : String(serverViewers); // 左侧文字块 = 服务端在线观众数
	const segTotal = httpSegBytes + p2pSegBytes;
	const p2pPct = segTotal ? Math.round((p2pSegBytes / segTotal) * 100) : 0; // P2P 拉流占比 = p2p / (http + p2p)
	const mb = (n) => (n / 1048576).toFixed(1);
	statusEl.innerHTML =
		`<span class="${mood}">${playState} | P2P对端:${peerCount}（非观众数） | P2P块:${p2pChunks}（${p2pPct}%） | 延迟:${lat}s（目标 ${syncCount * 2}s）| 边缘:${edgeLat}s | 上传:${mb(upBytes)}MB/下载:${mb(downBytes)}MB</span>` +
		(lastFatal ? ` <span class="bad">⚠️ ${lastFatal}</span>` : '');
};

// 把 ICE 观测器（上方经典脚本）的 🧊 行搬进面板
let iceFlushed = 0;
setInterval(() => {
	const iceQ = window.__iceLog || [];
	if (iceQ.length > iceFlushed) {
		iceQ.slice(iceFlushed).forEach((l) => log(`🧊 ${l}`));
		iceFlushed = iceQ.length;
	}
	refreshPeerCount(); // 2s 一次清理失效对端，保证 P2P对端 数不虚高
	renderStatus(); // 每 2 秒顺带刷新延迟/Peer/块数
}, 2000);

const HlsWithP2P = HlsJsP2PEngine.injectMixin(window.Hls);
const hls = new HlsWithP2P({
	// 延迟换容量（产品决策 2026-12-05）：每端随机落后边缘 10~17 片（20~34 秒）——
	// 拉流位置彼此错开，直播边缘的 HTTP 竞争转化为彼此缓冲区的 P2P 供给（命中率来源）
	autoStartLoad: false, // 冷启动策略：先等 P2P 打洞（与在场观众建联）再拉流，不从服务器 HTTP 冷启动
	liveSyncDurationCount: syncCount, // 每端随机 10~17 片（20~34 秒），彼此错开
	liveMaxLatencyDurationCount: 40, // 滞后超 80 秒强制追边，防漂移失控
	maxBufferLength: 40, // 前向缓冲 40 秒（加深抗 stall：多人 HTTP 全量时服务器带宽是瓶颈，缓冲越深越扛抖动）
	backBufferLength: 180, // 回看缓冲 3 分钟，控内存
	p2p: {
		core: {
			// 双写过渡（M3 联调前提）：公共 + 自建（同机派生 ws/wss 随页面协议）；tracker 间 swarm 不互通，seeder 与观众须共有同一 tracker 才能互相发现；全面切自建后可移除公共条目
			announceTrackers: TRACKERS.length
				? TRACKERS
				: ['wss://tracker.novage.com.ua', 'wss://tracker.openwebtorrent.com', `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.hostname}:8100`],
			rtcConfig: {
				iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:19302' }],
			},
			swarmId: SWARM_ID,
		},
		onHlsJsCreated(hlsInstance) {
			const eng = hlsInstance.p2pEngine;
			eng.addEventListener('onPeerConnect', (d) => {
				markPeer(d && d.peerId);
				log(`✅ Peer 连上：${JSON.stringify(d)}`);
				renderStatus();
				startPlayback('P2P 打洞就绪'); // 冷启动策略：首个 Peer 建立即拉流
			});
			eng.addEventListener('onPeerDisconnect', (d) => {
				const id = d && d.peerId;
				if (id) peerLastSeen.delete(String(id));
				refreshPeerCount();
				log(`❌ Peer 断开：${JSON.stringify(d)}`);
				renderStatus();
			});
			// 数据块事件只累加不打日志（逐块打印会每秒刷上百行），
			// 累计值在心跳里统一汇报；分片完成/错误逐条记录（downloadSource 是命中率统计来源）
			// 签名见 p2pml：onChunkDownloaded(bytesLength, downloadSource, peerId)
			eng.addEventListener('onChunkDownloaded', (bytes, source, peerId) => {
				p2pChunks++;
				downBytes += typeof bytes === 'number' ? bytes : (bytes && bytes.bytes) || 0;
				markPeer(peerId); // 用「最近活动」刷新该 peer 的存活时间，避免只靠 connect/disconnect 记账
			});
			eng.addEventListener('onChunkUploaded', (d) => {
				upChunks++;
				upBytes += typeof d === 'number' ? d : (d && d.bytes) || 0;
			});
			eng.addEventListener('onSegmentLoaded', (d) => {
				const s = d && d.segment ? d.segment : {};
				const bytes = d.bytesLength || 0;
				if ((d.downloadSource || '').toLowerCase() === 'p2p') p2pSegBytes += bytes;
				else httpSegBytes += bytes; // 分源统计：P2P 占比 = p2p / (http + p2p)
				log(`分片完成 seg_${s.externalId}：${(d.downloadSource || '?').toUpperCase()}（${(bytes / 1048576).toFixed(2)}MB）`);
			});
			eng.addEventListener('onSegmentError', (d) => {
				log(`⚠️ 分片错误：${JSON.stringify(d)}`);
			});
		},
	},
});

hlsInstance = hls; // 挂引用：renderStatus 每 2 秒读取延迟
hls.on(Hls.Events.MANIFEST_PARSED, () => {
	playState = 'm3u8 已解析';
	log('✅ m3u8 解析成功');
	renderStatus();
});
hls.on(Hls.Events.ERROR, (_evt, data) => {
	log(`播放错误(${data.type}): ${data.details}${data.fatal ? ' [fatal]' : ''}`);
	if (!data.fatal) return;
	lastFatal = `${data.type}: ${data.details}`;
	renderStatus();
	// hls.js 官方恢复路径：网络错误重启拉流、媒体错误尝试重建解码；
	// 恢复成功会再次触发 playing 事件 → 状态栏自动清掉叠加的错误片段
	try {
		if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
		else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
	} catch (e) {
		log(`自动恢复失败：${e && e.message}`);
	}
});

const video = document.getElementById('video');
hls.attachMedia(video);
hls.loadSource(STREAM_URL);

// 默认有声播放：先尝试带声音起播（常访用户/带手势的加载会成功）；
// 被浏览器自动播放策略拦截时降级为静音起播，页面任意点击/按键（含聊天发消息）即解除
video.muted = false;
const firstPlay = video.play();
if (firstPlay) firstPlay.catch(() => {
	video.muted = true;
	video.play().catch(() => {});
});
const unmuteByGesture = () => { video.muted = false; };
document.addEventListener('click', unmuteByGesture, { once: true });
document.addEventListener('keydown', unmuteByGesture, { once: true });

// 冷启动策略（与 autoStartLoad:false 配套）：先等 P2P 打洞再拉流——
// 新观众不从服务器 HTTP 冷启动（省带宽），起播位置与在场观众咬合（P2P 命中率最高）；
// 兜底：SWARM_WAIT_MS 内没有任何 Peer（swarm 空场/打洞全灭）也开始拉，不让观众黑屏。
const SWARM_WAIT_MS = 10000;
let playbackStarted = false;
function startPlayback(reason) {
	if (playbackStarted) return;
	playbackStarted = true;
	playState = '开始拉流';
	log(`▶️ 开始拉流（${reason}）`);
	renderStatus();
	hls.startLoad();
}
setTimeout(() => startPlayback(`打洞等待 ${SWARM_WAIT_MS / 1000}s 超时兜底`), SWARM_WAIT_MS);
video.addEventListener('playing', () => {
	playState = '▶️ 播放中';
	lastFatal = ''; // 能播 = 已从错误中恢复，清掉叠加的红色错误片段
	log('▶️ 播放中');
	renderStatus();
});
// 静音解除已升级为页面级监听（见上方 unmuteByGesture：任意点击/按键解除）

setInterval(() => {
	const est = hls.bandwidthEstimate ? Math.round(hls.bandwidthEstimate / 1000) : '?';
	const mb = (n) => (n / 1048576).toFixed(1);
	log(`⏱ 心跳 | Peer:${peerCount} | P2P块:${p2pChunks} | 累计收:${mb(downBytes)}MB 传:${upChunks}块/${mb(upBytes)}MB | 估算带宽:${est}kbps`);
	renderStatus(); // 心跳顺带刷新状态栏数字，无事件时也保持新鲜
}, 10000);

// 深度调试（信令细节）：控制台执行 localStorage.debug = 'p2pml-core:*' 后刷新。
// 注意：debug 输出走 console.debug，需把控制台日志级别调到「详细/Verbose」才可见；
// ICE 直连/兜底分类不用开 debug，直接看面板里的 🧊「实际选路」行。

// 延迟看门狗（保底自愈）：落后超限且播放停滞时强制跳回直播边缘——
// hls.js 内建追边（liveMaxLatencyDurationCount）在频繁 bufferStalledError 干扰下会失灵，这是它的兜底。
// 语义：落后 ≥60s 且播放停滞 >3s ⇒ 跳边缘（直播可接受跳变，换取回到目标延迟）；
//       落后 ≥90s 即使在播也强制跳（追不上的延迟没有意义）。
let wdLastTime = -1;
let wdLastMoveAt = Date.now();
setInterval(() => {
	if (!hlsInstance || !video) return;
	if (video.currentTime !== wdLastTime) {
		wdLastTime = video.currentTime;
		wdLastMoveAt = Date.now();
	}
	const stuckMs = Date.now() - wdLastMoveAt;
	const lat = typeof hlsInstance.latency === 'number' ? hlsInstance.latency : 0;
	if (lat >= 60 && (stuckMs > 3000 || lat >= 90)) {
		const target = hlsInstance.liveSyncPosition;
		if (typeof target === 'number' && isFinite(target)) {
			log(`⏩ 延迟看门狗：落后 ${lat.toFixed(0)}s（停滞 ${Math.round(stuckMs / 1000)}s），跳回直播边缘`);
			try { video.currentTime = target; } catch (e) { /* 忽略 */ }
			wdLastMoveAt = Date.now();
		}
	}
}, 2000);
