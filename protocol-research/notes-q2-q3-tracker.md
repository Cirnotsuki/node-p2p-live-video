# Q2/Q3：p2p-media-loader v4 信令协议静态逆向笔记

- 分析对象：客户端 `p2p-media-loader-core@4.0.0`（tsc 编译 lib，`pkg-core/package/lib/`）；服务端 `wt-tracker` TypeScript 源码（`pkg-wt-tracker/package/lib/`）。
- 方法：只读静态分析，客户端/服务端双向交叉验证。
- 证据等级：**【源码确认】**= 双侧或单侧源码直接可证；**【推断】**= 由源码行为推导，无直接语句；**【未确认】**= 源码无法覆盖（如生产环境实际配置）。
- 客户端关键文件：`pkg-core/package/lib/webtorrent/webtorrent-client/index.js`（下称 `wt-client`）、`webtorrent/websocket-client/index.js`（下称 `ws-client`）、`webtorrent/webtorrent-manager/index.js`（下称 `manager`）、`webtorrent/webtorrent-socket-pool/index.js`（下称 `socket-pool`）、`webtorrent/webtorrent-client/webrtc-utils.js`、`core.js`、`p2p/loader.js`。
- 服务端关键文件：`pkg-wt-tracker/package/lib/fast-tracker.ts`（下称 `fast-tracker`）、`uws-tracker.ts`、`tracker.ts`、`run-uws-tracker.ts`。

---

## Q2：WebTorrent Tracker over WebSocket 信令协议

### 2.1 传输与帧格式

- 全部信令为 **JSON 文本帧**（UTF-8）。客户端 `ws.send(JSON.stringify(payload))`（wt-client:282）；服务端收到后按 UTF-8 解码再 `JSON.parse`（uws-tracker:250 `json = JSON.parse(decoder.end(new Uint8Array(message) as Buffer))`），回发 `JSON.stringify`（uws-tracker:293）。【源码确认】
- 客户端 WebSocket `binaryType = "arraybuffer"`（ws-client:82），但消息回调同时兼容 string 与 ArrayBuffer（wt-client:86 `typeof data === "string" ? data : new TextDecoder().decode(data)`）。服务端只发文本帧。协议本质与帧类型无关，只要 UTF-8 JSON。【源码确认】
- 无信令加密/鉴权字段；唯一的准入控制是 HTTP 升级时的 Origin 白名单（见 2.10 与 Q2.11）。【源码确认】

### 2.2 连接生命周期与首条消息

- 建立后**首条消息由客户端发出**：`event:"started"` 的 announce。服务端不主动发任何握手/hello。【源码确认】
  - wt-client:67-76 `_onWsConnected` → `scheduleAnnounce(DEFAULT_ANNOUNCE_INTERVAL_SECONDS=120)` 兜底 → `announce("started")`。
  - 若 WS 尚未连上就 `start()`，会在 `connected` 事件后补发（wt-client:181-186）。
- 多个 swarm（多个 stream）共享同一条 tracker WS：`socket-pool.acquire(url)` 按 URL 复用连接（socket-pool:20-31），每个 infoHash 一个 `WebTorrentClient` 挂在同一 `wsClient` 上；客户端收到消息先按 `info_hash` 过滤非本 swarm 的消息（wt-client:96-100，注释明确说明 shared WebSocket）。服务端 `PeerContext` 允许同一连接挂多个 swarm（peer 对象按 infoHash 动态属性挂 Swarm 引用，fast-tracker:95-104）。【源码确认】
- 同一 `peer_id` 在服务端只能有一个活连接：新连接用相同 peer_id announce 会把旧连接踢下线（fast-tracker:134-139 `disconnectPeer(oldPeer)`）；同一连接中途改 peer_id 抛 TrackerError 断链（fast-tracker:140-144）。【源码确认】
- 服务端断链处理：JSON 解析失败 → close（uws-tracker:251-254）；处理消息抛 TrackerError → close（uws-tracker:271-278）；连接关闭时把该 peer 从所有 swarm 移除（uws-tracker:281-286 → fast-tracker:84-120）。【源码确认】

### 2.3 announce 请求：客户端/服务端字段对照表

客户端构造函数 `buildAnnouncePayload`（wt-client:362-378）：

```js
const payload = {
    action: "announce",
    info_hash: config.infoHash,
    peer_id: config.peerId,
    numwant,
    uploaded: 0,
    downloaded: 0,
    offers,
};
if (event) payload.event = event;
if (trackerId) payload.trackerid = trackerId;
```

