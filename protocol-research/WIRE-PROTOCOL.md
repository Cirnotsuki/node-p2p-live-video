# p2p-media-loader v4 线协议规格（WIRE-PROTOCOL）

- 版本：v1.0-draft
- 日期：2026-12-05
- 证据等级标注：**【源码确认】**= 源码直接可证（双侧或单侧）；**【推断】**= 由源码行为推导，无直接语句；**【未确认】**= 源码无法覆盖（生产实测/真实配置等）。
- 证据来源文件清单：
  - `notes-q1-q4-q5-core.md`（Q1/Q4/Q5 逆向笔记，core 侧）
  - `notes-q2-q3-tracker.md`（Q2/Q3 逆向笔记，tracker/WebRTC 侧）
  - `pkg-core/package/lib/`（p2p-media-loader-core@4.0.0，tsc 编译产物）
  - `pkg-wt-tracker/package/lib/`（wt-tracker TS 源码，含 `fast-tracker.ts`）
  - `pkg-hlsjs/package/lib/`（p2p-media-loader-hlsjs@4.0.0，tsc 编译产物；2026-12-05 自 npm registry 下载解包，用于确认 externalId 映射与 stream properties 填充）
  - `verify-infohash.mjs`（infoHash 复算脚本，直接 import 生产 lib）
  - `verify-no-metadata-infohash.mjs`（无元数据常量路径反推验证脚本，2026-12-05 新增；命中生产 infoHash，见 §1.5）
  - hls.js v1.7.0 `src/types/level.ts`（web 取证，仅用于 §1.5 的 maxBitrate/realBitrate 语义）
  - 生产观察事实（记录于 Q1 笔记头部：swarmId=`livejs-p2p-v1`、真实 infoHash=`6GSYnb9zXsDhRZuI1qUD`、peerId 前缀、65535B 上传块、1400B 接收粒度、2.2MB 超时观察等）
- 下文源码引用路径：core 侧相对 `pkg-core/package/lib/`，hlsjs 侧相对 `pkg-hlsjs/package/lib/`，tracker 侧相对 `pkg-wt-tracker/package/lib/`；`wt-client`=`webtorrent/webtorrent-client/index.js`，`ws-client`=`webtorrent/websocket-client/index.js`，`manager`=`webtorrent/webtorrent-manager/index.js`。

---

## 1. infoHash 算法

**总公式【源码确认】**：`infoHash = Base64( SHA-1( streamSwarmId ).slice(0, 15) )`，20 字符标准 Base64、无填充（15 字节 → 20 字符）。

派生链条（`stream-identity.js:19-88`）【源码确认】：

```
properties{bitrate,codecs,width,height,language,channels,name,frameRate,videoRange}
  → 归一化串 "bitrate-codecs-width-height-language-channels-name-frameRate-videoRange"
  → identityHash = btoa(sha1(归一化串))                 [28 chars, 含 1 个 '=' 填充]
  → streamSwarmId = "v2-" + swarmId + "-" + streamType + "-" + identityHash
  → infoHash = btoa(sha1(streamSwarmId).slice(0,15))    [20 chars, 无填充]
```

### 1.1 identityHash 属性串归一化规则（`stream-identity.js:19-53`）【源码确认】

| 字段 | 归一化 | 缺省值 |
|---|---|---|
| `bitrate` | 原样插值 | `0`（`?? 0`，null/undefined 同） |
| `codecs` | 按 `,` 拆分 → trim → 小写 → avc1/avc 十进制转 hex（`avc1.66.30`→`avc1.42001e`）→ 字典序 sort → `,` 连接 | `""` |
| `width` / `height` | 原样插值 | `""` |
| `language` | 非 `und` 时取前 2 字符小写，否则 `""` | `""` |
| `channels` | `String(ch).split("/")[0]`（`6/8`→`6`） | `""` |
| `name` | 小写 + trim | `""` |
| `frameRate` | `Number(fr).toString()`（`30.000`→`30`） | `""` |
| `videoRange` | 大写 + trim | `""` |

拼接（`stream-identity.js:53`，字段顺序固定，缺省值本身参与哈希——「没写」≠「没影响」）：

```js
const str = `${bitrate ?? 0}-${normalizedCodecs}-${width ?? ""}-${height ?? ""}-${normalizedLanguage}-${normalizedChannels}-${normalizedName}-${normalizedFrameRate}-${normalizedVideoRange}`;
```

### 1.2 Base64 变体细节

- 标准 Base64 字母表（浏览器 `btoa`），无 url-safe 变体（`stream-identity.js:54, 86-88`）【源码确认】。
- 两级 Base64 形态不同：identityHash = 20 字节 SHA-1 全量 → 28 字符、**带 `=` 填充**；infoHash = SHA-1 前 15 字节 → 20 字符、**无填充**（15 字节恰为 3 的倍数）【源码确认】。
- SHA-1 输入为 UTF-8 字节（`new TextEncoder().encode`，`utils/utils.js:54-56`），非 Latin-1/UTF-16【源码确认】。SHA-1 纯 JS 实现已与 Node `crypto` 对拍一致（`verify-infohash.mjs`）【源码确认】。
- 注意：tracker 公告的 info_hash 是这 20 个 ASCII 字符**原样作字符串**传输（见 §3），不是 20 字节二进制，也不是 hex/Base32 转换。生产观察值 `6GSYnb9zXsDhRZuI1qUD` 为 20 字符，格式吻合【源码确认（格式）/未确认（值本身未复算）】。

