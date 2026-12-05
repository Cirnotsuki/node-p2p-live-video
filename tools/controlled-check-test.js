// controlled-check-test.js —— 判定 werift 作为「应答方（controlled）」是否主动发 ICE 探测
// 做法：伪造一份 offer，把对方候选指向本脚本自己的 UDP socket，然后让 seeder 的 answerPeer 去应答。
// 若 socket 收到 STUN Binding Request ⇒ 应答方会主动打洞（入站失败只能是 NAT 过滤 → 上 TURN）。
// 若一个包都没有 ⇒ 应答方只在「收到对方探测」后才动（入站天生依赖对方先打进来）。
// 用法：node tools/controlled-check-test.js
const dgram = require('dgram');
const crypto = require('crypto');
const path = require('path');

const seederLib = path.resolve(__dirname, '..', 'seeder', 'lib', 'peer-session.js');
const { answerPeer, initPeerProtocol } = require(seederLib);

const hex = crypto.randomBytes(32).toString('hex').match(/.{2}/g).join(':');
const ufrag = crypto.randomBytes(4).toString('hex');
const pwd = crypto.randomBytes(12).toString('hex');

function buildOffer(port) {
	return [
		'v=0',
		'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
		's=-',
		't=0 0',
		'a=group:BUNDLE 0',
		'a=msid-semantic: WMS',
		'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
		'c=IN IP4 127.0.0.1',
		`a=candidate:1 1 udp 2130706431 127.0.0.1 ${port} typ host generation 0`,
		`a=ice-ufrag:${ufrag}`,
		`a=ice-pwd:${pwd}`,
		'a=ice-options:trickle',
		`a=fingerprint:sha-256 ${hex}`,
		'a=setup:actpass',
		'a=mid:0',
		'a=sctp-port:5000',
		'a=max-message-size:65536',
		'',
	].join('\r\n');
}

(async () => {
	await initPeerProtocol();
	const sock = dgram.createSocket('udp4');
	let packets = 0;
	const senders = new Set();
	sock.on('message', (buf, rinfo) => {
		packets++;
		senders.add(`${rinfo.address}:${rinfo.port}`);
		if (packets <= 3) console.log(`  收到 ${buf.length}B 来自 ${rinfo.address}:${rinfo.port}（STUN type=${buf.readUInt16BE(0).toString(16)}）`);
	});
	await new Promise((r) => sock.bind(0, '127.0.0.1', r));

	const made = await answerPeer({
		offerSdp: buildOffer(sock.address().port),
		iceServers: [],
		infoHash: '0S8LjGyqMInyE+fZw6WK',
		provider: { list: async () => [], read: async () => null },
		peerId: '-PM0400-SEEDtest',
		log: (m) => console.log(`  [answerer] ${m}`),
	});
	console.log(`answer 已生成（${made.sdp.length}B），等 4 秒看对方候选 ${sock.address().address}:${sock.address().port} 收不收得到探测…`);

	// 顺便回答：ICE 有没有真的发起（stats 里 pair 的 state）
	setTimeout(async () => {
		try {
			const stats = await made.pc.getStats();
			const pairs = [...stats.values()].filter((s) => s.type === 'candidate-pair' || s.type === 'transport');
			for (const p of pairs.slice(0, 6)) console.log(`  stats ${p.type}: ${p.state || p.dtlsState || ''} ${p.nominated === undefined ? '' : 'nominated=' + p.nominated}`);
		} catch (e) {
			console.log(`  stats 取不到：${e.message}`);
		}
	}, 3000);

	setTimeout(() => {
		console.log(`\n结果：4 秒内收到 ${packets} 个包（来源 ${[...senders].join(' , ') || '无'}）`);
		console.log(packets > 0 ? '判决：应答方会主动发探测 ⇒ 入站失败是网络侧（NAT 过滤/对称），只能靠 TURN。' : '判决：应答方完全没发探测 ⇒ 入站要靠对方先打进来，单向 NAT 下必然全灭。');
		try { made.pc.close(); } catch (e) {}
		sock.close();
		process.exit(0);
	}, 4000);
})();
