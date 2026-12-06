// presence.js —— 在线观众计数（服务端口径）
// 为什么不用播放器的 peerCount：peerCount 是「已建立 P2P 连接的观众数」，
// 某个观众没连上任何 peer 时不计入、观众之间互连时又会重复计数，
// 所以它既可能少于页面人数，也可能多于页面人数。
//
// 这里的口径：观众页会每秒轮询 chat 的 /messages（chat.js 里 setInterval 1s），
// 把该轮询当作 presence 心跳；请求带 x-viewer-id（浏览器 localStorage 持久化），
// TTL 内出现过就算在线。服务端只数「活着的浏览器会话」，因此天然排除 seeder。
const TTL_MS = 8000; // 心跳 1s，8s 未见即判离线（容忍一次丢包/切后台）

const online = new Map(); // viewerId -> lastSeenMs

function touch(id) {
	if (!id) return;
	online.set(String(id), Date.now());
}

function count() {
	const now = Date.now();
	for (const [id, t] of online) {
		if (now - t > TTL_MS) online.delete(id);
	}
	return online.size;
}

module.exports = { touch, count, TTL_MS };
