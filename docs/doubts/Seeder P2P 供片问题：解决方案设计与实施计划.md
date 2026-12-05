# Seeder P2P 供片问题：解决方案设计与实施计划

**版本：** 1.0  
**日期：** 2026-12-05  
**依据：**《seeder P2P 供片问题：从零交接文档（2026-12-05）》  
**适用范围：** `livejs/lab` 中的 Node.js Seeder、WebTorrent 风格 Tracker、浏览器 `hls.js + p2pml-hlsjs` 播放端。

---

## 1. 执行摘要

当前系统已经解决了一个重要的应用层故障：入站 DataChannel 在创建 `PeerSession` 时可能已经处于 `open` 状态，原有代码错过 `open` 事件，导致 Seeder 没有发送 kind 0（SegmentsAnnouncement）；观众因此不知道 Seeder 拥有哪些分片，不会发出 kind 1（SegmentRequest），连接虽然建立却不传输数据。修复后，同出口观众已能请求分片并完成实际供片。

目前剩余问题不应再笼统称为“P2P 上传为 0”。应拆成两个独立问题：

1. **出站 Peer 是否真正完成协议层供片。** 历史上 `out-*` 曾出现 DataChannel 打开但没有可确认的请求日志；它是否能服务远程观众尚未被证实。
2. **跨网络 ICE 是否能建立可用的数据通道。** 已观察到同出口 hairpin 入站成功，而远程入站停在 `checking`。现有证据不足以判定 NAT 类型，也不足以断言“只要 Seeder 主动发 offer 就能绕过 NAT”。

### 建议决策

按以下顺序实施，不要一开始就把所有流量切到 TURN：

1. **先完成出站路径的端到端证据闭环。** 远程观众应答 Seeder 的 offer 后，检查实际选中的 ICE candidate pair、DataChannel、kind 0、kind 1、分片发送和观众端收片校验。
2. **同步改善并验证 IPv6。** 如果家宽能获得可从公网访问的全局 IPv6，优先验证 IPv6 直连；这比长期承担 TURN 中继流量更经济。
3. **部署 TURN 作为可靠兜底。** 先以测试 Peer 验证 relay candidate 和真实转发，再接入生产配置。让 ICE 优先选择直连路径，直连失败时才使用 TURN。
4. **不优先采用路由器端口转发/DMZ。** 它需要固定端口范围、路由器配置和安全维护，且不能解决观众侧网络也限制 UDP 的情况。

**关键纠正：Seeder 发起 offer 不等于网络连接一定由 Seeder 单向发起，也不等于能绕过 NAT。** WebRTC ICE 会对候选地址对执行连通性检查；最终是否成功取决于两端 NAT/防火墙行为和候选地址。Offer 方向是信令角色，不是 NAT 穿透保证。

---

## 2. 当前系统事实与边界

以下内容来自交接文档，后续排查应保留这些已验证结论，不重复投入时间证明。

### 2.1 已验证事实

- OBS 通过 RTMP 输入源站；FFmpeg 生成约 2 秒 HLS 分片和播放列表。
- Seeder 从本地 HLS 目录读取 `seg_<epoch>.ts`，并通过 werift DataChannel 发送分片。
- Tracker 负责 WebSocket announce、offer 中继和 answer 中继；它不是媒体数据中继。
- DataChannel label 为 `webtorrent`，使用可靠、有序传输。
- p2pml PeerProtocol 的 kind 0 是分片公告，kind 1 是分片请求，kind 2/3 是数据头和发送完成，kind 4/5 分别表示分片不存在和取消请求。
- 分片文件名 epoch 与 HLS `MEDIA-SEQUENCE` 对齐；观众请求的外部 ID 能映射到 Seeder 文件名。
- 回环 selftest 已验证 kind 1 → kind 2 → kind 3，数据长度 307200B 且 SHA-256 一致。
- 同出口 hairpin 观众已验证入站连接和实际供片。
- `kind 0` 入站漏发问题已修复；直发分块的上传字节统计也已修复。
- 本机只有 Google STUN 被实测为可达；其他已测 STUN 服务超时。
- 本机没有全局 IPv6 地址；远程观众候选中出现过 IPv6 srflx。

