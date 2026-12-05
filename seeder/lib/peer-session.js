// peer-session.js —— 单个 Peer 连接：werift WebRTC 装配 + 官方 PeerProtocol 供片
// 数据通道：label "webtorrent"、binaryType arraybuffer、ordered reliable（默认）；
// 供片流程（与生产 p2pml 语义逐字段对齐，见 WIRE-PROTOCOL.md §6/§7）：
//   kind 1 SegmentRequest → 本地读片 → kind 2 头命令（cstr..cend 帧）→ 裸字节分块
//   （DataChannelSender：65535 上限分块 + bufferedAmount 背压）→ kind 3 SendingCompleted
//   缺片 → kind 4 SegmentAbsent；取消 → kind 5 处理（stopUploadingSegmentData）。
const { RTCPeerConnection } = require('werift');

// vendor/pkg-core 是 ESM（package.json type:module），CJS 侧经动态 import 惰性加载
let PeerProtocol = null;
async function initPeerProtocol() {
	if (PeerProtocol) return;
	({ PeerProtocol } = await import('../vendor/pkg-core/p2p/peer-protocol.js'));
}

const DC_LABEL = 'webtorrent';
const WEBRTC_MAX_MESSAGE_SIZE = 65535;
const CHANNEL_OPEN_TIMEOUT_MS = 15000;

function waitOpen(dc, timeoutMs = CHANNEL_OPEN_TIMEOUT_MS) {
	return new Promise((resolve, reject) => {
		if (dc.readyState === 'open') return resolve();
		const iv = setInterval(() => {
			if (dc.readyState === 'open') {
				clearInterval(iv);
				clearTimeout(t);
				resolve();
			}
		}, 100);
		const t = setTimeout(() => {
			clearInterval(iv);
			reject(new Error('DataChannel open 超时'));
		}, timeoutMs);
	});
}

class PeerSession {
	constructor({ pc, dc, infoHash, provider, peerId, log = () => {}, onClosed = () => {} }) {
		this.pc = pc;
		this.dc = dc;
		this.provider = provider;
		this.peerId = peerId;
		this.onClosed = onClosed;
		this.closed = false;
		try {
			dc.binaryType = 'arraybuffer';
		} catch (e) {
			/* werift 默认可能已满足 */
		}

		const eventHandlers = {
			onCommandReceived: (cmd) => this.handleCommand(cmd).catch((e) => this.log(`供片处理失败：${e.message}`)),
			onSegmentChunkReceived: () => {}, // 供片方不接收数据
			onProtocolError: (err) => this.destroy(`协议错误：${err && err.message}`),
		};
		const eventTarget = {
			getEventDispatcher: () => (chunkSize) => {
				this.onUploadedBytes && this.onUploadedBytes(chunkSize);
			},
		};
		this.protocol = new PeerProtocol(dc, { webRtcMaxMessageSize: 65535, streamType: 'main', infoHash }, eventHandlers, eventTarget, peerId);
		// ICE/连接状态打点（打洞失败定位：停在 checking=NAT 不通；connected 但 DC 不开=另一层）
		pc.oniceconnectionstatechange = () => this.log(`ICE 状态: ${pc.iceConnectionState}`);
		pc.onconnectionstatechange = () => {
			this.log(`连接状态: ${pc.connectionState}`);
			if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') this.destroy(`连接 ${pc.connectionState}`);
		};
		dc.addEventListener('close', () => this.destroy('通道关闭'));
		dc.addEventListener('open', () => {
			this.log('DataChannel 已打开');
			this.announceLoaded().catch(() => {});
		});
	}

	// kind 0 公告：告诉对方我持有哪些分片（l = 纪元列表；供片方不填 p）
	async announceLoaded() {
		const segs = await this.provider.list();
		const loaded = segs.map((f) => parseInt(f.replace(/\D/g, ''), 10));
		try {
			this.protocol.sendCommand({ c: 0, l: loaded });
		} catch (e) {
			/* 通道未开：忽略 */
		}
	}