| 字段 | 客户端 v4 发送 | 服务端 wt-tracker 读取/处理 | 差异备注 |
|---|---|---|---|
| `action` | 恒 `"announce"` | 必需；`announce`/`scrape`，其它抛 TrackerError 断链（fast-tracker:77-81） | 一致 |
| `info_hash` | 字符串，Base32 形如 `6GSYnb9zXsDhRZuI1qUD`（20 字符） | 任意 string 作 swarm key；类型/长度不校验（fast-tracker:178-192，仅新建 swarm 时要求是 string） | 一致（不透明字符串） |
| `peer_id` | 20 字符 ASCII：`-PM0400-` + 12 位随机字母数字 | 首条必需 string（fast-tracker:127-139），此后须与连接绑定值一致 | 一致 |
| `numwant` | = 本次 `offers.length`（stopped 时 0；wt-client:271, 352） | 须为整数（fast-tracker:225-228），用于限制分发的 offer 数（fast-tracker:231） | **语义被重定义**：经典 BT 的 numwant=想要 peer 数，此处=提供的 offer 数，见 2.10-③ |
| `uploaded` / `downloaded` | 恒 `0`（wt-client:368-369） | **完全不读取** | 客户端为兼容传统协议的占位字段 |
| `offers` | 数组，每项 `{offer:{type:"offer",sdp},offer_id:"20位随机字母数字"}`（wt-client:330-333） | 必须是 array（fast-tracker:221-223）；单项必须是对象且含 `offer` 对象（fast-tracker:421-430）；`offer_id`、`offer.sdp` **不做类型校验**（fast-tracker:436,440 注释） | 一致 |
| `event` | 仅 `"started"`（首条）、`"stopped"`（销毁）、例行 announce **不带该字段** | `undefined`→update（有 answer 走 answer，无 answer 走普通 announce）；`started`→注册；`stopped`→移出 swarm；`completed`→标记完成；未知值→断链（fast-tracker:59-76） | 客户端从不发 `completed`，见 2.10-① |
| `left` | **不发送** | 读 `json.left === 0` 判 completed（fast-tracker:146） | 客户端不利用此字段，见 2.10-① |
| `to_peer_id` | 仅 answer 消息：填 offer 发起方 peerId（wt-client:407） | answer 寻址用，查 `#peers` 后转发并 `delete json.to_peer_id`（fast-tracker:264-273） | 一致 |
| `offer_id` | offers 数组项内；answer 消息顶层 | 原样转发，不校验字符串类型 | 一致 |
| `trackerid` | 若服务端响应带 `"tracker id"`（带空格）则下次请求以 `trackerid`（无空格）回传（wt-client:118-124, 375-377） | **不实现**，从不发送 `"tracker id"` | wt-tracker 场景下该字段永远不出现【源码确认】 |
| `answer` | `{type:"answer", sdp}` | 转发原对象 | 见 2.5 |

首条消息实例（推断自源码字段顺序，JSON 键序不影响语义）：

```json
{"action":"announce","info_hash":"6GSYnb9zXsDhRZuI1qUD","peer_id":"-PM0400-a1B2c3D4e5F6",
 "numwant":5,"uploaded":0,"downloaded":0,
 "offers":[{"offer":{"type":"offer","sdp":"v=0\r\n..."},"offer_id":"Xy3kQ9mZ8pL1vN2cR4sT"}],
 "event":"started"}
```

例行 announce（update）：同上但无 `event` 字段；stopped：`numwant:0, offers:[], event:"stopped"`（wt-client:348-357）。

### 2.4 announce 响应与服务端下行消息

服务端对每次（含 started/update/completed）announce 回一条确认（fast-tracker:167-173）：

```json
{"action":"announce","interval":30,"info_hash":"6GSYnb9zXsDhRZuI1qUD","complete":0,"incomplete":7}
```

- `interval` = 服务端 `settings.announceInterval`（fast-tracker:169；FastTracker 默认 120，fast-tracker:44-48；CLI 经 `settings.tracker` 覆盖，run-uws-tracker:109）。
- `complete` = swarm 内 completed 数；`incomplete` = `peers.length - completedCount`（fast-tracker:171-172）。
- **响应里没有 peer 列表**：v4 的 peer 发现完全依赖 offer 中继，不存在经典 BT 的 compact peers 交换。【源码确认】
- offer 下行（tracker→answer 方，fast-tracker:432-444）：

