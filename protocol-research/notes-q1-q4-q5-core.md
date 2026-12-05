# p2p-media-loader-core@4.0.0 协议静态逆向笔记（Q1 / Q4 / Q5）

- 日期：2026-12-05
- 材料：`pkg-core/package/lib/`（tsc 非压缩编译产物，ESM）。下文引用路径均相对 `pkg-core/package/lib/`。
- 方法：只读静态分析；Q1 用 node 实际 import lib 运行验证（`verify-infohash.mjs`，lib 内置 SHA-1 与 Node crypto 对拍一致）。
- 生产观察事实：swarmId=`livejs-p2p-v1`；真实 infoHash=`6GSYnb9zXsDhRZuI1qUD`（恒定）；peerId=`-PM0400-`+12 位随机；上传块 65535B、接收以 1400B 及倍数为主、偶见 200KB+ 突发；存在 bytes-receiving-timeout（2.2MB 切片超时回退 HTTP，0.6MB 未见）；DataChannel kinds 0~5。

---

## Q1 infoHash 派生

**一句话结论【源码确认】**：`infoHash = Base64( SHA-1( streamSwarmId ).slice(0, 15) )`，其中 `streamSwarmId = "v2-" + swarmId + "-" + streamType + "-" + identityHash`，`identityHash = Base64( SHA-1( 归一化属性串 ) )`（含 `=` 填充，28 字符），两处 SHA-1 均对 UTF-8 字节计算，Base64 为标准字母表（`btoa`），最终 infoHash 恰为 **20 字符标准 Base64、无填充**（15 字节 → 20 字符）。

### 派生链条

```
properties{bitrate,codecs,width,height,language,channels,name,frameRate,videoRange}
  → 归一化串 "bitrate-codecs-width-height-language-channels-name-frameRate-videoRange"
  → identityHash = btoa(sha1(归一化串))                 [28 chars, 1 个 '=' 填充]
  → streamSwarmId = "v2-" + swarmId + "-" + streamType + "-" + identityHash
  → infoHash = btoa(sha1(streamSwarmId).slice(0,15))    [20 chars, 无填充]
```

### 1. 摘要算法与输出编码

- 算法：标准 SHA-1，纯 JS 实现，输入经 `utf8ToUintArray`（即 `new TextEncoder().encode(str)`）转 UTF-8 字节【源码确认】：
  - `utils/hash.js:2-3` `export function sha1(str) { const bytes = utf8ToUintArray(str); ...`
  - `utils/utils.js:54-56` `export function utf8ToUintArray(utf8String) { return new TextEncoder().encode(utf8String); }`
  - 初始向量 `h0..h4 = 0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0`（`utils/hash.js:11-15`），输出 20 字节拼成 Latin-1 二进制串返回（`utils/hash.js:53-60`）。
- 编码：标准 Base64（非 Base32）。`utils/hash.js` 只产二进制串；编码发生在 `stream-identity.js` 的 `btoa(...)` 调用【源码确认】：
  - `stream-identity.js:54` `return btoa(sha1(str));`（identityHash）
  - `stream-identity.js:86-88` `computeInfoHash(streamSwarmId) { return btoa(sha1(streamSwarmId).slice(0, 15)); }`
- **注意不是 20 字节二进制 infohash**：注释明确"We take 15 bytes of the binary SHA-1 … 20-character ASCII string"（`stream-identity.js:74-81`）——tracker 上公告的是这 20 个 ASCII 字符按 hex 展开（或按 WebTorrent 内部实现）的表示；这与 v4 的 WebRTC swarm 直接使用该字符串一致。
- 实测验证【源码确认】：`sha1("abc")` 与 Node `crypto` 对拍 = `a9993e364706816aba3e25717850c26c9cd0d89d`，一致（`verify-infohash.mjs` 运行输出）。

### 2. 输入的精确拼接格式

**(a) identityHash 的归一化规则**（`stream-identity.js:19-53`）【源码确认】：

