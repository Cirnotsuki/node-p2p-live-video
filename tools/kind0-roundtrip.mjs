// kind0-roundtrip.mjs —— 校验 seeder 的 kind 0 公告在官方编解码下是否原样还原
// 若纪元（10 位整数）在 addUniqueSimilarIntArr 里被截断，观众收到的 loadedSegments 就是垃圾，
// 于是「永远不来请求」→ 表现正是「通道开了但 0 字节」。
// 用法：node tools/kind0-roundtrip.mjs
import { serializePeerCommand } from '../seeder/vendor/pkg-core/p2p/commands/commands.js';
import {
	BinaryCommandChunksJoiner,
	isCommandChunk,
	deserializeCommand,
} from '../seeder/vendor/pkg-core/p2p/commands/binary-command-creator.js';

const MAX = 65535;
const epochs = [1796450154, 1796450155, 1796450156, 1796450157, 1796450158];

const bufs = serializePeerCommand({ c: 0, l: epochs }, MAX);
console.log(`kind0 序列化：${bufs.length} 块，共 ${bufs.reduce((a, b) => a + b.length, 0)}B`);

const joiner = new BinaryCommandChunksJoiner();
const commands = [];
for (const b of bufs) {
	const chunk = new Uint8Array(b);
	if (isCommandChunk(chunk)) {
		const cmd = deserializeCommand(chunk);
		if (cmd) commands.push(cmd);
	} else {
		joiner.addChunk(chunk);
	}
}
const got = commands.find((c) => c.c === 0);
console.log(`解出的命令：${JSON.stringify(got)}`);
if (!got) {
	console.log('判决：✗ 解码不出 kind 0 —— 编码/解码器不匹配');
	process.exit(1);
}
const same = JSON.stringify(got.l) === JSON.stringify(epochs);
console.log(`期望 l=${JSON.stringify(epochs)}`);
console.log(same ? '判决：✓ 纪元原样还原（kind 0 编码没问题）' : '判决：✗ 纪元被改写 —— 这就是观众不请求的原因');
process.exit(same ? 0 : 1);
