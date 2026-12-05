# 开发路线 · 源站搬家 + node 原生 WebRTC 做种

> 创建：2026-12-05 · 状态：路线定稿，待高级模型推理细节后实施
> ⚠️ 优先级指针（2026-12-05）：本文的具体实施已被《lab开发文档.md》及其头部「用户执行指令修订」、《development-notes/M0-解答.md》裁决取代细化；冲突时以后两者为准。本文 §3 的无头浏览器降级预案已按用户指令降权为非正式任务。
> 决策记录：用户选择 node 原生 WebRTC 方案（放弃无头浏览器优先路线）；
> 观众不要求同步（延迟换容量已实施）；阶段二 wt-tracker 已编译可直接复用为信令。
> 本文档目标读者：高级模型 / 后续开发者。§8 是给高级模型的推理输入清单。

---

## 0. 一句话定义

把源站从云服务器搬到家庭推流机：OBS 只推本地 RTMP，家宽 node 服务完成
**收流 → 切片 → 分片同步上云 → node 原生 WebRTC 做种供片**；
云服务器降级为「信令 tracker + HTTP 兜底镜像」；观众 p2pml 拉云端 m3u8，
P2P 优先直连家宽 seeder，失败走云端 HTTP。

## 1. 目标架构（定稿）

```
家宽推流机（14.145.8.161，新源站）                   云服务器（114.132.229.184）
├── OBS → rtmp://127.0.0.1:1935                     ├── wt-tracker :8100（已编译，广播 peer）
├── home-origin（node 服务，本项目核心）：            ├── koa 同步接收路由（token 鉴权）
│     ├── nms 收 OBS 流（复用 node-media-server）     │     → 镜像写入 html/hls/jakEa6sUOi/
│     ├── ffmpeg 切片（2s 片、epoch 序号、list 30）   ├── nms static → HTTP 兜底（与源站序号一致）
│     ├── 同步器：ts 先行、m3u8 随后、删除同步         ├── nms 收家宽转推 RTMP → 老 FLV 页(ws-flv)保活
│     ├── RTMP 转推：-f flv → 云端（老页数据源）       └── koa 老聊天/接口不动
│     └── seeder（node 原生 WebRTC，见 §5）
观众：p2pml 拉云端 m3u8 → P2P 连家宽 seeder → 失败 HTTP 兜底云端镜像
```

**收益**：服务器出口只剩 HTTP 兜底份额；OBS 本地推流免疫公网抖动；淘汰公共 tracker。
**代价（已确认接受）**：家宽机为单点（挂=全挂）；家宽上行承担主分发+同步+转推（8 人约 23Mbps，待实测上行）；
实现复杂度高（node 原生 seeder 是周级项目）。

## 2. 组件与职责

| 组件 | 位置 | 职责 | 复用/新建 |
|---|---|---|---|
| home-origin 源站服务 | 家宽机 | 收流/切片/同步/转推/seeder | nms 与 live.hls.js 逻辑大量复用；seeder 新建 |
| 同步接收路由 | 云 koa.js | PUT 接收分片、鉴权、过期清理 | 新增路由 |
| 镜像模式 | 云 | nms(static+ws-flv)+koa，**无 ffmpeg** | 由 live.hls.js 裁剪而来（新文件 mirror.js） |
| wt-tracker | 云 :8100 | 信令广播 | 已编译完成（阶段二断点），直接跑 |
| 观众页 | 云 p2p/index.html | 播放+随机错位 | 仅 announceTrackers 切自建（一行） |

## 3. 里程碑（每步有独立验收）

### M0 勘测与协议规格（0.5 天）——**喂给高级模型的前置材料**
- [ ] 家宽机环境盘点：Node 版本、上行速率实测（≥20Mbps 门槛建议）、CPU/内存
- [ ] 协议勘测（材料都在本地，见 §8）：产出《p2pml wire 协议规格》——
  tracker announce 消息形状、datachannel 命令枚举（kinds 0~5）、infoHash 派生算法、
  peerId 格式、分块大小、超时/重试参数、SDP/ICE 配置
- [ ] 云端现状盘点：nms static 行为、koa 路由挂接点、html/hls 目录权限

### M1 源站搬家（1 天，不含做种）——**先让"云=镜像"跑通**
- [ ] `lab/home-origin/`：nms(本地 1935) + ffmpeg（参数复用 live.hls.js：
  2s/epoch/list30/delete_segments/转封装）+ 同步器 + RTMP 转推云端
- [ ] 同步器设计（详见 §6）：上传队列严格「ts 先于其 m3u8」、token 鉴权、
  失败重试退避、删除跟随源站、断线后按云端缺失清单补传
