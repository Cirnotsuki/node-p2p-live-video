// selftest.mjs —— Seeder 全链路本地回环自测（不依赖 tracker/浏览器）
// A = 模拟浏览器 offer 方（werift + 官方编解码）；B = seeder 应答供片（官方 PeerProtocol）
// 验证链：offer/answer 建联 → kind 1 请求 → kind 2 头 + 裸字节 + kind 3 → 字节完整性比对
import { RTCPeerConnection } from 'werift';
import { createRequire } from 'module';
import { isCommandChunk, BinaryCommandChunksJoiner, BinaryCommandCreator, deserializeCommand } from '../vendor/pkg-core/p2p/commands/binary-command-creator.js';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const require2 = createRequire(import.meta.url);
const { SegmentStore } = require2('./segment-store.js');
const { answerPeer, initPeerProtocol } = require2('./peer-session.js');
await initPeerProtocol(); // vendor ESM 惰性加载（PeerProtocol 类）

const TEST_DIR = path.join(process.cwd(), '.selftest-hls');
const SEG_NAME = 'seg_1796470000.ts';
const SEG_EPOCH = 1796470000;
const SEG_SIZE = 300 * 1024;

// 1) 准备测试分片（随机数据）
fs.mkdirSync(TEST_DIR, { recursive: true });
const testData = crypto.randomBytes(SEG_SIZE);
fs.writeFileSync(path.join(TEST_DIR, SEG_NAME), testData);
const sha = crypto.createHash('sha256').update(testData).digest('hex');

// 2) A = 浏览器 offer 方（先建 offer：setLocal 完成 ICE 收集 → 完整 SDP，非 trickle 生产语义）
const pcA = new RTCPeerConnection({ iceServers: [] });
const dcA = pcA.createDataChannel('webtorrent');
const offer = await pcA.createOffer();
await pcA.setLocalDescription(offer);
const offerSdp = pcA.localDescription && pcA.localDescription.sdp;
console.log(`[A] offer 就绪（${offerSdp.length}B，含候选=${offerSdp.includes('a=candidate')}）`);

// 3) B = seeder 应答方（官方 PeerProtocol + werift，收到完整 offer）
const answer = await answerPeer({
	offerSdp,
	iceServers: [], // 本地回环无需 STUN
	infoHash: '6GSYnb9zXsDhRZuI1qUD',
	provider: new SegmentStore(TEST_DIR),
	peerId: 'TESTSEEDERPEER0001',
	log: (m) => console.log('[B]', m),
});

// 4) A 完成 answer 交换
await pcA.setRemoteDescription({ type: 'answer', sdp: answer.sdp });

await new Promise((resolve, reject) => {
	const t0 = Date.now();
	const iv = setInterval(() => {
		if (dcA.readyState === 'open') {
			clearInterval(iv);
			resolve();
		} else if (Date.now() - t0 > 15000) {
			clearInterval(iv);
			reject(new Error('dc open 超时'));
		}
	}, 100);
});
console.log('[A] 通道已打开（label=webtorrent）');
try {
	dcA.binaryType = 'arraybuffer';
} catch (e) {
	/* 忽略 */
}

// 4) A 发 kind 1 请求（官方编解码构造）
const received = { bytes: [], size: 0, header: null, completed: false };
let joiner = null;
function handleCommandBytes(bytes) {
	const cmd = deserializeCommand(bytes);
	if (cmd.c === 2) {
		received.header = cmd;
		console.log('[A] kind2 头:', JSON.stringify(cmd));
	} else if (cmd.c === 3) {
		received.completed = true;
		console.log('[A] kind3 SendingCompleted');
	}
	joiner = makeJoiner(); // 每完成一条命令重建（对齐 PeerProtocol 接收状态机）
}
function makeJoiner() {
	return new BinaryCommandChunksJoiner(handleCommandBytes);
}
joiner = makeJoiner();
dcA.addEventListener('message', (ev) => {
	const data = new Uint8Array(ev.data);
	if (isCommandChunk(data)) joiner.addCommandChunk(data);
	else {
		received.bytes.push(data);
		received.size += data.length;
	}
});
const creator = new BinaryCommandCreator(1, 65535);
creator.addInteger('i', SEG_EPOCH);
creator.addInteger('r', 1);
creator.complete();
for (const buf of creator.getResultBuffers()) dcA.send(buf);
console.log(`[A] kind1 请求已发（i=${SEG_EPOCH} r=1）`);

// 5) 等收完 + 断言
await new Promise((resolve, reject) => {
	const t0 = Date.now();
	const iv = setInterval(() => {
		if (received.completed && received.header) {
			clearInterval(iv);
			resolve();
		} else if (Date.now() - t0 > 20000) {
			clearInterval(iv);
			reject(new Error(`接收超时（已收 ${received.size}B）`));
		}
	}, 100);
});
const total = Buffer.concat(received.bytes);
const sha2 = crypto.createHash('sha256').update(total).digest('hex');
const sizeOk = !!(received.header && received.header.s === total.length && total.length === SEG_SIZE);
const shaOk = sha === sha2;
console.log(`[A] 头大小=${received.header && received.header.s} 实收=${total.length} 期望=${SEG_SIZE} → ${sizeOk ? '✓' : '✗'}`);
console.log(`[A] 内容哈希比对 → ${shaOk ? '✓' : '✗'}`);
fs.rmSync(TEST_DIR, { recursive: true, force: true });
console.log(sizeOk && shaOk ? 'PASS：Seeder 全链路本地回环验证通过 ✓' : 'FAIL：回环验证未通过 ✗');
process.exit(sizeOk && shaOk ? 0 : 1);
