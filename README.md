# Node P2P 直播系统

网页视频直播 + WebRTC P2P 分片分发：**10 Mbps 服务器上行，通过观众互相供片支撑多人同时观影**。
推流端切片后同步上云形成 HTTP 兜底镜像；观众之间通过 WebRTC DataChannel 互相供片（P2P），
命中率越高、服务器带宽压力越低——P2P 占比实时显示在观众页状态栏。

## 架构总览

```
OBS ──RTMP──> 推流端本机                      云端服务器                          观众浏览器
             ├─ home   切片(2s/片,epoch) ──sync──> ├─ server:3000  同步接收/镜像静态/聊天   ├─ web 观众页
             │          (html/hls 本地留档)        │                (index.m3u8 动态生成)   │   hls.js + p2pml
             └─ seeder 做种器 ──WebRTC DataChannel─┼─ tracker:8100  offer/answer 信令中继 ←┤   互为 peer 供片
                                                   └─ IIS:80        观众页站点根
```

- **HTTP 兜底**：所有观众都能从云端镜像拉到分片（`ACAO=*`，跨域可用）——P2P 不可用时播放不中断；
- **P2P 加速**：观众之间互相供片，命中率实时显示（`P2P块:xxxx（xx%）`），占比越高服务器越省；
- **信令**：自建 lite tracker（8100）中继 offer/answer；tracker 之间 swarm 不互通，同一 swarm 的成员须至少共有一个 tracker。

## 目录结构

| 目录 | 内容 |
|---|---|
| `home/` | 推流端源站：RTMP 收流(nms 1935) + FFmpeg 切片(2s/片, epoch 序号) + 分片同步上云 + 文件日志；`index.js` 入口，模块在 `lib/` |
| `seeder/` | 推流端做种器：werift(WebRTC) + **官方 p2pml 线协议厂商件**（`vendor/pkg-core/`），应答观众 offer 并从本地切片目录供片 |
| `server/` | 云端服务（3000）：聊天(/submit /messages) + 分片同步接收(/sync/*，token+HMAC) + 镜像静态(/mirror/hls/*，index.m3u8 **动态生成**) + 观众连入日志(logs/visitors/) + 缓存周期清理 |
| `web/` | 观众端一体页（IIS 站点根）：观影(hls.js + p2p-media-loader，`web/dist/` 预构建 importmap) + 聊天室；`js/player.js` 主逻辑（含 P2P 占比、延迟看门狗、冷启动等打洞策略） |
| `tools/` | `wt-tracker-lite.js`（零依赖 WebTorrent 信令中继，替代装不上的官方 wt-tracker）、`patch-nms-cors.js`（nms CORS 顺序修复，postinstall）、`sync-selftest.js`、`cloud-logs.mjs` |
| `docs/` | 任务流程账本、M3 执行单、云端任务书/执行记录、整理与脱敏记录、M0 疑点清单等 |
| `protocol-research/` | p2p-media-loader v4 逆向研究：线协议规格 `WIRE-PROTOCOL.md`、编译产物（seeder vendor 的来源）、验证脚本 |

## 快速启动

### 云端服务器（C:\www-p2p-live，git 工作区）

```
启动服务端.bat        # server(3000) + tracker(8100) 双窗口
```
前置：`config.js` 已合并（不入库，手动维护）；数据库/安全组照旧。

### 推流端（本机 / 家宽机，lab 工作区）

```
启动推流端.bat        # home(切片+同步) + seeder(做种) 双窗口
```
前置：OBS 已推流 `rtmp://127.0.0.1:1935/live/<流名>`；`config.js` 在 lab 根。

### 观众

浏览器打开 `http://<服务器地址>/`（IIS 站点根 = `web/`）。URL 参数可覆盖：
`?src=<m3u8>` `?swarm=<swarmId>`（测试隔离用）`?api=<聊天基址>`。

## npm scripts（lab 根）

| 命令 | 作用 |
|---|---|
| `npm run home` / `seeder` / `server` / `web` | 各子项目启动（workspace 转发） |
| `npm run tracker` | 本地/云端信令中继（8100） |
| `npm run check` | 20 个 js 文件语法检查 |
| `npm run selftest --workspace seeder` | seeder 全链路本地回环自测（不依赖 tracker/浏览器） |

## 配置纪律

**唯一来源 `lab/config.js`**（gitignored，不随仓库分发；部署时手动放置）。
**增删配置必须同步 `config-template.js`**（键集一致 + 每键注释）。详见 `AGENTS.md`。

## 关键机制与红线（摘要）

- **swarm 一致性**：观众页 `SWARM_ID=node-p2p-live-video` 与 seeder `config.js seeder.infoHash`（`0S8LjGyqMInyE+fZw6WK`，由 swarmId 派生）必须配对一致，否则 P2P 静默失效；与旧生产 `livejs-p2p-v1` 隔离。
- **单一切片点**：全系统只有推流端 home 的 ffmpeg 切片；分片文件名 = `seg_<纪元秒>.ts`（epoch 即墙钟，跨重启单调）。
- **镜像播放列表 = 派生态**：云端不存静态列表文件，`/mirror/hls/<流>/index.m3u8` 实时扫描镜像目录、按**连续纪元段**生成（段内 sn=纪元，与 seeder 文件名对齐；跳号截断、MEDIA-SEQUENCE 单调钳制）。
- **同步自愈**：同步失败靠 30s 对账自动补传；镜像与本地缓存均有 10 分钟脏数据周期清理。
- **做种**：seeder 每轮 announce 必须携带 offers（否则不被分发）；跨网打洞失败先查 `seeder/README.md` 防火墙一节（nvm 符号链接坑）。

## 容量表（服务器上行 10 Mbps，稳态近似）

| 档次 | 码率(含开销) | 命中率 0% | 50% | 70% | 90% |
|---|---|---|---|---|---|
| 1080p @ 4000k（当前） | 4.3 Mbps | 2 人 | 3~4 | 5 | 14 |
| 1080p @ 2500k | 2.8 Mbps | 3 | 6 | 9 | 26 |
| 720p @ 1500k | 1.7 Mbps | 5 | 10 | 16 | 48 |
| 720p/480p @ 800k | 1.0 Mbps | 10 | 19 | 31 | 91 |

命中率 >70% 后瓶颈转移到**观众上行**（家宽上行，按 30 Mbps 估：4000k@90% 时约 8 人）。
模型：服务器流量 ≈ `R × (1 + (N-1)×(1-h))` ≤ 10 Mbps；N 小于临界点时处于「死亡谷」（人少反而卡），跨过后人数是带宽。

## 文档索引

- `docs/任务流程.md` —— 主账本（变更日志最新在上，全程纪要）
- `docs/M3-做种功能执行单.md` —— 做种联调执行单与排错速查
- `docs/2026-12-05-目录整理与脱敏记录.md` —— 目录/配置/依赖归属与脱敏档案
- `docs/云端任务书.md` / `docs/云端执行记录.md` —— 云端侧任务与操作记录
- `docs/开发路线-源站搬家与node原生做种.md` —— M1~M4 里程碑与选型裁决
- `protocol-research/WIRE-PROTOCOL.md` —— p2pml 线协议规格（【源码确认】级，seeder 实现依据）
- `AGENTS.md` —— Agent 会话约定（配置纪律 / git 手动 / 生产只读等）

## 约定

- git add/commit/push **主人手动**；Agent 只改文件并汇报提交点；
- `C:\www` 旧生产目录只读；云端服务启停主人手动（bat 双窗口）；
- 凭据只在 `config.js`；测试用 `?swarm=` 参数隔离，禁连生产 swarm。
