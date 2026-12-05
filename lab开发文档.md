# 开发实施方案：源站搬家与 Node 原生 WebRTC 做种

> 目标：将现有 P2P 直播系统的媒体源站从云服务器迁移至家庭推流机，并使用 Node.js 原生 WebRTC 实现主动做种，最大限度降低云服务器公网出口带宽消耗。
>
> 开发依据：
> - `技术实现文档.md`：当前线上系统实现基线（As-built）。
> - `P2P实现文档.md`：家宽推流端部署及迁移手册。
> - `开发路线-源站搬家与node原生做种.md`：原始开发路线。
>
> 本文是上述文档的具体实施方案，优先级高于原路线中的粗略任务拆分。涉及线上行为的修改必须遵守实施纪律。

## 用户执行指令修订（2026-12-05，优先级高于本文其余章节）

1. **M1 必须先于 M3 上线**。源站搬家独立可交付：解决 OBS 公网推流问题 + 云端镜像降压；即使 Node Seeder 最终失败，M1 也有独立价值，项目不停滞。
2. **Seeder 不与同步器共享阻塞队列**。两者读同一批 TS 但业务优先级不同：Seeder 实时服务观众，同步器负责补镜像；云端网络不稳定时同步器可以积压任务，**绝不能拖慢 Seeder 供片**。实现时 upload-queue 与 SegmentStore 读取路径必须解耦（§4.4、§6.8 落地时逐条对照）。
3. **M0 协议逆向是最值得投入时间的环节**。已知消息类型 ≠ 掌握完整协议；Tracker offers 中继、DataChannel 二进制分帧、分片重组只要错一个字段，就会出现「Peer 已连接、DataChannel 已建立，但始终完不成 P2P 分片传输」的假连接状态。Q1~Q5 每项都要源码/运行双重证据。
4. **无头浏览器 Seeder 降级预案不再列为正式开发任务**（原路线 M3 降级预案相应降权）。集中资源完成 Node 原生方案；仅当 PoC 证明技术栈存在不可接受障碍时，再启动降级评估。

---

# 一、项目目标与最终架构

## 1.1 项目目标

当前系统的主要问题是云服务器只有 10Mbps 出口带宽，观众人数增加后，HTTP 视频分发会迅速占满出口。

当前已经具备浏览器 P2P 观众互传能力，但存在两个问题：

1. 直播源站仍然运行在云服务器，云服务器需要承担原始视频流接收、FFmpeg 切片及 HTTP 分发。
2. 当前主要依赖公共 WebTorrent Tracker，尚未实现自主的主动做种节点。

本项目需要实现：

- OBS 仅向家庭推流机推送 RTMP。
- 家庭推流机负责收流、FFmpeg 切片、文件管理。
- 家庭推流机将 HLS 分片同步至云服务器。
- 家庭推流机运行 Node.js 原生 WebRTC Seeder，主动向观众提供分片。
- 云服务器只负责信令、HTTP 兜底和老 FLV 页面兼容。
- 观众继续使用现有 hls.js + p2p-media-loader v4，不改变播放器核心架构。

最终实现：

**家宽负责视频源站和 P2P 主分发，云服务器负责信令和 HTTP 兜底。**

## 1.2 最终架构

```text
家庭推流机（新源站）
│
├── OBS
│    └── RTMP → 127.0.0.1:1935
│
└── home-origin（Node.js）
     │
     ├── Node Media Server
     │    └── 接收本地 RTMP
     │
     ├── FFmpeg
     │    └── 唯一 HLS 切片点
     │         ├── 2 秒 TS
     │         ├── epoch 序号
     │         └── 30 片窗口
     │
     ├── SegmentStore
     │    └── 管理本地 HLS 分片
     │
     ├── SyncManager
     │    ├── TS 上传
     │    ├── M3U8 上传
     │    ├── 删除同步
     │    ├── 断线补传
     │    └── 云端清单对账
     │
     ├── RTMP Relay
     │    └── 转推至云服务器，兼容老 FLV 页面
     │
     └── Seeder
          ├── TrackerClient
          ├── PeerPool
          ├── PeerConnection
          ├── DataChannel
          └── SegmentStore 读取分片
                    │
                    ▼
             WebRTC P2P 分发


云服务器（114.132.229.184）
│
├── IIS :80
│    └── 现有观众页面
│         └── p2p/index.html
│
├── Node Media Server :8000
│    ├── HTTP HLS 静态服务
│    └── 老 FLV 页面相关服务
│
├── RTMP :1935
│    └── 接收家庭推流机转推的流
│
├── Koa :3000
│    ├── 原聊天接口（保持不变）
│    ├── POST /sync/upload
│    ├── GET /sync/manifest
│    └── DELETE /sync/...
│
└── wt-tracker :8100
     └── WebRTC 信令与 Peer 发现


观众浏览器
│
├── 通过云端 HTTP 获取 M3U8
│
├── p2p-media-loader v4
│    ├── 发现 Seeder
│    ├── WebRTC 建联
│    ├── P2P 获取 TS
│    └── HTTP 兜底
│
└── 播放器
     └── hls.js
```

## 1.3 架构约束

以下原则属于项目红线：

