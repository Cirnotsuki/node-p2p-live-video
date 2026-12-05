// ice-probe.js —— ICE 候选探针（诊断用，零副作用）
// 用 seeder 配置里的 iceServers 真跑一次收集，打印候选类型与地址。
// 判读：没有 srflx/relay = 本机到 STUN/TURN 不可达 ⇒ 外部观众永远打不进来（入站全灭）。
// 用法：node tools/ice-probe.js [config.js 路径]   （默认 lab/config.js）
const path = require('path');
const { RTCPeerConnection } = require('werift');

const cfgPath = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..', 'config.js');
const CFG = require(cfgPath);

const sets = {
  'seeder 配置': CFG.seeder && CFG.seeder.iceServers,
  '观众页 p2pml 默认（Google + Cloudflare）': [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:19302' },
  ],
};

async function probe(name, iceServers) {
  const t0 = Date.now();
  const pc = new RTCPeerConnection({ iceServers });
  pc.createDataChannel('probe');
  await pc.setLocalDescription(await pc.createOffer());
  while (pc.iceGatheringState !== 'complete' && Date.now() - t0 < 10000) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const sdp = (pc.localDescription && pc.localDescription.sdp) || '';
  const lines = sdp.match(/a=candidate:[^\r\n]*/g) || [];
  const types = {};
  const addrs = [];
  for (const l of lines) {
    const t = (l.match(/\styp\s+(\S+)/) || [])[1] || '?';
    const a = l.match(/candidate:\S+\s+\d+\s+(\S+)\s+\d+\s+(\S+)\s+(\d+)/);
    types[t] = (types[t] || 0) + 1;
    if (a) addrs.push(`${t}=${a[2]}:${a[3]}/${a[1]}`);
  }
  const srflx = (types.srflx || 0) + (types.relay || 0);
  console.log(`[${name}] gathering=${pc.iceGatheringState} 用时=${Date.now() - t0}ms 候选=${lines.length} 类型：${Object.entries(types).map(([k, v]) => `${k}×${v}`).join(' ') || '（无）'}`);
  for (const a of addrs.slice(0, 8)) console.log(`  - ${a}`);
  console.log(`  判决：${srflx ? `有 ${srflx} 个 srflx/relay（STUN/TURN 可达）` : '无 srflx/relay ⇒ STUN/TURN 不可达'}`);
  try { pc.close(); } catch (e) { /* 忽略 */ }
}

(async () => {
  for (const [name, servers] of Object.entries(sets)) {
    if (!servers || !servers.length) { console.log(`[${name}] 配置为空，跳过`); continue; }
    try { await probe(name, servers); } catch (e) { console.error(`[${name}] 失败：${e.message}`); }
  }
  process.exit(0);
})();
