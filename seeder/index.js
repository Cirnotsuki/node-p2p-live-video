// index.js —— Node 原生做种器入口（M3 推流端做种）
// 职责：向 tracker announce（每轮携带 offers，规格 WIRE-PROTOCOL §5：只有带 offers 才会被分发）
//       → 应答浏览器 offer（入站）/ 完成出站 offer → DataChannel 供片（官方 PeerProtocol）。
// 供片源 = 本地 home 切片目录；分片变更 → 周期重发 kind 0 公告。
// 凭据与身份：peerId 前缀 -PM0400-SEED（便于分账）；凭据/密钥按裁决管理，禁止写入日志。
'use strict';

const path = require('path');
const { TrackerClient } = require('./lib/tracker-client');
const { makePeerId, makeOfferId } = require('./lib/peer-id');
const { SegmentStore } = require('./lib/segment-store');
const { answerPeer, createOfferPeer, initPeerProtocol } = require('./lib/peer-session');
const { infoHash: deriveInfoHash } = require('./lib/lib-infohash');

const CFG = require('../config');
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
		console.log(`[seeder] 派生 infoHash = ${infoHash}（node-p2p-live-video 派生对拍：${hit}）`);
	}

	const peerId = makePeerId();
	const store = new SegmentStore(hlsDir);
	const sessions = new Set();
	const pendingOffers = new Map(); // offer_id -> { pc, session }
	let uploadedBytes = 0;

	console.log(`[seeder] 启动：peerId=${peerId} infoHash=${infoHash}`);
	console.log(`[seeder] 供片源=${hlsDir}  tracker=${sc.trackerUrl}  offers/轮=${offersPerAnnounce} maxPeers=${maxPeers}`);

	function attachSession(session, label) {
		session.onUploadedBytes = (n) => {
			uploadedBytes += n;
		};
		const prevClose = session.onClosed;
		sessions.add(session);
		session.onClosed = (s) => {
			sessions.delete(s);
			console.log(`[seeder] ${label} 会话关闭（在线 Peer ${sessions.size}）`);
			if (prevClose) prevClose(s);
		};
	}

	// 出站 offers：每轮 announce 生成 N 个（werift PC + 'webtorrent' 通道）
	async function getOffers() {
		const out = [];
		for (let i = 0; i < offersPerAnnounce && sessions.size + pendingOffers.size < maxPeers; i++) {
			const offerId = makeOfferId();
			try {
				const made = await createOfferPeer({
					iceServers,
					infoHash,
					provider: store,
					peerId,
					log: (m) => console.log(`[out-${offerId.slice(-4)}] ${m}`),
				});
				attachSession(made.session, `out-${offerId.slice(-4)}`);
				pendingOffers.set(offerId, made);
				out.push({ offer: { type: 'offer', sdp: made.sdp }, offer_id: offerId });
			} catch (e) {
				console.error(`[seeder] 生成 offer 失败：${e.message}`);
			}
		}
		return out;
	}

	// 应答到达：pending 命中的首个被接受，其余忽略（对齐 p2pml 多 answer 语义）
	function onAnswer({ offerId, sdp }) {
		const made = pendingOffers.get(offerId);
		if (!made) return;
		pendingOffers.delete(offerId);
		made.pc.setRemoteDescription({ type: 'answer', sdp }).catch((e) => {
			console.error(`[seeder] 出站 offer 应答失败：${e.message}`);
			made.session.destroy('应答失败');
		});
	}

	// 入站 offer（浏览器发起）：应答并回 answer
	async function onOffer({ offerId, peerId: from, sdp }) {
		if (sessions.size >= maxPeers) return; // answer 义务：静默丢弃（对齐 claimPeer false）
		try {
			const made = await answerPeer({
				offerSdp: sdp,
				iceServers,
				infoHash,
				provider: store,
				peerId,
				log: (m) => console.log(`[in-${offerId.slice(-4)}] ${m}`),
			});
			// answer 立即回（offer 5s 超时，不等通道）；会话在浏览器侧 ondatachannel 后异步就绪
			if (!tracker.sendAnswer(from, offerId, made.sdp)) return;
			const session = await made.waitSession();
			attachSession(session, `in-${offerId.slice(-4)}`);
		} catch (e) {
			console.error(`[seeder] 应答 offer 失败：${e.message}`);
		}
	}

	const tracker = new TrackerClient({
		url: sc.trackerUrl,
		infoHash,
		peerId,
		getOffers,
		onOffer,
		onAnswer,
		onConnected: () => console.log(`[seeder] tracker 已连接（swarm ${infoHash}）`),
		onDisconnected: (reason) => console.log(`[seeder] tracker 断开：${reason}`),
		log: (m) => console.log(`[tracker] ${m}`),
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

	// 状态心跳
	setInterval(() => {
		console.log(`[seeder] 心跳 Peer:${sessions.size} 在途offer:${pendingOffers.size} 累计上传:${(uploadedBytes / 1048576).toFixed(1)}MB`);
	}, 30000);

	// 优雅退出
	process.on('SIGINT', () => {
		console.log('[seeder] 退出');
		tracker.stop();
		for (const s of sessions) s.destroy('退出');
		process.exit(0);
	});
})().catch((e) => {
	console.error('[seeder] 启动失败：', e);
	process.exit(1);
});