| 字段 | 归一化 | 缺省值 |
|---|---|---|
| `bitrate` | 原样插值 | `0`（`?? 0`，null/undefined 同） |
| `codecs` | 按 `,` 拆分 → trim → 小写 → avc1/avc 十进制转 hex（`avc1.66.30`→`avc1.42001e`）→ **字典序 sort** → `,` 连接 | `""` |
| `width` / `height` | 原样插值 | `""`（`?? ""`） |
| `language` | 非 `und` 时取前 2 字符小写，否则 `""` | `""` |
| `channels` | `String(ch).split("/")[0]`（`6/8`→`6`） | `""` |
| `name` | 小写 + trim | `""` |
| `frameRate` | `Number(fr).toString()`（去尾零 `30.000`→`30`） | `""` |
| `videoRange` | 大写 + trim | `""` |

拼接（`stream-identity.js:53`，字段顺序固定）【源码确认】：

```js
const str = `${bitrate ?? 0}-${normalizedCodecs}-${width ?? ""}-${height ?? ""}-${normalizedLanguage}-${normalizedChannels}-${normalizedName}-${normalizedFrameRate}-${normalizedVideoRange}`;
```

**(b) streamSwarmId 拼接**（`stream-identity.js:8,61-63`）【源码确认】：

```js
export const PEER_PROTOCOL_VERSION = "v2";
export function buildStreamSwarmId(swarmId, streamType, identityHash) {
    return `${PEER_PROTOCOL_VERSION}-${swarmId}-${streamType}-${identityHash}`;
}
```

- `PEER_PROTOCOL_VERSION = "v2"`（`stream-identity.js:8`）——注意与 peerId 前缀 `-PM0400-`（包版本 4.0.0）是两码事。
- swarmId 来源：`config.swarmId`，未配置则用 `manifestResponseUrl`（manifest 响应 URL，`core.js:349` `const swarmId = config.swarmId ?? this.manifestResponseUrl;`）【源码确认】。生产配置 `livejs-p2p-v1` 即这里传入。
- streamType：`"main"` / `"secondary"`（`core.js:346-348` 按流类型选配置）。
- 注册时机：每条流注册时计算一次并冻结（`core.js:315-316, 353-354, 391`：`identityHash = computeStreamIdentityHash(properties); streamSwarmId = buildStreamSwarmId(...); infoHash: computeInfoHash(streamSwarmId)`）。
- 自定义 `streamSwarmIdBuilder` 存在时以 builder 返回值为准（`core.js:355-372`），默认客户端（生产环境）走默认派生。

### 3. properties 的来源（真实流验证的缺口）

properties 即集成方构造 stream 时传入的 `stream.properties`（`core.js:330` 冻结后传入 `computeStreamIdentityHash`）。lib 本身不解析 HLS manifest——bitrate/codecs/resolution 等由播放器侧（如 hls.js 绑定层）填入。

**要复算 `6GSYnb9zXsDhRZuI1qUD`，缺以下输入**【未确认，需真实 manifest】：
1. `streamType`（大概率 `"main"`，未确证）
2. `bitrate`（BANDWIDTH，精确整数值）
3. `codecs`（CODECS 属性原始串；注意归一化会排序、小写、avc1 十进制转 hex）
4. `width`、`height`（RESOLUTION）
5. 可选：`language / channels / name / frameRate / videoRange`（未提供时按缺省值参与拼接——缺省值本身影响哈希，故"没写"≠"没影响"）

由于派生只依赖上述静态属性，不含 HLS 媒体序号/URL，天然解释"infoHash 恒定不随序号变化"【源码确认（不含序号字段）+ 生产观察吻合】。已按字符数核对：`6GSYnb9zXsDhRZuI1qUD` 为 20 字符 Base64 = 15 字节，格式与算法吻合【源码确认（格式）】。

### 4. 验证脚本（已交付，未写死任何真实 infoHash）