1. 全系统只能有一个 FFmpeg HLS 切片点，即家庭推流机。
2. 云端禁止重新切片，云端只接收文件镜像。
3. 家宽与云端必须使用相同的 TS 文件名、序号及 M3U8 内容。
4. 全网 swarmId 固定为 `livejs-p2p-v1`。
5. Seeder 的 infoHash、Tracker 消息、DataChannel 协议必须与 p2p-media-loader v4 完全兼容。
6. 观众页面现有随机延迟、P2P 优先、HTTP 兜底和错误自恢复逻辑不得回退。
7. 家宽不要求开放公网入站端口，优先使用 STUN 出站打洞。
8. 不允许因为 Seeder 开发而修改现有观众端 P2P 协议。
9. 云端同步失败不能阻塞本地切片、播放及 Seeder 服务。
10. 任何可能影响正在直播的操作必须在直播空窗期执行。

---

# 二、开发目录与代码组织

所有实验和新代码先放在云服务器工作区的 `lab/`，不得直接覆盖现有生产运行文件。

建议目录：

```text
C:\www\p2p\
│
├── index.html
├── live.hls.js
├── logger.js
├── package.json
├── node_modules\
│
├── patches\
│   └── patch-nms-cors.js
│
├── home-origin\                 # 最终部署包
│   ├── index.js
│   ├── config.json
│   ├── ecosystem.config.js
│   ├── start.bat
│   │
│   ├── core\
│   │   ├── config.js
│   │   ├── logger.js
│   │   ├── lifecycle.js
│   │   └── watchdog.js
│   │
│   ├── ingest\
│   │   ├── rtmp-server.js
│   │   ├── ffmpeg.js
│   │   └── hls-manager.js
│   │
│   ├── storage\
│   │   ├── segment-store.js
│   │   └── segment-index.js
│   │
│   ├── sync\
│   │   ├── sync-manager.js
│   │   ├── upload-queue.js
│   │   ├── manifest-client.js
│   │   └── cleanup.js
│   │
│   ├── relay\
│   │   └── rtmp-relay.js
│   │
│   └── seeder\
│       ├── index.js
│       ├── tracker-client.js
│       ├── peer-pool.js
│       ├── peer-connection.js
│       ├── data-channel.js
│       ├── protocol.js
│       ├── segment-provider.js
│       ├── transfer-manager.js
│       └── backpressure.js
│
└── lab\
    ├── protocol-research\
    ├── webrtc-poc\
    ├── sync-poc\
    └── development-notes\
```

说明：

- 以上是建议的最终模块划分，不要求一次性创建所有文件。
- 先完成协议勘测，再决定 Seeder 的内部抽象。
- 不要为了目录整齐而过早增加复杂的框架或依赖。
- Node.js 版本以家宽实际环境为准，目标 Node 22 LTS。
- 所有路径必须通过配置管理，不允许在代码中散落硬编码绝对路径。
- PHP、IIS、现有聊天接口等无关模块不纳入本次改造。

---

# 三、M0：现状勘测与协议逆向

优先级：最高。

预计：0.5～1 天。

目标：在开始 Seeder 开发之前，得到一份能够直接用于实现的 p2p-media-loader v4 Wire Protocol 规格。

## 3.1 环境勘测

检查家庭推流机：

- Windows 版本及系统架构。
- Node.js 版本及 ABI。
- CPU、内存。
- FFmpeg 版本。
- 家宽上行实际带宽。
- 网络运营商及 NAT 类型。
- 是否存在 CGNAT。
- 是否能够正常访问 STUN。
- 是否能够建立 WebSocket 长连接。

带宽测试必须使用实际可持续上行速率，而不是运营商标称值。

建议最低要求：

- 20Mbps：基本开发及小规模测试。
- 25Mbps 以上：更适合 8 人左右的 1080p 轻量直播测试。

注意：这里的带宽是整个系统共享的上行预算，不能全部分配给 Seeder。

## 3.2 协议逆向

唯一可信来源是当前使用的 p2p-media-loader v4 bundle：

```text
https://cdn.jsdelivr.net/npm/p2p-media-loader-core@4/dist/p2p-media-loader-core.es.min.js
```

先保存到：

```text
lab/protocol-research/p2pml-core.js
```

需要完成以下调查。

### Q1：infoHash 派生算法

已知：

```text
swarmId = livejs-p2p-v1
infoHash = 6GSYnb9zXsDhRZuI1qUD
```

infoHash 不随 HLS 序号变化。

需要找到：

- createInfoHash 的实现。
- SHA1 或其他摘要算法的输入。
- 是否存在字符串编码、拼接、Base32/Base64 等处理。
- 输入是否包含 streamName、swarmId 或其他标识。

最终交付：

```text
protocol.js
```

提供可复用的 Node.js infoHash 生成函数，并通过实际 bundle 的输出进行验证。

禁止直接把已知 infoHash 写死作为最终实现。

### Q2：Tracker 协议

现有信令：

```text
ws://114.132.229.184:8100
```

服务器使用已经编译好的 wt-tracker。

需要分析：

- WebSocket 建立后的首个消息。
- announce 消息完整字段。
- info_hash 的编码格式。
- peer_id 的编码格式。
- event：started、update、stopped。
- numwant 的含义。
- offers 的数量及生成方式。
- answer 和 offer 的中继结构。
- announce interval 的处理。
- 连接断开后的重连机制。

重点参考：

```text
node_modules/wt-tracker/lib/fast-tracker.ts
```

必须从客户端和服务端两个方向交叉验证。

不能只看服务端接受什么字段，就推断客户端一定如何发送。

### Q3：WebRTC Offer/Answer