- [ ] 云端 koa：`POST /sync/upload`（token + 白名单后缀 .ts/.m3u8 + 大小上限）
  写入 html/hls/jakEa6sUOi/；`DELETE`/清理跟随源站信令
- [ ] 云端切镜像模式：live.hls.js 的 ffmpeg 退役（避免两套序号），
  nms 保留（static + 收转推 RTMP 服务老 FLV 页）
- [ ] 验收：云端 m3u8 持续更新且序号与源站一致；老 FLV 页正常；
  家宽断网 30s 恢复后自动补传；观众全程无感

### M2 信令自主（0.5 天，阶段二断点复活）
- [ ] wt-tracker 启动（pm2）+ 云安全组/系统防火墙两层放行 8100
- [ ] p2p/index.html `announceTrackers` 切 `ws://114.132.229.184:8100`
  （保留公共 tracker 兜底双写一周）
- [ ] 验收：Peer 连上日志 trackerUrl 为自建

### M3 node 原生 seeder（3~7 天，最大不确定块，§5 详述）
- M3.1 选型 spike：node-datachannel vs werift，各写最小 PoC 与真实浏览器 p2pml 完成一次建联+数据往返
- M3.2 tracker 客户端：ws 长连、announce（started/update/stopped）、
  offers 批量提交、offer/answer 中继处理、interval 遵从、断线退避重连
- M3.3 数据频道供片：SegmentRequest → 本地存储取片 → SegmentData 分块回送；
  SegmentAbsent / CancelSegmentRequest 状态机；背压与并发上限
- M3.4 集成验证：seeder 与 2~3 个真实观众同 swarm，
  对比「分片完成：P2P」比例与无头浏览器基线（若无头基线曾测试）
- **降级预案**：M3 若卡死超过预算 → 无头浏览器 seeder 兜底（约 1 天可上线，
  逻辑已在阶段三设计），node 原生转回研究项

### M4 观测收尾（0.5 天）
- [ ] 命中率统计（页面日志「分片完成」来源占比）
- [ ] 服务器出口速率对比（镜像模式 vs 现状）
- [ ] README/执行单/直连率表收尾更新

## 4. 技术选型：node WebRTC 栈（M3.1 裁决）

| 候选 | 性质 | 优点 | 风险 |
|---|---|---|---|
| **node-datachannel**（libdatachannel 绑定） | 原生模块，有预编译二进制 | 性能好、API 完整（含 datachannel）、社区活跃 | Windows 预编译 ABI 覆盖需验证（本机 Node 22 / ABI 127） |
| **werift** | 纯 TypeScript 实现 | 零原生依赖、Windows 零编译痛苦、代码可读可调试 | 性能低于原生；API 覆盖面需核对（datachannel 支持确认） |
| wrtc（node-webrtc） | 原生 | 老牌 | 项目基本停更，Node 22 ABI 大概率不匹配——**排除** |

裁决标准：能否在本机与浏览器 p2pml 建立数据频道并双向收发（PoC 一票通过制）。

## 5. node 原生 seeder 设计骨架

```
seeder 进程
├── TrackerClient（ws://云:8100）
│     announce{infoHash, peerId, offers[]...} → 收 answer/offer 中继 → 建 RTCPeerConnection
├── PeerPool
│     每观众一条 RTCPeerConnection + 1 条有序 datachannel
│     消息：JSON 信令（kinds 0~5，见 §7）+ 二进制 SegmentData 分块
├── SegmentStore
│     源站本地切片文件 mmap/read 流 → 按请求回送；容量与淘汰策略（保留最近 N 片）
└── Watchdog
      同步器/切片停滞检测 → 自动重启；日志镜像（复用 p2p/logger.js 模式）
```

关键行为对齐（必须与浏览器 p2pml 完全一致，否则 swarm 不认）：
- peerId 形如 `-PM0400-` + 12 位随机（观察到的格式）
- infoHash 必须与观众一致（观察值 `6GSYnb9zXsDhRZuI1qUD`；派生算法见 §8-Q1）
- tracker 消息字段与 p2pml-core 的 TrackerClient 逐字段对齐
- datachannel 消息：JSON 控制帧（kinds：0=SegmentsAnnouncement, 1=SegmentRequest,
  2=SegmentData, 3=SegmentDataSendingCompleted, 4=SegmentAbsent, 5=CancelSegmentRequest）
  + 二进制数据帧；分块大小/分帧方式从 bundle 提取

## 6. 同步器设计要点