### 1.3 swarmId、streamType 与注册

- `PEER_PROTOCOL_VERSION = "v2"`（`stream-identity.js:8`）——与 peerId 前缀 `-PM0400-`（包版本 4.0.0）无关【源码确认】。
- `swarmId = config.swarmId ?? manifestResponseUrl`（`core.js:349`）；生产配置为 `livejs-p2p-v1`【源码确认 + 未确认（生产值来自观察）】。
- `streamType`：`"main"` / `"secondary"`（`core.js:346-348`）【源码确认】。
- 每条流注册时计算一次并冻结（`core.js:315-316, 353-354, 391`）；存在 `streamSwarmIdBuilder` 覆盖点（`core.js:355-372`），生产走默认派生【源码确认】。

### 1.4 properties 的填充（hlsjs 绑定层，补充源码证据）

- video 层：`bitrate = maxBitrate ?? bitrate`（peak BANDWIDTH 优先于 AVERAGE-BANDWIDTH，源码注释明确），`codecs = videoCodec`（元数据缺失时 `undefined` → 归一化为空串），width/height 直传（`pkg-hlsjs/.../stream-properties.js:2-17`）【源码确认】。
- audio 层：无 variant 的音轨 `bitrate: 0`（注释：匹配 Shaka 行为），`codecs = audioCodec`（`stream-properties.js:19-21`）【源码确认】。
- externalId 与 infoHash 无关：派生只依赖静态属性，不含分片序号/URL ⇒ infoHash 恒定不随序号变化【源码确认 + 生产观察吻合】。

### 1.5 properties 构造与无 master playlist 场景（FFmpeg 媒体级列表）

- **构造链【源码确认】**：hls.js `hlsManifestLoaded` 事件（engine.js:305 `hls.on("hlsManifestLoaded", this.handleManifestLoaded)`）→ `processMainManifest(data)` 遍历 `data.levels`（每个 level 一条 `main` stream）与 `data.audioTracks`（每轨一条 `secondary` stream）（segment-manager.js:13-31）→ video 层 `getVideoStreamProperties(level)`、audio 层 `getAudioStreamProperties(track)`（stream-properties.js:1-25）→ `core.addStreamIfNoneExists`（segment-manager.js:37）。
- **字段来源（相对 hls.js `Level` / AudioTrack 对象）【源码确认】**：
  - video：`bitrate = maxBitrate ?? bitrate`；`isMissingMetadata = (该值 === 0)` 为真时 codecs/width/height/frameRate/videoRange 全部置 `undefined`；为假时取 `level.videoCodec`、`level.width`、`level.height`、`level.attrs["FRAME-RATE"]`、`level.attrs["VIDEO-RANGE"]`（stream-properties.js:1-15）。
  - audio：`bitrate` 恒 `0`（匹配 Shaka 行为）；`codecs = track.audioCodec`、`language = track.lang`、`channels = track.channels`、`name = track.name`（stream-properties.js:16-25）。
- **注册时机与冻结【源码确认】**：`hlsManifestLoaded` 是 manifest 解析完成事件，早于任何 media playlist/fragment 加载；core 对已注册流不重建（`addStreamIfNoneExists`），后续 `hlsLevelUpdated`/`hlsAudioTrackLoaded` 走 `updatePlaylist` **只增删分片（externalId），不更新 properties**（segment-manager.js:39-65）⇒ identityHash 输入冻结在 MANIFEST_LOADED 时刻的 level 值。
- **maxBitrate 与估计值**：hls.js v1.7 的 `Level.maxBitrate` 是 getter `Math.max(realBitrate, bitrate)`，`realBitrate` 初始 0、由 fragment 加载统计回填（hls.js v1.7.0 `src/types/level.ts`，web 取证）【源码确认（hls.js）】。因此注册时刻 `maxBitrate === bitrate`，估计值来不及参与。p2pml 注释「maxBitrate tracks the peak BANDWIDTH tag」与 v1.7 实际语义不符，但不影响行为【源码确认（差异本身）】。
- **无 master playlist（FFmpeg 媒体级列表，无 BANDWIDTH/CODECS/RESOLUTION）的确定性**：
  - `bitrate = 0` ⇒ `isMissingMetadata = true` ⇒ 除 bitrate 外全 undefined ⇒ 归一化串退化为常量 `0----------------`【源码确认】。
  - **实测验证**：以 `properties = {bitrate: 0}`、swarmId=`livejs-p2p-v1`、streamType=`main` 走生产 lib 计算：identityHash=`UYnLxGhQilEV4D0HbCx+kRv0ZF0=`，infoHash = **`6GSYnb9zXsDhRZuI1qUD`，与生产观察值精确一致**（`verify-no-metadata-infohash.mjs`，2026-12-05）。反推闭合：生产流的 identityHash 输入正是无元数据常量路径，且 swarmId/streamType 取值同时被验证。
  - 对照排除：初始 bitrate 若为 NaN 则得 `aJ5qAGj4trRH0ai1Lw77` ≠ 生产值【实测验证（排除）】。
  - **拆 swarm 风险评估【源码确认 + 实测】**：bitrate=0 是常量，与观众无关、与时间无关；hls.js 的 fragment 统计估计（realBitrate/带宽估计）只发生在首次 fragment 加载之后，此时 properties 已冻结 ⇒ **同一流所有观众算出相同 infoHash，无拆散风险**。hls.js 在媒体级 playlist 构造 `Level` 时把 bitrate 赋 0 的源码赋值点未逐行取证，但生产 infoHash 命中已从结果侧证明【未确认（赋值点行号）/实测验证（结果）】。

