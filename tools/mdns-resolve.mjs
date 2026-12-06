// mdns-resolve.mjs —— 解析一个 mDNS 主机名（Chrome 隐私候选里的 *.local），判断设备是否在本网段
// 用法：node tools/mdns-resolve.mjs <name.local> [等待毫秒]
import mdnsp from 'multicast-dns';

const name = (process.argv[2] || '').toLowerCase();
const waitMs = Number(process.argv[3] || 4000);
if (!name.endsWith('.local')) {
	console.error('用法：node tools/mdns-resolve.mjs <name.local> [毫秒]');
	process.exit(2);
}

const mdns = mdnsp();
let answers = 0;
mdns.on('response', (res) => {
	for (const a of res.answers || []) {
		if (String(a.name).toLowerCase() === name) {
			answers++;
			console.log(`命中 ${a.name} ${a.type} → ${a.type === 'A' ? a.data : Buffer.isBuffer(a.data) ? a.data.toString('hex') : JSON.stringify(a.data)}`);
		}
	}
});
mdns.on('error', (e) => console.log('mDNS 错误：' + e.message));

console.log(`查询 ${name}，最多等 ${waitMs}ms ...`);
mdns.query({ questions: [{ name, type: 'A' }] });
// 再补一次（首包容易丢）
setTimeout(() => mdns.query({ questions: [{ name, type: 'A' }] }), 800);

setTimeout(() => {
	console.log(answers ? `发现 ${answers} 条应答 ⇒ 设备在同一局域网` : '没有应答 ⇒ 该名字不在本局域网（或设备已关闭）');
	mdns.destroy();
	process.exit(answers ? 0 : 1);
}, waitMs);