### 2.2 尚未证实的事项

- 历史 `out-*` DataChannel 打开后，远程观众是否收到有效 kind 0，以及是否发出 kind 1。
- 历史 `out-*` 是否曾与真正跨网络观众建立连接；“8/8 打开”本身不能证明跨网可用。
- 远程入站失败究竟是端点相关映射、端点相关过滤、上级 NAT/运营商 CGNAT、路由器防火墙，还是其他路径问题。
- 家宽是否可以开通公网 IPv6，以及 IPv6 入站是否被路由器防火墙允许。
- TURN 部署后，Node/werift 和浏览器端是否都能收集、交换并选中 relay candidate。

### 2.3 不应再作为首要怀疑对象的事项

在现有相同代码和环境下，以下项目已有实测排除证据：Windows 防火墙简单拦截、完全无法获取 srflx、answer SDP 基础格式不合规、werift controlled 端不发 ICE 探测、10 位 epoch 被协议编解码截断、供片基础代码路径损坏、epoch 与 HLS 序列号错位。

除非后续改动引入回归，否则不建议重新从这些方向开始排查。

---

## 3. 问题模型：必须分开看三层

### 3.1 Tracker 信令层

Tracker 让两个 peer 发现彼此并交换 offer/answer。Tracker WebSocket 正常、announce 成功，只说明信令通道可用，不代表 ICE 数据通道可用。

### 3.2 ICE / 网络层

ICE 收集 host、srflx、relay 等候选，并对候选地址对进行连通性检查。STUN 主要帮助发现映射地址；它本身不是数据中继。TURN 在直连不可行时提供中继路径。

因此：

- `offer` 被 tracker 转发，不代表 ICE 成功。
- `DataChannel open` 代表数据通道已建立，但不代表应用协议已经交换分片请求。
- ICE `connected/completed` 也应结合最终选中的 candidate pair 判断路径究竟是 host、srflx 还是 relay。
- 如果只有 srflx、没有 relay，遇到严格 NAT 或 UDP 被封锁时仍可能失败。

### 3.3 p2pml 应用协议层

只有在 DataChannel 打开并正确完成协议初始化后，供片才会发生。最小证据链应为：

`DataChannel open` → Seeder 发 kind 0 → 观众识别可用分片 → 观众发 kind 1 → Seeder 读取对应 TS → kind 2 头及二进制块 → kind 3 完成 → 观众确认收到完整分片。

任何一环断开，都不能简单归因于 NAT。

---

## 4. 方案评估

### 方案 A：先验证 Seeder 出站 offer 路径

**目标：** 确认 Seeder 主动创建 offer 的 Peer，能否服务真正跨网络的浏览器观众。

**成本：** 最低，优先实施。  
**预期价值：** 如果已有出站 Peer 能稳定完成 ICE 和供片，可能无需先解决远程观众主动连入 Seeder 的问题。  
**限制：** 不能把“Seeder 主动发 offer”理解为绕过 NAT。ICE 连通性仍由两端候选地址和网络过滤规则决定。

#### 验证方法

1. 选一台与 Seeder 不同公网出口的观众设备，避免同路由器、同 VPN 出口或 hairpin 测试冒充跨网测试。
2. 记录 Seeder 创建 offer 的 peer ID、offer ID、时间和本地候选摘要。
3. 记录浏览器收到 offer、生成 answer、answer 回到 Seeder 的完整时间线。
4. 双端记录 ICE gathering、ICE connection state、PeerConnection state、DataChannel readyState。
5. 在双方记录最终 selected candidate pair：本地/远端 candidate type、地址族（IPv4/IPv6）、协议（UDP/TCP）、端口；日志中可对公网地址脱敏。
6. DataChannel 打开后，检查双方是否收发 kind 0；再检查观众是否发 kind 1。
7. 若收到 kind 1，确认 Seeder 找到对应 `seg_<i>.ts`、发送 kind 2/数据块/kind 3，且上传字节计数增长。
8. 在观众端确认分片被接收并可被 HLS 播放器消费；最好对测试分片做长度或 SHA-256 校验。

