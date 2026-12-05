// lib-infohash.js —— p2pml stream-identity 派生（Node 复刻，规格见 WIRE-PROTOCOL.md §1【源码确认】）
// 已与生产 infoHash（6GSYnb9zXsDhRZuI1qUD）对拍命中（verify-no-metadata-infohash.mjs / M1-C-解答）。
const crypto = require('crypto');

function sha1Base64(input) {
	// SHA-1 输入为 UTF-8 字节（TextEncoder 等价）；标准 Base64
	return crypto.createHash('sha1').update(Buffer.from(input, 'utf8')).digest('base64');
}

// avc1.<十进制profile>.<十进制constraint>.<十进制level> → avc1.<hex><hex><hex>（每段 2 位十六进制连接）
function normalizeAvc1(codecs) {
	return codecs.map((c) => {
		const m = /^avc1\.(\d+)\.(\d+)\.(\d+)$/.exec(c);
		if (!m) return c;
		const hex = (n) => Number(n).toString(16);
		return `avc1.${hex(m[1])}${hex(m[2])}${hex(m[3])}`;
	});
}

// 属性归一化（字段顺序固定，缺省值参与哈希——「没写」≠「没影响」）
function identityString(props) {
	const bitrate = props.bitrate ?? 0;
	const codecs = props.codecs
		? props.codecs
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean)
				.map((s) => {
					const lower = s.toLowerCase();
					if (lower.startsWith('avc1.') && !/^avc1\.[0-9a-f]+$/.test(lower)) return normalizeAvc1([lower])[0];
					return lower;
				})
				.sort()
				.join(',')
		: '';
	const width = props.width ?? '';
	const height = props.height ?? '';
	const language = props.language && props.language !== 'und' ? String(props.language).slice(0, 2).toLowerCase() : '';
	const channels = props.channels ? String(props.channels).split('/')[0] : '';
	const name = props.name ? String(props.name).toLowerCase().trim() : '';
	const frameRate = props.frameRate !== undefined ? Number(props.frameRate).toString() : '';
	const videoRange = props.videoRange ? String(props.videoRange).toUpperCase().trim() : '';
	return `${bitrate}-${codecs}-${width}-${height}-${language}-${channels}-${name}-${frameRate}-${videoRange}`;
}

// identityHash：20 字节 SHA-1 全量 → 28 字符标准 Base64（含 1 个 '=' 填充）
function identityHash(props) {
	return sha1Base64(identityString(props));
}

// streamSwarmId：v2-<swarmId>-<streamType>-<identityHash>
function streamSwarmId(swarmId, streamType, idHash) {
	return `v2-${swarmId}-${streamType}-${idHash}`;
}

// infoHash：SHA-1(streamSwarmId) 前 15 字节 → 20 字符标准 Base64、无填充
function infoHash(swarmId, streamType, props) {
	const idHash = identityHash(props);
	const swarm = streamSwarmId(swarmId, streamType, idHash);
	const digest = crypto.createHash('sha1').update(Buffer.from(swarm, 'utf8')).digest();
	return digest.subarray(0, 15).toString('base64'); // 15 字节恰为 3 的倍数 → 无填充
}

module.exports = { infoHash, identityHash, streamSwarmId, identityString };
