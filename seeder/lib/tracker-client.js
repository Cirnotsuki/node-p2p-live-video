// tracker-client.js —— WebTorrent Tracker 信令客户端（WebSocket）
// 严格对齐 WIRE-PROTOCOL.md §3~§5【源码确认】级规格：
//   - 首条消息 = event:"started" 的 announce；例行 update 不带 event；
//   - info_hash/peer_id 原样字符串（20 字符）；numwant = 携带 offers 数（默认 5）；
//   - 只有携带 offers 的 announce 才触发分发 ⇒ Seeder 必须每轮携带 offers 才能被找到；
//   - interval 由服务端下发，客户端钳制下限 20s；断线指数退避 1s→30s ±20%，重连成功重发 started；
//   - offer 下行：{action, info_hash, offer_id, peer_id, offer:{type:"offer",sdp}}；
//   - answer 上行：{action:"announce", info_hash, peer_id(回答方), to_peer_id(offer方), offer_id, answer}；
//   - 首次 connect 同步失败不重连（外部监督负责）。
'use strict';

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const JITTER_RATIO = 0.2;
const MIN_ANNOUNCE_INTERVAL_S = 20;

class TrackerClient {
	constructor({ url, infoHash, peerId, getOffers, onOffer, onAnswer, onConnected, onDisconnected, log = () => {} }) {
		this.url = url;
		this.infoHash = infoHash;
		this.peerId = peerId;
		this.getOffers = getOffers || (async () => []);
		this.onOffer = onOffer || (() => {});
		this.onAnswer = onAnswer || (() => {});
		this.onConnected = onConnected || (() => {});
		this.onDisconnected = onDisconnected || (() => {});
		this.log = log;

		this.ws = null;
		this.intervalS = null; // 服务端下发的 announce 间隔（秒）
		this.announceTimer = null; // 例行 announce 排程
		this.backoffCount = 0; // 重连退避计数
		this.connectedOnce = false; // 「连上过」标志：只有连上过再断才退避重连
		this.stopped = false; // stop() 后彻底退出（不发 stopped——外部直接断即可）
		this.connecting = false; // 防重入
	}

	start() {
		this.stopped = false;
		this.connect();
	}

	stop() {
		this.stopped = true;
		this.clearTimers();
		try {
			if ((this.ws && this.ws.readyState === 0) || this.ws?.readyState === 1) this.ws.close();
		} catch (e) {
			/* 忽略 */
		}
		this.ws = null;
		this.onDisconnected('stopped');
	}

	clearTimers() {
		if (this.announceTimer) {
			clearTimeout(this.announceTimer);
			this.announceTimer = null;
		}
	}

	connect() {
		if (this.stopped || this.connecting) return;
		this.connecting = true;
		try {
			this.ws = new WebSocket(this.url); // Node 22+ 全局 WebSocket
		} catch (e) {
			this.connecting = false;
			this.log(`WS 创建失败：${e.message}`);
			return;
		}
		this.ws.addEventListener('open', () => {
			this.connecting = false;
			this.connectedOnce = true; // 连接成功清零退避，并标记「连上过」
			this.onConnected();
			// 首条 announce 就带 offers（真实 p2pml/webtorrent 客户端同样如此）：
			// 若只发不带 offers 的 started，要等一轮 interval（服务端未下发时兜底 120s）才会被分发。
			this.announce('started');
		});
		this.ws.addEventListener('message', (ev) => {
			let msg;
			try {
				msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
			} catch (e) {
				return;
			} // 非 JSON 忽略
			if (msg.action !== 'announce') return;
			if (typeof msg.interval === 'number') {
				this.intervalS = Math.max(MIN_ANNOUNCE_INTERVAL_S, msg.interval); // 客户端下限 20s（对齐 p2pml）
				// 首轮 scheduleAnnounce 发生在拿到服务端 interval 之前（那时按 120s 兜底），
				// 收到 interval 后重排一次——否则刚启动的 seeder 要空转 2 分钟才发第一轮 offers。
				if (this.announceTimer) this.scheduleAnnounce();
			}
			if (msg.offer && msg.offer_id) {
				// offer 中继下行：peer_id = offer 发起方
				this.onOffer({ offerId: msg.offer_id, peerId: msg.peer_id, sdp: msg.offer && msg.offer.sdp });
			}
			if (msg.answer && msg.offer_id) {
				// answer 中继下行：peer_id = answer 方
				this.onAnswer({ offerId: msg.offer_id, peerId: msg.peer_id, sdp: msg.answer && msg.answer.sdp });
			}
		});
		this.ws.addEventListener('close', () => {
			this.onDisconnected('close');
			this.scheduleReconnect(); // 「连上过再断」才退避重连（首连失败交外部监督）
		});
	}

