// lan-viewer-probe.mjs —— 假观众探针：在本机模拟一台浏览器，走云端 tracker 去连 seeder
// 用途：本机与推流机同网段，若这里能连上，说明「同网段到 seeder」这条链路是通的，问题在手机侧（mDNS/AP 隔离/浏览器）；
//       若这里也连不上，说明 seeder 那台的入站（防火墙/代码版本）有问题。
// 用法：node tools/lan-viewer-probe.mjs [trackerUrl] [infoHash] [秒]
import { RTCPeerConnection } from 'werift';

const url = process.argv[2] || 'ws://114.132.229.184:8100';
const infoHash = process.argv[3] || '0S8LjGyqMInyE+fZw6WK';
const seconds = Number(process.argv[4] || 40);
const myId = `-PROBE0-${Math.random().toString(36).slice(2, 11)}`;

const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const log = (m) => console.log(`[${ts()}] ${m}`);

const peers = new Map(); // pcKey -> { pc, dc, label, state }
const pending = new Map(); // offer_id -> { pc, dc, label }

function pairSummary(pc) {
	try {
		const t = (pc.dtlsTransports || [])[0];
		const p = t && t.iceTransport && t.iceTransport.getSelectedCandidatePair && t.iceTransport.getSelectedCandidatePair();
		if (!p) return null;
		const f = (c) => `${c.type}=${c.host || c.address}:${c.port}/${c.protocol || 'udp'}`;
		return `${f(p.local)} ↔ ${f(p.remote)}`;
	} catch (e) {
		return null;
	}
}

function watchPc(key, pc, dc, label) {
	pc.oniceconnectionstatechange = () => {
		const st = pc.iceConnectionState;
		log(`${label} ICE=${st}`);
		if (st === 'connected' || st === 'completed') {
			const pair = pairSummary(pc);
			log(`${label} 选中路径 ${pair || '（取不到）'}`);
		}
	};
	pc.onconnectionstatechange = () => log(`${label} 连接态=${pc.connectionState}`);
	if (dc) {
		let msgs = 0;
		dc.addEventListener('open', () => log(`${label} ✅ DataChannel 打开`));
		dc.addEventListener('close', () => log(`${label} DataChannel 关闭（收过 ${msgs} 条消息）`));
		// 关键判据：seeder 连上后会不会主动发 kind 0（漏发就是旧代码）
		dc.addEventListener('message', (ev) => {
			msgs++;
			if (msgs <= 3) {
				let size = 0;
				try {
					size = ev.data && (ev.data.byteLength || ev.data.length) || 0;
				} catch (e) {
					/* ignore */
				}
				log(`${label} 收到消息 #${msgs}：${size}B`);
			}
		});
	}
	peers.set(key, { pc, dc, label });
}

const ws = new WebSocket(url);
let offerSeq = 0;

ws.addEventListener('open', () => {
	log(`已连 tracker（${url}），伪装观众 ${myId}`);
	ws.send(JSON.stringify({ action: 'announce', info_hash: infoHash, peer_id: myId, numwant: 0, event: 'started' }));

	// 我们的 offer：每 4 秒发一批，制造「观众主动找种子」的场景
	const timer = setInterval(() => {
		offerSeq++;
		const offerId = `${myId}-o${offerSeq}`;
		const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
		const dc = pc.createDataChannel('webtorrent');
		watchPc(offerId, pc, dc, `out#${offerSeq}`);
		pending.set(offerId, { pc, dc, label: `out#${offerSeq}` });
		(async () => {
			const offer = await pc.createOffer();
			await pc.setLocalDescription(offer);
			ws.send(
				JSON.stringify({
					action: 'announce',
					info_hash: infoHash,
					peer_id: myId,
					numwant: 1,
					offers: [{ offer_id: offerId, offer: { type: 'offer', sdp: pc.localDescription.sdp } }],
				}),
			);
		})().catch((e) => log(`生成 offer 失败：${e.message}`));
	}, 4000);
	timer.unref?.();
});

ws.addEventListener('message', (ev) => {
	let msg;
	try {
		msg = JSON.parse(ev.data);
	} catch (e) {
		return;
	}
	// 1) 有人给我们发 offer（seeder 或别的观众）→ 应答
	if (msg.offer && msg.offer_id && msg.peer_id) {
		const label = `in#${msg.offer_id.slice(-4)}`;
		const isSeeder = String(msg.peer_id).startsWith('-PM0400-SEED');
		log(`收到 offer（来自 ${msg.peer_id}${isSeeder ? '，这是 seeder' : ''}）`);
		const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
		let dc = null;
		pc.ondatachannel = (e) => {
			dc = (e && e.channel) || e;
			watchPc(label, pc, dc, label);
		};
		watchPc(label, pc, dc, label);
		(async () => {
			await pc.setRemoteDescription({ type: 'offer', sdp: msg.offer.sdp });
			const answer = await pc.createAnswer();
			await pc.setLocalDescription(answer);
			ws.send(
				JSON.stringify({
					action: 'announce',
					info_hash: infoHash,
					peer_id: myId,
					to_peer_id: msg.peer_id,
					offer_id: msg.offer_id,
					answer: { type: 'answer', sdp: pc.localDescription.sdp },
				}),
			);
			log(`${label} 已回 answer（${pc.localDescription.sdp.length}B）`);
		})().catch((e) => log(`${label} 应答失败：${e.message}`));
	}
	// 2) 有人回答我们的 offer
	if (msg.answer && msg.offer_id) {
		const p = pending.get(msg.offer_id);
		if (!p) return;
		pending.delete(msg.offer_id);
		const isSeeder = String(msg.peer_id || '').startsWith('-PM0400-SEED');
		log(`收到 answer（来自 ${msg.peer_id}${isSeeder ? '，这是 seeder' : ''}）→ 设远端`);
		p.pc.setRemoteDescription({ type: 'answer', sdp: msg.answer.sdp }).catch((e) => log(`设远端失败：${e.message}`));
	}
});

setTimeout(() => {
	const list = [...peers.values()];
	const open = list.filter((x) => x.dc && x.dc.readyState === 'open').length;
	const connected = list.filter((x) => x.pc.connectionState === 'connected' || x.pc.iceConnectionState === 'connected').length;
	log(`结束：建立 ${list.length} 个 PC，ICE 连通 ${connected} 个，DataChannel 打开 ${open} 个`);
	console.log(connected > 0 ? '结论：同网段到 seeder 的链路可用（问题在手机侧）' : '结论：同网段也连不上（问题在 seeder 那台机器）');
	process.exit(0);
}, seconds * 1000);
