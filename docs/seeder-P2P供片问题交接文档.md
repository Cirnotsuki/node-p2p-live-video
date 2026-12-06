# seeder P2P 供片问题：从零交接文档（2026-12-05）

> 读者假设：你从未看过这个仓库、不认识作者，但具备 WebRTC / WebTorrent 信令 / HLS 的基础知识。
> 读完后你应该能：①复述系统结构与数据流；②知道哪些假设已经被实测排除（别重复踩）；③判断剩下的问题该往哪个方向解。
> 所有结论后面都标了来源：【实测】= 在出问题的那台机器上跑出来；【源码】= 读代码得出；【推断】= 没验证。

---

## 1. 一句话摘要

一个「家宽 PC 做 Node 侧做种器、浏览器观众从它拉 HLS 分片」的 P2P 直播系统，长期表现为
**P2P 上传恒为 0**，日志被 `应答 offer 失败：等待入站通道超时` 刷屏。
2026-12-05 已定位并修复真正的根因（入站会话漏发 kind 0 公告，导致观众永远不请求），本地实测供片成功；
**仍未解决**的是「来自其他网络的观众打不进家宽 NAT」这一层。

---

## 2. 系统结构

```
OBS ──rtmp──▶ [lab/home]  家宽源站：ffmpeg 切 2s 分片 → home/html/hls/<streamKey>/seg_<epoch>.ts + index.m3u8
                    │
                    ├── HTTP 直出（回退路径）
                    │
                    └── [lab/seeder] Node 做种器（werift 实现 WebRTC + 厂商 p2pml 线协议）
                              │  WebSocket announce（自带 offers）
                              ▼
                        [云端 <SERVER_IP>:8100] wt-tracker-lite（自建 WebTorrent tracker）
                              ▲
                              │  WebSocket announce / offer 中继 / answer 中继
                              │
                    [浏览器观众] lab/web/js/player.js（hls.js + p2pml-hlsjs）
```

两类连接方向，**必须区分开**，它们失败的原因完全不同：

| 方向 | 谁发 offer | 现象 |
|---|---|---|
| `in-*`（入站） | 浏览器发 offer，seeder 应答 | 曾 0/20 成功（20s 超时） |
| `out-*`（出站） | seeder 每轮 announce 带 5 个 offer，浏览器应答 | 8/8 能连、但历史上传 0 字节 |

---

## 3. 协议与数据流（改代码前必须知道）

**信令（WebTorrent tracker 风格，JSON over WebSocket）**
- seeder 首条必须是 `event:"started"` 的 announce，**但不带 offers**；之后每轮（服务端 interval，客户端下限 20s）announce 带 `offers`。
- 只有带 `offers` 的 announce 才会让 tracker 把 offer 分发给同 swarm 的其他 peer【源码】。
- offer 下行：`{action:'announce', offer_id, peer_id(发起方), offer:{type:'offer', sdp}}`
- answer 上行：`{action:'announce', peer_id(回答方), to_peer_id(offer方), offer_id, answer:{type:'answer', sdp}}`
- `info_hash` / `peer_id` 是 **20 字符原样字符串**（不是二进制/URL 编码），这是自建 lite tracker 的约定【源码】。

**数据通道**
- label 固定 `webtorrent`，binaryType `arraybuffer`，ordered reliable。
- 非 trickle：offer/answer 的 SDP 里一次性带全候选。
- 分片命令（p2pml 官方 PeerProtocol，kind 含义）：

| c | 含义 | 载荷 |
|---|---|---|
| 0 | SegmentsAnnouncement（我有哪些片） | `{c:0, l:[...已加载], p:[...HTTP 加载中]}` |
| 1 | SegmentRequest | `{c:1, i:片段号, r:请求号}` |
| 2 | SegmentData 头 | `{c:2, i, r, s:总字节}`，随后是裸字节分块（≤65535） |
| 3 | SendingCompleted | `{c:3, i, r}` |
| 4 | SegmentAbsent | `{c:4, i, r}` |
| 5 | CancelSegmentRequest | `{c:5, i, r}` |

**关键语义**：观众侧只有知道「这个 peer 有哪些片」（kind 0 的 `l`）才会向它发 kind 1。
**这是本次故障的核心**——seeder 没发 kind 0，观众就永远不请求，通道空转到超时。