**TODO（原「真实 infoHash 复算」已闭合 2026-12-05）**：仅在流升级为带 BANDWIDTH/CODECS 的 master playlist 时才需要真实 manifest 复算——届时 infoHash 将变为另一个**恒定**值，滚动升级期间新旧客户端 swarm 分裂，需发布协调（见残留问题 8）。`verify-infohash.mjs` 已备好。

---

## 2. peerId 生成规则

- 格式：`-PM0400-` + 12 位随机 `[A-Za-z0-9]`，总长恒 20 字符 ASCII（`p2p/peer.js:5-18`：`-PM` + 4 位版本号 `0400`=v4.0.0）【源码确认】。
- `offer_id` 同为 20 位随机 `[A-Za-z0-9]`（`wt-client:32-40`），但与 peerId 无前缀关联【源码确认】。
- 服务端对 peer_id 只要求 string 且与连接绑定值一致，不校验长度/格式（`fast-tracker.ts:127-144`）；同一 peer_id 新连接会把旧连接踢下线（`fast-tracker.ts:134-139`）【源码确认】。
- 服务端 debug 日志的 hex 显示不参与协议（`fast-tracker.ts:91, 154-156`）【源码确认】。

---

## 3. Tracker 消息结构

- 传输：WebSocket **JSON 文本帧**（UTF-8）。客户端 `JSON.stringify` 发送（wt-client:282），服务端 UTF-8 解码后 `JSON.parse`（uws-tracker:250）、回发 `JSON.stringify`（uws-tracker:293）。无加密/鉴权字段【源码确认】。
- 服务端准入：仅 HTTP 升级时 Origin 白名单（`uws-tracker.ts:148-152, 200-227`）【源码确认】。

### 3.1 上行 announce（客户端 → tracker）

| 字段 | 值 | 说明 |
|---|---|---|
| `action` | 恒 `"announce"` | 其它值（`scrape` 除外）服务端断链 |
| `info_hash` | §1 的 20 字符 Base64 字符串，原样传输 | 服务端仅作 swarm Map key，不校验 |
| `peer_id` | §2 的 20 字符 ASCII | 同上 |
| `numwant` | = 本次 `offers.length`（stopped 时 0） | **语义被重定义**：非经典 BT 的「想要 peer 数」，服务端用于截断 offer 分发（`fast-tracker.ts:231`）【源码确认】 |
| `uploaded` / `downloaded` | 恒 `0` | 兼容占位，服务端完全不读取【源码确认】 |
| `offers` | `[{offer:{type:"offer",sdp},offer_id:"..."}]` | stopped 时 `[]` |
| `event` | 仅首条 `"started"`、销毁 `"stopped"`；例行 update 不带该字段 | 客户端从不发 `completed`【源码确认】 |
| `trackerid` | 仅当响应带过 `"tracker id"` 才回传 | wt-tracker 从不发送 ⇒ 该字段永不出现【源码确认】 |
| `to_peer_id` | 仅 answer 消息：offer 发起方 peerId | 服务端查表转发后 `delete json.to_peer_id`（`fast-tracker.ts:264-273`） |

（构造源：`wt-client:362-378`【源码确认】。JSON 键序不影响语义。）

### 3.2 下行：announce 确认（tracker → 客户端，每次 started/update/completed 回一条）

```json
{"action":"announce","interval":30,"info_hash":"...","complete":0,"incomplete":7}
```

- `interval` = 服务端 `settings.announceInterval`（FastTracker 默认 120，自建经 CLI 覆盖为 30）（`fast-tracker.ts:169, 44-48`）【源码确认】。
- `complete` = swarm 内 completed 数；`incomplete` = `peers.length - completed`（`fast-tracker.ts:171-172`）。客户端 v4 不发 completed/left ⇒ `complete` 恒 0【源码确认】。
- **响应里没有 peer 列表**：peer 发现完全依赖 offer 中继，无经典 BT compact peers【源码确认】。
- 客户端还识别 `"warning message"`（→ warning 事件）与 `"failure reason"`（→ error 事件），但 wt-tracker 从不发二者，出错直接断链 ⇒ 两分支为死代码（wt-client:81-156，uws-tracker:271-278）【源码确认】。

### 3.3 下行：offer 中继（tracker → 收 offer 方）

```json
{"action":"announce","info_hash":"...","offer_id":"<原 offer_id>","peer_id":"<offer 发起方>","offer":{"type":"offer","sdp":"..."}}
```

`type` 被服务端硬编码 `"offer"`；`offer_id`、`offer.sdp` 不做类型校验（`fast-tracker.ts:432-444`）【源码确认】。

### 3.4 下行：answer 中继（tracker → offer 发起方）