分析浏览器 p2pml 的连接建立机制：

- 哪一方创建 Offer。
- 哪一方创建 Answer。
- 是否采用单向 Offer 机制。
- 是否存在双方同时创建 Offer 的情况。
- 是否需要 glare 处理。
- ICE Candidate 如何传递。
- RTCConfiguration 如何注入。
- 连接失败后是否重新创建 PeerConnection。

Seeder 必须遵循 p2pml 实际使用的建联方式。

### Q4：DataChannel 协议

已知命令：

| kind | 名称 |
|---|---|
| 0 | SegmentsAnnouncement |
| 1 | SegmentRequest |
| 2 | SegmentData |
| 3 | SegmentDataSendingCompleted |
| 4 | SegmentAbsent |
| 5 | CancelSegmentRequest |

需要逐项提取：

- JSON 消息结构。
- 字段名称及类型。
- externalId 的具体格式。
- 分片编号如何映射。
- 二进制帧格式。
- 16KB 分块规则。
- 分片重组方式。
- 传输结束条件。
- 请求超时。
- 请求取消。
- 缺片处理。

特别注意：不能把普通 JSON 消息与二进制 SegmentData 混为一谈。

需要确认二进制帧是否带有额外头部、分片标识、偏移量或长度字段。

### Q5：分片公告机制

分析 SegmentsAnnouncement：

- 新 Peer 建立连接后是否立即发送。
- 是否周期性更新。
- 公告的是当前全部可用分片，还是某个窗口。
- 分片过期后如何通知。
- 新分片生成后如何通知。
- 观众如何判断 Seeder 是否拥有所需分片。

必须保证 Seeder 能够向观众正确公告本地可提供的分片。

### Q6：协议规格交付

最终生成：

```text
lab/protocol-research/WIRE-PROTOCOL.md
```

至少包含：

1. infoHash 算法。
2. peerId 生成规则。
3. Tracker 消息结构。
4. Tracker 状态机。
5. Offer/Answer 流程。
6. ICE Candidate 交换。
7. DataChannel 创建参数。
8. kinds 0～5 消息格式。
9. 二进制帧结构。
10. 分片分块与重组算法。
11. 请求超时与重试。
12. 与 p2pml v4 的兼容性验证方法。

所有尚未确认的内容必须标记为 TODO，不得伪装成已验证事实。

**M0 验收条件：** 能够根据规格文档独立实现一个最小 Seeder，并且所有关键协议字段都有源码或运行证据。

---

# 四、M1：源站搬家

预计：1～2 天。

目标：先不开发 Seeder，单独完成家宽源站迁移，让云端成为可靠的 HLS 镜像。

## 4.1 家宽 home-origin

实现：

```text
OBS → 本地 NMS → FFmpeg → 本地 HLS
```

OBS 地址：

```text
rtmp://127.0.0.1:1935/live
```

流密钥：

```text
jakEa6sUOi
```

FFmpeg 参数必须继承当前生产配置：

```text
hls_time = 2
hls_start_number_source = epoch
hls_list_size = 30
hls_flags = delete_segments+independent_segments+program_date_time
-c copy
```

要求：

- OBS 断流后自动停止当前 FFmpeg。
- OBS 恢复推流后自动重新启动 FFmpeg。
- 重新启动后 epoch 序号不能归零。
- HLS 窗口始终维持 30 片。
- 本地 TS 与 M3U8 正常更新。
- 不转码。

切片路径：

```text
home-origin/html/hls/jakEa6sUOi/
```

## 4.2 SegmentStore

建立统一的分片存储管理模块。

职责：

- 获取本地可用分片。
- 记录分片文件名、大小、时间和状态。
- 检查文件是否已经写入完成。
- 向同步器提供待上传文件。
- 向 Seeder 提供可读取文件。
- 处理分片删除。
- 保留必要的历史分片。

建议分片状态：

```text
DISCOVERED
    ↓
WRITING
    ↓
READY
    ├── SYNC_PENDING
    ├── SYNCED
    └── EXPIRED
```

这里的状态可以由不同模块维护，不要求所有状态都写入同一个数据库。

核心要求是：Seeder 和同步器只能读取已经确认完成的 TS。

不要在 FFmpeg 仍然写入文件时向 Peer 发送半成品。

推荐使用临时文件或文件稳定性检测：

1. 检测到新 TS。
2. 确认文件已经存在。
3. 检查文件大小和修改时间。
4. 连续两次检查无变化。
5. 标记 READY。
6. 允许同步器和 Seeder 使用。

如果能够从 FFmpeg 输出流程获得明确的文件完成信号，应优先使用明确的完成信号。

## 4.3 云端同步接收接口

云端 Koa 新增：

```text
POST /sync/upload
GET  /sync/manifest
POST /sync/delete
```

接口职责：

| 接口 | 职责 |
|---|---|
| POST /sync/upload | 上传 TS/M3U8 |
| GET /sync/manifest | 获取云端已有文件清单 |
| POST /sync/delete | 通知云端删除过期文件 |

所有接口都必须：

- Token 鉴权。
- 限制允许的文件后缀。
- 限制单文件大小。
- 限制文件名及目录。
- 拒绝路径穿越。
- 校验上传内容。
- 设置 CORS。
- 输出明确的错误日志。

文件只能写入：

```text
C:\www\html\hls\jakEa6sUOi\
```

不能允许客户端自行指定任意文件路径。