**片段号（很重要，以前踩过坑）**
- 分片文件名 `seg_<epoch>.ts`，epoch = 墙钟秒（如 `seg_1796483146.ts`）。
- 播放列表 `#EXT-X-MEDIA-SEQUENCE` 也写成同一个 epoch【实测 index.m3u8】。
- p2pml-hlsjs 里 `externalId = live ? sn : index`（`pkg-hlsjs/lib/segment-manager.js:57`），hls.js 的 `sn` = MEDIA-SEQUENCE + index ⇒ **观众请求的 `i` 正好等于 seeder 的 epoch**。
- 所以 `i` ↔ 文件名是能对上的，不要再怀疑 ID 空间。

---

## 4. 代码地图（相对 `livejs/lab/`）

| 文件 | 职责 | 关键点 |
|---|---|---|
| `config.js` | **唯一配置源**（所有子项目只读它） | `seeder.{trackerUrl,hlsDir,infoHash,offersPerAnnounce,maxPeers,iceServers}` |
| `config-template.js` | 配置模板，键集必须与 config.js 一致 | 每个键要有注释 |
| `seeder/index.js` | 进程入口：announce 循环、offer 池、入站应答、心跳、日志落盘 | `getOffers()` 每轮生成 5 个 offer（20s 无 answer 释放）；`onOffer()` 应答入站；`onAnswer()` setRemoteDescription |
| `seeder/lib/peer-session.js` | 单个 Peer：werift 装配 + 官方 PeerProtocol + 供片 | `answerPeer()`/`createOfferPeer()`/`PeerSession` |
| `seeder/lib/tracker-client.js` | 信令客户端 | 断线退避、interval 钳制 ≥20s |
| `seeder/lib/segment-store.js` | 分片读取 | 只认 `seg_<纯数字>.ts` |
| `seeder/lib/selftest.mjs` | 回环自测：A=werift offer 方 → B=answerPeer → 请求→供片→哈希比对 | `npm run selftest --workspace seeder` |
| `seeder/vendor/pkg-core/` | 官方 p2pml 编解码 + PeerProtocol（ESM，CJS 侧动态 import） | 不要改 |
| `web/js/player.js` | 观众页（hls.js + p2pml） | `autoStartLoad:false`，首个 peer 连上才 `hls.startLoad()` |
| `tools/` | 诊断工具（见 §9） | 2026-12-05 新增 |

---

## 5. 运行环境与实测网络事实

| 项 | 值 |
|---|---|
| OS / Node | Windows，node `v24.12.0`（nvm4w；`node` 解析到符号链接 `C:\nvm4w\nodejs\node.exe`，真实映像 `C:\Users\Administrator\AppData\Local\nvm\v24.12.0\node.exe`） |
| 工作区 | `X:\@DS 开发\livejs\lab`（X: 是本地固态盘，不是网络盘） |
| 内网 | 以太网 `192.168.31.183/24`，网关 `192.168.31.1`（小米路由器） |
| 其他网卡 | WireGuard 隧道 `UsagiV3` = `10.100.0.3/24`（clash-verge / verge-mihomo 常驻），默认路由仍走 `192.168.31.1` |
| 公网映射 | `14.219.6.195`（STUN 实测到的 srflx 出口） |
| 云端 | `<SERVER_IP>`：`8100` = 自建 lite tracker（TCP/WS），80 = nginx（观众页） |
| IPv6 | **本机没有全局 IPv6 地址**（只有 169.254 链路本地）；远程观众 offer 里出现了 IPv6 srflx（`2408:...`）→ 观众有 v6，seeder 没有 |
| STUN 可达性 | 只有 `stun.l.google.com:19302` 有响应；`stun.cloudflare.com` / `stun.qq.com` / `stun.miwifi.com` 全部超时【实测】 |

---

## 6. 故障现象（修复前原始日志，节选）

```
[seeder] tracker 已连接（swarm 0S8LjGyqMInyE+fZw6WK）
[in-hfPX] ICE 状态: completed            ← 这是 gathering 完成事件（werift 的顺序怪，不是打洞成功）
[in-hfPX] 连接状态: connecting
[in-hfPX] ICE 状态: checking
[in-hfPX] answer SDP 887B 候选 4 个 offer候选 2 个
...
[in-hfPX] 连接状态: closed
[seeder] 应答 offer 失败：等待入站通道超时
...
[out-DGsM] ICE 状态: connected
[out-DGsM] DataChannel 已打开
[out-DGsM] 会话关闭：通道关闭            ← 9~13s 后对端自己关
[seeder] 心跳 Peer:5 在途offer:3 累计上传:0.0MB   ← 全天恒 0.0MB
```