#### 结果判读

| 观察结果 | 说明 | 下一步 |
|---|---|---|
| 没收到 answer | 信令、offer 生命周期或 tracker 转发问题 | 查 tracker 的 offer_id/to_peer_id 配对和超时释放 |
| 有 answer，ICE 一直 checking | 网络候选对无法连通 | 记录候选对，转 IPv6/TURN 验证 |
| ICE connected，但 DataChannel 未 open | DTLS/SCTP/DataChannel 生命周期问题 | 查 DataChannel 建立、关闭原因和双方状态 |
| DataChannel open，无 kind 0 | Seeder 公告发送/初始化问题 | 查 `PeerSession` 构造时机、open 竞态和发送异常 |
| 有 kind 0，无 kind 1 | 观众 p2pml 分片选择、公告内容或分片需求问题 | 查 `l`/`p`、目标分片 ID、观众请求队列 |
| 有 kind 1，无 kind 2 | Seeder 文件查找、请求处理或异常问题 | 查 SegmentStore、文件名映射、请求号和异常 |
| 有 kind 2，无 kind 3 | 分块发送、缓冲区背压或接收端解析问题 | 查分块边界、发送队列和协议解码 |
| 有 kind 3，观众仍不能播放 | HLS 接入、分片完整性或播放器状态问题 | 查观众端分片完成回调和 hls.js 错误 |
| 全链路成功，selected pair 为直连 | 出站路径可用 | 优先保留直连方案，继续做稳定性测试 |
| 全链路成功，selected pair 为 relay | 依赖 TURN | 进入 TURN 成本和容量评估 |

**通过标准：** 至少 3 个不同公网出口的观众，各自连续运行 10 分钟；每个观众均能多次完成 kind 1 → kind 2 → kind 3，播放不中断，Seeder 上传统计与实际发送量大致一致。该标准是建议验收门槛，不是已有实测结果。

---

### 方案 B：启用 IPv6 直连

**目标：** 如果家宽可获得全球单播 IPv6，为 Seeder 提供不依赖 IPv4 NAT 映射的直连候选。

**成本：** 低到中，取决于运营商和路由器支持。  
**优先级：** 在方案 A 结果明确后，与 A 并行准备；如果家宽开通 IPv6 容易，可提前申请。

#### 实施步骤

1. 在路由器 WAN/LAN 状态中确认运营商是否下发 IPv6 前缀（通常是 PD），而不是只看到 `fe80::` 链路本地地址。
2. 在 Seeder Windows 网卡上确认存在可用的全局 IPv6 地址；排除临时地址频繁变化带来的可达性问题。
3. 检查 Windows 防火墙和小米路由器 IPv6 入站规则。IPv6 通常不需要传统端口映射，但仍然需要防火墙明确允许对应 UDP 流量。
4. 运行候选探测，确认 werift 能收集 IPv6 host candidate；必要时从真正外网 IPv6 网络进行连通性测试。
5. 浏览器端也必须具备 IPv6 连通能力；仅 Seeder 有 IPv6 不代表双方存在 IPv6 路径。
6. 在实际 PeerConnection 中确认最终选中 IPv6 candidate pair，而不是只看到 SDP 中出现 IPv6 候选。
7. 做 10 分钟以上供片和断线重连测试。

#### 通过标准

- Seeder 有可从公网访问的 IPv6 候选；
- 远程观众具备 IPv6；
- 最终选中 IPv6 直连候选；
- kind 0/1/2/3 全链路正常；
- 不依赖 TURN 仍可稳定供片。

#### 注意事项

- IPv6 地址可能动态变化，不能把一次启动时收集的地址永久缓存。
- IPv6 地址暴露会增加 Seeder 的公网可见性，应只开放必要流量并保留防火墙。
- 若运营商只提供 IPv6 出站、屏蔽入站，仍需 TURN。
- 不要把 `fe80::` 链路本地地址当作公网 IPv6 候选。

---

### 方案 C：部署 coturn，作为标准兜底路径

**目标：** 在两端无法建立直连时，通过公网 TURN 服务器中继 WebRTC UDP 数据。

