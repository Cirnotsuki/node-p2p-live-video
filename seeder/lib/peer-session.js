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

// —— ICE 候选诊断（2026-12-05 入站全灭定位用）——
// SDP 里的候选行按 typ 计数：没有 srflx/relay ⇒ 本机 STUN/TURN 不可达（家宽常见：Google STUN 被墙），
// 此时只有 host 候选，外部观众永远打不进来（出站方向靠 prflx 自救，所以看起来「一边通一边不通」）。
// ip 形如 *.local = 对方 mDNS 混淆候选（werift 能解析，但解析失败时配对会静默丢）。
function summarizeCandidates(sdp) {
	const lines = (sdp || '').match(/a=candidate:[^\r\n]*/g) || [];
	const types = {};
	const addrs = [];
	for (const line of lines) {
		// a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> ...
		const m = line.match(/a=candidate:\S+\s+\d+\s+(\S+)\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+(\S+)/);
		if (!m) continue;
		const [, proto, host, port, typ] = m;
		types[typ] = (types[typ] || 0) + 1;
		if (addrs.length < 6) addrs.push(`${host}:${port}/${proto}/${typ}`);
	}
	return {
		count: lines.length,
		brief: Object.entries(types).map(([k, v]) => `${k}×${v}`).join(' ') || '无候选',
		addrs: addrs.join(' , '),
		hasSrflx: !!(types.srflx || types.relay),
	};
}