	async handleCommand(cmd) {
		if (cmd.c === 1) {
			// SegmentRequest：本地读片 → 头命令（cstr..cend + {i,r,s}）→ 裸字节分块 → kind 3 完成
			const data = await this.provider.read(`seg_${cmd.i}.ts`);
			if (!data) {
				this.protocol.sendCommand({ c: 4, i: cmd.i, r: cmd.r }); // SegmentAbsent
				this.log(`seg_${cmd.i} 不在本地，回 Absent`);
				return;
			}
			this.protocol.sendCommand({ c: 2, i: cmd.i, r: cmd.r, s: data.length });
			// 官方 splitSegmentDataToChunksAndUploadAsync 的 bufferedAmount 排空等待依赖浏览器事件，
			// werift 下不触发（数据实际全发）；此处按同协议直发（65535 分块、顺序、无帧），背压版后续接事件启用
			for (let off = 0; off < data.length; off += WEBRTC_MAX_MESSAGE_SIZE) {
				this.dc.send(data.subarray(off, Math.min(off + WEBRTC_MAX_MESSAGE_SIZE, data.length)));
			}
			this.protocol.sendCommand({ c: 3, i: cmd.i, r: cmd.r }); // SendingCompleted
			return;
		}
		if (cmd.c === 5) {
			this.protocol.stopUploadingSegmentData();
			return;
		}
		if (cmd.c === 2 || cmd.c === 3 || cmd.c === 0) return; // 供片方不消费这些
		this.log(`未知命令 c=${cmd.c}，忽略`);
	}

	destroy(reason) {
		if (this.closed) return;
		this.closed = true;
		this.log(`会话关闭：${reason}`);
		try {
			this.dc && this.dc.close();
		} catch (e) {
			/* 已关 */
		}
		try {
			this.pc && this.pc.close();
		} catch (e) {
			/* 已关 */
		}
		this.onClosed(this);
	}
}

// 应答入站 offer（浏览器发起）：werift 非 trickle，SDP 整体含候选返回
// 注意：ondatachannel 在连接建立后才触发 ⇒ PeerSession 在回调内构造（dc 就绪），外部用 waitSession() 等待
async function answerPeer({ offerSdp, iceServers, infoHash, provider, peerId, log = () => {}, onClosed = () => {} }) {
	const pc = new RTCPeerConnection({ iceServers });
	let dc = null;
	let session = null;
	pc.ondatachannel = (ev) => {
		// werift 在 setRemote 内部队列中同步触发本事件：回调里禁止同步改通道/挂协议，
		// 否则异常会被归咎为 "Invalid remote description"。defer 到下一个宏任务。
		const channel = (ev && ev.channel) || ev;
		setTimeout(() => {
			try {
				channel.binaryType = 'arraybuffer';
			} catch (e) {
				/* 忽略 */
			}
			session = new PeerSession({ pc, dc: channel, infoHash, provider, peerId, log, onClosed });
		}, 0);
	};
	await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
	const answer = await pc.createAnswer();
	await pc.setLocalDescription(answer);
	const sdp = pc.localDescription && pc.localDescription.sdp;
	const waitSession = async (timeoutMs = 20000) => {
		const t0 = Date.now();
		while (!session) {
			if (Date.now() - t0 > timeoutMs) throw new Error('等待入站通道超时');
			await new Promise((r) => setTimeout(r, 100));
		}
		return session;
	};
	return { pc, sdp, waitSession };
}

// 发起 offer（Seeder 主动侧）：werift 同样支持 createDataChannel + createOffer
async function createOfferPeer({ iceServers, infoHash, provider, peerId, log = () => {} }) {
	const pc = new RTCPeerConnection({ iceServers });
	const dc = pc.createDataChannel(DC_LABEL);
	try {
		dc.binaryType = 'arraybuffer';
	} catch (e) {
		/* 忽略 */
	}
	const offer = await pc.createOffer();
	await pc.setLocalDescription(offer);
	const sdp = pc.localDescription && pc.localDescription.sdp;
	const session = new PeerSession({ pc, dc, infoHash, provider, peerId, log });
	return { pc, dc, sdp, offerId: null, session };
}

module.exports = { PeerSession, answerPeer, createOfferPeer, initPeerProtocol, DC_LABEL, WEBRTC_MAX_MESSAGE_SIZE };
