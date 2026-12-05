// peer-id.js —— peerId / offer_id 生成（格式与 p2pml 对齐，见 WIRE-PROTOCOL.md §2）
// peerId：'-PM0400-SEED' + 8 位随机字母数字 = 20 字符（SEED 前缀便于分账统计；
//         任务书 v2 §5.1：部署本版即补齐切换前提，凭据/身份管理按裁决执行）
// offer_id：20 位随机字母数字（与浏览器 p2pml 一致的形态）
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function randomAlnum(len) {
	let s = '';
	for (let i = 0; i < len; i++) s += ALNUM[Math.floor(Math.random() * ALNUM.length)];
	return s;
}

function makePeerId(prefix = '-PM0400-SEED') {
	return prefix.slice(0, 20 - 8) + randomAlnum(8);
}

function makeOfferId() {
	return randomAlnum(20);
}

module.exports = { makePeerId, makeOfferId, randomAlnum };