**成本：** 中到高，主要是带宽和公网流量费用。  
**优先级：** 直连/IPv6 失败后的正式兜底；也可先在测试环境部署以验证技术链路。

TURN 是 ICE 的中继机制。它可以解决某些 NAT/防火墙环境下无法直连的问题，但前提是客户端能够连接 TURN 服务、服务器端口和中继地址配置正确，并且信令交换包含 relay candidate。TURN 不是“装上服务就自动生效”。

#### 推荐部署位置

优先使用现有云端 `114.132.229.184`，但先确认：

- 云厂商安全组/防火墙允许 TURN 监听端口和 relay UDP 端口范围；
- 云主机有稳定公网 IPv4；
- coturn 对外公布的 external/public IP 配置正确；
- relay 端口范围固定且与安全组规则一致；
- TURN 监听端口不要与现有 tracker `8100` 冲突；
- 80/nginx 观众页服务不受影响。

建议优先验证 `TURN over UDP`。若目标观众网络会封锁 UDP，再评估 `TURN over TCP/TLS`（例如 443/TCP），但需要处理端口占用、证书和 nginx/coturn 的监听冲突。

#### 安全要求

- 必须使用长期凭据机制或短期动态凭据；不要把固定明文用户名密码写进公开前端仓库。
- 若浏览器需要拿到 TURN 凭据，应由受控接口签发短时凭据，设置合理有效期。
- 配置 realm、认证密钥、限制 relay 端口范围，并限制不必要的 peer 目标和滥用流量。
- 监控 allocation 数量、带宽、连接失败、认证失败和流量异常。
- 不要开放匿名 TURN。

#### 配置接入原则

1. 仍以 `lab/config.js` 为唯一配置来源。
2. 新增配置键时同步 `config-template.js`，保持键集合一致并添加注释。
3. `iceServers` 应支持 STUN 与 TURN 多条配置；TURN 项包含 URL、用户名、凭据。
4. Seeder 和浏览器必须使用兼容的 ICE server 配置；不要只给 Seeder 配 TURN，却忘了浏览器端。
5. 先让 ICE 正常收集 relay candidate，不要立即强制所有 Peer 只走 relay。
6. 若需要单独验证 TURN，可在测试环境临时采用 relay-only 策略；确认成功后恢复“直连优先、TURN 兜底”的生产策略。
7. 不要在日志中输出 TURN 密钥或完整短期凭据。

#### 带宽估算

交接文档给出的单观众约 4 Mbps 是初步量级估计，应以实际码率和 TURN 统计为准。

粗略估算：

`TURN 出口带宽 ≈ 实际媒体码率 × 同时走 TURN 的观众数`

例如实际 P2P 分片流量按 4 Mbps/观众估算，10 个观众同时走 TURN，TURN 对外发送量约为 40 Mbps；若持续 1 小时，单向出口数据约 18 GB（不含协议开销和重传）。不同云厂商计费口径可能按出站流量、带宽峰值或双向流量计算，必须以实例套餐和账单规则为准。

**重要：** TURN 的价值是为失败的直连提供可靠路径，不应让所有观众无条件长期走 TURN，否则会把 P2P 节省的源站带宽重新变成云端中继成本。

#### 通过标准

- `ice-probe` 能收集到 relay candidate；
- 远程观众和 Seeder 能选中 relay candidate pair；
- DataChannel 正常打开；
- kind 0/1/2/3 全链路成功；
- 连续运行 30 分钟无持续性丢片/断流；
- TURN 服务器流量与观众数、码率大致相符；
- 凭据过期后不能继续新建 allocation，合法刷新后可以恢复。

---

### 方案 D：路由器 UDP 端口转发 / DMZ

**目标：** 把 Seeder 的 ICE UDP 端口范围映射到公网。

**成本：** 中；维护和安全风险较高。  
**优先级：** 不推荐作为主方案。

如果 werift 当前版本确实支持 `icePortRange`，可评估把本地 ICE 端口限制在固定范围，再在路由器上逐端口转发。实施前必须核对项目实际安装版本的类型定义和源码，不能只凭其他版本文档推断配置字段可用。

