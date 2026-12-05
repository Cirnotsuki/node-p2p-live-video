// ffmpeg.js —— FFmpeg 保活切片循环
// 复用自 p2p/live.hls.js 主进程逻辑；切片参数为全系统红线（云端镜像假设与此严格一致）：
// 2s 片 / epoch 序号（重启不归零，否则 p2pml 按序号认片会串包）/ list 30（60s 窗口）。
const { spawn } = require('child_process');
const path = require('path');

function startFfmpegLoop(cfg, { hlsDir }) {
  let stopped = false;

  const args = [
    '-rw_timeout', '10000000', // 10 秒读超时：推流中断后自动退出，交给重启循环
    '-i', `rtmp://127.0.0.1:${cfg.rtmp.localPort}/live/${cfg.streamKey}`,
    '-c', 'copy', // OBS 已输出 H.264+AAC，只转封装不转码
    '-f', 'hls',
    '-hls_time', String(cfg.hls.time),
    '-hls_list_size', String(cfg.hls.listSize),
    '-hls_flags', 'delete_segments+independent_segments+program_date_time',
    // 序号用纪元秒：ffmpeg 重启后 media sequence 不归零（红线，改前重读技术实现文档 §3.1）
    '-hls_start_number_source', 'epoch',
    '-hls_segment_filename', path.join(hlsDir, 'seg_%09d.ts'),
    path.join(hlsDir, 'index.m3u8'),
  ];

  const start = () => {
    if (stopped) return;
    console.log('[ffmpeg] 启动，等待推流...');
    let ff;
    try {
      ff = spawn(cfg.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      console.error(`[ffmpeg] spawn 失败：${err.message}，10 秒后重试（检查 config.json 的 ffmpegPath）`);
      setTimeout(start, 10000);
      return;
    }
    ff.stderr.on('data', (d) => console.log(`[ffmpeg] ${String(d).trim()}`));
    ff.on('error', (err) => console.error(`[ffmpeg] 进程错误：${err.message}`));
    ff.on('exit', (code) => {
      if (stopped) return;
      console.log(`[ffmpeg] 退出(code=${code})，2 秒后重启`);
      setTimeout(start, 2000);
    });
  };

  start();
  return {
    stop() {
      stopped = true;
    },
  };
}

module.exports = { startFfmpegLoop };
