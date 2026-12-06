// swarm-peek.mjs —— 探一下云端 swarm 里有哪些 peer（用 answer 里的 peer_id 反推）
// 原理：tracker 会把我们的 offer 随机投给同 swarm 的其他 peer；对方（浏览器/seeder）回 answer 时会带自己的 peer_id。
// 因此发一批 offer、收集 answer，就能看到对端的 peerId —— seeder 的 peerId 以 -PM0400-SEED 开头，可据此数种子数量。
// 用法：node tools/swarm-peek.mjs [trackerUrl] [infoHash] [秒]
const url = process.argv[2] || 'ws://114.132.229.184:8100';
const infoHash = process.argv[3] || '0S8LjGyqMInyE+fZw6WK';
const seconds = Number(process.argv[4] || 12);

const myId = `-PEEK00-${Math.random().toString(36).slice(2, 12)}`;
const seenAnswers = new Map(); // peerId -> 次数
const seenOffers = new Map(); // peerId -> 次数

const ws = new WebSocket(url);
let sent = 0;

ws.addEventListener('open', () => {
	console.log(`已连 ${url}（伪装 peer ${myId}）`);
	ws.send(JSON.stringify({ action: 'announce', info_hash: infoHash, peer_id: myId, numwant: 0, event: 'started' }));
	// 分批发 offer，让 tracker 多轮随机投递
	const timer = setInterval(() => {
		if (sent >= 10) {
			clearInterval(timer);
			return;
		}
		sent++;
		ws.send(
			JSON.stringify({
				action: 'announce',
				info_hash: infoHash,
				peer_id: myId,
				numwant: 1,
				offers: [{ offer_id: `peek-${sent}`, offer: { type: 'offer', sdp: 'v=0' } }],
			}),
		);
	}, 400);
});

ws.addEventListener('message', (ev) => {
	let msg;
	try {
		msg = JSON.parse(ev.data);
	} catch (e) {
		return;
	}
	if (msg.answer && msg.peer_id) seenAnswers.set(msg.peer_id, (seenAnswers.get(msg.peer_id) || 0) + 1);
	if (msg.offer && msg.peer_id) seenOffers.set(msg.peer_id, (seenOffers.get(msg.peer_id) || 0) + 1);
});

ws.addEventListener('error', () => {
	console.log('连接 tracker 失败');
	process.exit(1);
});

setTimeout(() => {
	const show = (m) => [...m.entries()].map(([id, n]) => `${id}${id.startsWith('-PM0400-SEED') ? '（seeder）' : ''}×${n}`).join(' , ') || '（无）';
	console.log(`\n发出 offer ${sent} 个`);
	console.log(`收到 answer 的对端：${show(seenAnswers)}`);
	console.log(`收到 offer 的对端：${show(seenOffers)}`);
	const seeders = new Set([...seenAnswers.keys(), ...seenOffers.keys()].filter((id) => id.startsWith('-PM0400-SEED')));
	console.log(`\n识别到 seeder ${seeders.size} 个：${[...seeders].join(' , ') || '（无）'}`);
	try {
		ws.close();
	} catch (e) {
		/* ignore */
	}
	process.exit(0);
}, seconds * 1000);