- 上传队列：文件监听（fs.watch 或轮询 m3u8 diff）→ 队列按「ts → 其 m3u8」顺序出队
- 幂等：云端按文件名覆盖写；校验长度（Content-Length 对比）
- 断线续传：心跳比对云端缺失清单（GET /sync/manifest）→ 补传
- 清理：源站 delete_segments 删除时向云端发删除信令（防云端磁盘无限涨）
- 鉴权：静态 token（配置文件）+ 仅 .ts/.m3u8 后缀 + 单文件大小上限
- 限速：同步上行 ~码率一份（约 2~4Mbps），可与 P2P 分发共存（家宽上行预算内）

## 7. 风险登记

| 风险 | 影响 | 缓解 |
|---|---|---|
| infoHash/协议细节对不上 → swarm 拒绝 | seeder 完全无效 | M0 勘测产出规格；PoC 一票通过制；本地 bundle 是唯一真源 |
| 原生模块 Windows ABI 不匹配 | node-datachannel 装不上 | werift 纯 TS 备选 |
| 家宽机单点故障 | 全系统不可用 | 看门狗自动重启；云端镜像保留最后窗口；文档明示此取舍 |
| 同步时序错乱 → 观众 404 | 播放中断 | ts 先于 m3u8 强制顺序；云端缺片时不更新 m3u8 |
| 1080p 大切片 P2P 超时 | 命中率跌 | 码率分档决策表已备（直连率表 §五）；必要时回落 720p/2500 |
| 老 FLV 页流源中断 | 老观众黑屏 | RTMP 转推保活；验收项含老页检查 |

## 8. 给高级模型的推理输入清单（Open Questions）

> 以下每条都附验证材料位置。材料获取：`curl -o p2pml-core.js
> https://cdn.jsdelivr.net/npm/p2p-media-loader-core@4/dist/p2p-media-loader-core.es.min.js`
> （已验证可拉取，约 110KB）；wt-tracker 服务端源码在
> `node_modules/wt-tracker/lib/*.ts`（fast-tracker.ts 是 tracker 侧 announce 处理，可反推客户端消息）。

- **Q1 infoHash 派生算法**：观察值 `6GSYnb9zXsDhRZuI1qUD`（swarmId=livejs-p2p-v1，
  流 externalId=1796413212 随时间递增——但 infoHash 恒定，说明派生自 streamName/swarmId 而非序号）。
  请从 bundle 反混淆出精确算法（疑似 sha1(something)），给出 node 复刻代码。
  搜索线索：bundle 内 `createInfoHash|infoHash|sha1|digest`。
- **Q2 tracker announce 状态机**：消息字段（action/info_hash/peer_id/offers[]/numwant/interval/
  event started|update|stopped）、offers 数量与刷新节奏、answer 中继格式、断线重连退避。
  材料一：bundle 内 TrackerClient 相关（搜 `announce`、`offers`）；
  材料二：wt-tracker `lib/fast-tracker.ts`（服务端视角的字段处理）。
- **Q3 WebRTC 提议方向与 glare 处理**：p2pml 谁发 offer（新加入者？连接数少者？）、
  是否双向都发（polite/impolite 策略）、ICE 服务器注入方式（rtcConfig 透传）。
- **Q4 datachannel 参数与分帧**：channel label、ordered/最大重传、二进制消息边界、
  SegmentData 的 16KB 分块与消息重组规则。材料：bundle 内 `datachannel|createDataChannel|
  binaryType|chunkSize`。
- **Q5 供片状态机**：kinds 0~5（SegmentsAnnouncement/Request/Data/SendingCompleted/Absent/Cancel）
  的触发时机、超时（观察到 bytes-receiving-timeout）、重试与背压策略。
- **Q6 node-datachannel vs werift 选型评审**：按 §4 裁决标准给出对比结论与 PoC 代码骨架。
- **Q7 同步器设计评审**：按 §6 要点评审上传队列/顺序保证/幂等/清理语义的完备性，
  特别注意「m3u8 引用的 ts 必须先于 m3u8 存在」的强顺序约束在断线重连下的正确性。
- **Q8 容量模型复核**：承载公式 `出口 ≈ 码率×(1+N×(1−p))`、N≤2.404/(1−p)（4000k 档）
  是否有遗漏的成本项（转推 1 份、tracker 流量、信令开销）。

## 9. 实施纪律

1. 每个 M 完成后更新本文档勾选 + README §九；
2. 所有实验代码进 `lab/`，**不得改动现有运行文件**（home-origin 代码也在 lab 开发，
   定稿后打包部署到家宽机）；
3. 涉及云端 live 行为的切换（镜像模式、ffmpeg 退役）必须与用户确认时机（直播空窗执行）；
4. 协议对齐以本地 bundle 为唯一真源，不要凭记忆或旧文档臆测字段。