```json
{"action":"announce","info_hash":"...","offer_id":"<原 offer_id>",
 "peer_id":"<offer 发起方>","offer":{"type":"offer","sdp":"..."}}
```
  注意 `type` 被服务端硬编码为 `"offer"`，不看原消息里的 type。【源码确认】
- answer 下行（tracker→offer 发起方）：整个 answer 消息原样转发，仅 `peer_id` 改为回答方、删除 `to_peer_id`（fast-tracker:271-273）：

```json
{"action":"announce","info_hash":"...","peer_id":"<answer 方>","offer_id":"<原 offer_id>","answer":{"type":"answer","sdp":"..."}}
```
- 客户端对响应的处理（wt-client:81-156）：`"warning message"` → warning 事件；`"failure reason"` → error 事件；`interval` → 更新排程；`"tracker id"` → 存起来回传；`peer_id === 自己` → 忽略（回环防御）；有 `offer` → 走 answer 流程，有 `answer` → 走完成流程。**wt-tracker 从不发 `failure reason`**，出错直接断链（uws-tracker:271-278），所以 `"failure reason"` 分支在 wt-tracker 场景是死代码【源码确认】。
- `action:"scrape"` 服务端支持（fast-tracker:315-362），客户端 v4 无发送路径【源码确认】。

### 2.5 offers/answer 中继全景

```
A ──announce{offers:[{offer_id,offer}×N]}──▶ tracker（入 swarm）
tracker ──{peer_id:A, offer_id, offer}──▶ B（swarm 内除 A 外随机选取）
B ──announce{to_peer_id:A, offer_id, answer}──▶ tracker
tracker ──{peer_id:B, offer_id, answer}──▶ A
```

- 服务端 offer 分发数量：`countOffersToSend = min(swarmPeers-1, offers.length, maxOffers(默认20), numwant)`（fast-tracker:230-231；maxOffers 默认 20，fast-tracker:45）。够分（`== peers-1`）则发给 swarm 内除自己外**所有人**（fast-tracker:233-240）；不够则从随机起点轮转发给随机子集（fast-tracker:241-259）。`peers.length <= 1` 或无 offers/numwant 非整数则不分发（fast-tracker:214-228）。【源码确认】
- 客户端 pending offer 生命周期：`createOffer` 成功后以 `offer_id` 存入 `pendingOffers`，带 `offerTimeout`（默认 50s）定时器；收到对应 answer 则移除并 clearTimeout；超时/发送失败/销毁则关闭对应 PeerConnection（wt-client:322-329, 439-444, 614-620）。【源码确认】

### 2.6 info_hash 与 peer_id 的编码格式

- **在 WS-JSON 协议里两者都是普通字符串，原样传输，无 base64/十六进制转换、非二进制**。【源码确认】
  - 客户端 `infoHash` 来自 `computeInfoHash` 计算后以字符串配置进 client（wt-client:158, 365），生产观察为 Base32 20 字符；服务端只把它当 Map key（fast-tracker:39 `#swarms = Map<string, Swarm>`，179 `this.#swarms.get(infoHash as string)`）。
  - `peer_id` 为 20 字符 ASCII：`-PM0400-`（`-PM` + 4 位版本号 0400=v4.0.0，`formatVersion`，peer.js:13-18）+ 12 位随机 `[A-Za-z0-9]`（peer.js:5-12，总长恒 20）。
  - 服务端 debug 日志里的 `Buffer.from(peerId).toString("hex")`（fast-tracker:91）只是显示用途，不参与协议。
- 与经典 BitTorrent 的 20 字节二进制 info_hash 不同：这里等价于「编码后的字符串形式」，客户端侧 Base32（20 字符）而非 hex（40 字符）——长度不校验，服务端兼容任意字符串【源码确认 + 推断：Base32 形式来自生产观察，源码本身不限定】。

### 2.7 event 语义与发送时机

| event | 客户端发送时机 | 服务端行为 |
|---|---|---|
| `started` | WS 每次（重）连成功后的首条 announce（wt-client:71） | 注册 peer+swarm，回 interval 确认（fast-tracker:68-69, 122-176） |
| （无 event，update） | 之后按 interval 周期性 announce（wt-client:210-230） | 同注册路径，幂等；回确认并再次触发 offer 分发（fast-tracker:62-67, 148-175） |
| `stopped` | `destroy()` 时 best-effort 一次，发不出就静默放弃（wt-client:188-195, 348-361） | 把 peer 移出 swarm，swarm 空则删除；不回响应（fast-tracker:285-313） |
| `completed` | **客户端 v4 无发送路径**【源码确认】 | 支持：标记 completed 并计入 `complete`（fast-tracker:72-73） |

