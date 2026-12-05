// chat.js —— 聊天室（独立 ES 模块：聊天挂了不影响观影）
// API 与生产 koa 完全兼容；消息 HTML 转义防注入；?api=<基址> 可覆盖聊天后端
const q = new URLSearchParams(location.search);
// 同机部署：聊天 API(3000) 与页面同服务器 ⇒ 主机从 location 派生；本地预览用 ?api 覆盖
const API_BASE = (q.get('api') || `${location.protocol}//${location.hostname}:3000`).replace(/\/$/, '');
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

async function loadMessages() {
	const midnight = new Date();
	midnight.setHours(0, 0, 0, 0);
	try {
		const res = await fetch(`${API_BASE}/messages?timestamp=${midnight.getTime()}`);
		const msgs = await res.json();
		listEl.innerHTML =
			msgs.map((m) => `<div class="message"><strong>${esc(m.uname)}</strong><span class="dt">${fmt(m.datetime)}</span><div>${esc(m.text)}</div></div>`).join('') ||
			'<p style="color:#888">今天还没有消息</p>';
		listEl.scrollTop = listEl.scrollHeight;
	} catch (e) {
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
