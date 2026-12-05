# home · 家宽源站（阶段一：本地切片）

> 目录名 `home`，pm2 应用名 `home-origin`。项目根在 `../`（lab/package.json，npm workspaces：
> home / server / web 三个子项目依赖统一装在 lab 根 node_modules，避免重复下载；
> 单独拷贝本目录到家宽机部署时，在本目录内 `npm i` 亦可独立安装）。

> 创建：2026-12-05 · 所属里程碑：M1（源站搬家）第一块
> 本阶段范围：**本地收流 + FFmpeg 本地切片 + 分片窗口观测**。
> 不含（后续里程碑挂载）：同步上云（sync/）、RTMP 转推（relay/）、Node Seeder（seeder/）。

## 一、与现有系统的关系（复用说明）

| 复用来源 | 用到的地方 | 差异 |
|---|---|---|
| p2p/live.hls.js 主进程切片循环 | lib/ffmpeg.js | 增加 spawn 异常兜底（缺 ffmpeg 不崩进程）；参数对齐当前生产规格（list 30） |
| p2p/logger.js | lib/logger.js | 改为可配置日志目录 |
| p2p/live.hls.js 的 nms+static 配置 | index.js | 去掉 cluster（家用机单进程足够，纪律 12.3 不过早抽象） |

切片参数为**全系统红线**（与云端镜像假设严格一致）：2s 片 / epoch 序号 / list 30 /
delete_segments+independent_segments+program_date_time / `-c copy` 转封装。
全系统只允许这一个切片点（云端镜像模式后，云端严禁再切）。

## 二、目录结构

```text
home/                    # lab 的 workspace 成员（../package.json 声明）
├── index.js              # 入口：配置加载 → logger → 分片观测 → NMS → FFmpeg 循环
├── (配置统一在 ../config.js：home 段——端口/流名/ffmpeg/HLS 参数)
├── package.json          # 本子项目依赖声明（node-media-server；安装统一在 lab 根）
├── start.bat             # 前台启动（调试用）
└── lib/                  # 除入口外的全部模块（与 seeder/lib 保持一致的组织方式）
    ├── ecosystem.config.js # pm2 托管（生产用：pm2 start lib/ecosystem.config.js）
    ├── logger.js         # 日志镜像落盘（按天滚动，保留 14 天）
    ├── ffmpeg.js         # FFmpeg 保活切片循环
    ├── hls-manager.js    # m3u8 轮询 → 分片窗口 diff（added/removed 事件）
    └── sync-manager.js   # 分片同步上云（先 ts 后 m3u8、单飞 FIFO、对账补传）
```

运行时生成：`html/hls/<流名>/`（HLS 输出）、`logs/`（日志）。

## 三、部署与验证（家宽机）

1. 安装 Node.js ≥18（建议 22 LTS）与 ffmpeg（静态版即可），`node -v`、`ffmpeg -version` 可用；
2. 拷贝整个 `home/` 到家宽机任意目录，在 `home/` 内 `npm i`（实验机上则直接在
   `lab/` 根执行一次 `npm i`，三个子项目共享同一份 node_modules）；
3. 前台试跑：`start.bat`（或 `node index.js`）。预期日志：
   `[nms] 就绪 RTMP:1935 HTTP:8000 …` → `[ffmpeg] 启动，等待推流...`（无流时每 2s 重启属正常）；
4. OBS 设置→推流：服务器 `rtmp://127.0.0.1:1935/live`，串流密钥 `jakEa6sUOi`，开始推流；
   （无 OBS 时可用 FFmpeg 模拟推流：`ffmpeg -re -f lavfi -i testsrc=size=1280x720:rate=24 -f lavfi -i sine -c:v libx264 -preset veryfast -b:v 2000k -c:a aac -b:a 128k -g 48 -f flv rtmp://127.0.0.1:1935/live/jakEa6sUOi`）
5. 验证切片：浏览器开 `http://127.0.0.1:8000/hls/jakEa6sUOi/index.m3u8` 出 `#EXTM3U`，
   且 `html/hls/jakEa6sUOi/` 持续新增 seg_*.ts、日志出现「新分片」；
6. 生产托管：`pm2 start lib/ecosystem.config.js`（开机自启可配 `pm2 startup`）。

## 四、OBS 设置红线（与《P2P实现文档》§五一致）

关键帧间隔 **2 秒**（切片边界跟它走）｜编码 H.264+AAC｜CBR 1500~2000k 起步｜720p/24fps。

## 五、故障排查

| 症状 | 首查 |
|---|---|
| ffmpeg 反复重启不产片 | OBS 是否在推；`netstat -ano | findstr 1935` 是否监听；ffmpegPath 是否可用 |
| 8000 打不开 m3u8 | 日志是否有 `[hls] 新分片`；端口占用 |
| 日志在哪 | `logs/live-YYYYMMDD.log`（console 全量镜像） |

## 六、后续里程碑挂载点（预留，本阶段不实现）

- `sync/`：消费 lib/hls-manager 的 added/removed 事件 → 上传云端镜像（先 ts 后 m3u8）；
- `relay/`：RTMP 转推云端（老 FLV 页保活）；
- `seeder/`：Node 原生 WebRTC 供片（M3，协议规格见 lab/protocol-research/WIRE-PROTOCOL.md）。