`verify-infohash.mjs`（与本笔记同目录）：直接 `import` 生产 lib 的 `stream-identity.js` 运行（不重写算法），支持三种入口：完整 properties / 已知 identityHash / 已知 pre-hash 串。运行样例（虚构属性，仅证明可运行）：

```
[selftest] sha1("abc") lib = a9993e364706816aba3e25717850c26c9cd0d89d  MATCH (vs node:crypto)
[selftest] infoHash = "v46Tjhg+Llv1QFmwL1Kc"  len=20  FORMAT OK
normalized string  = "3000000-avc1.640028,mp4a.40.2-1920-1080----30-"
identityHash       = /QIXCkkMBWS4QNJMBpQkwyG9khE=
streamSwarmId      = v2-livejs-p2p-v1-main-/QIXCkkMBWS4QNJMBpQkwyG9khE=
infoHash           = O9RfdeNsMRjkWKNOKQ3t
```

将来验证：抓真实 master playlist 的 `EXT-X-STREAM-INF`（BANDWIDTH/CODECS/RESOLUTION），填参运行，比对 tracker 公告的 infoHash。

---

## Q4 DataChannel 分帧与状态机

### 1. 传输层与消息分类

- RTCDataChannel，强制 `binaryType === "arraybuffer"`（`p2p/peer-protocol.js:62-64`）【源码确认】。
- 每条 channel message 到达后按帧标记二选一（`peer-protocol.js:38-48`）：`isCommandChunk(data)` 为真 → 命令；否则 → **SegmentData 裸数据块**（无任何头部，直接交给 `onSegmentChunkReceived`）【源码确认】。

### 2. 命令帧（4 字节 ASCII 标记）

帧标记（`p2p/commands/binary-command-creator.js:15-22`）【源码确认】：

| 标记 | 字节 | 含义 |
|---|---|---|
| `cstr` | `63 73 74 72` | 整条命令（或首块）开始 |
| `cend` | `63 65 6e 64` | 整条命令（或末块）结束 |
| `dstr` | `64 73 74 72` | 中间续块开始 |
| `dend` | `64 65 6e 64` | 非末块结束 |

- 分块规则（`binary-command-creator.js:108-135, 201-206`）：命令序列化后若 `长度 + 8 <= maxChunkLength` 则单帧 `cstr…cend`；否则切成 **等大小** 的 `ceil(len/chunksCount)` 块（必要时块数+1 以保证含帧头不超限），块序：首块 `cstr…dend`、中间 `dstr…dend`、末块 `dstr…cend`；每块 = 4B 前缀 + payload + 4B 后缀【源码确认】。
- `maxChunkLength = webRtcMaxMessageSize`（`peer-protocol.js:71`），默认 **`64 * 1024 - 1 = 65535`**（`core.js:664`）【源码确认】——即命令块也按 65535B 上限切分，与观察到的上传块大小一致。
- `isCommandChunk` 判定 = 前 4 字节 ∈ {cstr,dstr} 且后 4 字节 ∈ {cend,dend}（`binary-command-creator.js:23-30`）。
- 重组状态机：`BinaryCommandChunksJoiner`（`binary-command-creator.js:52-82`）——首块缺失抛 `no-first-chunk`、未完成又来首块抛 `incomplete-joining`、剥掉首尾各 4B 后按序拼接，遇 `cend` 完成；任何错误 → `onProtocolError` → **同步销毁 Peer 并关连接**（`peer-protocol.js:110-138` 注释明确 "synchronously triggers Peer.destroy() -> channel.close()"）【源码确认】。

### 3. 命令体 TLV 编码

命令体 = `[commandCode u8]` + 若干 item；每个 item = `[nameChar u8]` + 类型化值（`binary-command-creator.js:145-183, 93-107`）【源码确认】：