	// 例行 announce（update）：按 interval 排程；同一时刻仅一个在途
	scheduleAnnounce() {
		if (this.stopped) return;
		const intervalS = this.intervalS || 120; // 断线期兜底 120s
		const delay = intervalS * 1000;
		this.clearTimers();
		this.announceTimer = setTimeout(() => this.announce('update'), delay);
	}

	sendAnnounce(event, offers) {
		if (!this.ws || this.ws.readyState !== 1) return false;
		const msg = {
			action: 'announce',
			info_hash: this.infoHash, // 20 字符 Base32 原样字符串（非二进制）
			peer_id: this.peerId, // 20 字符原样字符串
			numwant: offers ? offers.length : 0, // 语义 = 携带 offers 数
			uploaded: 0,
			downloaded: 0,
		};
		if (offers && offers.length) msg.offers = offers; // 只有携带 offers 的 announce 才触发分发
		if (event) msg.event = event; // 仅 started / stopped
		this.ws.send(JSON.stringify(msg));
		return true;
	}

	// 例行更新 + 生成新一组 offers（每轮 webRtcOffersCount=5 个）
	announce(event) {
		this.getOffers()
			.then((offers) => {
				this.log(`announce(${event || 'update'}) 发出，offers=${offers ? offers.length : 0}`);
				this.sendAnnounce(event, offers && offers.length ? offers : undefined);
			})
			.catch((e) => {
				// 退化为不带 offers 的 announce：注册不能因为生成失败而卡死
				this.log(`announce 生成 offers 失败：${e.message}`);
				this.sendAnnounce(event);
			})
			.finally(() => this.scheduleAnnounce()); // 本次完成后排下一次（实际周期 ≈ interval + 生成耗时）
	}

	// answer 上行：发给 offer 方（to_peer_id），服务端剥 to_peer_id 并改写 peer_id 后转发
	sendAnswer(toPeerId, offerId, sdp) {
		if (!this.ws || this.ws.readyState !== 1) return false;
		this.ws.send(
			JSON.stringify({
				action: 'announce',
				info_hash: this.infoHash,
				peer_id: this.peerId,
				to_peer_id: toPeerId,
				offer_id: offerId,
				answer: { type: 'answer', sdp },
			}),
		);
		return true;
	}

	scheduleReconnect() {
		if (this.stopped) return;
		if (!this.connectedOnce) return; // 首次 connect 同步失败不重连（外部监督）
		const baseDelay = Math.min(INITIAL_BACKOFF_MS * 2 ** this.backoffCount, MAX_BACKOFF_MS);
		const jitter = baseDelay * JITTER_RATIO;
		const delay = Math.max(0, baseDelay + (Math.random() * 2 - 1) * jitter);
		this.backoffCount++;
		this.log(`断线，${Math.round(delay)}ms 后重连`);
		setTimeout(() => {
			if (!this.stopped) this.connect();
		}, delay);
	}

	// —— 连接健康检查（看门狗）——
	// 为什么需要：WS 可能「半开」——对端重启/网络切换时不一定会触发 close 事件，
	// 于是 seeder 静默掉出 swarm：不再 announce、观众也不再收到它的 offer，表现为「找不到种子」。
	isConnected() {
		return !!(this.ws && this.ws.readyState === 1);
	}

	// 由外部定时器每秒/每 30s 调用：未连接就重连（connect 自身有防重入）
	ensureConnected() {
		if (this.stopped) return false;
		if (this.isConnected()) return true;
		if (this.connecting) return false;
		this.log('看门狗：tracker 未连接，主动重连');
		this.connect();
		return false;
	}
}

module.exports = { TrackerClient };