```json
{"action":"announce","info_hash":"...","peer_id":"<answer 方>","offer_id":"<原 offer_id>","answer":{"type":"answer","sdp":"..."}}
```

answer 消息原样转发，仅 `peer_id` 改为回答方、删 `to_peer_id`（`fast-tracker.ts:264-273`）【源码确认】。

### 3.5 服务端其它行为

- `action:"scrape"` 服务端支持（`fast-tracker.ts:315-362`），客户端 v4 无发送路径【源码确认】。
- 服务端出错（JSON 解析失败、未知 action/event、处理抛 TrackerError）→ 直接 close，无 failure reason 帧（uws-tracker:251-254, 271-278）【源码确认】。
- 同一连接可挂多个 swarm（peer 对象按 infoHash 动态属性挂 Swarm 引用，`fast-tracker.ts:95-104`）【源码确认】。
- uWS 限制：`maxPayloadLength` 64KB、`idleTimeout` 240s、`maxConnections` 超额 close（uws-tracker:78-81, 177-194）【源码确认】。

---

## 4. Tracker 状态机

### 4.1 event 与连接生命周期

| event | 客户端发送时机 | 服务端行为 |
|---|---|---|
| `started` | 每次 WS（重）连成功后的**首条** announce（wt-client:67-76, 71） | 注册 peer+swarm，回 interval 确认【源码确认】 |
| （无 event，update） | 按 interval 周期 announce（wt-client:210-230） | 同注册路径幂等，并再次触发 offer 分发（`fast-tracker.ts:148-175`）【源码确认】 |
| `stopped` | `destroy()` 时 best-effort 一次（wt-client:188-195, 348-361） | 移出 swarm，swarm 空则删除；**不回响应**（`fast-tracker.ts:285-313`）【源码确认】 |
| `completed` | 客户端 v4 无发送路径【源码确认】 | 支持：`event:"completed"` 或 `left===0` 均标记（`fast-tracker.ts:59-76, 146`） |
| 未知值 | — | 服务端断链（`fast-tracker.ts:74-76`）【源码确认】 |

- 首条消息必是客户端的 `started` announce，服务端无握手【源码确认】。
- 多 swarm 共享一条 WS：`socket-pool.acquire(url)` 按 URL 复用（socket-pool:20-31）；客户端按 `info_hash` 过滤消息（wt-client:96-100）【源码确认】。

### 4.2 interval 与 clamp

- interval 由**服务端**定并随每条确认下发；客户端遵从但有下限保护：`safeInterval = max(20, interval)`（`MIN_ANNOUNCE_INTERVAL_SECONDS=20`，wt-client:110-117, 631-632）【源码确认】。
- 排程节奏：下一次 announce 在**本次完成后**再 `setTimeout(interval*1000)` ⇒ 实际周期 ≈ interval + offer 生成耗时；同一时刻仅一个在途 announce（`activeAnnouncePromise`，wt-client:215-230, 243-245）【源码确认】。
- 服务端不强制 interval、无过频惩罚【源码确认】。
- 断线清排程、重置 interval=null；重连成功先以 120 兜底再以响应为准（wt-client:68-69, 77-80）【源码确认】。

### 4.3 重连退避（ws-client:121-139）【源码确认】

```js
baseDelay = min(initialDelay * 2^backoffCount, maxDelay)   // 默认 1000ms 起、封顶 30000ms
jitter    = baseDelay * jitterMultiplier                   // 默认 0.2
delay     = max(0, baseDelay + (Math.random()*2-1) * jitter)   // ±20%
```

- 退避由 `onclose` 驱动（`onerror` 只转发事件）；连接成功 `backoffCount` 清零【源码确认】。
- 首次 `connect()` 同步抛错不排程重连——只有「连上过再断」才退避重连（ws-client:88-97）【源码确认】。
- 重连成功重新发 `started` 全量注册【源码确认】。

---

## 5. Offer/Answer 流程

- **谁发起**：双方对等，无角色区分。只要「连接数 < 软上限」每个客户端在**每轮 announce**（含 started 与例行 update）生成 `webRtcOffersCount`（默认 5）个 offer 随消息发出（wt-client:246-274；manager:80-81，软上限 `p2pMaxPeers=50`，core.js:686）【源码确认】。新加入者立即发 offer，存量 peer 周期性继续发【源码确认】。
- **数量与分发（服务端）**：`countOffersToSend = min(swarmPeers-1, offers.length, maxOffers(默认20), numwant)`（`fast-tracker.ts:230-231`）。够分（== swarmPeers-1）则发往 swarm 内**除发起者外全部**（`fast-tracker.ts:233-240`）；不够则从随机起点轮转发随机子集（`fast-tracker.ts:241-258`）。swarm ≤1 人 / 无 offers 字段 / numwant 非整数 → 不分发（`fast-tracker.ts:214-228`）【源码确认】。
  - **选 peer 条件（重要，Node Seeder 相关）**：分发候选 = `(swarm as Swarm).peers`，即该 infoHash swarm 内**所有已注册（announce 过 started/update）的 peer**（注册路径 `fast-tracker.ts:148-150, 374-383`；分发调用 `:175`），候选仅排除发起者自身（`:237, :248`），**不检查目标 peer 是否携带过 offers**【源码确认】。但反向成立：**只有携带 offers 的 announce 才触发分发动作**——一个从不携带 offers 的 peer（如 Node Seeder 只收不发）永远不会成为 offer 接收方，也就收不到任何入站连接请求 ⇒ **Node Seeder 必须在例行 announce 里携带 offers**（ offers 也不必真被 answer：`claimPeer` 返回 false 即静默丢，见下）【源码确认（机制）/推断（Seeder 具体实现策略）】。