- **Int**：1B 元数据 `(类型<<4)|字节数`，后跟大端 payload，首字节最高位为符号位；字节数 1~7（按需最短，`binary-serialization.js:25-63`）。类型码 `Int=0`。
- **String**：`(2<<4 | len>>8)` + `len&0xff` + UTF-8 字节，最长 4095B（`binary-serialization.js:138-151`）。
- **SimilarIntArray**（公告专用）：`0x10` + 组数 u8；每组 = 一个 Int（值为 `commonPart + (len & 0xff)`，其中 commonPart 为组内各数去掉低 8 位后的公共部分）+ `len` 个原始低字节；len 编码 0 表示 256（`binary-serialization.js:90-137`）——密集的 externalId 数组按公共高位分组压到约 1 字节/元素【源码确认】。
- 反序列化按 `byte>>4` 类型码分发，未知类型/缺字段抛错（`binary-command-creator.js:184-191, 221-246`），同样走销毁路径。

### 4. 各 kind 完整消息格式

字段键：`c`=kind(u8)，`i`=segment externalId(Int)，`r`=requestId(Int)，`s`=字节数(Int)，`b`=已加载字节偏移(Int，可选)，`l`/`p`=SimilarIntArray（可选，缺则不出现）。序列化顺序见 `p2p/commands/commands.js:3-50`【源码确认】：

| kind | 名称 | 字段（按序列化顺序） | 语义 |
|---|---|---|---|
| 0 | SegmentsAnnouncement | `c`, [`l`], [`p`] | `l`=已持有分片 externalId 全集；`p`=正在 HTTP 加载的 externalId 集 |
| 1 | SegmentRequest | `c`, `i`, `r`, [`b`] | 请求分片；`b`=请求方已有字节数（断点续传偏移） |
| 2 | SegmentData | `c`, `i`, `r`, `s` | 头命令：宣布即将发送 `s` 字节；**数据本体随后以无头裸消息发送** |
| 3 | SegmentDataSendingCompleted | `c`, `i`, `r` | 数据发完（校验+完成信号） |
| 4 | SegmentAbsent | `c`, `i`, `r` | 该分片我这里没有 |
| 5 | CancelSegmentRequest | `c`, `i`, `r` | 取消请求（上传方停止发送） |

- **externalId 格式**【源码确认（机制）/未确认（具体串值）】：externalId 是集成方为每个分片定义的稳定标识（通常即 HLS 媒体分片 URL 或序号），经 `segment.externalId` 全程使用；公告/存储/请求都以它为键，peer 收到公告后按 `stream.segments`（runtimeId→segment 映射）用 `getSegmentFromStreamByExternalId` 反查分片（`utils/stream.js:10`, `p2p/loader.js:177`）。具体字符串形态取决于集成层，core 不构造。
- **requestId 映射**：请求方 Peer 内自增计数器，`(nextRequestId + 1) % 1000000000`（`p2p/peer.js:224`）；上传方记 `latestRequestedUploadRequestId` 用于匹配取消（`peer.js:81,144`）。每个下载方向同一 peer 同时只有一个在途下载（`downloadingContext` 单槽，`peer.js:214-216`）；上传也单槽（`peer-protocol.js:87-89`）。
- **SegmentData 布局**【源码确认】：头命令之后的数据块是**纯 payload、无偏移/长度/分片标识**。发送端按 `min(webRtcMaxMessageSize, 剩余)` 切裸块（`webtorrent/data-channel-sender.js:94-106`），靠 `bufferedAmount > 64*1024` 暂停、`bufferedamountlow` 恢复（`data-channel-sender.js:24,95-96`）；接收端靠"单在途请求 + 头命令已绑定 (i, r)"这一会话状态来归属字节（`p2p/peer.js:155-169`），乱序/错峰消息没有防御——按 DataChannel 有序可靠语义假设按序到达。

### 5. 请求-发送-完成状态机（下载方向）