Token 放在配置文件中，不写入代码和日志。

## 4.4 同步器实现

这是 M1 最重要的部分。

同步器必须保证：

**TS 上传成功之后，才能上传引用该 TS 的 M3U8。**

推荐实现独立的上传队列。

工作流程：

```text
FFmpeg 产生 TS
     ↓
SegmentStore 确认 READY
     ↓
加入 TS 上传队列
     ↓
上传云端
     ↓
云端返回成功
     ↓
TS 标记 SYNCED
     ↓
检查对应 M3U8
     ↓
上传 M3U8
     ↓
云端镜像更新完成
```

不要使用多个完全独立的并发队列上传 TS 和 M3U8。

必须通过依赖关系保证先后顺序。

### 上传重试

网络错误时：

- 不删除本地文件。
- 不阻塞后续切片。
- 保留失败任务。
- 指数退避重试。
- 设置最大退避间隔。
- 网络恢复后自动继续。

建议初始退避：

```text
1s → 2s → 4s → 8s → 16s → 30s
```

### 幂等性

同一文件重复上传不能造成错误。

云端按文件名覆盖写入，但必须避免直接覆盖正在被 HTTP 读取的文件。

建议流程：

1. 写入临时文件。
2. 检查 Content-Length。
3. 可选进行 SHA-256 校验。
4. 原子替换正式文件。
5. 返回成功。

M3U8 同样采用临时文件加原子替换。

### 断线补传

仅使用 fs.watch 不够可靠。

必须增加云端清单对账。

建议：

```text
家庭推流机
    │
    ├── 本地分片清单
    │
    └── GET /sync/manifest
              │
              ▼
          云端文件清单
              │
              ▼
          差异比对
              │
              ▼
          补传缺失文件
```

清单至少包含：

```json
{
  "stream": "jakEa6sUOi",
  "segments": [
    {
      "name": "segment_xxx.ts",
      "size": 600000
    }
  ],
  "playlist": {
    "name": "index.m3u8"
  }
}
```

以上为接口设计示意，实际文件名必须使用 FFmpeg 当前生成的真实文件名。

不能通过猜测序号构造文件名。

### 删除同步

本地 FFmpeg 删除旧 TS 时：

1. 检查该文件是否仍在上传队列中。
2. 检查是否有 Seeder 正在读取。
3. 通知云端删除。
4. 云端确认后清理本地相关状态。

注意：本地 FFmpeg 的 delete_segments 行为不应直接导致正在进行的 WebRTC 传输失败。

需要对正在读取的文件进行生命周期保护。

## 4.5 RTMP 转推

家庭推流机需要额外向云端转推：

```text
rtmp://114.132.229.184:1935/live
```

目的：继续维持老 FLV 页面。

要求：

- 独立于 HLS 同步器。
- 转推断开时自动重连。
- 不影响本地切片。
- 不影响 Seeder。
- 记录转推状态。
- 转推失败不得导致整个 home-origin 进程退出。

## 4.6 云端镜像模式

新增：

```text
mirror.js
```

职责：

- 保留 NMS。
- 保留 HTTP 静态服务。
- 保留 RTMP 接收服务。
- 保留 Koa。
- 保留聊天接口。
- 禁止启动 FFmpeg HLS 切片。

迁移时必须保证原 `live.hls.js` 不再启动第二套 FFmpeg。

**不能同时让云端和家宽切同一个直播流。**

## 4.7 M1 验收

逐项检查：

- [ ] 家宽 OBS 能正常推送到本地 RTMP。
- [ ] 家宽 FFmpeg 正常生成 TS。
- [ ] epoch 序号正确。
- [ ] 云端 m3u8 持续更新。
- [ ] 云端 TS 与家宽 TS 文件名一致。
- [ ] 云端 m3u8 引用的 TS 均已存在。
- [ ] 云端不会自行切片。
- [ ] 观众页面正常播放。
- [ ] 观众延迟仍然保持约 20～35 秒。
- [ ] 老 FLV 页面正常。
- [ ] OBS 断流后恢复，系统自动恢复。
- [ ] 家宽断网 30 秒后恢复，自动补传。
- [ ] 同步器失败不会阻塞本地直播。
- [ ] 云端 HTTP 兜底正常。
- [ ] 云服务器出口带宽明显下降。

M1 完成后，先实际运行一段时间，不要立即进入 M3。

---

# 五、M2：自建 Tracker 信令

预计：0.5～1 天。

目标：将公共 Tracker 替换为自己的云端 Tracker。

## 5.1 服务部署

复用：

```text
node_modules/wt-tracker
```

现有配置：

```text
p2p/wt-tracker.config.json
```

监听端口：

```text
8100
```

通过 PM2 托管。

云端必须同时放行：

- 云安全组 TCP 8100。
- Windows 系统防火墙 TCP 8100。

优先采用 WSS。

如果当前 wt-tracker 尚未配置 TLS，可以先在受控环境完成 WS 联调，再决定 TLS 终止方式。

## 5.2 观众页修改

修改：

```text
p2p/index.html
```

将：

```js
announceTrackers
```

切换为自建 Tracker。

过渡期间保留公共 Tracker 双写。

推荐：

```text
自建 Tracker + 公共 Tracker
```

运行一周。

观察：

- Peer 发现数量。
- Peer 建联成功率。
- Tracker 断线次数。
- announce 状态。
- trackerUrl。
- 观众 P2P 命中率。