- **answer 义务**：收到 offer 的一方必须回 answer 或静默丢弃（无拒绝消息）：`claimPeer` 返回 false（连接数达硬上限 `maxPeers × multiplier`，默认 50×1.5=75）直接 return（wt-client:384-386；manager:40-47）【源码确认】。
- **单向单轮、无 glare**：每条连接恰好一轮 offer→answer；offer 方新建 RTCPeerConnection 后 `createDataChannel` + `createOffer`；answer 方 `setRemoteDescription` + `createAnswer`，不 createDataChannel，靠 `ondatachannel`（wt-client:306-333, 387-412, 574-578）。无 re-negotiation、无完美协商处理；每次交换绑定全新 pc ⇒ 结构性无 glare（wt-client）【源码确认 + 推断】。
- **多 answer 处理**：同一 offer 可能被分发给多个 swarm 成员 ⇒ offer 方可能收到多个 answer；按 `offer_id` 匹配 `pendingOffers`，**首个到达被接受，其余因 pending 已删而忽略**（wt-client:439-441 `if (!pending) return`）【源码确认】。
- **超时**：pending offer 等 answer `webRtcOfferTimeoutMs=50000`（50s，core.js:691，wt-client:28, 326-328）；到点关 pc、删 pending【源码确认】。
- **失败路径**：offer/answer 流程任一步抛错 → 关 pc、广播 `peerConnectFailed`、移出 connectingPeers（wt-client:425-428, 466-469；manager:87-96）。无单连接重试，靠下一轮 announce 新 offer 重新随机配对【源码确认】。

---

## 6. ICE Candidate 交换

- **非 trickle**：无独立 candidate 消息。`setLocalDescription` 后等 ICE gathering 完成（`iceGatheringState === "complete"` 或 null candidate），再把含全部候选的完整 SDP（`pc.localDescription`）放进 offer/answer 发送（wt-client:475-529, 315-317, 395-399）【源码确认】。
- **gathering 超时**：`webRtcIceGatheringTimeoutMs=5000`（core.js:692）；到点**用已收集的部分候选直接发**（wt-client:521-524）【源码确认】。
- 同轮多个 offer 并行生成（`Promise.all`）摊薄 ICE 收集延迟；单个失败静默剔除（wt-client:249-253）【源码确认】。
- ICE 状态 `failed`/`closed`/`disconnected` 均视为终态立即放弃，live 场景宁可快速重连不等自愈（webtorrent/utils.js:13-19）【源码确认】。
- 默认 `iceServers`：Google STUN + Twilio STUN，无 TURN（core.js:675-680）；打洞失败需经 `rtcConfig` 注入 TURN【源码确认（默认值）/未确认（实际网络连通性）】。

---

## 7. DataChannel 创建参数

- label：**`"webtorrent"`**，由 offer 方创建（wt-client:306-333）【源码确认】。
- channelConfig：v4 的 P2PLoader **未传** `RTCDataChannelInit`（loader.js:216-228）⇒ `createDataChannel("webtorrent", undefined)`，即浏览器默认 = **ordered 可靠通道**。注入点在类型层存在（manager index.d.ts:8）但 v4 未接线【源码确认】。
- 创建后强制 `channel.binaryType = "arraybuffer"`（`p2p/peer-protocol.js:62-64`）【源码确认】。
- `rtcConfig` 注入链：`EngineConfig.rtcConfig`（types.d.ts:375）→ P2PLoader 包装成 `() => rtcConfig`（loader.js:220）→ WebTorrentManager → WebTorrentClient → **每次 `new RTCPeerConnection(rtcConfig())` 时调用**（offer 方 wt-client:308、answer 方 wt-client:389），函数形式可每连接返回不同配置【源码确认】。
- 等 DataChannel open：双方都等 open 才报 `peerConnected`；`webRtcConnectionTimeoutMs=15000` 到点 reject「Data channel open timeout」（wt-client:412-418；core.js:693）【源码确认】。

---

## 8. kinds 0~5 控制消息格式（JSON 控制帧字段全列出）

> 澄清：这 6 种「kind」并非 JSON——它们是 DataChannel 上的**二进制命令帧**（TLV 编码，见 §9）。字段键为单字符。序列化顺序见 `p2p/commands/commands.js:3-50`【源码确认】。

字段键：`c`=kind(u8)，`i`=segment externalId(Int)，`r`=requestId(Int)，`s`=字节数(Int)，`b`=已加载字节偏移(Int，可选)，`l`/`p`=SimilarIntArray（可选，缺则不出现）。

