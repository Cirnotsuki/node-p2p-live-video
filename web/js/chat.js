// chat.js —— 聊天室（独立 ES 模块：聊天挂了不影响观影）
// API 与生产 koa 完全兼容；消息 HTML 转义防注入；?api=<基址> 可覆盖聊天后端
const q = new URLSearchParams(location.search);
// 同机部署：聊天 API(3000) 与页面同服务器 ⇒ 主机从 location 派生；本地预览用 ?api 覆盖
const API_BASE = (q.get('api') || `${location.protocol}//${location.hostname}:3000`).replace(/\/$/, '');
// 在线观众数：复用本模块已有的 1s 轮询当心跳（服务端 server/lib/presence.js 按 vid 计数），
// 人数随 /messages 响应头 X-Viewers 返回，由本模块直接写进左侧 #viewerCount。
// 不额外发请求、不跨模块传事件；player.js 不再碰这个元素。
const VIEWER_ID = (() => {
	let v = localStorage.getItem('viewerId');
	if (!v) {
		v = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		localStorage.setItem('viewerId', v);
	}
	return v;
})();
const viewerCountEl = document.getElementById('viewerCount');
const unameEl = document.getElementById('uname');
const textEl = document.getElementById('text');
const listEl = document.getElementById('messageList');
unameEl.value = localStorage.getItem('uname') || '陆仁佳';
unameEl.addEventListener('blur', () => localStorage.setItem('uname', unameEl.value.trim()));

function esc(s) {
	const d = document.createElement('div');
	d.textContent = s;
	return d.innerHTML;
}
function fmt(ms) {
	const d = new Date(ms);
	return d.toLocaleString('zh-CN', { hour12: false });
}
// 滚动策略状态：仅消息数变化且用户贴近底部时自动跟随；
// 用户翻看历史（滚动条离底超阈值）时不打扰；自己发消息后强制回到底部
let lastCount = -1;
let forceScroll = false;
const NEAR_BOTTOM_PX = 40; // 滚动条距底部 40px 内视为「正在底部」
function isNearBottom() {
	return listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < NEAR_BOTTOM_PX;
}
function scrollToBottom() {
	listEl.scrollTop = listEl.scrollHeight;
}

async function loadMessages() {
	const midnight = new Date();
	midnight.setHours(0, 0, 0, 0);
	try {
		const res = await fetch(`${API_BASE}/messages?timestamp=${midnight.getTime()}&vid=${encodeURIComponent(VIEWER_ID)}`);

		const data = await res.json();
		const msgs = data.msgs || [];
		const viewerCount = Number(data.viewers) || 0;
		if (viewerCountEl) viewerCountEl.textContent = String(viewerCount);

		listEl.innerHTML =
			msgs.map((m) => `<div class="message"><strong>${esc(m.uname)}</strong><span class="dt">${fmt(m.datetime)}</span><div>${esc(m.text)}</div></div>`).join('') ||
			'<p style="color:#888">今天还没有消息</p>';
		// 仅「消息数变化」且（贴近底部 或 自己刚发消息）时自动滚到底；翻历史不被打扰
		if (msgs.length !== lastCount && (forceScroll || isNearBottom())) scrollToBottom();
		lastCount = msgs.length;
		forceScroll = false;
	} catch (e) {
		console.error(e);
		/* 聊天失败不影响观影 */
	}
}
async function sendText() {
	const text = textEl.value.trim();
	const uname = unameEl.value.trim();
	if (!uname || !text) return;
	try {
		const res = await fetch(`${API_BASE}/submit`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ uname, text }),
		});
		if (res.ok) {
			textEl.value = '';
			forceScroll = true; // 自己发消息：下次渲染强制回到底部
			loadMessages();
		}
	} catch (e) {
		/* 下次再发 */
	}
}
document.getElementById('sendBtn').addEventListener('click', sendText);
textEl.addEventListener('keydown', (e) => {
	if (e.key === 'Enter') sendText();
});
loadMessages();
setInterval(loadMessages, 1000);