验证自建 Tracker 稳定后，再移除公共 Tracker。

## 5.3 M2 验收

- [ ] Tracker 能稳定运行。
- [ ] 观众能正常连接。
- [ ] Peer 能互相发现。
- [ ] 原有浏览器 Peer 之间仍然能够互传。
- [ ] 观众页显示自建 Tracker。
- [ ] 公共 Tracker 暂时保留兜底。
- [ ] 服务异常重启后能够自动恢复。

注意：M2 只改变信令来源，不应改变现有浏览器 Peer 的 DataChannel 协议。

---

# 六、M3：Node 原生 WebRTC Seeder

预计：3～7 天，整个项目最大的技术风险。

目标：让家庭推流机成为主动做种节点。

Seeder 不需要播放视频，也不需要运行浏览器。

只需要：

1. 连接 Tracker。
2. 接收观众 Peer 的连接请求。
3. 建立 WebRTC PeerConnection。
4. 创建 DataChannel。
5. 接收分片请求。
6. 从本地 SegmentStore 读取 TS。
7. 按 p2pml v4 协议返回数据。

## 6.1 WebRTC 技术选型

先做 PoC，不要直接开发完整 Seeder。

候选：

### 方案 A：node-datachannel

基于 libdatachannel 的 Node.js 原生绑定。

优点：

- 原生 WebRTC 实现。
- 性能较好。
- DataChannel 支持。
- 适合大量二进制数据传输。

风险：

- Windows 预编译 ABI 兼容性。
- Node 22 环境安装情况。
- 原生模块部署复杂度。

### 方案 B：werift

纯 TypeScript WebRTC 实现。

优点：

- 不需要原生模块。
- Windows 部署方便。
- 代码可读性较好。
- 方便调试协议。

风险：

- 性能可能不如原生实现。
- 需要确认完整 DataChannel 能力。
- 大量 Peer 并发时需要实际压测。

### 选型原则

分别建立两个最小 PoC。

测试流程：

```text
Node Seeder
    ↓
连接云端 Tracker
    ↓
浏览器 p2pml
    ↓
WebRTC 建联
    ↓
DataChannel 建立
    ↓
双向发送数据
    ↓
验证数据完整性
```

只要其中一个方案能够稳定与真实 p2pml v4 建联并完成双向数据交换，就可以进入后续开发。

不要只通过 Node 与 Node 互通来判断兼容性。

真正的验收对象是现有观众浏览器。

## 6.2 Seeder 总体模块

```text
Seeder
│
├── TrackerClient
│    ├── WebSocket 连接
│    ├── announce
│    ├── offer 生成
│    ├── answer 接收
│    ├── ICE Candidate 交换
│    └── 自动重连
│
├── PeerPool
│    ├── Peer 注册
│    ├── Peer 状态
│    ├── Peer 数量限制
│    ├── Peer 超时清理
│    └── Peer 生命周期
│
├── PeerConnection
│    ├── RTC 配置
│    ├── ICE
│    ├── SDP
│    └── 连接状态
│
├── DataChannel
│    ├── 消息解析
│    ├── 控制消息
│    ├── 二进制消息
│    └── 消息发送
│
├── SegmentProvider
│    ├── 分片查询
│    ├── 文件读取
│    ├── 分片公告
│    └── 缺片处理
│
└── TransferManager
     ├── 请求队列
     ├── 分块传输
     ├── 背压控制
     ├── 并发控制
     └── 传输统计
```

## 6.3 TrackerClient

职责：

- 连接 `ws://114.132.229.184:8100`。
- 使用正确的 infoHash。
- 生成符合 p2pml 格式的 peerId。
- 执行 started announce。
- 定时 update announce。
- 正确处理 offer/answer。
- 交换 ICE Candidate。
- 连接断开后重新连接。
- 退出时发送 stopped。

peerId 格式：

```text
-PM0400-xxxxxxxxxxxx
```

其中 12 位随机部分必须符合实际协议要求。

不能简单认为只要字符串格式相同就能正常工作。

TrackerClient 必须遵循 M0 产出的协议规格。

## 6.4 PeerPool

每一个观众对应独立 PeerConnection。

建议初始配置：

```text
maxPeers = 10
```

此值为开发测试上限，不代表最终承载能力。

需要维护：

```text
connecting
connected
disconnected
failed
closed
```

基本规则：

- 连接成功后注册 Peer。
- 连接失败后清理资源。
- 断开后清除请求状态。
- 定期检查 Peer 健康状态。
- 不允许无限增加 PeerConnection。
- 不允许同一个 Peer 重复注册。

初期不实现复杂的 Peer 评分算法。

先保证连接稳定、资源可控。

## 6.5 DataChannel

必须严格实现 p2pml v4 协议。

不能自行设计另一套 JSON 消息格式。

根据 M0 确认的消息规格实现：

```text
0 SegmentsAnnouncement
1 SegmentRequest
2 SegmentData
3 SegmentDataSendingCompleted
4 SegmentAbsent
5 CancelSegmentRequest
```

处理流程：

```text
观众发送 SegmentRequest
          ↓
Seeder 解析请求
          ↓
检查本地分片
          │
          ├── 不存在
          │      └── SegmentAbsent
          │
          └── 存在
                 ↓
             读取 TS
                 ↓
             分块
                 ↓
             SegmentData
                 ↓
             发送全部数据
                 ↓
             SegmentDataSendingCompleted
```

特别注意：

