// sync-manager.js —— 分片同步器（M1-A）：本地切片 → 镜像目标（本地联调=lab/server；部署=云端）
// 硬约束（裁决与红线）：
//   1. 先 ts 后其 m3u8：m3u8 上传前，其引用分片必须全部上传完成（镜像缺片时不更新 m3u8）；
//   2. 与 Seeder 不共享阻塞队列：本模块独立队列，失败仅重试/对账，绝不影响本地切片与播放；
//   3. 读文件读完即关（不留句柄）；删除走保护期（retentionMs ≥120s，裁决 P12）；
//   4. 队列严格 FIFO 单飞，保证上传顺序；对账（reconcile）负责断线补传。
const crypto = require('crypto');
const fs = require('fs/promises'); // 全文件异步 API（曾误用回调版 fs 导致 readFile 缺 cb 抛错）
const path = require('path');

const UPLOAD_TIMEOUT_MS = 15000; // 单请求超时下限：防止单个挂起的 fetch 卡死整个 drain 队列
// 上传超时按文件大小动态计算（毫秒）：min(30s, max(15s, 2×KB/200KBps + 5s))（M1-C-解答 Q4 §5.2）
const uploadTimeoutMs = (bytes) =>
  Math.min(30000, Math.max(UPLOAD_TIMEOUT_MS, Math.round(((bytes / 1024) * 2 * 1000) / 200 + 5000)));

function signHeaders(sync, streamKey) {
  const ts = Date.now().toString();
  const sign = crypto.createHmac('sha256', sync.hmacSecret).update(ts + ':' + streamKey).digest('hex');
  return {
    'Content-Type': 'application/octet-stream',
    'X-Sync-Token': sync.token,
    'X-Sync-Timestamp': ts,
    'X-Sign': sign,
  };
}