- 未知 event 值 → 服务端断链（fast-tracker:74-76）。【源码确认】
- **不一致点 ①**：服务端的 completed 途径是 `event:"completed"` 或 `left===0`，客户端 v4 两者都不发 ⇒ wt-tracker 上 `complete` 恒为 0、所有 peer 恒算 incomplete（live 场景合理：流媒体无「下载完成」概念）。【源码确认】

### 2.8 interval：谁定、客户端是否遵从

- **interval 由服务端定**：`settings.announceInterval`（FastTracker 构造默认 120，可被 CLI 配置覆盖，如自建的 30）。【源码确认】
- 客户端遵从但有保护：收到 `interval>0` 后取 `safeInterval = max(20, interval)`（`MIN_ANNOUNCE_INTERVAL_SECONDS=20`，防 tracker 要求过频，wt-client:110-117, 631-632）；用它调度下一次 announce。服务端不给 interval 时用默认 120 兜底（wt-client:68-69）。【源码确认】
- 节奏细节：下一次排程在**本次 announce 完成之后**再 `setTimeout(interval*1000)`（wt-client:215-230），实际周期 ≈ interval + offer 生成耗时；同一时刻只允许一个在途 announce（`activeAnnouncePromise` 复用，wt-client:243-245）。自建 tracker `announceInterval:30` 时客户端实际约每 30s+ 一轮。【源码确认】
- 断线时清掉排程并重置 interval=null（wt-client:77-80），重连成功后先以 120 兜底、以首条响应里的 interval 为准。【源码确认】
- **不一致点 ②**：服务端不强制 interval（仅回告），客户端的 20s 下限是纯客户端策略；wt-tracker 不会因 announce 过频惩罚客户端。【源码确认】

### 2.9 断线后的重连与退避（ws-client）

- 触发：`onclose`（含服务端主动 close、uWS idleTimeout 240s 超时、网络断）→ 清理回调 → `scheduleReconnect()` → 广播 `disconnected`（ws-client:31-43）。`onerror` 不直接触发重连（只转发 error 事件，重连由随后的 close 驱动）。【源码确认】
- 退避公式（ws-client:121-139）：

```js
baseDelay = min(initialDelay * 2^backoffCount, maxDelay)
jitter    = baseDelay * jitterMultiplier          // 默认 0.2
delay     = max(0, baseDelay + (Math.random()*2-1) * jitter)   // ±20% 抖动
```
  默认 `initialDelay=1000ms`（下限 100）、`maxDelay=30000ms`（ws-client:54-61）。指数退避封顶 30s；连接成功时 `backoffCount` 清零（ws-client:28）；达到 maxDelay 后指数停止增长（ws-client:130）。【源码确认】
- 重连成功 → 重新发 `started`（整个 swarm 重新注册）。【源码确认】
- **首次 `connect()` 同步抛错（如 URL 无效）不排程重连**，只 dispatch error（ws-client:88-97）——只有「连上过再断」才有退避重连。【源码确认】
- 服务端侧被动：uWS `idleTimeout:240s`（uws-tracker:79，秒）无活动断链；`maxPayloadLength:64KB`（78）超限断链；`maxConnections`（81）超额在 open 时 close（177-194）。客户端 announce 周期 30~120s < 240s，正常不会 idle 超时【源码确认 + 推断】。

### 2.10 客户端/服务端不一致与值得注意的点

1. `completed`/`left`：服务端支持、客户端 v4 从不发 ⇒ `complete` 恒 0（见 2.7）。
2. `failure reason`：客户端会解析，但 wt-tracker 从不发（出错即断链）。
3. `numwant` 语义重定义：经典 BT=想要多少 peer；此处=携带 offer 数且被服务端用于截断分发（fast-tracker:231）。客户端没有「额外索要 peer」的机制，拿不到比 offers 数更多的连接机会。【源码确认】
4. offer 下行的 `type` 被服务端硬编码 `"offer"`；`offer_id`/`sdp` 不校验类型（服务端信任客户端）。【源码确认】
5. `trackerid`：客户端实现了回传，wt-tracker 不实现。【源码确认】
6. 服务端支持 `completed` event 与 `scrape`，客户端 v4 均无路径（后者可能是 v3→v4 重写时去掉了）。【源码确认】
7. 服务端对同一连接多 swarm、peer_id 抢占（踢旧连接）都有处理；客户端一个 peer_id 会被所有 tracker 共用，多个 tracker 同连时若同 peer_id 撞在同一家 tracker 上会互踢——同 tracker URL 才可能，且 socket-pool 保证同 URL 一条连接，故实际不会发生。【推断】