| kind | 名称 | 字段（按序列化顺序） | 语义 |
|---|---|---|---|
| 0 | SegmentsAnnouncement | `c`, [`l`], [`p`] | `l`=已持有分片 externalId 全集；`p`=正在 HTTP 加载的 externalId 集。全量、非增量；接收方整体替换（peer.js:75-78）。无周期心跳，由新连接/存储变化/HTTP 状态变化/禁用上传触发【源码确认】 |
| 1 | SegmentRequest | `c`, `i`, `r`, [`b`] | 请求分片；`b`=请求方已有字节数（断点续传偏移） |
| 2 | SegmentData | `c`, `i`, `r`, `s` | 头命令：宣布即将发送 `s` 字节；数据本体随后以**无头裸字节**发送（见 §10） |
| 3 | SegmentDataSendingCompleted | `c`, `i`, `r` | 数据发完（校验 + 完成信号） |
| 4 | SegmentAbsent | `c`, `i`, `r` | 该分片我这里没有 |
| 5 | CancelSegmentRequest | `c`, `i`, `r` | 取消请求（上传方停止发送） |

### 8.1 externalId 映射（事项 1 结论，已并入本章）

- **hlsjs 绑定层的映射【源码确认】**：`externalId: live ? sn : index`（`pkg-hlsjs/.../segment-manager.js:57`，`updatePlaylist` 内遍历 hls.js `details.fragments`）。即：**直播流用 hls.js fragment 的 `sn`（media sequence number），点播用 fragments 数组下标 index**。**无 level/quality 维度**——每个 quality 层是独立 stream（segment-manager.js:33-38 按 playlist url `addStream`/`updateStream`），不同层经不同 identityHash/streamSwarmId 落入**不同 swarm（不同 infoHash）**，externalId 只需 stream 内唯一，跨层不冲突【源码确认（每层独立 stream/swarm）/推断（swarm 互不混淆由 infoHash 分层保证）】。
- `sn` 即 media sequence number 的语义依据 hls.js 的公开 fragment 模型；本地未核对 hls.js 源码【推断】。
- **core 侧旁证（产生与传递路径）【源码确认】**：core 从不构造 externalId，仅声明 `readonly externalId: number`（`types.d.ts:16`）并全程作 opaque key 使用——P2P 消息 `i` 字段（`p2p/peer.js:264, 286, 359, 366`）、存储键（`segment-memory-storage.js:158-171`）、公告集合（`p2p/loader.js:315-325`）、HTTP 回源请求（`hybrid-loader.js:195-200`）、peer 收到公告后经 `getSegmentFromStreamByExternalId` 反查（`utils/stream.js:10`, loader.js:177）。**注意类型是 number**（hlsjs 传的是 sn/index 数值），core 不限定具体来源。
- 触发时机补证：`updatePlaylist` 由 hls.js 的 `LEVEL_UPDATED`/playlist 更新事件驱动，`runtimeId = getSegmentRuntimeId(url, byteRange)` 用于去重与淘汰，已注册的分片跳过（segment-manager.js:39-65）【源码确认】。

### 8.2 requestId 规则【源码确认】

- 请求方 peer 内自增计数器：`(nextRequestId + 1) % 1000000000`（`p2p/peer.js:224`）。
- 上传方记 `latestRequestedUploadRequestId` 用于匹配取消与丢弃过期请求（peer.js:81, 144, 278-281）。
- 单方向同一 peer 同时只有一个在途请求：下载 `downloadingContext` 单槽（peer.js:214-216）、上传单槽（peer-protocol.js:87-89）。

---

## 9. 二进制帧结构

### 9.1 帧标记（`binary-command-creator.js:15-30`）【源码确认】

| 标记 | 字节 | 含义 |
|---|---|---|
| `cstr` | `63 73 74 72` | 整条命令（或首块）开始 |
| `cend` | `63 65 6e 64` | 整条命令（或末块）结束 |
| `dstr` | `64 73 74 72` | 中间续块开始 |
| `dend` | `64 65 6e 64` | 非末块结束 |

