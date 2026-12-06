// wt-tracker-lite.js —— 零依赖的 WebTorrent Tracker（信令中继），替代 npm 装不上的 wt-tracker
//
// 为什么有它：wt-tracker@0.0.1 依赖 github:uNetworking/uWebSockets.js（SSH git 依赖），
// `npm i wt-tracker` 在本机必失败；且仓库里的 uWebSockets.js v17.4.0 只带 ABI ≤83（Node ≤14）的
// 预编译二进制，跑不了本机 Node 24。故用 Node 内置模块（http + crypto）自实现信令中继：
// 协议面只覆盖 p2pml/WebTorrent 用到的 announce（offers/answer 中继）与 scrape 极简版。
//
// 用法：node tools/wt-tracker-lite.js [config.json]
//   配置兼容 p2p/wt-tracker.config.json 的子集：servers[].server.port / websockets.path /
//   tracker.maxOffers / tracker.announceInterval / websocketsAccess.allowOrigins
//   未给配置时读 lab/config.js 的 tracker 段，再退回内置默认值（8100 / /* / 30s / 20 个 offer）。
'use strict';

const http = require('http');
const crypto = require('crypto');
const path = require('path');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// ---------------- 配置 ----------------

function loadConfig(argv) {
  const defaults = {
    port: 8100,
    host: '0.0.0.0',
    path: '/*',
    maxOffers: 20,
    announceInterval: 30,
    preferSameIp: false, // 同来源 IP 加权优先（默认关：同公网 IP ≠ 同局域网，双层 NAT/CGNAT 下会误判）
    sameIpWeight: 4, // 同 IP 对端的基础权重（preferSameIp=true 时生效；1 = 与其他人等权）
    seederWeight: 2, // 同 IP 组内 seeder 的额外倍率（不再硬选，只加权）
    allowOrigins: [],
    idleTimeout: 240,
    maxPayloadLength: 65536,
  };
  const file = argv[2];
  if (file) {
    const raw = JSON.parse(require('fs').readFileSync(path.resolve(file), 'utf8'));
    const srv = (raw.servers && raw.servers[0]) || {};
    return {
      ...defaults,
      port: srv.server?.port ?? defaults.port,
      host: srv.server?.host ?? defaults.host,
      path: srv.websockets?.path ?? defaults.path,
      maxPayloadLength: srv.websockets?.maxPayloadLength ?? defaults.maxPayloadLength,
      idleTimeout: srv.websockets?.idleTimeout ?? defaults.idleTimeout,
      maxOffers: raw.tracker?.maxOffers ?? defaults.maxOffers,
      announceInterval: raw.tracker?.announceInterval ?? defaults.announceInterval,
      preferSameIp: raw.tracker?.preferSameIp ?? defaults.preferSameIp,
      sameIpWeight: raw.tracker?.sameIpWeight ?? defaults.sameIpWeight,
      seederWeight: raw.tracker?.seederWeight ?? defaults.seederWeight,
      allowOrigins: raw.websocketsAccess?.allowOrigins ?? defaults.allowOrigins,
    };
  }
  try {
    const labCfg = require(path.join(__dirname, '..', 'config.js'));
    const t = labCfg.tracker || {};
    return {
      ...defaults,
      port: t.port ?? defaults.port,
      host: t.host ?? defaults.host,
      path: t.path ?? defaults.path,
      maxPayloadLength: t.maxPayloadLength ?? defaults.maxPayloadLength,
      idleTimeout: t.idleTimeout ?? defaults.idleTimeout,
      maxOffers: t.maxOffers ?? defaults.maxOffers,
      announceInterval: t.announceInterval ?? defaults.announceInterval,
      preferSameIp: t.preferSameIp ?? defaults.preferSameIp,
      sameIpWeight: t.sameIpWeight ?? defaults.sameIpWeight,
      seederWeight: t.seederWeight ?? defaults.seederWeight,
      allowOrigins: t.allowOrigins ?? defaults.allowOrigins,
    };
  } catch (e) {
    return defaults;
  }
}

const CFG = loadConfig(process.argv);

// ---------------- WebSocket 帧编解码（RFC 6455，服务端只需处理文本帧） ----------------

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([head, payload]);
}

const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

