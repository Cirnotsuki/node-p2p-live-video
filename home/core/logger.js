// logger.js —— 控制台日志镜像落盘（复用自 p2p/logger.js，改为可配置目录）
// 用法：进程入口 require('./logger').init(dir) 一次即可，console.log/info/warn/error
//       全部追加写入 <dir>/live-YYYYMMDD.log，同时保留原控制台输出。
// 保留策略：自动清理 14 天前的日志文件。

const fs = require('fs');
const path = require('path');

const KEEP_DAYS = 14;
const NEWLINE = process.platform === 'win32' ? '\r\n' : '\n';

let currentDate = '';
let logFile = '';
let LOG_DIR = null;
let installed = false;

function pad(n) {
  return String(n).padStart(2, '0');
}

function stamp() {
  const d = new Date();
  return (
    d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
  );
}

function rollIfNeeded() {
  const today = stamp().slice(0, 10).replace(/-/g, '');
  if (today === currentDate) return;
  currentDate = today;
  logFile = path.join(LOG_DIR, `live-${today}.log`);
  pruneOld();
}

function pruneOld() {
  fs.readdir(LOG_DIR, (err, files) => {
    if (err) return;
    const limit = Date.now() - KEEP_DAYS * 86400 * 1000;
    for (const f of files) {
      const m = /^live-(\d{8})\.log$/.exec(f);
      if (!m) continue;
      const t = +m[1].replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3T00:00:00');
      if (t < limit) fs.unlink(path.join(LOG_DIR, f), () => {});
    }
  });
}

function append(level, args) {
  rollIfNeeded();
  const line =
    `[${stamp()}] [${level}] ` +
    args
      .map((a) => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'object') {
          try { return JSON.stringify(a); } catch (e) { return String(a); }
        }
        return String(a);
      })
      .join(' ') +
    NEWLINE;
  try {
    fs.appendFileSync(logFile, line);
  } catch (e) {
    // 磁盘异常时放弃写文件，保住控制台输出
  }
}

function init(logDir) {
  if (installed) return;
  installed = true;
  LOG_DIR = logDir || path.join(__dirname, '..', 'logs');
  fs.mkdirSync(LOG_DIR, { recursive: true });
  rollIfNeeded();

  for (const level of ['log', 'info', 'warn', 'error']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => {
      orig(...args);
      append(level.toUpperCase(), args);
    };
  }
  append('INFO', [`== logger 就绪，日志目录: ${LOG_DIR}，保留 ${KEEP_DAYS} 天 ==`]);
}

module.exports = { init, get logFile() { return logFile; } };
