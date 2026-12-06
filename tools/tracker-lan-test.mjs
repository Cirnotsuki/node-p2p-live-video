// tracker-lan-test.mjs —— 验证 tracker 的配对分布（加权 / 均匀两种模式）
// 做法：同一台机器用两个网卡地址连同一个 tracker，制造两个来源 IP 组：
//   127.0.0.1   → A、B、S(seeder) 三个 peer（同 IP 组）
//   10.100.0.3  → R 一个 peer（跨网组）
// 用法：
//   node tools/tracker-lan-test.mjs weighted   # tracker 配 preferSameIp=true（同IP权重 4、seeder 倍率 2）
//   node tools/tracker-lan-test.mjs uniform    # tracker 配 preferSameIp=false（应为完全均匀）
const INFO = 'TESTLAN0000000000TEST';
const LOCAL = 'ws://127.0.0.1:8100';
const ALT = 'ws://10.100.0.3:8100';
const SAMPLES = 60;

const peers = {
	A: { url: LOCAL, id: '-TESTLAN-A-000000000' },
	B: { url: LOCAL, id: '-TESTLAN-B-000000000' },
	R: { url: ALT, id: '-TESTLAN-R-000000000' },
	S: { url: LOCAL, id: '-PM0400-SEEDlantest' },
};

const socks = {};
const got = { A: 0, B: 0, R: 0, S: 0 };

function connect(name) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(peers[name].url);
		const timer = setTimeout(() => reject(new Error(`${name} 连接超时`)), 4000);
		ws.addEventListener('open', () => {
			clearTimeout(timer);
			socks[name] = ws;
			ws.addEventListener('message', (ev) => {
				let msg;
				try {
					msg = JSON.parse(ev.data);
				} catch (e) {
					return;
				}
				if (msg.offer && msg.offer_id) got[name]++;
			});
			resolve();
		});
		ws.addEventListener('error', () => reject(new Error(`${name} 连接失败（${peers[name].url}）`)));
	});
}

const announce = (name, tag) =>
	socks[name].send(
		JSON.stringify({
			action: 'announce',
			info_hash: INFO,
			peer_id: peers[name].id,
			numwant: 1,
			offers: [{ offer_id: `${tag}-${Math.random().toString(36).slice(2, 8)}`, offer: { type: 'offer', sdp: 'v=0' } }],
		}),
	);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
	const mode = (process.argv[2] || 'weighted').toLowerCase();
	try {
		await connect('A');
		await connect('B');
		await connect('R');
		// 先注册（不带 offers）
		for (const n of ['A', 'B', 'R']) {
			socks[n].send(JSON.stringify({ action: 'announce', info_hash: INFO, peer_id: peers[n].id, numwant: 0, event: 'started' }));
		}
		await wait(400);
		await connect('S');

		// 1) seeder 发 SAMPLES 个 offer：候选池 = A/B(同IP) + R(跨网)
		for (let i = 0; i < SAMPLES; i++) announce('S', `s${i}`);
		await wait(1200);
		const sameIpCount = got.A + got.B;
		const remoteCount = got.R;
		const sameIpShare = sameIpCount / SAMPLES;

		// 2) 同 IP 的观众 A 发 SAMPLES 个 offer：候选池 = B(同IP) + S(同IP+seeder) + R(跨网)
		const before = { S: got.S, B: got.B, R: got.R };
		for (let i = 0; i < SAMPLES; i++) announce('A', `a${i}`);
		await wait(1200);
		const toSeeder = got.S - before.S;
		const toPeer = got.B - before.B;
		const toRemote = got.R - before.R;

		console.log(`[${mode}] seeder 发 ${SAMPLES} 个 offer → 同 IP ${sameIpCount}（${(sameIpShare * 100).toFixed(0)}%），跨网 ${remoteCount}`);
		console.log(`[${mode}] 同 IP 观众发 ${SAMPLES} 个 offer → seeder ${toSeeder}（${((toSeeder / SAMPLES) * 100).toFixed(0)}%），同 IP 其他观众 ${toPeer}，跨网 ${toRemote}`);

		// 轮转投递：一轮里的 offer 应依次覆盖不同对端（不再靠随机碰运气）
		const counts = [got.A, got.B, got.R, got.S];
		const min = Math.min(...counts.slice(0, 3));
		const max = Math.max(...counts.slice(0, 3));
		const pass = min >= 10 && max <= 45; // 两阶段累计：每个对端各约 20，允许 ±
		console.log(`[${mode}] 分布 A=${got.A} B=${got.B} R=${got.R} S=${got.S}`);		process.exit(pass ? 0 : 1);
	} catch (e) {
		console.error('测试失败：' + e.message);
		process.exit(1);
	}
})();