1. `Peer.downloadSegment`：先 `tryCompleteByLoadedBytes`（已有完整字节则直接完成），否则 `request.start(...)` 布防超时、发 `SegmentRequest{i, r[, b]}`（`peer.js:211-270`）。
2. 对方 `SegmentData{i, r, s}` 到达：校验 `i/r` 匹配、标记 `isSegmentDataCommandReceived`、`firstBytesReceived()`；若 `totalBytes` 未知则 `setTotalBytes(loadedBytes + s)`，已知则要求 `totalBytes - loadedBytes === s`，不符 → 销毁（`peer.js:85-104`）。
3. 裸数据块逐个 `addLoadedChunk`（累计字节、刷新 `lastLoadedChunkTimestamp`、检查溢出）（`peer.js:155-169`, `requests/request.js:250-269`）。
4. `SegmentDataSendingCompleted{i, r}`：要求已收数据头、`loadedBytes === totalBytes`，可选 `validateP2PSegment` 校验；全部通过才 `completeOnSuccess` 并清零 `consecutiveTimeouts`；任一不符 → 销毁（`peer.js:106-134`）。

### 6. 超时（bytes-receiving-timeout）

- 配置：`p2pNotReceivingBytesTimeoutMs` 默认 **2000ms**（`core.js:665`）；`p2pErrorRetries` 默认 **3**（`core.js:669`）【源码确认】。
- 语义是**字节不活动超时**而非总时长超时：`request.start` 布一次性 2s 定时器（`request.js:416-421`）；到点检查 `now - lastLoadedChunkTimestamp`（无字节则用 startTimestamp），仍在窗口内则 `restart(剩余ms)`，否则抛 `RequestError("bytes-receiving-timeout")`（`request.js:167-186`）【源码确认】。
- 请求方超时处理：发 `CancelSegmentRequest{i, r}`、停带宽统计；`consecutiveTimeouts++`，达到 `p2pErrorRetries` → `PeerError("timeout")` 销毁该 peer，否则发 `PeerWarning("timeout-strike")`（`peer.js:231-257`）【源码确认】。

### 7. 取消与缺片状态机

- **请求方取消**：引擎 seek/超时 → `onAbort` → 发 `CancelSegmentRequest`（`peer.js:241`）；收到侧若 `r === latestRequestedUploadRequestId` 记忆清除，且等于当前上传中 id 则 `stopUploadingSegmentData()`（`DataChannelSender.cancel()`，promise reject、停止发块）（`peer.js:143-152`）。
- **新请求顶旧请求**：收到 `SegmentRequest` 即 `stopUploadingSegmentData()` 再处理（`peer.js:80-83`）；上传方发现 `requestId !== latestRequestedUploadRequestId` 直接丢弃（`peer.js:278-281`）。
- **SegmentAbsent**：上传方在 ①上传被禁用 ②存储查不到分片 两种情况发送（`p2p/loader.js:180-197`）；请求方收到后把该 externalId 从对方"已持有"缓存删除，若正下载该分片则以 `peer-segment-absent` 取消（不清带宽历史）（`peer.js:136-142, 350-354`）。
- **协议违规**：反序列化失败/帧序错误/长度不符/校验失败 → `Peer.destroy` → 关 DataChannel（`peer.js:102-133, 321-331`; `peer-protocol.js:118-137`）。

### 8. 生产观察对照

- 上传 65535B：= 默认 `webRtcMaxMessageSize`（65535），发送切块即此值【源码确认】。
- 接收 1400B 及倍数：应用层发的是 ≤65535B 消息，1400B 量级是浏览器 SCTP/DTLS 对大消息的 MTU 级拆分在接收回调的体现【推断】。
- 200KB+ 突发：应用层单消息上限 65535B，无法单条产生 200KB；可能是统计口径（一次回调聚合多条）、或对端为修改过 `webRtcMaxMessageSize` 的其他实现版本【未确认】。
- 2.2MB 超时、0.6MB 不超时：超时是不活动型（2s 无字节即败）；大切片在慢速 peer/背压（发送端 bufferedAmount 满→等 bufferedamountlow）下更易出现 >2s 的字节静默窗口，小切片总传输时间短、单窗口内完成概率高——与观察相容【推断】。

