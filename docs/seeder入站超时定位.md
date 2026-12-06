# seeder 入站全灭 + 连上却 0 字节：定位与修复（2026-12-05）

## 结论一：0 字节已定位并修复（实测生效）

**根因**：入站会话是 `answerPeer` 在 `ondatachannel` 回调里 `setTimeout` 之后才 `new PeerSession(...)` 的，
那时 DataChannel 的 `open` 事件**已经过去**，`PeerSession` 里挂在 `dc` 上的 `open` 监听永远不触发 ⇒
`announceLoaded()`（kind 0「我有哪些片」）**一次都没发出去**。
观众侧拿不到这台 peer 的片段清单，就一个 `kind 1` 都不发 —— 表现正是「通道开着、上传恒 0.0MB、9~13s 后被对端关掉」。
（`waitOpen()` 这个现成的等待函数写好了却没人调用，坑就埋在这里。）

**第二处**：供片走的是直发分块（不经官方 `onChunkUploaded` 回调），所以即使真的在发片，`累计上传` 也永远显示 0.0MB。

**修复**（`lib/peer-session.js`）：

- 构造 `PeerSession` 时若 `dc.readyState === 'open'`，立即补发一次 kind 0，1.5s 后再补一次（覆盖对端 Peer 未挂好协议的窗口）；
  日志会打 `DataChannel 已打开（构造时已是 open，补发公告）`。
- 直发分块后自己累加 `onUploadedBytes`，并对每条会话前 3 次供片打 `供片 seg_X NNNB 已发`。

**实测**（本机 node v24.12.0，`node index.js` 跑 75s，观众页在场）：

```
[in-Dwz6] 收到命令 c=1 i=1796483146
[in-Dwz6] 供片 seg_1796483146 865364B 已发
[in-Dwz6] 收到命令 c=1 i=1796483147
[in-Dwz6] 供片 seg_1796483147 1042648B 已发
[seeder] 心跳 在线:1 会话:1 在途offer:0 入站中:1 累计上传:5.6MB
```

修复前同环境：`收到命令` 只有 `c=0`，心跳恒 `0.0MB`，会话 9~13s 关闭。

## 结论二：跨网入站仍然打不通 —— 家宽 NAT，与代码无关

同一轮运行里两类入站 offer 并存，结果截然不同：

| 对方候选 | 结果 |
|---|---|
| `...local:59064`（mDNS）+ `113.201.182.212:3113` srflx + IPv6 srflx —— 真远程观众 | 停在 `checking`，20s 超时 |
| `...local:52146`（mDNS）+ `14.219.6.195:20144` srflx —— 与本机同出口（hairpin，IP 与本机公网一致） | `connected` → 供片成功 |

⇒ 本机对外**只有经过自身 NAT 映射的进站能到**（hairpin 可以），陌生来源的入站探测被拦。
`out-` 方向（seeder 先发 offer）不依赖陌生人入站，所以一直能连。

**处置**：入站要稳只有 TURN。云端 `<SERVER_IP>` 起 coturn，`config.js` 的 `seeder.iceServers` 加
`stun:<IP>:3478` 与 `turn:<IP>:3478?transport=udp`（占位注释已写进配置与模板）。TURN 中继把探测引流到自有服务器，
不再看家宽 NAT 脸色；或者退一步在路由器上给 seeder 的 UDP 端口段做转发/DMZ（werift 随机端口，维护成本高，不推荐）。

## 结论三：出站路径「发不出去」（已修，2026-12-05 23:5x）

`tracker-client.js` 原来 open 时只发不带 offers 的 `started`，再按 `intervalS || 120` 排下一轮；
`intervalS` 要等服务端回应才有 ⇒ **新启动的 seeder 两分钟内 0 个 offer**（实测 78s 内 `在途offer:0`、`会话:1`、`getOffers()` 没被调用）。
加上 `getOffers()` 串行 `await` 5 次、每次等 ICE 收集（~5s），一轮 25s，出站会话基本发不出去。

修复：首条 announce 就带 offers（真实客户端也这样），失败退化为不带 offers 保证注册；收到 `interval` 后重排定时器；
`getOffers()` 改 `Promise.all` 并行（~5s 出齐 5 个）。