- 二进制帧格式必须与 bundle 一致。
- 分块顺序必须正确。
- 不能随意修改 16KB 分块规则。
- 必须正确处理消息边界。
- 不能将一个完整 TS 无限制地放入内存。
- 不能忽略 CancelSegmentRequest。
- 不能重复发送已经取消的请求。
- 必须保证接收端能够正确重组文件。

如果 DataChannel 采用二进制 ArrayBuffer，必须注意 Node.js Buffer 与 ArrayBuffer 的偏移量及长度问题，避免发送多余的底层缓冲区数据。

## 6.6 SegmentProvider

Seeder 通过 SegmentStore 获取 TS。

请求逻辑：

```text
SegmentRequest
      ↓
解析 externalId
      ↓
查询 SegmentStore
      ↓
检查文件是否 READY
      ↓
读取文件
      ↓
交给 TransferManager
```

要求：

- 只能提供完整分片。
- 不允许提供正在写入的 TS。
- 不允许提供已经删除的 TS。
- 文件不存在时发送 SegmentAbsent。
- 读取异常时正确结束请求。
- 支持多个 Peer 同时请求同一个 TS。

不需要把所有 TS 长期加载进内存。

建议使用文件流或分段读取。

由于当前 TS 文件通常较小，也可以在确认 READY 后按需读取，但必须设置总内存上限。

## 6.7 SegmentsAnnouncement

Seeder 必须主动向观众公告可提供的分片。

建议：

- Peer 连接成功后发送一次完整可用窗口。
- 新 TS READY 后更新公告。
- 旧 TS 删除后更新公告。
- 按协议要求处理必要的周期性公告。

可用窗口至少覆盖 60 秒，对齐当前 HLS 的：

```text
hls_list_size = 30
hls_time = 2
```

注意：Seeder 的存储窗口与 FFmpeg 删除窗口不能简单视为同一个生命周期。

建议 SegmentStore 保留额外的短暂保护期，防止正在请求的分片被删除。

## 6.8 TransferManager 与背压

这是性能稳定性的关键。

不能在 Peer 连接后无节制地向 DataChannel 发送数据。

需要实现：

- 每个 Peer 的传输队列。
- 每个 Peer 的最大并发请求。
- 每个 Peer 的发送缓冲区上限。
- 全局并发传输上限。
- DataChannel bufferedAmount 监控。
- 发送速率控制。
- 请求超时。
- 取消请求处理。

发送时根据：

```text
RTCDataChannel.bufferedAmount
```

判断是否继续发送。

超过阈值时暂停读取或暂停发送，等待缓冲下降后恢复。

初期建议使用保守的并发配置，实际数值由压测确定。

不要为了追求吞吐量而无限提高并发。

## 6.9 ICE 与 NAT 穿透

现有观众配置：

```text
stun:stun.l.google.com:19302
```

Seeder 必须使用兼容的 ICE 配置。

优先实现：

```text
STUN → srflx → P2P 直连
```

不要求家庭推流机开放公网入站端口。

必须测试：

- 同网环境。
- 不同家庭宽带。
- 不同运营商。
- srflx 对 srflx。
- 打洞失败。
- CGNAT 环境。

TURN 中继不作为本阶段必需条件。

如果打洞失败，观众继续通过云端 HTTP 兜底获取分片。

不能因为 ICE 失败影响直播播放。

---

# 七、M3 集成测试

先不要直接接入正式直播。

建立独立测试流和测试 swarm。

例如：

```text
swarm = livejs-p2p-test-v1
```

测试环境必须与生产流隔离。

原因：当前系统的分片身份与 swarmId、M3U8 序号相关，测试环境不得与生产流共用身份，防止串包。

## 7.1 第一阶段：单观众

```text
Node Seeder
    ↕ WebRTC
浏览器 A
```

验收：

- [ ] Peer 能被发现。
- [ ] Tracker 建联成功。
- [ ] WebRTC 建联成功。
- [ ] DataChannel 建立。
- [ ] 收到 SegmentsAnnouncement。
- [ ] 能发送 SegmentRequest。
- [ ] Seeder 返回正确 TS。
- [ ] 浏览器能够正确重组数据。
- [ ] 播放器显示 P2P 命中。

必须对比：

```text
Seeder 原始 TS
浏览器接收 TS
```

确保字节完全一致。

## 7.2 第二阶段：多观众

```text
           Seeder
          /  |  \
         /   |   \
        A    B    C
```

同时连接 2～3 个真实浏览器。

观察：

- Peer 数量。
- DataChannel 状态。
- 分片传输速度。
- 单个 Peer 的上传带宽。
- 总上传带宽。
- 内存。
- CPU。
- 断线恢复。

## 7.3 第三阶段：HTTP 兜底

主动模拟：

- Seeder 断开。
- Tracker 断开。
- WebRTC 建联失败。
- DataChannel 中断。
- 请求分片不存在。
- 家宽网络抖动。

预期：

观众自动回退云端 HTTP，播放不中断。

Seeder 恢复后，新请求重新具备 P2P 能力。

---

# 八、M4：性能优化与容量验证

预计：0.5～1 天，实际可能需要持续观察。

## 8.1 带宽预算

家宽上行必须同时考虑：

```text
总上行 =
P2P 分发
+ HLS 分片同步
+ RTMP 转推
+ 其他网络开销
```

已有容量模型：

```text
云服务器出口 ≈ 码率 × (1 + N × (1 - p))
```