---

## Q5 SegmentsAnnouncement

### 1. 触发时机（无周期定时器）【源码确认】

1. **新 Peer 连接后**（若未禁上传）：立即向该 peer 发**全量公告**（`p2p/loader.js:120-123`：`const { httpLoading, loaded } = getSegmentsAnnouncement(); peer.sendSegmentsAnnouncementCommand(loaded, httpLoading);`）。
2. **存储变化**：`storeSegment`/清理后回调 → 派发 `onStorageUpdated-${streamSwarmId}` → loader 监听并 `broadcastAnnouncement`（`p2p/loader.js:259`, `segment-storage/segment-memory-storage.js:123-126`）；公告经微任务合批去重（`isAnnounceMicrotaskCreated` 标志，`loader.js:149-175`），广播给**全部**已连 peer。
3. **HTTP 下载状态变化**：开始走 HTTP（`hybrid-loader.js:388`）、HTTP 成功入库（`:246`）、HTTP 失败（`:259`）时广播——分别让 `p`（httpLoading）与 `l`（loaded）变准确。
4. **运行时禁用上传**：`applyDynamicConfig` 改 `isP2PUploadDisabled` → `sendBroadcastAnnouncement(true)` 发**空公告**（`core.js:210-217`, `hybrid-loader.js:516-517`, `loader.js:153-156,164-169`）。
- **没有周期性心跳**【源码确认（全 lib 无公告定时器）】。

### 2. 公告内容：全量、非增量、非窗口【源码确认】

- `l` = 本 streamSwarmId 在内存存储中的**全部** externalId（`loader.js:315-325` 调 `getStoredSegmentIds`，`segment-memory-storage.js:163-171` 遍历 cache 过滤 streamSwarmId）。
- `p` = 当前 HTTP 在途请求的 externalId（`loader.js:317-323` 遍历 `requests.httpRequests()`）。
- "全量"但**有界**：内存存储在直播流每次 store 时都会清理旧分片（`segment-memory-storage.js:109-128` `clear(isLiveStream, ...)`），受 `segmentMemoryStorageLimit` 约束——所以公告集 ≈ 播放点附近窗口，是存储淘汰策略的自然结果，而非协议显式窗口。
- 接收方**整体替换**状态而非合并增量：`peer.js:75-78` `loadedSegments = new Set(command.l); httpLoadingSegments = new Set(command.p)`。

### 3. 观众如何据此判断对方持有某分片

- `Peer.getSegmentStatus(segment)`：externalId ∈ `loadedSegments` → `"loaded"`；∈ `httpLoadingSegments` → `"http-loading"`；否则 undefined（`peer.js:204-210`）。
- 下载选路：`P2PLoader.downloadSegment` 只在 `peer.getSegmentStatus(segment) === "loaded"` 且该 peer 空闲的候选中按带宽加权随机选一个（`loader.js:263-276, 326-359`）。
- 混合调度：`HybridLoader.processQueue` 以 `isSegmentLoadedBySomeone(segment)` 作为"可走 P2P"的前置条件（`hybrid-loader.js:320, 356`）——公告即 P2P 调度的唯一 peer 端数据来源；过期公告造成的误判由 SegmentAbsent / 超时 / 协议销毁兜底。

---

## 附：遗留未决

1. `6GSYnb9zXsDhRZuI1qUD` 的 properties 复算需真实 master playlist（BANDWIDTH/CODECS/RESOLUTION 精确值 + streamType）；脚本已备好（`verify-infohash.mjs`）。
2. 1400B 接收粒度与 200KB+ 突发的确切机理需抓包/浏览器日志佐证（app 层已证伪"应用层发 200KB 单消息"）。
3. externalId 具体字符串形态由集成层（hls.js 绑定包，非本次 core 材料）决定，core 内只见其作为 opaque key 使用。