---

## 7. 排查结论：假设 → 证据 → 结论（**已排除的别再查**）

| 假设 | 实测手段 / 证据 | 结论 |
|---|---|---|
| Windows 防火墙拦 node.exe 入站 UDP | `p2p-seeder-UDP` 规则绑定真实映像路径，UDP / 任意端口 / 任意 profile / Enabled；另两条 `node.exe` 规则也是真实路径 | **排除**【实测】 |
| 本机 STUN 不可达 ⇒ 没有 srflx | `node tools/ice-probe.js` → `host×2 srflx×2`，`srflx=14.219.6.195:18726` | **排除**【实测】 |
| answer SDP 不合规，Chrome 直接拒 | `node tools/answer-dump.js`：`a=setup:active`、`a=mid:0`、`a=sctp-port:5000`、`a=max-message-size`、ufrag 与 offer 不同、候选 4 个，7 项校验全过 | **排除**【实测】 |
| werift 作为应答方（controlled）不主动打洞 | `node tools/controlled-check-test.js`：把对方候选指向自有 UDP socket，4s 收到 5 个 92B STUN Binding Request | **排除**【实测】 |
| kind 0 的 10 位纪元在编解码里被截断 | selftest 里 `c=2` 携带 `i=1796470000` 原样往返 | **排除**【实测】 |
| 供片代码路径本身坏 | `npm run selftest --workspace seeder` → PASS（kind1→2→3，307200B，SHA-256 一致） | **排除**【实测】 |
| 片段号对不上（epoch vs 序列号） | MEDIA-SEQUENCE=epoch，`externalId = sn = epoch` | **排除**【源码+实测】 |

---

## 8. 真正修掉的两个 bug

### Bug 1（根因）：入站会话漏发 kind 0，观众因此从不请求

`answerPeer()` 里，`ondatachannel` 回调把 `new PeerSession(...)` 放进 `setTimeout` 延后执行；
而 `PeerSession` 只在 `dc.addEventListener('open', ...)` 里调 `announceLoaded()`。
入站通道在构造 PeerSession 时**已经是 open**，`open` 事件早已发生 ⇒ 监听永不触发 ⇒ kind 0 一次没发。
观众侧认为「该 peer 没有我需要的片」⇒ 一个 kind 1 都不发 ⇒ 通道空转，9~13s 后被对端关闭。

修复（`seeder/lib/peer-session.js`，构造末尾）：

```js
const onOpen = () => {
    this.log('DataChannel 已打开');
    this.announceLoaded().catch(() => {});
    setTimeout(() => { if (!this.closed) this.announceLoaded().catch(() => {}); }, 1500); // 覆盖对端 Peer 未挂好协议的窗口
};
dc.addEventListener('close', safe(() => this.destroy('通道关闭')));
dc.addEventListener('open', safe(onOpen));
// 入站会话构造时通道可能已 open，'open' 事件已经错过 ⇒ 必须补发公告
if (dc.readyState === 'open') {
    this.log('DataChannel 已打开（构造时已是 open，补发公告）');
    setTimeout(() => { if (!this.closed) this.announceLoaded().catch(() => {}); }, 0);
}
```

### Bug 2：`累计上传` 永远是 0.0MB（假监控）

供片用的是「直发分块」（`dc.send(data.subarray(...))`），不经过官方 `onChunkUploaded` 回调，
所以字节数从未累加。修复：直发后手动 `this.onUploadedBytes(data.length)`，并对每条会话前 3 次供片打日志。

### Bug 3：首轮 announce 不带 offers + 串行收集，出站路径长期「发不出去」

`tracker-client.js` 原来在 `open` 时只发一条**不带 offers** 的 `started` announce，然后 `scheduleAnnounce()`。
而 `intervalS` 要等服务端回应才拿到，拿不到就按 `120s` 兜底 ⇒ **刚启动的 seeder 两分钟内一个 offer 都不发**，
tracker 自然没有 offer 可分发（实测：跑 78s 期间 `在途offer:0`、`会话:1`、`getOffers()` 从未被调用）。
另外 `getOffers()` 是串行 `await` 5 次，每次都要等 ICE 收集（含 STUN，实测 ~5s）⇒ 一轮 25s，吃掉大半个 announce 周期。