其中：

- N：观众人数。
- p：P2P 命中率。
- 码率：视频和音频总码率。

注意：该公式用于云端出口估算，不是家庭推流机完整带宽模型。

家庭推流机的 P2P 分发流量还需要考虑每个 Peer 实际收到的分片请求、重复下载和传输开销。

不能直接将所有观众的完整播放码率相加作为实际值，也不能将命中率直接等同于家宽上传比例。

## 8.2 观测指标

Seeder 必须记录：

```text
Peer 总数
Peer 连接数
Peer 失败数
DataChannel 数量
累计上传 MB
当前上传 Mbps
累计请求数
成功请求数
缺片数
取消请求数
传输超时数
平均传输速度
```

同步器记录：

```text
待上传文件数
上传成功数
上传失败数
补传文件数
同步延迟
最后成功同步时间
云端清单差异
```

现有日志体系保持一致：

```text
logs/live-YYYYMMDD.log
```

复用 console 镜像落盘模式。

不要逐个 DataChannel 分块打印日志。

使用定时聚合方式，每 10 秒输出一次统计。

## 8.3 观众命中率

继续沿用观众页已有的：

```text
分片完成：P2P
分片完成：HTTP
```

以 `downloadSource` 为命中率统计依据。

建议统计：

```text
P2P 命中率 =
P2P 完成分片数 / 全部分片完成数
```

同时统计字节命中率：

```text
P2P 字节命中率 =
P2P 下载字节数 / 全部下载字节数
```

两者不能混用。

因为不同 TS 的大小可能不同。

## 8.4 容量测试

建议测试：

| 观众人数 | 目的 |
|---|---|
| 1 | 验证基础做种 |
| 2～3 | 验证多 Peer |
| 5 | 验证初步并发 |
| 8 | 目标容量 |
| 10 | 压力测试 |

每个档位至少观察：

- 连续播放情况。
- P2P 命中率。
- 家宽上行。
- 云端出口。
- CPU 和内存。
- DataChannel 缓冲。
- 播放卡顿。

如果 8 人测试时 Seeder 已经达到上传上限，应优先调整码率、并发和同步策略，而不是继续增加 Peer 数量。

---

# 九、进程管理与故障恢复

home-origin 最终由 PM2 托管。

建议主进程：

```text
home-origin
```

内部模块按职责启动：

```text
RTMP Server
FFmpeg Manager
SegmentStore
SyncManager
RTMP Relay
Seeder
Watchdog
```

需要注意：

不要让某一个子模块异常导致整个主进程退出。

例如：

- 云端同步失败，不影响本地切片。
- RTMP 转推失败，不影响 HLS。
- Seeder 连接 Tracker 失败，不影响直播。
- Seeder 单个 Peer 失败，不影响其他 Peer。
- Tracker 恢复后自动重新注册。
- OBS 断流后 FFmpeg 自动恢复。

Watchdog 至少监测：

1. NMS 是否正常。
2. FFmpeg 是否正常。
3. M3U8 是否持续更新。
4. 同步器是否停滞。
5. Seeder 是否仍然运行。
6. Tracker 是否可连接。

只有确认进程失效或业务状态长期异常时才执行重启。

不能通过简单的固定时间重启来代替健康检测。

---

# 十、部署与切换流程

## 10.1 部署前准备

云端：

- [ ] Koa 同步接口就绪。
- [ ] Token 已生成。
- [ ] 镜像目录权限正常。
- [ ] Tracker 正常运行。
- [ ] 8100 端口已放行。
- [ ] 镜像模式已经准备好。
- [ ] 回滚命令已验证。

家宽：

- [ ] Node 22。
- [ ] FFmpeg。
- [ ] home-origin 部署包。
- [ ] 配置文件。
- [ ] 同步 Token。
- [ ] 家宽上行实测。
- [ ] PM2。

## 10.2 正式切换

必须遵循：

```text
第一步：云端同步接口就绪
        ↓
第二步：云端镜像模式准备就绪
        ↓
第三步：家庭推流机启动 home-origin
        ↓
第四步：本地确认 RTMP 收流正常
        ↓
第五步：本地确认 HLS 切片正常
        ↓
第六步：确认云端收到分片
        ↓
第七步：确认云端 M3U8 与本地一致
        ↓
第八步：OBS 改推本地 RTMP
        ↓
第九步：云端旧 FFmpeg 退出
        ↓
第十步：观众页面验证
        ↓
第十一步：老 FLV 页面验证
        ↓
第十二步：观察运行状态
```

切换时必须避免两套 FFmpeg 同时生成生产流。

## 10.3 Seeder 上线

M3 完成后：

1. 先在测试 swarm 验收。
2. 再使用正式 swarm 连接。
3. 确认 infoHash 正确。
4. 确认观众能发现 Seeder。
5. 确认 P2P 分片传输成功。
6. 确认 HTTP 兜底仍正常。
7. 逐步增加观众数量。

不要在协议未验证时直接将生产 Seeder 加入正式 swarm。

---

# 十一、回滚方案

必须保留现有云端源站代码和配置。

如果 M1 出现问题：

家宽：

```text
OBS → rtmp://114.132.229.184:1935/live
```

停止 home-origin。

云端：

```text
恢复 live.hls.js
恢复云端 FFmpeg 切片
```

如果 M3 出现问题：