风险：

- 需要固定端口范围与路由器映射完全一致；
- Windows 防火墙、路由器防火墙、运营商 NAT 三层都可能影响入站；
- 若处于 CGNAT，家用路由器端口转发也无法控制运营商上级 NAT；
- DMZ 会扩大主机暴露面，不建议使用；
- 观众侧严格 NAT/企业网络封 UDP 时，端口转发仍然无效。

仅在确认拥有公网 IPv4、运营商没有 CGNAT、路由器支持可靠 UDP 转发且确有维护需求时，才考虑小范围固定端口转发。不要把 DMZ 作为默认排障手段。

---

## 5. 推荐总体架构

生产目标应是“直连优先，TURN 兜底”，而不是“只靠入站”或“所有流量都中继”。

```text
                         WebSocket 信令
                ┌──────────────────────────┐
                │  云端 wt-tracker-lite    │
                │  announce / offer / answer│
                └────────────┬─────────────┘
                             │
               ┌─────────────┴─────────────┐
               │                           │
       ┌───────▼────────┐          ┌───────▼────────┐
       │ 家宽 Node      │          │ 浏览器观众     │
       │ Seeder         │          │ hls.js+p2pml   │
       │ werift         │          │ WebRTC         │
       └───────┬────────┘          └───────┬────────┘
               │                           │
               └──── ICE 直连候选检查 ──────┘
                         │
                直连成功：P2P DataChannel
                         │
                 直连失败 / relay pair
                         │
                  ┌──────▼───────┐
                  │ 云端 coturn  │
                  │ TURN relay  │
                  └──────────────┘
```

说明：Tracker 只负责信令；TURN 才负责媒体数据通道的中继。两者是不同服务，不能把 Tracker 的 offer/answer 转发能力当作 TURN 能力。

---

## 6. 必须补齐的诊断日志

目前日志需要从“状态文字”升级为“能解释一次 Peer 为什么成功或失败”的结构化事件。建议每条日志都带 `peerId`、`direction`（in/out）、时间戳和阶段。

### 6.1 Peer 生命周期

至少记录：

- Peer 创建原因、方向、offer_id、对端 peer_id；
- offer 创建、发送、收到 answer、setRemoteDescription 成功/失败；
- ICE gathering state、ICE connection state、PeerConnection connection state；
- DataChannel label、readyState、open/close/error；
- Peer 关闭原因、存活时长。

### 6.2 ICE 候选与选中路径

至少记录：

- 本地候选数量，按 host/srflx/relay 分类；
- 远端候选数量，按 host/srflx/relay 分类；
- IPv4/IPv6 数量；
- 最终选中 candidate pair 的类型、协议、地址族；
- 是否发生 ICE restart；
- 失败时最后状态和可获得的错误原因。

注意不要在常规生产日志中无必要地暴露完整公网 IP。可记录候选类型、地址族和脱敏地址；完整 SDP 只在受控诊断模式下短期保存。

### 6.3 p2pml 协议

按会话统计：

- kind 0 发送次数、公告中的 `l`/`p` 数量；
- kind 0 接收次数；
- kind 1 接收次数、请求的 segment ID 和 request ID；
- kind 2 发送次数、声明总长度；
- 二进制实际发送字节数；
- kind 3/4/5 次数；
- 请求处理耗时、文件不存在次数、发送失败次数。

不要只打印“收到命令 c=1”，还要确认该请求对应的文件、实际发送长度和完成状态。

### 6.4 关键计数器

建议心跳输出：

`onlinePeers / activeSessions / inFlightOffers / inboundPeers / outboundPeers / dcOpen / kind0Sent / kind1Received / segmentsSent / uploadedBytes / relaySessions`

计数器必须定义清楚：累计值还是当前值；按进程生命周期还是按会话统计；重连后是否重置。避免再次出现“累计上传”实际没有覆盖真实发送路径的假监控。

---

## 7. 分阶段实施计划

### 阶段 0：冻结当前可用基线

