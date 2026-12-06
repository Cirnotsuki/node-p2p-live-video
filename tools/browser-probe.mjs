// browser-probe.mjs —— 用无头 Chrome（CDP）打开云端观众页，把页面自己的日志抓回来
// 用途：验证「同网段的另一台电脑用真实浏览器打开页面，能不能连上 seeder」
// 用法：node tools/browser-probe.mjs [页面URL] [秒] [调试端口]
// 前置：Chrome 已用 --remote-debugging-port=<端口> 启动
const pageUrl = process.argv[2] || 'http://114.132.229.184/';
const seconds = Number(process.argv[3] || 40);
const port = Number(process.argv[4] || 9223);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targets() {
	const res = await fetch(`http://127.0.0.1:${port}/json/list`);
	return res.json();
}

(async () => {
	// 等调试端口就绪
	let list = null;
	for (let i = 0; i < 20; i++) {
		try {
			list = await targets();
			break;
		} catch (e) {
			await sleep(500);
		}
	}
	if (!list) {
		console.error('连不上 Chrome 调试端口');
		process.exit(1);
	}
	const page = list.find((t) => t.type === 'page' && t.url.startsWith('http')) || list.find((t) => t.type === 'page');
	if (!page) {
		console.error('没有页面 target');
		process.exit(1);
	}
	console.log(`页面：${page.url}`);

	const ws = new WebSocket(page.webSocketDebuggerUrl);
	let id = 0;
	const waiting = new Map();
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const mid = ++id;
			waiting.set(mid, { resolve, reject });
			ws.send(JSON.stringify({ id: mid, method, params }));
		});

	const consoleLines = [];
	ws.addEventListener('message', (ev) => {
		let msg;
		try {
			msg = JSON.parse(ev.data);
		} catch (e) {
			return;
		}
		if (msg.id && waiting.has(msg.id)) {
			const w = waiting.get(msg.id);
			waiting.delete(msg.id);
			if (msg.error) w.reject(new Error(msg.error.message));
			else w.resolve(msg.result);
			return;
		}
		if (msg.method === 'Runtime.consoleAPICalled') {
			const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
			consoleLines.push(`[console.${msg.params.type}] ${text}`);
		}
		if (msg.method === 'Log.entryAdded') {
			consoleLines.push(`[log.${msg.params.entry.level}] ${msg.params.entry.text}`);
		}
		if (msg.method === 'Runtime.exceptionThrown') {
			consoleLines.push(`[exception] ${msg.params.exceptionDetails?.text || ''}`);
		}
	});

	await new Promise((resolve) => ws.addEventListener('open', resolve));
	await send('Runtime.enable');
	await send('Log.enable');
	await send('Network.enable');
	await send('Page.enable');
	// 主动导航（无头启动时可能停在 about:blank）
	const nav = await send('Page.navigate', { url: pageUrl });
	console.log(`Page.navigate → ${JSON.stringify(nav)}`);
	await sleep(1500);
	const info = await send('Runtime.evaluate', {
		expression: `JSON.stringify({ready:document.readyState,title:document.title,url:location.href,len:(document.body&&document.body.innerText||'').length,ids:[...document.querySelectorAll('[id]')].map(e=>e.id).slice(0,20)})`,
		returnByValue: true,
	});
	console.log(`页面信息：${info.result?.value}`);
	console.log(`已导航到 ${pageUrl}，等 ${seconds}s 让页面跑 P2P ...`);
	await sleep(seconds * 1000);

	const readEl = async (sel) => {
		const r = await send('Runtime.evaluate', {
			expression: `(document.querySelector(${JSON.stringify(sel)})||{}).textContent || ''`,
			returnByValue: true,
		});
		return r.result?.value || '';
	};
	const status = await readEl('#status');
	const stats = await readEl('#stats');
	const peers = await readEl('#viewerCount').catch(() => '');

	console.log('\n===== 状态栏 =====');
	console.log(status.trim() || '（空）');
	console.log('\n===== 页面日志（尾部 25 行）=====');
	console.log(stats.trim().split(/\r?\n/).slice(-25).join('\n') || '（空）');
	if (peers.trim()) console.log(`\n观众数（#viewerCount）: ${peers.trim()}`);
	if (consoleLines.length) {
		console.log('\n===== 控制台（尾部 15 条）=====');
		console.log(consoleLines.slice(-15).join('\n'));
	}
	try {
		ws.close();
	} catch (e) {
		/* ignore */
	}
	process.exit(0);
})();