### 2.11 对自建 wt-tracker（ws://114.132.229.184:8100）的部署对照

- `path:"/*"`、`maxPayloadLength 64KB`、`idleTimeout 240s`、`compression:1` 为 uws-tracker 默认（uws-tracker:70-90）；`announceInterval:30` 覆盖 FastTracker 默认 120（fast-tracker:43-49），客户端将遵从 30s 周期（下限 20 不影响）。【源码确认】
- Origin 白名单：配置 `access.allowOrigins` 后走精确匹配 `allowOrigins.includes(origin)`，**不匹配即 close**；且配置白名单本身就激活校验（`validateOrigin`，uws-tracker:148-152, 200-227）。浏览器必带 Origin 头（值为页面源，与 tracker 域无关），需把**页面所在源**加进白名单；非浏览器客户端（无 Origin 头）在配置白名单后一律被拒。【源码确认】
- `allowOrigins` 与 `denyOrigins` 互斥，同时配置启动报错（uws-tracker:126-134）。【源码确认】
- 生产观察的 `wss://tracker.novage.com.ua` 等三家是 core 默认 `announceTrackers`（core.js:670-674），可被 Engine 配置整体替换。【源码确认】

---

## Q3：WebRTC Offer/Answer 与 ICE 信令

### 3.1 谁创建 offer

- **双方都可能发起，双向不区分角色**：每个客户端只要「未达连接数软上限」就在**每次 announce** 时生成 `webRtcOffersCount`（默认 5）个 offer 随消息发出（wt-client:246-274；manager:80-81 `shouldGenerateOffers = connecting+connected < maxPeers`，默认软上限 `p2pMaxPeers=50`，core.js:686）。所以「新加入的一方」会立即（started announce）发 offer，「存量 peer」也会在周期 announce 时继续发 offer。【源码确认】
- 反向：收到 offer 的一方**必须回 answer**（无拒绝消息：不想要时静默丢弃——`claimPeer` 返回 false 直接 return，wt-client:384-386；manager 的 `claimPeer` 在连接数达硬上限 `maxPeers × max(1, multiplier)`（默认 ×1.5=75）时拒绝，manager:40-47）。【源码确认】

### 3.2 单向 offer、无 glare

- 每条连接恰好一轮单向 offer→answer SDP 交换，无 re-negotiation、无 update offer：offer 方在新建的 `RTCPeerConnection` 上 `createDataChannel("webtorrent", channelConfig)` + `createOffer`（wt-client:306-333）；answer 方在新建 pc 上 `setRemoteDescription` + `createAnswer`，**不 createDataChannel**，靠 `ondatachannel` 事件拿到对端通道（wt-client:387-412 + `waitForConnection` 的 `datachannel` 监听 574-578）。【源码确认】
- **无 glare（双方同时 offer）风险，也无 polite/impolite（完美协商）处理**：每次 offer/answer 都绑定一个全新的 PeerConnection 对象，一个 pc 不会既发 offer 又收 offer；不同的 offer 各自独立成 pc。信令层面也不存在冲突消息类型。【源码确认 + 推断】
- 同一 offer 可能被服务端发给多个 swarm 成员（随机分发），因此 answer 方可能多个、offer 方可能收到多个 answer；answer 按 `offer_id` 匹配 `pendingOffers`，**首个到达的 answer 被接受，其余因 pending 已删除被忽略**（wt-client:439-441 `if (!pending) return`）。未匹配的旧 offer pc 在 50s 超时后被关闭。【源码确认】

### 3.3 ICE candidate 交换：非 trickle

- **非 trickle，无独立 candidate 消息**：`setLocalDescription` 后等待 ICE gathering 完成（`iceGatheringState === "complete"` 或 null candidate 信号，wt-client:475-529），再把含全部候选的完整 SDP（`pc.localDescription`）放进 offer/answer 发送（wt-client:315-317, 395-399）。【源码确认】
- 收集超时保护：`iceGatheringTimeout`（默认 5000ms，core.js:692）到点后**用已收集到的部分候选直接发**（wt-client:521-524 `resolve(); // Use whatever candidates we have gathered so far`）。【源码确认】
- offers 并行生成以摊薄 ICE 收集延迟（wt-client:249-253 `Promise.all(Array.from({length: offersCount}, ...))`），单个 offer 失败静默剔除、不影响整轮 announce。【源码确认】

