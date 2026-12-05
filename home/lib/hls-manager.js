// hls-manager.js —— m3u8 轮询（500ms~1s，M0-解答2 P14 裁决值）解析当前窗口分片，
// diff 出新增/移除并广播事件。切片观测与本地验证用；后续同步器（sync/）直接复用
// added/removed 事件作为上传队列的触发源。fs.watch 在 Windows 上不可靠，仅轮询。
const fs = require('fs');
const path = require('path');

function startHlsManager(hlsDir, { pollMs = 1000 } = {}) {
  const m3u8 = path.join(hlsDir, 'index.m3u8');
  let prev = new Set();
  const listeners = { added: [], removed: [], playlist: [] };

  // 播放列表中非注释、非空行即为分片 URI（FFmpeg 输出为相对文件名）
  function parse(text) {
    const segs = [];
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (t && !t.startsWith('#')) segs.push(t);
    }
    return segs;
  }

  let lastRaw = null;

  function poll() {
    let text;
    try {
      text = fs.readFileSync(m3u8, 'utf8');
    } catch (e) {
      return; // 尚未生成或瞬时不可读，忽略，下轮再试
    }
    if (text === lastRaw) return; // 内容未变化
    lastRaw = text;
    const cur = new Set(parse(text));
    const added = [];
    const removed = [];
    for (const s of cur) if (!prev.has(s)) added.push(s);
    for (const s of prev) if (!cur.has(s)) removed.push(s);
    prev = cur;
    for (const s of added) for (const fn of listeners.added) fn(s);
    for (const s of removed) for (const fn of listeners.removed) fn(s);
    for (const fn of listeners.playlist) fn(text); // 全文（含 # 行），供同步器做「片齐才发 m3u8」判断
  }

  const timer = setInterval(poll, pollMs);
  console.log(`[hls] 分片窗口观测启动（${pollMs}ms 轮询 ${m3u8}）`);

  return {
    on(evt, fn) {
      if (listeners[evt]) listeners[evt].push(fn);
    },
    getWindow() {
      return [...prev];
    },
    stop() {
      clearInterval(timer);
    },
  };
}

module.exports = { startHlsManager };
