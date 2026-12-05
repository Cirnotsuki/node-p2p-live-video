// ICE 选路观测（经典脚本，必须在 p2pml 模块之前安装：p2pml 在模块求值时
// 捕获 window.RTCPeerConnection 引用，装晚了就拦不到）。
// host=同局域网直连；srflx=STUN 打洞直连；relay=TURN 中继（本架构不应出现）。
// 结论行进 window.__iceLog，由 player.js 轮询搬进面板，🧊 行即「直连/兜底」分类依据。
(function () {
	const NativePC = window.RTCPeerConnection;
	if (!NativePC) return;
	window.__iceLog = [];
	const ice = (line) => {
		window.__iceLog.push(line);
		console.log('🧊 ' + line);
	};
	const pcWrapper = function (...args) {
		const pc = new NativePC(...args);
		pc.addEventListener('connectionstatechange', async () => {
			if (pc.connectionState !== 'connected') return;
			ice('连接建立，读取实际选路…');
			// 选路对识别：优先取 nominated/selected；拿不到就取有流量（bytes>0）的最大者——
			// 真正承载媒体流量的那对就是活跃选路。个别浏览器标注时机不同，轮询重试兜底。
			const pick = (stats) => {
				let pair = null,
					busy = null;
				stats.forEach((r) => {
					if (r.type !== 'candidate-pair' || r.state !== 'succeeded') return;
					if (r.nominated || r.selected) pair = pair || r;
					const bytes = (r.bytesReceived || 0) + (r.bytesSent || 0);
					if (bytes > 0 && (!busy || bytes > (busy.bytesReceived || 0) + (busy.bytesSent || 0))) busy = r;
				});
				return pair || busy;
			};
			try {
				for (let i = 0; i < 15; i++) {
					const stats = await pc.getStats();
					const pair = pick(stats);
					if (pair) {
						const cands = {};
						stats.forEach((r) => {
							if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r;
						});
						const t = (id) => (cands[id] ? cands[id].candidateType : '?');
						const local = t(pair.localCandidateId),
							remote = t(pair.remoteCandidateId);
						const verdict = local === 'relay' || remote === 'relay' ? '⚠️ 中继（本架构不应出现）' : local === 'host' || remote === 'host' ? '同网直连' : '打洞直连';
						ice(`实际选路：本地=${local} 远端=${remote} → ${verdict}`);
						return;
					}
					await new Promise((r) => setTimeout(r, 2000));
				}
				ice('30 秒内未找到 succeeded 候选者对');
			} catch {}
		});
		return pc;
	};
	pcWrapper.prototype = NativePC.prototype;
	Object.assign(pcWrapper, NativePC);
	window.RTCPeerConnection = pcWrapper;
})();