### 3.4 RTCConfiguration（iceServers）注入点

- 注入链：`EngineConfig.rtcConfig`（types.d.ts:375）→ `P2PLoader` 包装成 `() => rtcConfig`（loader.js:220）→ `WebTorrentManager` → `WebTorrentClient` → `new PeerConnection(rtcConfig())`。**在每次 new RTCPeerConnection 时调用**（offer 方 wt-client:308、answer 方 wt-client:389 两处），函数形式意味着可每连接返回不同配置。【源码确认】
- 默认值（core.js:675-680）：`iceServers: [{urls:"stun:stun.l.google.com:19302"}, {urls:"stun:global.stun.twilio.com:3478"}]`，无 TURN。自建环境内网/跨 NAT 若 STUN 打洞失败需要经 `rtcConfig` 注入 TURN。【源码确认 + 推断】
- DataChannel 初始化参数 `channelConfig`（`RTCDataChannelInit`）同为可注入点（manager index.d.ts:8），但 v4 的 P2PLoader **未传**（loader.js:216-228 无 channelConfig）⇒ `createDataChannel("webtorrent", undefined)`，即浏览器默认（ordered 可靠通道）。【源码确认】

### 3.5 连接建立判定与失败/超时行为

| 环节 | 默认超时 | 行为 |
|---|---|---|
| pending offer 等 answer | `webRtcOfferTimeoutMs=5000`0（core.js:691，wt-client:28） | 到点关 pc、删 pending（wt-client:326-328） |
| ICE 收集 | `webRtcIceGatheringTimeoutMs=5000` | 用部分候选继续（wt-client:521-524） |
| 等 DataChannel open | `webRtcConnectionTimeoutMs=15000`（core.js:693） | reject「Data channel open timeout」 |
| ICE 状态 | — | `failed`/`closed`/**`disconnected`** 均视为终态立即放弃（webtorrent/utils.js:13-19，注释说明 live 场景宁可快速重连不等自愈） |
| offer/answer 流程任一步抛错 | — | 关 pc，广播 `peerConnectFailed`（offer 方 wt-client:425-428；answer 方 wt-client:466-469），manager 把该 peer 移出 `connectingPeers`（manager:87-96） |

- 双方对等：answer 侧同样用 `waitForConnection` 等 channel open 后才报 `peerConnected`（wt-client:412-418）。
- **无针对单条 peer 连接的重试**：连接失败不自动重连该 peer，靠下一轮 announce 生成新 offer 重新随机配对（软上限以下持续出 offer，见 3.1）。peer 的 DataChannel 关闭后 manager 移出 `connectedPeers`，连接数降到软限以下即恢复出 offer——注释称之为避免稳定 swarm 的 hyper-churn（manager:76-81）。【源码确认】
- `destroy()` 时统一 abort：清 pending offers（关 pc）、关在协商的 pc、best-effort 发 `stopped`（wt-client:188-202, 621-630）。【源码确认】

### 3.6 消息与对象对照速查

| 信令物 | 载体字段 | 创建方 | 处理方 |
|---|---|---|---|
| offer SDP | announce 请求 `offers[].offer` → tracker 下行 `offer` | 未达软上限的任意 peer（每轮 announce） | swarm 内被选中的 peer |
| offer_id | `offers[].offer_id` / 下行 `offer_id` / answer 回传 | offer 方随机生成（20 位 `[A-Za-z0-9]`，wt-client:32-40） | 双方+tracker 原样传递 |
| answer SDP | 上行 `answer` + `to_peer_id` → tracker 下行 `answer` + `peer_id` | 收到 offer 的 peer | tracker 转回 offer 方 |
| ICE candidates | 内嵌于 SDP（非 trickle） | 双方 | 双方 |
| DataChannel | label `"webtorrent"`，offer 方创建 | offer 方 | answer 方经 ondatachannel |

---

## 附：结论可信度汇总

- Q2 协议格式、字段、编码、event 语义、interval、重连退避：**全部源码确认**，双侧交叉一致；仅 `numwant` 语义、completed/left、failure reason 三处为「服务端能力 ⊃ 客户端行为」的单向差异，已逐条标注。
- Q3 全部要点（双向 offer、无 glare、非 trickle ICE、注入点、超时与重建）均为源码确认；「自建 tracker 生产行为」中 interval=30、Origin 白名单效果为源码确认+部署配置推断，实际网络行为（STUN 连通性等）未实测，属未确认。