修复：

- 首条 announce 直接带 offers（真实 p2pml/webtorrent 客户端同样如此），不再依赖 120s/30s 兜底计时；
  `announce()` 失败时退化为不带 offers 的 announce，保证注册不被卡死；收到服务端 `interval` 后重排定时器。
- `getOffers()` 改为 `Promise.all` 并行生成（5 个 offer 同时收集，~5s 出齐）。

### 修复后的实测之一：入站（同出口观众，跑 75s）

```
[in-Dwz6] DataChannel 已打开（构造时已是 open，补发公告）
[in-Dwz6] 收到命令 c=1 i=1796483146
[in-Dwz6] 供片 seg_1796483146 865364B 已发
[in-Dwz6] 收到命令 c=1 i=1796483147
[in-Dwz6] 供片 seg_1796483147 1042648B 已发
[seeder] 心跳 在线:1 会话:1 在途offer:0 入站中:1 累计上传:5.6MB
```

修复前同环境：`收到命令` 只有 `c=0`，心跳恒 `0.0MB`。selftest 仍 PASS。

### 修复后的实测之二：出站方向服务**远程**观众（2026-12-05 23:5x）

首轮 announce 带 offers 之后，同一台机器跑 70s，日志出现：

```
[tracker] announce(started) 发出，offers=5
[out-s1A6] 选中路径: host=192.168.31.183:57569/udp ↔ srflx=113.201.182.212:3723/udp
[out-s1A6] DataChannel 已打开
[out-s1A6] 收到命令 c=0
[out-s1A6] 收到命令 c=1 i=1796483528 r=1
[out-s1A6] 供片 seg_1796483528 1362812B 已发
[seeder] 心跳 在线:5（入3/出2） 会话:6 | kind0 发:15 收:44 kind1收:8 供片:8片 上传:7.4MB relay会话:0
```

对端 `113.201.182.212` 正是那条**入站一直超时**的远程观众。也就是说：
**出站方向（seeder 发 offer、观众应答）能给跨网观众供片，入站方向不行。** 这支撑「先验证方案 A」的路线。
（不代表已绕过 NAT：选中路径是 host↔srflx，长期稳定性仍需连续跑与多观众验证。）

---

## 9. 当前状态与**未解决**的部分

### 已验证可用
- 同一出口（hairpin）观众：入站 connected → 正常供片。
- **远程观众：出站方向（seeder 发 offer、观众应答）connected → 正常供片**（实测对端 `113.201.182.212`，供片 3.3MB）。
- 回环自测、候选收集、answer SDP 合规性、应答方主动探测：全部正常。

### 未解决 1：跨网观众打不进家宽 NAT（不再是阻塞项，但仍是冗余缺口）

同一轮运行里两类入站并存：

| 入站对方候选 | 结果 |
|---|---|
| mDNS host + `113.201.182.212:3113` srflx + IPv6 srflx（真远程观众） | 停在 `checking`，20s 超时 |
| mDNS host + `14.219.6.195:20144` srflx（与本机同出口 = hairpin） | `connected` + 供片成功 |

同一个远程观众走**出站**方向却成功（选中 `host ↔ srflx=113.201.182.212`），所以：
入站失败不影响供片，只影响「观众主动连进来」这条冗余路径，以及未来需要双向打洞的场景。
若要补上：见 §10 的 B（TURN）/ C（IPv6）。

### 未解决 2：NAT 类型没测出来

`tools/nat-probe.js` 需要**同一 socket 至少两个不同 STUN 目的地**才能判断端点相关/无关映射，
但本网络只有 Google STUN 有响应 ⇒ 判定不了是「对称型 NAT」还是「端口限制锥型 + 过滤严格」。
两者的差别只影响「有没有可能靠打洞救回来」，不影响「上 TURN 一定能解」。

### 已解决：历史 `out-*` 8/8 连上但 0 请求