- 停止 Seeder。
- 保留家宽源站。
- 保留分片同步。
- 观众继续通过 HTTP 获取视频。
- 不需要回滚 M1。

如果 M2 出现问题：

- 观众页恢复公共 Tracker。
- 自建 Tracker 可以独立排障。
- 不影响 HTTP 播放。

核心原则：

**Seeder 是增强模块，不应该成为播放系统的单点依赖。**

---

# 十二、Agent 执行纪律

以下要求必须遵守。

## 12.1 先勘测，后开发

不能在没有完成 M0 协议逆向的情况下直接写 Seeder。

不能凭 WebRTC 通用知识猜测 p2pml 的私有消息格式。

不能把其他 WebTorrent 客户端的协议直接套用到 p2p-media-loader。

## 12.2 不破坏现有生产系统

现有文件：

```text
p2p/index.html
p2p/live.hls.js
p2p/logger.js
```

除非对应里程碑明确要求，否则不允许修改。

所有新代码先在：

```text
lab/
```

开发和测试。

生产切换必须经过用户确认。

## 12.3 不要过早抽象

优先完成可工作的最小实现。

例如：

- 不需要一开始就开发复杂的 Peer 评分算法。
- 不需要一开始就做分布式数据库。
- 不需要一开始就做多源站调度。
- 不需要一开始就实现 TURN 中继。
- 不需要引入复杂的消息队列框架。

Node.js 原生模块、文件系统、WebSocket 和 WebRTC 已经足以完成本项目的核心功能。

## 12.4 每个阶段必须有交付物

| 阶段 | 必须交付 |
|---|---|
| M0 | WIRE-PROTOCOL.md、协议验证代码 |
| M1 | home-origin、云端同步接口、mirror.js |
| M2 | 自建 Tracker 稳定运行、观众页切换 |
| M3 | Node Seeder、真实浏览器 PoC、多 Peer 测试 |
| M4 | 性能报告、容量数据、部署文档 |

每个阶段完成后：

1. 更新开发路线。
2. 更新 README。
3. 更新部署手册。
4. 记录实际测试结果。
5. 标记未解决问题。
6. 等待下一阶段执行。

## 12.5 禁止事项

- 禁止云端二次切片。
- 禁止改变现有 swarmId。
- 禁止未经验证修改分片命名规则。
- 禁止随意修改 FFmpeg epoch 参数。
- 禁止绕过 TS 先于 M3U8 的同步顺序。
- 禁止在生产 swarm 中进行协议实验。
- 禁止无上限 Peer 并发。
- 禁止无上限 DataChannel 缓冲。
- 禁止同步器异常影响本地直播。
- 禁止删除旧架构的回滚能力。

---

# 十三、建议的实际执行顺序

不要让 Agent 一次性生成全部代码。

建议按以下顺序逐步推进：

| 顺序 | 任务 | 优先级 |
|---|---|---|
| 1 | 阅读三个参考文档，检查实际项目文件 | P0 |
| 2 | 完成 M0 协议逆向 | P0 |
| 3 | 完成 WebRTC 双方案 PoC | P0 |
| 4 | 完成 M1 home-origin | P0 |
| 5 | 完成云端同步和断线补传 | P0 |
| 6 | 完成镜像模式与源站迁移 | P0 |
| 7 | 完成 M2 自建 Tracker | P1 |
| 8 | 完成 Seeder TrackerClient | P1 |
| 9 | 完成 PeerPool 与 WebRTC | P1 |
| 10 | 完成 DataChannel 协议 | P1 |
| 11 | 完成 SegmentProvider | P1 |
| 12 | 完成多 Peer 测试 | P1 |
| 13 | 完成背压与并发控制 | P1 |
| 14 | 完成 M4 性能测试 | P2 |

其中 M1 和 M3 可以并行开发一部分，但正式上线必须先完成 M1。

---

# 十四、给 Agent 的首次执行指令

现在开始执行本项目。

**本轮只执行 M0，不要直接开发完整 home-origin 或 Seeder。**

具体要求：

1. 阅读项目现有三个参考文档。
2. 检查当前工作区实际目录和代码，不要假设文档中的文件一定存在。
3. 检查当前 p2p-media-loader v4 bundle。
4. 从 bundle 提取 infoHash 派生算法。
5. 分析 Tracker announce、Offer/Answer 和 ICE 信令。
6. 提取 DataChannel kinds 0～5 的完整消息格式。
7. 还原 SegmentData 二进制分块及重组规则。
8. 检查 wt-tracker 服务端源码，交叉验证协议。
9. 对 node-datachannel 和 werift 做 Windows + Node 22 兼容性评估。
10. 如果可以，分别编写最小 PoC，验证与真实浏览器 p2pml v4 的双向 DataChannel 通信。

最终输出：

```text
lab/protocol-research/WIRE-PROTOCOL.md
lab/protocol-research/PROTOCOL-TEST-RESULTS.md
lab/webrtc-poc/
```

报告必须区分：

- 已从源码确认。
- 已通过实际运行验证。
- 根据现有证据推断。
- 尚未确认。

不要在协议不完整时进入 Seeder 正式开发。

M0 完成后，提交技术评估、协议规格、PoC 测试结果及下一阶段实施计划，等待确认后进入 M1。

**项目最终目标不是做出一个能连接 WebRTC 的 Node 服务，而是做出一个能够被现有 p2p-media-loader v4 当作正常 Peer 使用、可以持续稳定供片的原生 Seeder。**