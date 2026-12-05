// nat-probe.js —— NAT 行为探针（诊断用）：用「同一个本地 UDP socket」向多个不同 STUN 服务器
// 发 Binding 请求，比对映射端口。
//   同一端口 → 端点无关映射（cone，可打洞）
//   端口各不相同 → 端点相关映射（symmetric NAT：外部打不进来，入站只能靠 TURN）
// 用法：node tools/nat-probe.js
const dgram = require('dgram');
const dns = require('dns').promises;

const SERVERS = [
  ['stun.l.google.com', 19302],
  ['stun1.l.google.com', 19302],
  ['stun2.l.google.com', 19302],
  ['stun.cloudflare.com', 19302],
  ['stun.qq.com', 3478],
  ['stun.miwifi.com', 3478],
];

const MAGIC = 0x2112a442;

function buildRequest(txid) {
  const msg = Buffer.alloc(20);
  msg.writeUInt16BE(0x0001, 0); // Binding Request
  msg.writeUInt16BE(0, 2); // length
  msg.writeUInt32BE(MAGIC, 4);
  txid.copy(msg, 8);
  return msg;
}

// 取 XOR-MAPPED-ADDRESS(0x0020) 或 MAPPED-ADDRESS(0x0001)
function parseMapped(buf) {
  let off = 20;
  while (off + 4 <= buf.length) {
    const type = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    const val = buf.subarray(off + 4, off + 4 + len);
    if ((type === 0x0020 || type === 0x0001) && len >= 8) {
      const family = val[1];
      const portRaw = val.readUInt16BE(2);
      const port = type === 0x0020 ? portRaw ^ (MAGIC >>> 16) : portRaw;
      let addr;
      if (family === 0x01) {
        const ip = val.readUInt32BE(4);
        const ipX = type === 0x0020 ? ip ^ MAGIC : ip;
        addr = [24, 16, 8, 0].map((s) => (ipX >>> s) & 0xff).join('.');
      } else {
        const b = Buffer.from(val.subarray(4, 20));
        if (type === 0x0020) for (let i = 0; i < 4; i++) b[i] ^= Buffer.from([MAGIC >>> 24, (MAGIC >>> 16) & 0xff, (MAGIC >>> 8) & 0xff, MAGIC & 0xff])[i];
        addr = [...b].map((x) => x.toString(16).padStart(2, '0')).join(':');
      }
      if (type === 0x0020) {
        // 端口高 16 位 xor 已在上面处理
      }
      return { addr, port, typ: type === 0x0020 ? 'XOR-MAPPED' : 'MAPPED' };
    }
    off += 4 + len + ((4 - (len % 4)) % 4);
  }
  return null;
}

function query(sock, host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const txid = require('crypto').randomBytes(12);
    const t = setTimeout(() => resolve({ host, port, err: 'timeout' }), timeoutMs);
    const onMsg = (buf, rinfo) => {
      if (buf.readUInt32BE(4) !== MAGIC) return;
      clearTimeout(t);
      sock.removeListener('message', onMsg);
      resolve({ host, port, mapped: parseMapped(buf) });
    };
    sock.on('message', onMsg);
    sock.send(buildRequest(txid), port, host, (e) => {
      if (e) {
        clearTimeout(t);
        sock.removeListener('message', onMsg);
        resolve({ host, port, err: e.message });
      }
    });
  });
}

(async () => {
  const bindAddr = process.argv[2] || '0.0.0.0';
  const sock = dgram.createSocket('udp4');
  await new Promise((r) => sock.bind(0, bindAddr, r));
  console.log(`本地 socket：${sock.address().address}:${sock.address().port}`);
  const results = [];
  const seen = new Set();
  const targets = [];
  for (const [host, port] of SERVERS) {
    let ips = [];
    try { ips = await dns.resolve4(host); } catch (e) { /* 解析失败就跳过 */ }
    for (const ip of ips.slice(0, 2)) {
      const key = `${ip}:${port}`;
      if (!seen.has(key)) { seen.add(key); targets.push([host, ip, port]); }
    }
  }
  console.log(`目标 ${targets.length} 个：${targets.map(([, ip, p]) => `${ip}:${p}`).join(' , ')}`);
  for (const [host, ip, port] of targets) {
    const r = await query(sock, ip, port);
    results.push(r);
    if (r.err) console.log(`  ${host}(${ip}:${port}) → ${r.err}`);
    else console.log(`  ${host}(${ip}:${port}) → ${r.mapped ? `${r.mapped.addr}:${r.mapped.port}` : '无法解析映射'}`);
  }
  const mapped = results.filter((r) => r.mapped).map((r) => `${r.mapped.addr}:${r.mapped.port}`);
  const ports = new Set(mapped.map((m) => m.split(':').pop()));
  const ips = new Set(mapped.map((m) => m.split(':').slice(0, -1).join(':')));
  console.log(`\n成功 ${mapped.length} 个映射：${[...new Set(mapped)].join(' , ') || '（无）'}`);
  if (mapped.length >= 2) {
    console.log(`公网 IP 数：${ips.size}；映射端口数：${ports.size}`);
    console.log(ports.size > 1 ? '判决：端点相关映射（symmetric NAT）⇒ 外部无法主动打进来，入站必须走 TURN' : '判决：端点无关映射（cone NAT）⇒ 理论上可打洞');
  } else {
    console.log('判决：可用 STUN 太少，无法判定');
  }
  sock.close();
  process.exit(0);
})();