function startSyncManager({ hls, hlsDir, streamKey, sync }) {
  if (!sync || !sync.baseUrl) {
    console.log('[sync] 未配置 baseUrl，同步器关闭');
    return { stop() {} };
  }
  const base = sync.baseUrl.replace(/\/$/, '');
  const uploaded = new Set(); // 云端已确认存在
  const queued = new Set(); // 防重复入队
  const vanished = new Set(); // 本地已不存在、无法上传的分片（防幽灵分片阻塞 m3u8 门控）
  const queue = []; // [{type:'upload'|'delete', name}]，FIFO 单飞
  let running = false;
  let pendingPlaylist = false; // m3u8 等待其引用分片全部完成
  let lastText = '';
  let stopped = false;
  let statFiles = 0;
  let statBytes = 0;
  const refs = (text) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const pendingQueueHas = (name) => queue.some((i) => i.type === 'upload' && i.name === name);

  function enqueue(type, name, front = false) {
    const key = type + ':' + name;
    if (queued.has(key)) return;
    // 已上传守卫（修重复上传洪水）与已消失守卫（防放弃重试风暴）；m3u8 豁免（同名但内容持续更新，必须允许重传）
    if (type === 'upload' && !name.endsWith('.m3u8') &&
        (uploaded.has(name) || vanished.has(name))) return;
    queued.add(key);
    if (front) queue.unshift({ type, name });
    else queue.push({ type, name });
    drain();
  }

  // 并发上传工作池：单 TCP 流在高 RTT 路径跑不满带宽，3 路并发 × ~1.5Mbps ≈ 4.5Mbps（覆盖 4000k 档）
  const UPLOAD_CONCURRENCY = 3;
  let draining = false; // drain 重入守卫
  let m3u8Busy = false; // m3u8 专用通道单飞
  let m3u8RetryTimer = null;

  async function workerLoop() {
    while (queue.length && !stopped) {
      const item = queue.shift();
      try {
        if (item.type === 'upload') await doUpload(item.name);
        else await doDelete(item.name);
      } catch (e) {
        console.error(`[sync] ${item.type} ${item.name} 失败（将对账补试）：${e.message}`);
      }
      queued.delete(item.type + ':' + item.name);
    }
  }

  function drain() {
    if (draining) return;
    draining = true;
    const workers = [];
    for (let i = 0; i < UPLOAD_CONCURRENCY; i++) workers.push(workerLoop());
    Promise.all(workers).finally(() => { draining = false; });
  }

  // m3u8 专用上传通道：片齐即发，不排队（2.8KB 小文件，立即更新镜像播放列表）
  async function uploadPlaylistNow() {
    if (m3u8Busy) { pendingPlaylist = true; return; }
    m3u8Busy = true;
    try {
      await doUpload('index.m3u8');
    } catch (e) {
      console.error(`[sync] index.m3u8 上传失败（3 秒后重试）：${e.message}`);
      pendingPlaylist = true;
      if (!stopped && !m3u8RetryTimer) {
        m3u8RetryTimer = setTimeout(() => { m3u8RetryTimer = null; tryPlaylist(); }, 3000);
      }
    } finally {
      m3u8Busy = false;
    }
  }

  async function doUpload(name) {
    let buf;
    try {
      buf = await fs.readFile(path.join(hlsDir, name)); // 读完即关（裁决：不留句柄）
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        // 分片已被窗口淘汰且尚未上传：放弃（裁决「允许放弃补传」），并登记防门控阻塞
        vanished.add(name);
        console.log(`[sync] ${name} 本地已不存在（跨窗口淘汰），放弃上传`);
        return;
      }
      throw e;
    }
    const res = await fetch(
      `${base}/sync/upload?name=${encodeURIComponent(name)}&stream=${encodeURIComponent(streamKey)}`,
      { method: 'POST', headers: signHeaders(sync, streamKey), body: buf, signal: AbortSignal.timeout(uploadTimeoutMs(buf.length)) }
    );
    if (!res.ok) throw new Error('HTTP ' + res.status);
    uploaded.add(name);
    statFiles++;
    statBytes += buf.length;
    if (name.endsWith('.m3u8')) {
      console.log(`[sync] m3u8 已镜像（窗口 ${refs(lastText).length} 片 | 累计 ${statFiles} 文件 / ${(statBytes / 1048576).toFixed(1)}MB）`);
    }
  }

  async function doDelete(name) {
    const res = await fetch(
      `${base}/sync/upload?name=${encodeURIComponent(name)}&stream=${encodeURIComponent(streamKey)}`,
      { method: 'DELETE', headers: signHeaders(sync, streamKey), signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) }
    );
    if (!res.ok && res.status !== 404) throw new Error('HTTP ' + res.status);
    uploaded.delete(name);
  }

  // 片齐才发 m3u8：当前播放列表引用的分片全部上传完成后，才允许上传 m3u8
  function tryPlaylist() {
    if (!pendingPlaylist || !lastText) return;
    const needed = refs(lastText);
    // 已上传 或 本地已消失（无法上传）都视为就绪；其余（排队中/未生成）阻塞门控
    if (!needed.every((s) => uploaded.has(s) || vanished.has(s))) return;
    pendingPlaylist = false;
    uploadPlaylistNow(); // 专用通道立即上传，保证镜像播放列表新鲜度
  }

  hls.on('playlist', (text) => {
    lastText = text;
    for (const s of refs(text)) enqueue('upload', s);
    pendingPlaylist = true;
    tryPlaylist();
  });

  hls.on('removed', (name) => {
    // 删除保护期后再清云端镜像；保护期内即使窗口淘汰也保留（裁决 P12）
    setTimeout(() => {
      if (uploaded.has(name)) enqueue('delete', name);
    }, sync.retentionMs || 120000);
  });

  // 对账：按云端缺失清单补传当前窗口（放弃超保护期的历史片）
  async function reconcile() {
    try {
      const res = await fetch(
        `${base}/sync/manifest?stream=${encodeURIComponent(streamKey)}`,
        { headers: signHeaders(sync, streamKey), signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) }
      );
      if (!res.ok) return;
      const remote = new Set((await res.json()).names || []);
      let miss = 0;
      for (const s of hls.getWindow()) {
        if (vanished.has(s)) continue; // 本地已淘汰且放弃上传的片，不再补传
        if (!remote.has(s) && !queued.has('upload:' + s) && !pendingQueueHas(s)) {
          enqueue('upload', s);
          miss++;
        }
      }
      if (miss) console.log(`[sync] 对账发现云端缺失 ${miss} 片，已补队`);
      if (!remote.has('index.m3u8')) {
        pendingPlaylist = true;
        tryPlaylist();
      }
    } catch (e) {
      // 网络抖动忽略，下一轮对账
    }
  }

  const reconcileTimer = setInterval(reconcile, sync.reconcileMs || 30000);

  // 诊断探针（每 30s）：队列深度 / uploaded / vanished / 门控状态 / 阻塞分片样例
  setInterval(() => {
    if (stopped) return;
    const needed = refs(lastText);
    const missing = needed.filter((s) => !uploaded.has(s) && !vanished.has(s));
    console.log(
      `[sync] 诊断 queue=${queue.length} uploaded=${uploaded.size} vanished=${vanished.size} ` +
      `pending=${pendingPlaylist} m3u8Busy=${m3u8Busy} needed=${needed.length} missing=${missing.length}` +
      (missing.length ? " 例:" + missing.slice(0, 3).join(",") : "")
    );
  }, 30000);

  console.log(
    `[sync] 同步器启动 → ${base}（保护期 ${Math.round((sync.retentionMs || 120000) / 1000)}s，对账 ${Math.round((sync.reconcileMs || 30000) / 1000)}s）`
  );

  return {
    stop() {
      stopped = true;
      clearInterval(reconcileTimer);
    },
    stats() {
      return { files: statFiles, bytes: statBytes, queued: queue.length };
    },
  };
}

module.exports = { startSyncManager };