**实测**（跑 70s，同一台机器）：

```
[tracker] announce(started) 发出，offers=5
[out-s1A6] 选中路径: host=192.168.31.183:57569/udp ↔ srflx=113.201.182.212:3723/udp
[out-s1A6] 收到命令 c=1 i=1796483528 r=1
[out-s1A6] 供片 seg_1796483528 1362812B 已发
[seeder] 心跳 在线:5（入3/出2） 会话:6 | kind0 发:15 收:44 kind1收:8 供片:8片 上传:7.4MB relay会话:0
```

对端 `113.201.182.212` 正是入站一直超时的那个远程观众 ⇒ **出站方向能给跨网观众供片**。

## 已实测排除的假设

| 假设 | 实测手段 | 结论 |
|---|---|---|
| Windows 防火墙拦 node.exe 入站 UDP | 规则绑真实路径 `...\nvm\v24.12.0\node.exe`、UDP/AnyPort/AnyProfile/Enabled | 排除 |
| 本机 STUN 不可达（无 srflx） | `tools/ice-probe.js` → `host×2 srflx×2`，`srflx=14.219.6.195:18726` | 排除 |
| answer SDP 被 Chrome 拒 | `tools/answer-dump.js`（setup/mid/sctp-port/ufrag/候选 7 项） | 排除 |
| 应答方不主动打洞 | `tools/controlled-check-test.js`：4s 收到 5 个 92B Binding Request | 排除 |
| kind 0 的 10 位纪元被编解码截断 | selftest 的 `c=2` 带 `i=1796470000` 原样往返 | 排除 |
| 供片代码路径本身坏了 | `npm run selftest --workspace seeder` PASS（307200B、哈希一致） | 排除 |

## 本轮其他改动

- `index.js`：入站并发计入 `maxPeers`（原来只数 `sessions`，在途入站可无限建 PC/端口）；失败日志带 `in-xxxx` 以便与 ICE 轨迹对齐；心跳拆成 `在线`（通道真开）/`会话`（含未连上的）。
- `lib/peer-session.js`：ICE/连接进 `failed|disconnected|closed` 立即失败释放（不再干等 20s）；offer/answer 都打印候选类型与地址，无 srflx 时打 ⚠️；每条会话打印前 3 条收到的命令。
- `lib/peer-session.js`：新增「选中路径」打点（`dtlsTransports[].iceTransport.getSelectedCandidatePair()`，区分 host/srflx/prflx/relay）、会话关闭摘要（存活时长 + kind0/kind1/供片/字节）、`STATS` 全局计数器。
- `index.js`：心跳改为 `在线（入/出）/会话/在途offer/入站中 | kind0 发/收 kind1收 供片 上传 relay会话`；`getOffers()` 并行生成。
- `lib/tracker-client.js`：首轮 announce 带 offers；失败退化；收到 `interval` 重排定时器。
- `config.js` / `config-template.js`：`seeder.iceServers` 补充 coturn 配置说明（键集未变）。

## 诊断工具（`lab/tools/`，无副作用）

| 工具 | 用途 |
|---|---|
| `ice-probe.js` | 按 seeder 配置收集候选，打印类型/地址（有没有 srflx） |
| `nat-probe.js [bindIp]` | 同一 socket 打多个 STUN 比对映射端口（端口不同 = 对称型 NAT） |
| `answer-dump.js` | 打印 werift offer/answer SDP 关键行 + 7 项合规校验 |
| `controlled-check-test.js` | 判定应答方会不会主动发 ICE 探测 |
| `kind0-roundtrip.mjs` | kind 0 编解码往返（半成品：官方接收状态机的分帧没剥，暂不可用） |

## 死路（别再试）

- 加大 `waitSession` 超时、循环重发 offer、堆 `offersPerAnnounce`：打不通的仍然打不通，只是多建 PC。
- 用 `nvm` 符号链接路径写防火墙规则：规则存在但不生效（本次实测真实路径已绑对，所以也不是它）。
- 认为「出站通 ⇒ 入站也通」：两个方向的探测发起权不同，不能互证。
- 只盯着 ICE 状态：本次 0 字节的会话 ICE 是 `connected`、通道也开了，坏在「公告没发」这一层。
