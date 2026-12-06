# Node P2P 直播系统

English | [简体中文](README.md)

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

## 部署指南

### 一、云端服务器（仓库根）

1. **代码**：`git clone` / `git pull`；
2. **依赖**：根目录 `npm install`（workspace 一次装全；postinstall 自动执行 nms CORS 补丁——源码锚点不匹配会显式失败，属 fail-fast 设计）；
3. **配置**：复制 `config-template.js` 为 `config.js`（工作区根，gitignored 不随仓库），填入实际值；
4. **IIS**：站点根指向 `web/`（`web.config` 已含默认文档与 .m3u8/.ts MIME）；
5. **安全组/防火墙**：入站 TCP 3000（API+镜像）、TCP 8100（tracker 信令）；IIS 80 照旧；
6. **启动**：双击 `启动服务端.bat`（server 3000 + tracker 8100 双窗口；也可分别跑 `server.bat` / `tracker.bat`）；
7. **验证**：
   - `curl http://<服务器>/health` → 200；
   - `curl http://<服务器>:3000/mirror/hls/<流名>/index.m3u8` → 200 且含 `#EXT-X-MEDIA-SEQUENCE`；
   - `curl http://<服务器>:8100/stats.json` → peers 计数（观众+seeder 连上后增长）。

### 二、推流端（新设备从零）

1. **Node**：安装 Node ≥18（建议 22 LTS，可用 nvm4w）。⚠️ nvm 的 `C:\nvm4w\nodejs` 是**符号链接**——防火墙规则必须用真实路径（`(Get-Item C:\nvm4w\nodejs\node.exe).Target`），见下方防火墙节；
2. **FFmpeg**：`winget install Gyan.FFmpeg`。注意：已在运行的 home 进程继承的是启动时的 PATH——**安装后重启 home 窗口**；若用固定目录安装，改 `config.js` 的 `home.ffmpegPath` 为完整路径更稳；
3. **代码与依赖**：clone/pull 工作区 → 根目录 `npm install`；
4. **配置**：复制 `config-template.js` 为 `config.js` 放仓库根（`sync.baseUrl` 指云端 3000；`seeder.trackerUrl` 指云端 8100；`home.ffmpegPath` 视安装方式）；
5. **防火墙**：双击 `allow-firewall.bat`（自动提权；放行 node.exe **入站 UDP**——werift 打洞探测 + 本地服务 TCP 端口）。**不做这步，跨网观众的入站探测被拦，P2P 建不了联**（现象：seeder 日志大量 `等待入站通道超时`）；
6. **OBS**：推流地址 `rtmp://127.0.0.1:1935/live/<流名>`（流名 = `config.stream.key`）；
7. **启动**：双击 `cast.bat`（先 home，3 秒后 seeder，双窗口；`cast.bat home|seeder|check` 可单独启动或检查环境完整性）；
8. **验证**：
   - home 窗口出现 ffmpeg 帧统计 + `[sync] 诊断 uploaded` 增长（分片已推往云端镜像）；
   - seeder 窗口 `tracker 已连接`；
   - 云端 `:8100/stats.json` peers ≥ 2（观众 + seeder）。

### 三、排错速查（推流端）

| 现象 | 处置 |
|---|---|
| seeder `等待入站通道超时` | 入站探测被拦：先 `allow-firewall.bat`；仍不行查 nvm 符号链接规则（见上）；再不行查 NAT（路由器端口转发/DMZ 或 TURN 兜底） |
| `spawn ffmpeg ENOENT` | ffmpeg 未装/不在该进程 PATH——装完**重启 home 窗口**（home 也有 10 秒自动重试兜底） |
| 观众页 `502 Bad Gateway` / `ERR_CONTENT_LENGTH_MISMATCH` | 本机代理 / VPN / 隧道类工具劫持——关闭后强刷（云端侧直连实测全 200 即可证实） |
| 观众页 P2P 占比 0 | 确认 `?swarm=` 未被改、观众页 SWARM_ID 与 seeder infoHash 配对一致、tracker 8100 双方可达 |
| nms 日志 `port undefined:8000` | nms 4.4.6 日志显示怪癖，端口实际正常监听，无需处理 |

深入排查：`docs/seeder-P2P供片问题交接文档.md`（自包含交接文档）、`docs/seeder入站超时定位.md`、`seeder/README.md`（防火墙详节）。

### 四、观众

浏览器打开 `http://<服务器地址>/`（IIS 站点根 = `web/`）。URL 参数可覆盖：
`?src=<m3u8>` `?swarm=<swarmId>`（测试隔离用）`?api=<聊天基址>`。
起播策略：先等 P2P 打洞（≤10s）再拉流（不从服务器 HTTP 冷启动）；声音默认开启（被浏览器策略拦截时任意点击/按键解除）。

## npm scripts（仓库根）

| 命令 | 作用 |
|---|---|
| `npm run home` / `seeder` / `server` / `web` | 各子项目启动（workspace 转发） |
| `npm run tracker` | 本地/云端信令中继（8100） |
| `npm run check` | 20 个 js 文件语法检查 |
| `npm run selftest --workspace seeder` | seeder 全链路本地回环自测（不依赖 tracker/浏览器） |

## 配置纪律

**唯一来源 `lab/config.js`**（gitignored，不随仓库分发；由 `config-template.js` 复制并填入实际值而来）。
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
- `docs/seeder-P2P供片问题交接文档.md` —— 做种供片问题的自包含交接文档（跨模型协作用）
- `docs/seeder入站超时定位.md` —— 入站通道超时的定位记录
- `docs/目录整理与脱敏记录.md` —— 目录/配置/依赖归属与脱敏档案
- `docs/云端任务书.md` / `docs/云端执行记录.md` —— 云端侧任务与操作记录
- `docs/开发路线-源站搬家与node原生做种.md` —— M1~M4 里程碑与选型裁决
- `protocol-research/WIRE-PROTOCOL.md` —— p2pml 线协议规格（【源码确认】级，seeder 实现依据）
- `AGENTS.md` —— Agent 会话约定（配置纪律 / git 手动 / 生产只读等）

## 约定

- git add/commit/push **主人手动**；Agent 只改文件并汇报提交点；
- `C:\www` 旧生产目录只读；云端服务启停主人手动（bat 双窗口）；
- 凭据只在 `config.js`；测试用 `?swarm=` 参数隔离，禁连生产 swarm。
