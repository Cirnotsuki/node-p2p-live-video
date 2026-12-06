// visitor-log.js —— 观众/客户端连入记录（独立日志文件夹 logs/visitors/，按天 JSONL）
// 设计（防刷屏）：
//   - 按 IP 聚合：内存累计每个 IP 的请求数/UA/最后路径，每 60s 落一条活跃快照；
//   - 新 IP 首次连入：立即落一条 connect 记录（连入登记，按天去重）；
//   - 超过 30 分钟无请求的 IP：从内存剔除（activity 行停止即视为会话结束）；
//   - 保留 30 天，自动清理旧文件。
// 判读：connect = 新观众连入；activity = 持续活跃（total 增长即在拉流/交互）。
const fs = require('fs/promises');
const path = require('path');

const RETENTION_DAYS = 30;
const FLUSH_MS = 60000;
const IDLE_DROP_MS = 30 * 60000;

let dir = null;
let currentDate = '';
const sessions = new Map(); // ip -> { first, last, count, ua, lastPath }
const seenToday = new Set(); // 今天已登记 connect 的 ip

const pad = (n) => String(n).padStart(2, '0');
const dayStamp = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
const stamp = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

async function rollover() {
	const today = dayStamp();
	if (today === currentDate) return;
	currentDate = today;
	await fs.mkdir(dir, { recursive: true }).catch(() => {});
	await pruneOld();
}

async function pruneOld() {
	try {
		const files = await fs.readdir(dir);
		const cutoff = Date.now() - RETENTION_DAYS * 86400000;
		for (const f of files) {
			if (!/^visitors-\d{8}\.jsonl$/.test(f)) continue;
			const d8 = f.match(/\d{8}/)[0];
			const t = Date.parse(`${d8.slice(0, 4)}-${d8.slice(4, 6)}-${d8.slice(6, 8)}T00:00:00`);
			if (t < cutoff) await fs.unlink(path.join(dir, f)).catch(() => {});
		}
	} catch (e) {
		/* 忽略 */
	}
}

async function append(obj) {
	await rollover();
	await fs.appendFile(path.join(dir, `visitors-${currentDate}.jsonl`), JSON.stringify({ ts: stamp(), ...obj }) + '\n', 'utf8').catch(() => {});
}

function initVisitorLog(folder) {
	dir = folder || path.join(__dirname, 'logs', 'visitors');
	rollover().then(() => console.log(`[visitors] 连入记录就绪 → ${dir}`));
}

// koa 中间件：每个 HTTP 请求按 IP 聚合；新 IP 立即登记 connect
function visitorMiddleware() {
	return async (ctx, next) => {
		const ip = ctx.ip || '';
		const isNew = !seenToday.has(ip);
		seenToday.add(ip);
		const start = Date.now();
		await next();
		const ua = (ctx.get('user-agent') || '').slice(0, 100);
		const rec = {
			ip,
			ua,
			method: ctx.method,
			path: ctx.path.slice(0, 120),
			status: ctx.status,
			ms: Date.now() - start,
		};
		if (isNew) append({ type: 'connect', ...rec }).catch(() => {});
		const s = sessions.get(ip) || { first: start, count: 0, ua };
		s.last = Date.now();
		s.count++;
		s.ua = ua;
		s.lastPath = ctx.path;
		sessions.set(ip, s);
	};
}

// 每 60s 落盘活跃快照（窗口内有新增请求的 IP 才落，避免轮询刷屏）
setInterval(() => {
	if (!dir) return;
	const now = Date.now();
	for (const [ip, s] of sessions) {
		if (now - s.last > IDLE_DROP_MS) {
			sessions.delete(ip);
			continue;
		}
		append({
			type: 'activity',
			ts: s.last,
			ip,
			ua: s.ua,
			total: s.count,
			lastPath: s.lastPath,
		}).catch(() => {});
	}
}, FLUSH_MS);

// 在线访客快照（供 /viewers 之类的接口用）：
// 口径 = 最近 activeMs 内有过请求的来源 IP 数。注意按 IP 聚合 ⇒ 同一 NAT 后多个观众算 1 个，
// 所以它适合「有多少路来客」，精确到浏览器会话请用 lib/presence.js 的 per-vid 计数。
function snapshot(activeMs = 15000) {
	const now = Date.now();
	const active = [];
	for (const [ip, s] of sessions) {
		if (now - s.last <= activeMs) active.push({ ip, ua: s.ua, last: s.last, count: s.count });
	}
	return { activeCount: active.length, active };
}

module.exports = { initVisitorLog, visitorMiddleware, snapshot };
