// index.js —— Node 原生做种器入口（M3 推流端做种）
// 职责：向 tracker announce（每轮携带 offers，规格 WIRE-PROTOCOL §5：只有带 offers 才会被分发）
//       → 应答浏览器 offer（入站）/ 完成出站 offer → DataChannel 供片（官方 PeerProtocol）。
// 供片源 = 本地 home 切片目录；分片变更 → 周期重发 kind 0 公告。
// 凭据与身份：peerId 前缀 -PM0400-SEED（便于分账）；凭据/密钥按裁决管理，禁止写入日志。
'use strict';

const path = require('path');
const fs = require('fs');
const { TrackerClient } = require('./lib/tracker-client');
const { makePeerId, makeOfferId } = require('./lib/peer-id');
const { SegmentStore } = require('./lib/segment-store');
const { answerPeer, createOfferPeer, initPeerProtocol, summarizeCandidates, STATS } = require('./lib/peer-session');
const { infoHash: deriveInfoHash } = require('./lib/lib-infohash');

const CFG = require('../config');

// 文件日志：运行日志同步落盘（logs/seeder-YYYYMMDD.log），供离线分析（ICE 轨迹/会话事件）
const LOG_DIR = path.resolve(__dirname, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = path.join(LOG_DIR, `seeder-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.log`);
const out = (line) => {
	console.log(line);
	fs.appendFile(LOG_FILE, `${new Date().toISOString()} ${line}\n`, () => {});
};
const err = (line) => {
	console.error(line);
	fs.appendFile(LOG_FILE, `${new Date().toISOString()} [ERROR] ${line}\n`, () => {});
};

const sc = CFG.seeder || {};
const streamKey = CFG.stream.key;
const swarmId = CFG.stream.swarmId;

const hlsDir = path.resolve(__dirname, '..', sc.hlsDir || `home/html/hls/${streamKey}`);
const offersPerAnnounce = sc.offersPerAnnounce ?? 5;
const maxPeers = sc.maxPeers ?? 20;
const iceServers = sc.iceServers || [{ urls: 'stun:stun.l.google.com:19302' }];

(async () => {
	await initPeerProtocol(); // vendor ESM 惰性加载

	// infoHash：配置优先；未配置则按 swarmId 派生并自检新栈期望值
	let infoHash = sc.infoHash;
	if (!infoHash) {
		infoHash = deriveInfoHash(swarmId, 'main', { bitrate: 0 });
		const hit = infoHash === '0S8LjGyqMInyE+fZw6WK' ? '命中' : '未命中（检查 swarmId/streamType/属性）';
		out(`[seeder] 派生 infoHash = ${infoHash}（node-p2p-live-video 派生对拍：${hit}）`);
	}

	const peerId = makePeerId();
	const store = new SegmentStore(hlsDir);
	const sessions = new Set();
	const pendingOffers = new Map(); // offer_id -> { pc, session }
	let inboundInFlight = 0; // 正在应答/等待建联的入站 offer 数（不入 sessions，但必须计入上限）

	out(`[seeder] 启动：peerId=${peerId} infoHash=${infoHash}`);
	out(`[seeder] 供片源=${hlsDir}  tracker=${sc.trackerUrl}  offers/轮=${offersPerAnnounce} maxPeers=${maxPeers}`);

	function attachSession(session, label) {
		session.dir = label.startsWith('in-') ? 'in' : 'out'; // 心跳分方向统计用
		const prevClose = session.onClosed;
		sessions.add(session);
		session.onClosed = (s) => {
			sessions.delete(s);
			out(`[seeder] ${label} 会话关闭（在线 Peer ${sessions.size}）`);
			if (prevClose) prevClose(s);
		};
	}

	// 出站 offers：每轮 announce 生成 N 个（werift PC + 'webtorrent' 通道）
	async function getOffers() {
		// 并行生成：每个 offer 的 SDP 都要等 ICE 收集（含 STUN，实测 ~5s），串行 5 个会攒到 25s，
		// 直接吃掉一整个 announce 周期，导致「offer 刚发出去就已经到下一次 announce 了」。
		const slots = Math.max(0, Math.min(offersPerAnnounce, maxPeers - sessions.size - pendingOffers.size));
		const tasks = [];
		for (let i = 0; i < slots; i++) {
			const offerId = makeOfferId();
			tasks.push(
				createOfferPeer({
					iceServers,
					infoHash,
					provider: store,
					peerId,
					log: (m) => out(`[out-${offerId.slice(-4)}] ${m}`),
				})
					.then((made) => {
						attachSession(made.session, `out-${offerId.slice(-4)}`);
						pendingOffers.set(offerId, made);
						// pending 超时清理：无 answer 的出站 offer 20s 后释放 PC（防会话/端口堆积）
						setTimeout(() => {
							if (pendingOffers.delete(offerId)) made.session.destroy('offer 超时无应答');
						}, 20000);
						return { offer: { type: 'offer', sdp: made.sdp }, offer_id: offerId };
					})
					.catch((e) => {
						err(`[seeder] 生成 offer 失败：${e.message}`);
						return null;
					}),
			);
		}
		const results = await Promise.all(tasks);
		return results.filter(Boolean);
	}

	// 应答到达：pending 命中的首个被接受，其余忽略（对齐 p2pml 多 answer 语义）
	function onAnswer({ offerId, sdp }) {
		const made = pendingOffers.get(offerId);
		if (!made) return;
		pendingOffers.delete(offerId);
		const cand = summarizeCandidates(sdp);
		out(`[out-${offerId.slice(-4)}] 收到 answer：候选 ${cand.count} 个（${cand.brief}）`);
		made.pc.setRemoteDescription({ type: 'answer', sdp }).catch((e) => {
			err(`[seeder] 出站 offer 应答失败：${e.message}`);
			made.session.destroy('应答失败');
		});
	}

	// 入站 offer（浏览器发起）：应答并回 answer
	async function onOffer({ offerId, peerId: from, sdp }) {
		if (sessions.size + inboundInFlight >= maxPeers) return; // answer 义务：静默丢弃（对齐 claimPeer false）
		inboundInFlight++;
		try {
			const made = await answerPeer({
				offerSdp: sdp,
				iceServers,
				infoHash,
				provider: store,
				peerId,
				log: (m) => out(`[in-${offerId.slice(-4)}] ${m}`),
			});
			// answer 立即回（offer 5s 超时，不等通道）；会话在浏览器侧 ondatachannel 后异步就绪
			if (!tracker.sendAnswer(from, offerId, made.sdp)) return;
			const session = await made.waitSession();
			attachSession(session, `in-${offerId.slice(-4)}`);
		} catch (e) {
			err(`[seeder] 应答 offer 失败（in-${offerId.slice(-4)}）：${e.message}`);
		} finally {
			inboundInFlight--; // 无论成败都要释放配额，否则入站一多就再也接不了
		}
	}

	const tracker = new TrackerClient({
		url: sc.trackerUrl,
		infoHash,
		peerId,
		getOffers,
		onOffer,
		onAnswer,
		onConnected: () => out(`[seeder] tracker 已连接（swarm ${infoHash}）`),
		onDisconnected: (reason) => out(`[seeder] tracker 断开：${reason}`),
		log: (m) => out(`[tracker] ${m}`),
	});
	tracker.start();

	// 分片变更 → 重发 kind 0 公告（每 15s 轮询目录 diff；窗口滚动即公告更新）
	let lastList = '';
	setInterval(async () => {
		try {
			const list = (await store.list()).join(',');
			if (list === lastList) return;
			lastList = list;
			for (const s of sessions) {
				if (!s.closed) s.announceLoaded().catch(() => {});
			}
		} catch (e) {
			/* 忽略 */
		}
	}, 15000);

	// 状态心跳（在线 = DataChannel 真开着的会话；会话含「offer 已发、还没连上」的，两个数要分开看）
	// kind0/kind1/供片/relay 都是进程内累计值（重启归零），统计见 lib/peer-session.js 的 STATS
	setInterval(() => {
		let open = 0,
			inOpen = 0,
			outOpen = 0;
		for (const s of sessions) {
			if (!s.dc || s.dc.readyState !== 'open') continue;
			open++;
			if (s.dir === 'in') inOpen++;
			else outOpen++;
		}
		// 看门狗：WS 半开时不会触发 close，seeder 会静默掉出 swarm ⇒ 每次心跳检查一次并主动重连
		const trackerOk = tracker.ensureConnected();
		out(
			`[seeder] 心跳 在线:${open}（入${inOpen}/出${outOpen}） 会话:${sessions.size} 在途offer:${pendingOffers.size} 入站中:${inboundInFlight} tracker:${trackerOk ? 'ok' : '重连中'} | ` +
				`kind0 发:${STATS.kind0Sent} 收:${STATS.kind0Recv} kind1收:${STATS.kind1Recv} 供片:${STATS.segSent}片 上传:${(STATS.bytesSent / 1048576).toFixed(1)}MB（其中内网:${STATS.lanSegSent}片/${(STATS.lanBytesSent / 1048576).toFixed(1)}MB） relay会话:${STATS.relaySessions}`,
		);
	}, 30000);

	// 优雅退出
	process.on('SIGINT', () => {
		out('[seeder] 退出');
		tracker.stop();
		for (const s of sessions) s.destroy('退出');
		process.exit(0);
	});
})().catch((e) => {
	err('[seeder] 启动失败：' + (e && e.message));
	process.exit(1);
});