- 每条 channel message 到达后按前 4B ∈ {cstr,dstr} 且后 4B ∈ {cend,dend} 判定为命令块；否则整条消息是 **SegmentData 裸数据**（`peer-protocol.js:38-48`）【源码确认】。
- 分块规则（`binary-command-creator.js:108-135, 201-206`）：序列化后若 `长度+8 <= maxChunkLength` 则单帧 `cstr…cend`；否则切成**等大小** `ceil(len/chunksCount)` 块（必要时块数+1 保证含帧头不超限）。块序：首块 `cstr…dend`、中间 `dstr…dend`、末块 `dstr…cend`；每块 = 4B 前缀 + payload + 4B 后缀【源码确认】。
- `maxChunkLength = webRtcMaxMessageSize`，默认 `64*1024-1 = 65535`（peer-protocol.js:71；core.js:664）【源码确认】。
- 重组状态机 `BinaryCommandChunksJoiner`（binary-command-creator.js:52-82）：首块缺失抛 `no-first-chunk`、未完成又来首块抛 `incomplete-joining`；剥首尾各 4B 后按序拼接，遇 `cend` 完成。任何协议错误 → `onProtocolError` → **同步 `Peer.destroy()` → channel.close()`**（peer-protocol.js:110-138）【源码确认】。

### 9.2 命令体 TLV 编码（`binary-command-creator.js:93-107, 145-191`；`binary-serialization.js`）【源码确认】

命令体 = `[commandCode u8]` + 若干 item；每个 item = `[nameChar u8]` + 类型化值：

- **Int**（类型码 0）：1B 元数据 `(类型<<4)|字节数`，后跟大端 payload，首字节最高位为符号位；字节数 1~7 按需最短（binary-serialization.js:25-63）。
- **String**（类型码 2）：`(2<<4 | len>>8)` + `len&0xff` + UTF-8 字节，最长 4095B（binary-serialization.js:138-151）。
- **SimilarIntArray**（公告 `l`/`p` 专用）：`0x10` + 组数 u8；每组 = 一个 Int（值为 `commonPart + (len & 0xff)`，commonPart 为组内各数去掉低 8 位后的公共部分）+ `len` 个原始低字节；len 编码 0 表示 256（binary-serialization.js:90-137）——密集 externalId 数组压到约 1 字节/元素。
- 反序列化按 `byte>>4` 类型码分发，未知类型/缺字段抛错 → 同样走销毁路径【源码确认】。

---

## 10. 分片分块与重组算法

- **SegmentData 裸字节**：kind 2 头命令之后的每个 channel message 都是纯 payload，**无偏移/长度/分片标识头**。发送端按 `min(webRtcMaxMessageSize, 剩余)` 切块（`webtorrent/data-channel-sender.js:94-106`）【源码确认】。
- **接收端归属**：靠「单在途请求 + 头命令已绑定 (i, r)」的会话状态归属字节（`p2p/peer.js:155-169`）；乱序/错峰无防御，按 DataChannel 有序可靠语义假设按序到达【源码确认】。
- **单在途请求**：同一 peer 同方向只有一个下载（`downloadingContext` 单槽）与一个上传（peer-protocol.js:87-89）；新 `SegmentRequest` 到达即 `stopUploadingSegmentData()` 顶掉旧上传（peer.js:80-83）【源码确认】。
- **bufferedAmount 背压（64KB）**：发送侧 `channel.bufferedAmount > 64*1024` 时暂停，等 `bufferedamountlow` 事件恢复（data-channel-sender.js:24, 95-96）【源码确认】。
- **总长校验**：kind 2 到达时若 `totalBytes` 未知则 `setTotalBytes(loadedBytes + s)`；已知则要求 `totalBytes - loadedBytes === s`，不符 → 销毁（peer.js:85-104）。kind 3 要求已收数据头且 `loadedBytes === totalBytes`，可选 `validateP2PSegment`，任一不符 → 销毁（peer.js:106-134）【源码确认】。
- 完整下载状态机：`downloadSegment` → `tryCompleteByLoadedBytes`（已有完整字节直接完成）→ 发 kind 1 → 裸块 `addLoadedChunk`（累计字节、刷新 `lastLoadedChunkTimestamp`、查溢出）→ kind 3 校验通过 `completeOnSuccess` 并清零 `consecutiveTimeouts`（peer.js:211-270；requests/request.js:250-269）【源码确认】。
- 生产观察对照：上传块 65535B = 默认 `webRtcMaxMessageSize`【源码确认】；接收侧 1400B 及倍数为浏览器 SCTP/DTLS MTU 级拆分在接收回调的体现【推断】；200KB+ 突发与「应用层 ≤65535B 单消息」矛盾，可能为统计聚合或对端修改过配置【未确认】。

---

## 11. 请求超时与重试

- **2000ms 字节不活动超时**：`p2pNotReceivingBytesTimeoutMs=2000`（core.js:665）【源码确认】。语义是**字节不活动**而非总时长：`request.start` 布一次性 2s 定时器，到点检查 `now - lastLoadedChunkTimestamp`（无字节则用 startTimestamp），仍在窗口内则 `restart(剩余ms)`，否则抛 `RequestError("bytes-receiving-timeout")`（requests/request.js:167-186, 416-421）【源码确认】。
- **3 次销毁**：超时后 `consecutiveTimeouts++`，达到 `p2pErrorRetries=3`（core.js:669）→ `PeerError("timeout")` 销毁该 peer 并关 DataChannel；未达 3 次则发 `PeerWarning("timeout-strike")` 继续（peer.js:231-257）。请求成功即清零【源码确认】。
- **Cancel 语义**：请求方 seek/超时 → 发 kind 5 `CancelSegmentRequest{i,r}`（peer.js:241）；上传方收到后若 `r === latestRequestedUploadRequestId` 清除记忆，若正是当前上传则 `stopUploadingSegmentData()`（promise reject、停止发块）（peer.js:143-152）【源码确认】。
- **Absent 语义**：上传方在 ①上传被禁用 ②存储查不到分片 两种情况发 kind 4 `SegmentAbsent`（p2p/loader.js:180-197）；请求方收到后把该 externalId 从对方「已持有」缓存删除，若正下载该分片则以 `peer-segment-absent` 取消（不清带宽历史）（peer.js:136-142, 350-354）【源码确认】。
- **过期请求丢弃**：上传方发现 `requestId !== latestRequestedUploadRequestId` 直接丢弃（peer.js:278-281）【源码确认】。
- **协议违规**：反序列化失败/帧序错误/长度不符/校验失败 → `Peer.destroy` → 关 DataChannel（peer.js:102-133, 321-331；peer-protocol.js:118-137）【源码确认】。

---

## 12. 与 p2pml v4 的兼容性验证方法（真实浏览器一致性验证）

> 本章方法为汇编给出的操作方案【推断/方案】；其中引用的全部参数与字段值均以 §1~§11 的【源码确认】结论为准。目标：一个按本文档实现的客户端（如 Node Seeder）能与真实浏览器中的 p2pml v4 互通。

1. **infoHash 一致性**：真实浏览器加载目标直播流，DevTools → Network → WS 抓 tracker 首帧，取 `info_hash` 与 `peer_id`；从 master playlist 抄 `EXT-X-STREAM-INF`（BANDWIDTH/CODECS/RESOLUTION）与 streamType，按 §1 归一化规则（注意 bitrate 取 maxBitrate 优先、codecs 排序+avc1 转 hex）经 `verify-infohash.mjs` 复算，比对 `info_hash` 完全一致。同时验证 peer_id 符合 §2 格式。（已部分闭合：生产 infoHash 已由 `{bitrate:0}` 无元数据常量路径反推精确命中，见 §1.5；本步骤保留作为回归检查与未来 master playlist 迁移时的复算入口。）
2. **信令一致性**：Node 端按 §3/§4 实现 announce（首条 `started`、按响应 `interval` 且 ≥20s 周期 update、销毁发 `stopped`），浏览器侧观察：tracker 确认帧格式一致、收到 Seeder 的 offer 下行（§3.3 格式、`type` 恒 "offer"）、Seeder 能正确解析 answer 下行（§3.4）。
3. **offers 必带验证（事项 2 结论）**：先实现一个**不带 offers** 的 Seeder announce，确认浏览器永不向其下发 offer（服务端仅由带 offers 的 announce 触发分发，`fast-tracker.ts:218-220`）；再改为按 §5 每轮携带 `webRtcOffersCount` 个 offer，确认开始收到浏览器 answer 且连接建立。这一步直接验证「Node Seeder 必须携带 offers」。
4. **DataChannel 与二进制帧对拍**：连接建立后按 §7 校验 label=`"webtorrent"`；按 §9 实现帧标记与 TLV，逐字节对拍—— Seeder 收浏览器的 kind 0 公告并解出 `l`/`p`（SimilarIntArray）， Seeder 发 kind 1 请求、收 kind 2 头 + 裸字节 + kind 3，收到的分片字节与 HTTP 直接下载该分片（按 externalId=sn 对应的 playlist 序号定位 URL + byteRange）逐字节比对。
5. **超时/取消语义验证**：Seeder 人为暂停发字节 >2s，确认浏览器在 3 次后销毁连接（§11）； Seeder 发 kind 5 中途取消，确认浏览器停止发块且可接受新请求；Seeder 对缺失分片回 kind 4，确认浏览器从公告缓存删除该 externalId。
6. **一致性回归清单**：interval clamp（响应 interval=30 时 Seeder 周期 ≈30s）、多 swarm 单连接、peer_id 抢占踢旧连接、Origin 白名单（Seeder 无 Origin 头，若 tracker 配置了 `allowOrigins` 会被拒——自建 tracker 需注意或放开）。

---

## 已知残留问题（TODO）

1. **真实 infoHash 复算【已闭合 2026-12-05】**：`6GSYnb9zXsDhRZuI1qUD` 已由无元数据常量路径（`properties={bitrate:0}`、swarmId=`livejs-p2p-v1`、streamType=`main`）反推精确命中（§1.5，`verify-no-metadata-infohash.mjs`）。遗留新风险见条目 8。
2. **1400B 接收粒度与 200KB+ 突发机理未确认**：应用层单消息上限 65535B 已证，接收侧观察值归因于 SCTP/DTLS 拆分为推断，需抓包/浏览器日志佐证。【未确认】
3. **`sn` 的 hls.js 语义**（= media sequence number）依据 hls.js 公开模型，本次材料未含 hls.js 源码核对；如需绝对严谨可补 hls.js `Fragment.sn` 定义。【推断】
4. **生产 tracker 实际配置**：自建 `announceInterval:30`、Origin 白名单内容等为部署推断，生产环境三默认 tracker（novage 等）的实际 interval 未实测。【未确认】
5. **dead-code 项**：客户端的 `"failure reason"`/`"tracker id"` 分支在 wt-tracker 场景不可达（源码确认），若对接其它 BT tracker 则需要实现——本文档只覆盖 wt-tracker 场景。
6. **Node Seeder 剩余设计项**： Seeder 的 `webRtcOffersCount` 取值、是否实现 kind 0 公告（建议至少公告自己持有的分片）、ICE 无 STUN/TURN 环境下的连通性，均未验证。【未确认】
7. **ICE/网络实测缺失**：STUN 打洞成功率、非 trickle gathering 实际耗时分布未实测。【未确认】
8. **master playlist 迁移风险**：若未来给生产流加 master playlist（写 BANDWIDTH/CODECS/RESOLUTION），infoHash 将变为另一个恒定值 ⇒ 新旧客户端 swarm 分裂、灰度窗口内 P2P 命中率骤降；届时需用 `verify-infohash.mjs` 以真实 `EXT-X-STREAM-INF` 属性复算新值并做发布协调。另：hls.js v1.7 在媒体级 playlist 构造 `Level` 时对 bitrate 赋 0 的源码赋值点未逐行取证（结果侧已由生产 infoHash 命中证明）。【未确认（未来变更）】