1. 保存当前可运行版本和日志。
2. 执行 `npm run selftest --workspace seeder`，记录结果。
3. 确认入站 kind 0 补发修复仍在，确认直发字节计数仍有效。
4. 不改 Tracker 协议、不改 p2pml vendor、不改 HLS 分片编号。

**交付物：** 基线 selftest 结果、当前配置键清单、一次本地 hairpin 供片日志。

### 阶段 1：出站 Peer 远程端到端验证

1. 增加第 6 节所列的最小诊断字段，优先记录 selected candidate pair 和 kind 0/1/2/3。
2. 选择真正不同公网出口的浏览器观众。
3. 同时观察一个 `out-*` Peer 和一个 `in-*` Peer，避免只看单一方向。
4. 运行至少 10 分钟，保存 Seeder 和浏览器两端日志。
5. 按第 4.1 节结果表定位断点。

**阶段门槛：** 只有看到远程观众实际请求分片并成功接收，才可判定出站方案可用。仅 DataChannel open 不算通过。

### 阶段 2：IPv6 可行性验证

1. 查询运营商是否提供 IPv6 前缀委派。
2. 路由器和 Windows 开启 IPv6，配置最小入站防火墙规则。
3. 确认 Seeder 和测试观众均有全局 IPv6。
4. 用真实 Peer 观察 selected candidate pair。
5. 重复阶段 1 的供片验收。

**阶段门槛：** 只有选中 IPv6 直连并完成供片，才算 IPv6 方案成功；“能看到 IPv6 地址”不算。

### 阶段 3：部署并验证 TURN

1. 在云端部署 coturn，先使用独立测试端口和有限 relay 端口范围。
2. 配置认证、realm、external IP、监听端口、relay 端口范围和防火墙。
3. 使用独立测试程序分别从 Seeder 和浏览器收集 relay candidate。
4. 确认双方 SDP/信令确实携带 relay candidate。
5. 在测试环境临时强制 relay-only，验证真实数据通道和分片传输。
6. 恢复直连优先策略，验证直连失败时能够回退到 TURN。
7. 监控实际带宽和费用。

**阶段门槛：** relay-only 测试成功，且生产策略能在直连失败时选中 relay；同时安全认证和流量限制有效。

### 阶段 4：稳定性与容量验证

- 3 个以上不同网络观众并发；
- 30 分钟以上连续播放；
- 模拟 Seeder 网络短暂断开、Tracker 重连、Peer 关闭和重建；
- 检查 offer 池是否正确释放超时 offer；
- 检查旧 Peer 关闭后是否残留定时器、DataChannel 或请求；
- 检查 TURN 连接数、带宽、流量和认证失败；
- 确认 HTTP 回退仍然可用。

---

## 8. 配置与代码改动约束

所有实施继续遵守原项目交接要求：

1. `lab/config.js` 是唯一配置来源。
2. 任何配置键新增、删除或改名，都必须同步 `lab/config-template.js`；键集合保持一致，每个键有说明注释。
3. 凭据只放在 `config.js`（并确保 gitignore 生效）；模板、代码、日志和文档只使用占位符。
4. CommonJS（Seeder）风格、4 空格缩进；中文注释解释设计原因，不写无信息注释。
5. werift 事件回调内部必须自行 `try/catch`，避免异步回调异常击穿进程。
6. 不修改 `seeder/vendor/pkg-core/`，除非有独立证据证明官方协议实现存在缺陷。
7. 不修改 `C:\www` 生产目录；云端服务启停由人工执行。
8. Git 操作由人工执行。
9. 每次代码修改后运行 `npm run selftest --workspace seeder`。
10. 不应为了测试 TURN 而把生产环境长期切换为 relay-only。

---

## 9. 当前不建议做的事

- **不要继续反复修改 kind 0 编解码。** 当前入站漏发的根因已经定位并修复；先用新日志确认出站路径实际发生了什么。
- **不要只凭 DataChannel open 判断供片成功。** 必须看到 kind 1 和完整分片发送/接收。
- **不要把 offer 发起方向等同于 NAT 出站方向。** ICE 会检查双方候选对，offerer 身份本身不保证穿透成功。
- **不要在没有公网 IPv6 证据前假定 IPv6 一定可用。** 需要两端 IPv6 和可达的防火墙策略。
- **不要把 STUN 当作 TURN。** STUN 发现映射地址，不能替代媒体数据中继。
- **不要一开始强制所有连接走 TURN。** 这会显著增加云端带宽成本。
- **不要优先上 DMZ。** 它扩大暴露面，且无法解决 CGNAT 或观众侧 UDP 封锁。
- **不要在没有 selected candidate pair 的情况下宣称 NAT 类型或连通路径已经确定。**

