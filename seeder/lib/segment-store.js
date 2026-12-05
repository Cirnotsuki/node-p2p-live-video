// segment-store.js —— 分片存储：扫描本地 HLS 目录，按纪元排序提供读取
// 语义：
//   - 只认 seg_<纪元>.ts 命名（ffmpeg epoch 命名，纪元=墙钟秒，跨重启天然单调递增）
//   - list() 返回当前磁盘上全部分片（纪元升序）——镜像动态播放列表与公告都以它为准
//   - read(name) 读完即关（裁决：不留句柄）；不存在返回 null（调用方回 SegmentAbsent）
const fs = require('fs/promises');
const path = require('path');

class SegmentStore {
	constructor(hlsDir) {
		this.dir = path.resolve(hlsDir);
	}

	async list() {
		let files = [];
		try {
			files = await fs.readdir(this.dir);
		} catch (e) {
			return [];
		}
		return files
			.filter((f) => /^seg_\d+\.ts$/i.test(f))
			.sort((a, b) => {
				const ea = parseInt(a.replace(/\D/g, ''), 10);
				const eb = parseInt(b.replace(/\D/g, ''), 10);
				return ea - eb;
			});
	}

	async read(name) {
		// 文件名白名单：只允许 seg_<纯数字>.ts，防路径穿越
		if (!/^seg_\d+\.ts$/i.test(name)) return null;
		try {
			return await fs.readFile(path.join(this.dir, name));
		} catch (e) {
			return null; // 不存在/瞬时不可读
		}
	}
}

module.exports = { SegmentStore };