两个原因叠加：①入站漏发 kind 0（已修）；②**首轮 announce 不带 offers，且 5 个 offer 串行收集**，
出站会话要么根本发不出去、要么发出时已经过期（见 §8 Bug 3）。修后实测远程观众 `c=0`→`c=1`→供片全链路正常。

---

## 10. 候选解决方案（按代价排序，供判断）

| 方案 | 代价 | 能否解决跨网入站 | 需验证什么 |
|---|---|---|---|
| **A. 只依赖 `out-*` 方向**，放弃入站 | 0（**已实测通过**，2026-12-05 23:5x） | 实测可以：远程观众 `113.201.182.212` answer 后 connected，供片 3.3MB | 仍需连续 30min + 多观众稳定性；入站保留做冗余 |
| **B. 云端 `<SERVER_IP>` 部署 coturn，配置 STUN+TURN** | 需装服务 + 中继带宽（单观众 4Mbps 级） | 一定能解决（中继不依赖家宽 NAT） | coturn 起来后 `ice-probe` 是否出现 `relay×N`；入站是否 `connected` |
| **C. 给家宽开 IPv6，seeder 收集 IPv6 候选** | 依赖运营商/路由器；改动小 | 很可能解决（IPv6 无 NAT，远程观众已有 v6 候选） | `ice-probe` 是否出现 IPv6 host/srflx；远程观众是否走 v6 连通 |
| **D. 路由器给该机做 UDP 端口转发 / DMZ** | 维护差、暴露面大；但 werift 支持 `icePortRange: [min,max]`【源码：`werift/lib/webrtc/src/api/peerConfig.js:112,475`】，把随机端口收敛成固定段后转发是可行的 | 能 | 在 `new RTCPeerConnection({iceServers, icePortRange})` 里传固定段（需在 config.js 加键并同步模板） |

**推荐顺序：A 先验证（零成本）→ 不行上 C（最省带宽）→ 再不行上 B（保底）。D 不推荐。**

---

## 11. 复现与验证步骤（在 `livejs/lab` 下）

```powershell
# 1) 回环自测（不依赖 tracker/浏览器）：必须 PASS
npm run selftest --workspace seeder

# 2) 候选收集（判断 STUN/TURN 是否可用、有没有 srflx/relay）
node tools/ice-probe.js

# 3) NAT 行为（需 ≥2 个可达 STUN；只有一个会显示“无法判定”）
node tools/nat-probe.js 192.168.31.183

# 4) answer SDP 是否 Chrome 可接受（7 项校验）
node tools/answer-dump.js

# 5) 应答方是否主动发 ICE 探测
node tools/controlled-check-test.js

# 6) 真实运行（约 75s，观察是否出现“收到命令 c=1 / 供片 seg_X ... 已发 / 累计上传增长”）
cd seeder; node index.js
```

日志同时落盘：`seeder/logs/seeder-YYYYMMDD.log`（含时间戳，可离线分析）。

---

## 12. 项目约束（改代码前请遵守）

1. **配置唯一来源** `lab/config.js`；任何键增删必须同步 `lab/config-template.js`（键集一致 + 每个键带注释）。
   凭据只允许出现在 config.js（已 gitignore），代码/模板/日志/文档里一律占位符。
2. **git 操作由人工执行**，Agent 只改文件并汇报改动点。
3. `C:\www` 生产目录只读；云端服务启停人工执行。
4. 代码风格：CommonJS（seeder） + 4 空格缩进 + 中文注释说明「为什么」，不写无信息注释。
5. 打点回调必须自己 try/catch（werift 的事件回调不吞异常，一处抛错会打崩进程）。
6. 修改后必须能通过 `npm run selftest --workspace seeder`。

---

## 13. 一句话给外部模型

> 现象是「P2P 供片 0 字节」。一共三个叠加的 bug，均已修并实测：
> ①入站会话漏发 kind 0（观众不知道 peer 有哪些片，从不发 kind 1）；
> ②`累计上传` 没统计直发分块的字节；③首轮 announce 不带 offers + 5 个 offer 串行收集（出站路径长期发不出去）。
> 修后：**入站（同出口）与出站（远程观众）都能供片**，实测远程观众 `113.201.182.212` 拉片 3.3MB。
> 仍未解决：远程观众**主动连入**（家宽 NAT 拦陌生入站）——但已不阻塞供片；长期稳定性与 TURN/IPv6 兜底是下一步。