---

## 10. 最终决策树

```text
远程观众是否能与 Seeder 建立 PeerConnection？
          │
     ┌────┴────┐
     │         │
    能         不能
     │          │
DataChannel open?   是否有可用 IPv6？
     │              │
  ┌──┴──┐       ┌───┴───┐
  │     │       │       │
 是     否      有      无
  │     │       │       │
检查 kind0   查 DTLS/   测 IPv6   部署 TURN
  │        SCTP/DC      │       │
收到 kind1?              直连成功？ relay 成功？
  │                      │          │
┌─┴─┐                 ┌──┴──┐    ┌──┴──┐
│   │                 │     │    │     │
是   否               是    否   是    否
│   │                 │     │    │     │
验证分片  查公告/     采用 IPv6  TURN   采用   查 TURN
传输      观众请求     直连      兜底   中继   配置/网络
```

决策树中的每个节点都必须有日志或测试结果支撑，不要根据单条状态日志跳过中间步骤。

---

## 11. 本轮建议的具体下一步

**第一件事不是部署 coturn，而是给 `out-*` 路径补齐可观测性并完成一次真正跨网测试。**

建议只做一个小范围诊断改动：

- 在 `PeerSession` 统一记录 kind 0 发送和接收；
- 在 `onMessage` 记录 kind 1 请求、segment ID、request ID；
- 在 ICE 状态稳定后输出 selected candidate pair（若当前 werift API 可取得；先核对安装版本 API，不猜方法名）；
- 记录每个 Peer 的关闭原因和存活时间；
- 保留现有 1.5 秒公告补发，但避免无节制重复广播；后续可根据对端协议初始化时序决定是否需要更精确的握手。

拿到这次日志后，只需回答三个问题：

1. 远程观众是否真正与 Seeder 建立了 ICE 连接？选中哪类候选？
2. 远程观众是否收到了 kind 0 并发出 kind 1？
3. 如果没有直连，relay candidate 是否能建立连接并完成同样的供片链路？

这三个答案足以决定接下来是修应用层协议时序、改善 IPv6/直连，还是正式投入 TURN。

---

## 12. 参考资料

以下资料用于解释 ICE、TURN 的标准行为；项目自身事实仍以交接文档和实际运行日志为准。

1. [RFC 8445 — Interactive Connectivity Establishment (ICE)](https://www.rfc-editor.org/rfc/rfc8445.html)：ICE 候选收集、候选对和连通性检查机制。
2. [RFC 8656 — Traversal Using Relays around NAT (TURN)](https://www.rfc-editor.org/rfc/rfc8656.html)：TURN 中继工作方式、适用场景，以及中继带宽成本。
3. [RFC 8835 — Transports for WebRTC](https://www.rfc-editor.org/rfc/rfc8835.html)：WebRTC 对 ICE、STUN、TURN 和 IPv4/IPv6 的传输要求。
4. [werift 官方文档](https://shinyoshiaki.github.io/werift-webrtc/website/build/docs/)：用于核对当前安装版本的 PeerConnection 配置和 API；具体字段以项目 lockfile 对应版本为准。

---

## 13. 结论

当前项目已经从“本地能否供片”的问题，进入“不同网络环境下如何可靠建立 Peer”的阶段。应用层供片主链路已有成功实测，不应再把所有失败都归因于分片协议。

最经济、风险最低的路线是：**先用远程观众验证出站 Peer 的完整供片链路；再验证家宽 IPv6；最后部署 coturn 作为直连失败时的标准兜底。**

这条路线既保留 P2P 直连节省带宽的优势，也为严格 NAT、CGNAT 和企业网络限制提供可控的回退能力。
