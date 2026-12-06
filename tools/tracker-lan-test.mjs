// tracker-lan-test.mjs —— 验证 tracker 的「同源 IP 优先配对」
// 做法：同一台机器用两个网卡地址连同一个 tracker，制造两个不同的来源 IP：
//   127.0.0.1      → 代表「家宽 NAT 内」的一组（seeder + 局域网观众同 IP）
//   10.100.0.3     → 代表「跨网的另一组」（WireGuard 网卡地址）
// 期望：127.0.0.1 的两个 peer 互相配对（relay offer 打在 (same-ip) 上），
//       10.100.0.3 的 peer 因为没有同 IP 对端，只能落到随机兜底。
// 用法：先起 tracker（node tools/wt-tracker-lite.js），再 node tools/tracker-lan-test.mjs
const INFO = 'TESTLAN0000000000TEST';
const LOCAL = { url: 'ws://127.0.0.1:8100', ip: '127.0.0.1' };
const ALT = { url: 'ws://10.100.0.3:8100', ip: '10.100.0.3' };

const peers = {
	A: { ...LOCAL, id: '-TESTLAN-A-000000000' },
	B: { ...LOCAL, id: '-TESTLAN-B-000000000' },
	R: { ...ALT, id: '-TESTLAN-R-000000000' },
	S: { ...LOCAL, id: '-PM0400-SEEDlantest' },
};

const socks = {};
const got = { A: [], B: [], R: [], S: [] }; // 各 peer 收到的 offer_id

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
				if (msg.offer && msg.offer_id) (got[name] ||= []).push(msg.offer_id);
			});
			resolve();
		});
		ws.addEventListener('error', () => reject(new Error(`${name} 连接失败（${peers[name].url}）`)));
	});
}

const announce = (name, offers) =>
	socks[name].send(
		JSON.stringify({
			action: 'announce',
			info_hash: INFO,
			peer_id: peers[name].id,
			numwant: offers ? offers.length : 0,
			event: offers ? undefined : 'started',
			offers: offers ? offers.map((id) => ({ offer_id: id, offer: { type: 'offer', sdp: 'v=0' } })) : undefined,
		}),
	);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
	try {
		// 1) 先让 A、B 注册（同 IP 一侧），R 注册（不同 IP 一侧）
		await connect('A');
		await connect('B');
		await connect('R');
		announce('A');
		announce('B');
		announce('R');
		await wait(400);

		// 2) 同 IP 的 seeder 发 5 个 offer：应全部落在 A/B（同 IP），而不是 R
		await connect('S');
		announce('S', ['s1', 's2', 's3', 's4']);
		await wait(600);
		const sameIpTotal = got.A.length + got.B.length;
		const toRemote = got.R.length;
		console.log(`seeder（同 IP）发 4 个 offer → 同 IP 侧收到 ${sameIpTotal} 个（A=${got.A.length} B=${got.B.length}），跨网侧收到 ${toRemote} 个`);

		// 3) 跨网 peer R 发 4 个 offer：没有同 IP 对端 ⇒ 只能随机落在 A/B/S
		const before = { A: got.A.length, B: got.B.length };
		announce('R', ['r1', 'r2', 'r3']);
		await wait(600);
		const fallback = got.A.length - before.A + (got.B.length - before.B);
		console.log(`跨网 peer 发 3 个 offer → 随机兜底落到同 IP 侧 ${fallback} 个`);

		// 4) 同 IP 的观众发 offer：组内有 seeder ⇒ 应优先落到 seeder（而不是另一个同 IP 观众）
		const beforeS = got.S.length;
		const beforeBB = got.B.length;
		announce('A', ['a1', 'a2', 'a3']);
		await wait(600);
		const toSeeder = got.S.length - beforeS;
		const toOtherViewer = got.B.length - beforeBB;
		console.log(`同 IP 观众发 3 个 offer → 落到 seeder ${toSeeder} 个，落到同 IP 其他观众 ${toOtherViewer} 个`);

		const pass = sameIpTotal >= 3 && toRemote === 0 && fallback > 0 && toSeeder === 3;
		console.log('');
		console.log(pass ? 'PASS：同源 IP 优先，且同组内优先连 seeder' : 'FAIL：同源 IP / seeder 偏好未生效，检查 tracker 的 pickTarget');
		process.exit(pass ? 0 : 1);
	} catch (e) {
		console.error('测试失败：' + e.message);
		process.exit(1);
	}
})();