// 去掉 IPv4-mapped IPv6 前缀（::ffff:192.168.31.5 → 192.168.31.5），
// 同源 IP 判定靠它：家宽整户共用一个公网出口，同 IP 基本等于同一局域网。
function normalizeIp(addr) {
  const ip = String(addr || '');
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

class Conn {
  constructor(socket, req) {
    this.socket = socket;
    this.req = req;
    this.buf = Buffer.alloc(0);
    this.fragOpcode = 0; // 分片续帧用
    this.fragParts = [];
    this.remote = `${req.socket.remoteAddress}:${req.socket.remotePort}`;
    this.remoteIp = normalizeIp(req.socket.remoteAddress); // 配对偏好用的来源 IP
    this.closed = false;
    this.lastSeen = Date.now();
    this.onmessage = () => {};
    this.onclose = () => {};
    socket.on('data', (d) => this.feed(d));
    socket.on('error', () => this.destroy());
    socket.on('close', () => this.destroy());
  }

  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      if (len > CFG.maxPayloadLength) return this.destroy('payload too large');
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < off + maskLen + len) return; // 等后续分片
      const mask = masked ? this.buf.subarray(off, off + 4) : null;
      const payload = Buffer.from(this.buf.subarray(off + maskLen, off + maskLen + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + maskLen + len);
      this.handleFrame(fin, opcode, payload);
    }
  }

  handleFrame(fin, opcode, payload) {
    this.lastSeen = Date.now();
    if (opcode === OP_PING) return this.send(OP_PONG, payload);
    if (opcode === OP_PONG) return;
    if (opcode === OP_CLOSE) return this.destroy('peer close');
    if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (fin) return this.onmessage(payload.toString('utf8'), opcode);
      this.fragOpcode = opcode;
      this.fragParts = [payload];
      return;
    }
    if (opcode === 0x0) {
      // continuation
      this.fragParts.push(payload);
      if (fin) {
        const all = Buffer.concat(this.fragParts);
        this.fragParts = [];
        this.onmessage(all.toString('utf8'), this.fragOpcode);
      }
    }
  }

  send(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(opcode, Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8')));
    } catch (e) {
      this.destroy();
    }
  }

  sendJSON(obj) {
    this.send(OP_TEXT, JSON.stringify(obj));
  }

  destroy(reason) {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch (e) {
      /* 忽略 */
    }
    this.onclose(reason || 'closed');
  }
}

// ---------------- Tracker 状态 ----------------

const peers = new Map(); // peerId -> { conn, infoHash }
const swarms = new Map(); // infoHash -> Set<peerId>
const stats = { startedAt: Date.now(), announces: 0, offersRelayed: 0, answersRelayed: 0, peakPeers: 0, lanOffers: 0 };

// seeder 的 peerId 约定前缀（与 seeder/makePeerId.js、观众页统计口径一致）
const SEEDER_PEER_PREFIX = /^-PM0400-SEED/;

function swarmOf(infoHash) {
  let s = swarms.get(infoHash);
  if (!s) {
    s = new Set();
    swarms.set(infoHash, s);
  }
  return s;
}

function dropPeer(peerId) {
  const p = peers.get(peerId);
  if (!p) return;
  peers.delete(peerId);
  const s = swarms.get(p.infoHash);
  if (s) {
    s.delete(peerId);
    if (!s.size) swarms.delete(p.infoHash);
  }
}

function pickTarget(infoHash, selfId) {
  const s = swarms.get(infoHash);
  if (!s || s.size <= 1) return null;
  const others = [...s].filter((id) => id !== selfId);
  if (!others.length) return null;
  // 加权抽签（不再有「必须选谁」的硬规则）：
  //   同来源 IP 基础权重 sameIpWeight，同组内的 seeder 再乘 seederWeight；
  //   preferSameIp=false 时所有权重都是 1 ⇒ 完全均匀随机。
  // 为什么不硬选：同公网 IP 在双层 NAT / CGNAT 下可能够不到（见 docs/2026-12-06-局域网优先配对.md），
  // 硬选会把 offer 全喂给连不上的对端；加权则「多数发给同户、偶尔漏给跨网」，两边都不饿死。
  const selfIp = peers.get(selfId)?.ip;
  const selfIsSeeder = SEEDER_PEER_PREFIX.test(selfId);
  const weighted = others.map((id) => {
    const p = peers.get(id);
    let w = 1;
    if (CFG.preferSameIp && selfIp && p && p.ip === selfIp) {
      w = Math.max(1, CFG.sameIpWeight);
      if (!selfIsSeeder && SEEDER_PEER_PREFIX.test(id)) w *= Math.max(1, CFG.seederWeight);
    }
    return { id, w };
  });
  const total = weighted.reduce((sum, x) => sum + x.w, 0);
  if (process.env.TRACKER_DEBUG_PICK) {
    console.log(`[tracker] pick self=${selfId}(${selfIp || '?'}) candidates=${weighted.map((x) => `${x.id}:${x.w}`).join(',')}`);
  }
  let r = Math.random() * total;
  let chosen = weighted[weighted.length - 1];
  for (const x of weighted) {
    r -= x.w;
    if (r <= 0) {
      chosen = x;
      break;
    }
  }
  const target = peers.get(chosen.id) || null;
  if (target && selfIp && target.ip === selfIp) stats.lanOffers++;
  return target;
}

function sendTo(peerId, msg) {
  const p = peers.get(peerId);
  if (p && !p.conn.closed) p.conn.sendJSON(msg);
}