function waitOpen(dc, timeoutMs = 15000) {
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

// —— 全局会话计数器（2026-12-05 可观测性补齐；进程内累计，重启归零）——
const STATS = {
	kind0Sent: 0, // 发出的「我有哪些片」公告次数
	kind0Recv: 0, // 收到的公告次数
	kind1Recv: 0, // 收到的分片请求数
	segSent: 0, // 成功供片的分片数
	bytesSent: 0, // 实际发出的分片字节数（不含协议帧）
	lanSegSent: 0, // 其中走「局域网直连」供片的分片数（同户观众，不占跨网带宽）
	lanBytesSent: 0,
	sessionsClosed: 0,
	relaySessions: 0, // 选中路径含 relay 的会话数（判断是否真在用 TURN）
};

// 私有地址判定：内网 / 回环 / 链路本地 / 唯一本地 —— 区分「局域网直连供片」与「跨网供片」
function isPrivateAddress(ip) {
	if (!ip) return false;
	const a = String(ip);
	if (a.includes(':')) return /^(fe80|fc|fd|::1)/i.test(a);
	const p = a.split('.').map(Number);
	if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return false;
	return p[0] === 10 || p[0] === 127 || (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31);
}

// 取「最终选中的候选对」：pc.dtlsTransports[].iceTransport.getSelectedCandidatePair()
// 返回 {local:{type,host,port,protocol}, remote:{...}}；未提名/未连通时为 null。
// lan=true 表示两端都是私有地址 ⇒ 走局域网/本机直连（不是跨网，也不经 TURN）。
function selectedPairSummary(pc) {
	try {
		for (const t of (pc && pc.dtlsTransports) || []) {
			const ice = t && t.iceTransport;
			if (!ice || typeof ice.getSelectedCandidatePair !== 'function') continue;
			const pair = ice.getSelectedCandidatePair();
			if (!pair || !pair.local || !pair.remote) continue;
			const f = (c) => `${c.type || '?'}=${c.host || c.address || '?'}:${c.port || '?'}/${c.protocol || 'udp'}`;
			const lan = isPrivateAddress(pair.local.host || pair.local.address) && isPrivateAddress(pair.remote.host || pair.remote.address);
			return {
				text: `${f(pair.local)} ↔ ${f(pair.remote)}`,
				relay: pair.local.type === 'relay' || pair.remote.type === 'relay',
				lan,
			};
		}
	} catch (e) {
		/* 统计 API 变化不影响连接 */
	}
	return null;
}

class PeerSession {
	constructor({ pc, dc, infoHash, provider, peerId, log = () => {}, onClosed = () => {} }) {
		this.pc = pc;
		this.dc = dc;
		this.provider = provider;
		this.peerId = peerId;
		this.log = log;
		this.onClosed = onClosed;
		this.closed = false;
		this.recvCommands = 0; // 收到的命令计数（判断「对方到底有没有发请求」）
		this.servedCount = 0; // 已供片数（前几条打日志）
		this.createdAt = Date.now();
		this.pairLogged = false; // 选中路径只打一次
		this.stats = { kind0Sent: 0, kind0Recv: 0, kind1Recv: 0, segSent: 0, bytesSent: 0 };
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
		// werift 的事件回调不吞异常——打点回调必须 self-defensed（否则 ICE 状态一变就把进程打崩）
		const safe = (fn) => (...a) => {
			try {
				fn(...a);
			} catch (e) {
				/* 打点/清理失败不影响连接 */
			}
		};
		// ICE/连接状态打点（打洞失败定位：停在 checking=NAT 不通；connected 但 DC 不开=另一层）
		pc.oniceconnectionstatechange = safe(() => {
			const st = pc.iceConnectionState;
			this.log(`ICE 状态: ${st}`);
			// 只在首次连通时记录最终选中的候选对：host / srflx / relay 决定这条链路走的是直连还是中继
			if (st === 'connected' || st === 'completed') this.logSelectedPair();
		});
		pc.onconnectionstatechange = safe(() => {
			this.log(`连接状态: ${pc.connectionState}`);
			if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') this.destroy(`连接 ${pc.connectionState}`);
		});
		const onOpen = () => {
			this.log('DataChannel 已打开');
			// 公告发两次：首条可能赶在对方 Peer 挂上协议之前（p2pml 侧 ondatachannel → new Peer 之间），
			// 对方没收到「我有哪些片」就不会发 kind 1（表现为连上了却 0 字节）。
			this.announceLoaded().catch(() => {});
			setTimeout(() => {
				if (!this.closed) this.announceLoaded().catch(() => {});
			}, 1500);
		};
		dc.addEventListener('close', safe(() => this.destroy('通道关闭')));
		dc.addEventListener('open', safe(onOpen));
		// 关键：入站会话是在 ondatachannel 之后才构造的，'open' 事件可能已经错过——
		// 错过就永远不发公告，观众侧「我有哪些片」为空 ⇒ 一个请求都不会发（挂 20s 也 0 字节）。
		if (dc.readyState === 'open') {
			this.log('DataChannel 已打开（构造时已是 open，补发公告）');
			setTimeout(() => {
				if (!this.closed) this.announceLoaded().catch(() => {});
			}, 0);
		}
		// 入站会话构造时可能已经连通（answer 先发、通道后建），后续不会再收到状态事件 ⇒ 主动取一次
		this.logSelectedPair();
	}

	// 记录最终选中的候选对（只成功记一次；拿不到就等下一次 ICE 状态变化再试）
	logSelectedPair() {
		if (this.pairLogged) return;
		const pair = selectedPairSummary(this.pc);
		if (!pair) return;
		this.pairLogged = true;
		this.pairText = pair.text;
		this.pairLan = pair.lan; // 局域网直连标记（供片时用来区分是否走本户网络）
		if (pair.relay) STATS.relaySessions++;
		this.log(`选中路径: ${pair.text}${pair.relay ? '（relay，走 TURN 中继）' : pair.lan ? '（局域网直连）' : '（跨网直连）'}`);
	}

	// kind 0 公告：告诉对方我持有哪些分片（l = 纪元列表；供片方不填 p）
	async announceLoaded() {
		const segs = await this.provider.list();
		const loaded = segs.map((f) => parseInt(f.replace(/\D/g, ''), 10));
		try {
			this.protocol.sendCommand({ c: 0, l: loaded });
			STATS.kind0Sent++;
			this.stats.kind0Sent++;
		} catch (e) {
			/* 通道未开：忽略 */
		}
	}

	async handleCommand(cmd) {
		this.recvCommands++;
		if (cmd.c === 0) {
			STATS.kind0Recv++;
			this.stats.kind0Recv++;
		} else if (cmd.c === 1) {
			STATS.kind1Recv++;
			this.stats.kind1Recv++;
		}
		// 前 3 条命令 + 前 3 个分片请求逐条记（带 i/r，便于和观众侧日志对账）
		if (this.recvCommands <= 3 || (cmd.c === 1 && this.stats.kind1Recv <= 3)) {
			this.log(`收到命令 c=${cmd.c}${cmd.i === undefined ? '' : ` i=${cmd.i}`}${cmd.r === undefined ? '' : ` r=${cmd.r}`}`);
		}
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
			// 直发不经过官方 onChunkUploaded 回调，字节数要自己记（否则心跳永远 0.0MB）
			STATS.segSent++;
			STATS.bytesSent += data.length;
			if (this.pairLan) {
				STATS.lanSegSent++;
				STATS.lanBytesSent += data.length;
			}
			this.stats.segSent++;
			this.stats.bytesSent += data.length;
			this.onUploadedBytes && this.onUploadedBytes(data.length);
			if (this.servedCount++ < 3) this.log(`供片 seg_${cmd.i} ${data.length}B 已发${this.pairLan ? '（内网）' : ''}`);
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
		STATS.sessionsClosed++;
		const sec = ((Date.now() - this.createdAt) / 1000).toFixed(1);
		const s = this.stats;
		this.log(
			`会话关闭：${reason}（存活 ${sec}s，kind0 发${s.kind0Sent}/收${s.kind0Recv}，kind1 收${s.kind1Recv}，供片 ${s.segSent} 片 ${(s.bytesSent / 1048576).toFixed(2)}MB${this.pairText ? `，路径 ${this.pairText}` : ''}）`,
		);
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

// —— mDNS 自查（2026-12-06）：Chrome 的 host 候选是 *.local 隐私名。werift 内部会解析它，
// 但解析结果不对外暴露；这里自己再解一次并打日志，用来判断「对端到底在不在本网段」：
//   解析到 192.168.31.x → 同网段，走局域网本应可行；
//   解析不到          → 不在本链路（跨 NAT/跨网段，或路由器挡了组播）。
let mdnsProbe = null;
function resolveLocalName(name, timeoutMs = 1500) {
	return new Promise((resolve) => {
		try {
			if (!mdnsProbe) {
				mdnsProbe = require('multicast-dns')();
				mdnsProbe.on('error', () => {});
			}
		} catch (e) {
			return resolve(null); // 没有 multicast-dns 依赖时静默跳过
		}
		let settled = false;
		const onResponse = (res) => {
			for (const a of res.answers || []) {
				if (a.type === 'A' && String(a.name).toLowerCase() === name.toLowerCase()) {
					settled = true;
					cleanup();
					resolve(a.data);
					return;
				}
			}
		};
		const cleanup = () => {
			if (mdnsProbe) mdnsProbe.removeListener('response', onResponse);
			clearTimeout(timer);
		};
		const timer = setTimeout(() => {
			if (!settled) {
				cleanup();
				resolve(null);
			}
		}, timeoutMs);
		mdnsProbe.on('response', onResponse);
		mdnsProbe.query({ questions: [{ name, type: 'A' }] });
	});
}

// 异步打印对方 mDNS 候选的解析结果（不阻塞 answer 发送）
function logRemoteMdns(offerSdp, log) {
	const names = [...new Set(String(offerSdp || '').match(/[0-9a-z-]{20,}\.local/gi) || [])];
	if (!names.length) return;
	void Promise.all(names.map((n) => resolveLocalName(n))).then((addrs) => {
		const text = names.map((n, i) => `${n.slice(0, 8)}…→${addrs[i] || '未解析'}`).join(' , ');
		log(`对方 mDNS：${text}`);
	});
}

// 应答入站 offer（浏览器发起）：werift 非 trickle，SDP 整体含候选返回
// 注意：ondatachannel 在连接建立后才触发 ⇒ PeerSession 在回调内构造（dc 就绪），外部用 waitSession() 等待
async function answerPeer({ offerSdp, iceServers, infoHash, provider, peerId, log = () => {}, onClosed = () => {} }) {
	const pc = new RTCPeerConnection({ iceServers });
	// 入站连接的 ICE 打点前移：PeerSession 在 ondatachannel 后才构造，此前的 checking/failed 无人观测
	let terminal = null; // ICE/连接进入终态：waitSession 立刻失败，不再干等 20s
	pc.oniceconnectionstatechange = () => {
		const st = pc.iceConnectionState;
		log(`ICE 状态: ${st}`);
		if (st === 'failed' || st === 'disconnected' || st === 'closed') terminal = `ICE ${st}`;
	};
	pc.onconnectionstatechange = () => {
		log(`连接状态: ${pc.connectionState}`);
		if (pc.connectionState === 'failed' || pc.connectionState === 'closed') terminal = `连接 ${pc.connectionState}`;
	};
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
	logRemoteMdns(offerSdp, log); // 异步解析对方 *.local 候选，判断是否同网段（不阻塞后续流程）
	const answer = await pc.createAnswer();
	await pc.setLocalDescription(answer);
	const sdp = pc.localDescription && pc.localDescription.sdp;
	const local = summarizeCandidates(sdp);
	const remote = summarizeCandidates(offerSdp);
	log(`answer SDP ${(sdp || '').length}B 候选 ${local.count} 个（${local.brief}）offer候选 ${remote.count} 个（${remote.brief}）收集态=${pc.iceGatheringState}`);
	log(`本机候选：${local.addrs || '（无）'}`);
	log(`对方候选：${remote.addrs || '（无）'}`);
	if (!local.hasSrflx) {
		log('⚠️ 本机无 srflx/relay 候选：STUN/TURN 不可达，跨网入站必然打不通（需在 iceServers 配可用的 STUN/TURN）');
	}
	const waitSession = async (timeoutMs = 20000) => {
		const t0 = Date.now();
		while (!session) {
			if (terminal) {
				try { pc.close(); } catch (e) {} // 终态：立刻释放，别占着 20s 和 UDP 端口
				throw new Error(terminal);
			}
			if (Date.now() - t0 > timeoutMs) {
				try { pc.close(); } catch (e) {} // 打洞失败（ICE 未通）释放端口与会话，防泄漏
				throw new Error('等待入站通道超时');
			}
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
	const local = summarizeCandidates(sdp);
	log(`offer 候选 ${local.count} 个（${local.brief}）收集态=${pc.iceGatheringState}：${local.addrs || '（无）'}`);
	if (!local.hasSrflx) log('⚠️ 本机无 srflx/relay 候选：STUN/TURN 不可达（观众只能靠 prflx 自救）');
	const session = new PeerSession({ pc, dc, infoHash, provider, peerId, log });
	return { pc, dc, sdp, offerId: null, session };
}

module.exports = { PeerSession, answerPeer, createOfferPeer, initPeerProtocol, summarizeCandidates, selectedPairSummary, STATS, DC_LABEL, WEBRTC_MAX_MESSAGE_SIZE };