function onAnnounce(conn, msg) {
  const infoHash = msg.info_hash;
  const peerId = msg.peer_id;
  if (!infoHash || !peerId) return;
  stats.announces++;
  console.log(`[tracker] announce peer=${peerId} offers=${Array.isArray(msg.offers) ? msg.offers.length : 0} answer=${msg.answer ? 1 : 0} to=${msg.to_peer_id || '-'} event=${msg.event || '-'}`);

  if (msg.event === 'stopped') {
    dropPeer(peerId);
    conn.sendJSON({ action: 'announce', info_hash: infoHash, interval: CFG.announceInterval });
    return;
  }

  const existing = peers.get(peerId);
  if (existing && existing.conn !== conn) existing.conn.destroy('replaced');
  peers.set(peerId, { conn, infoHash, ip: conn.remoteIp, peerId });
  swarmOf(infoHash).add(peerId);
  stats.peakPeers = Math.max(stats.peakPeers, peers.size);

  // offers 下发：把 A 的 offer 抛给同 swarm 的另一个 peer B（B 回 answer 给 A）
  if (Array.isArray(msg.offers)) {
    for (const o of msg.offers.slice(0, CFG.maxOffers)) {
      const target = pickTarget(infoHash, peerId);
      if (!target) break; // 没有对端可分，剩余 offer 丢弃（与 wt-tracker 一致）
      target.conn.sendJSON({ action: 'announce', info_hash: infoHash, peer_id: peerId, offer_id: o.offer_id, offer: o.offer });
      stats.offersRelayed++;
      const lan = target.ip && target.ip === conn.remoteIp;
      console.log(`[tracker] relay offer ${o.offer_id} -> ${target.peerId}${lan ? ' (same-ip)' : ''}`);
    }
  }

  // answer 中继：B 的 answer 回给 offer 方 to_peer_id
  if (msg.answer && msg.to_peer_id && msg.offer_id) {
    sendTo(msg.to_peer_id, { action: 'announce', info_hash: infoHash, peer_id: peerId, offer_id: msg.offer_id, answer: msg.answer });
    stats.answersRelayed++;
    console.log(`[tracker] relay answer ${msg.offer_id} -> ${msg.to_peer_id}`);
  }

  conn.sendJSON({
    action: 'announce',
    info_hash: infoHash,
    interval: CFG.announceInterval,
    complete: 0,
    incomplete: (swarms.get(infoHash) || new Set()).size,
  });
}

// ---------------- HTTP / WebSocket 服务 ----------------

function originAllowed(origin) {
  if (!CFG.allowOrigins.length) return true; // 未配置 = 不限制（本地开发）
  return !!origin && CFG.allowOrigins.includes(origin);
}

function onUpgrade(req, socket) {
  const origin = req.headers.origin;
  if (!originAllowed(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  const conn = new Conn(socket, req);
  const bound = new Set(); // 该连接注册过的 peerId
  conn.onmessage = (text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (msg && msg.action === 'announce') {
      if (msg.peer_id) bound.add(msg.peer_id);
      onAnnounce(conn, msg);
    }
  };
  conn.onclose = () => {
    for (const pid of bound) {
      const p = peers.get(pid);
      if (p && p.conn === conn) dropPeer(pid);
    }
  };
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/stats.json')) {
    const swarmsInfo = {};
    for (const [ih, s] of swarms) swarmsInfo[ih] = s.size;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        peers: peers.size,
        swarms: swarmsInfo,
        announces: stats.announces,
        offersRelayed: stats.offersRelayed,
        answersRelayed: stats.answersRelayed,
        lanOffersRelayed: stats.lanOffers,
        peakPeers: stats.peakPeers,
        uptimeSec: Math.round((Date.now() - stats.startedAt) / 1000),
      }),
    );
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('wt-tracker-lite: WebSocket endpoint only (/stats.json for stats)\n');
});

server.on('upgrade', (req, socket, head) => {
  // head 里若已带帧数据，交给连接自己解析
  onUpgrade(req, socket);
  if (head && head.length) socket.emit('data', head);
});

// 心跳：久未活动的连接直接放弃（浏览器端会自动重连）
setInterval(() => {
  const cutoff = Date.now() - CFG.idleTimeout * 1000;
  for (const [, p] of peers) {
    if (p.conn.lastSeen < cutoff) p.conn.destroy('idle');
  }
}, 30000).unref?.();

server.listen(CFG.port, CFG.host, () => {
  console.log(`[tracker] wt-tracker-lite 就绪 ws://${CFG.host}:${CFG.port}${CFG.path === '/*' ? '' : CFG.path}`);
  console.log(`[tracker] 参数：interval=${CFG.announceInterval}s maxOffers=${CFG.maxOffers} 同IP优先=${CFG.preferSameIp ? `on(权重 ${CFG.sameIpWeight}×/seeder ${CFG.seederWeight}×)` : 'off(均匀随机)'} 允许来源=${CFG.allowOrigins.length ? CFG.allowOrigins.join(',') : '不限'}`);
});

process.on('SIGINT', () => {
  console.log('[tracker] 退出');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 300).unref();
});
