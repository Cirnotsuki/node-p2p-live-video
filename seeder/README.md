# seeder · 推流端做种器

> Node 原生做种器（werift WebRTC + 官方 p2pml 线协议厂商件）：连 tracker → 应答观众 offer → DataChannel 供片。
> 供片源 = 本地 home 切片目录（`../home/html/hls/<流名>/`），观众之间互供 + seeder 补源。

## 启动

```powershell
# 在 lab 根（workspace 转发）
npm run seeder
# 或在 seeder 目录
npm start
```

## 配置（唯一来源：`lab/config.js` 的 `seeder` 段）

| 键 | 默认 | 说明 |
|---|---|---|
| `trackerUrl` | `ws://114.132.229.184:8100` | 信令 tracker（云端 lite 版，`npm run tracker` 同款） |
| `hlsDir` | `home/html/hls/<流名>` | 供片源目录（相对 lab 根） |
| `infoHash` | `0S8LjGyqMInyE+fZw6WK` | 与观众页 `SWARM_ID=node-p2p-live-video` 派生值必须一致，否则 P2P 静默失效 |
| `offersPerAnnounce` | 5 | 每轮 announce 携带的 offer 数（只有带 offers 才会被分发） |
| `maxPeers` | 20 | 并发 Peer 软上限 |
| `iceServers` | Google/Cloudflare STUN | 打洞用；无公网 IP 且打洞失败时需 TURN |

## 防火墙（入站 UDP 被拦 = 入站 offer 全灭）

seeder 在本机用 werift 监听**随机 UDP 端口**，等观众发来的 ICE 探测包。Windows 防火墙默认拦 node.exe 的入站 UDP，症状是**只出不进**：

- seeder 主动发的 offer **全都能连**（自己发出去的包，回包有 conntrack 放行）；
- 观众发来的 offer **永远停在 `ICE 状态: checking`**，20 秒后 `应答 offer 失败（in-xxxx）：等待入站通道超时`；
- 对方的候选甚至能解析到内网地址（`对方 mDNS：xxxx…→192.168.31.x`），说明网络可达，就是本机入站被挡。

### 一条命令修复（在跑 seeder 的那台机器上）

**最省事：双击仓库根目录的 `allow-firewall.bat`** —— 自提权后一次性放通
`node.exe` 入站 UDP（WebRTC，随机端口）＋ 本机服务端口 1935/8000/3000/8100/8080（入站 TCP）。

也可以只修 WebRTC 那条（不影响其它端口），把 `tools/fix-seeder-firewall.ps1` 和两个启动器拷到仓库的 `tools\` 下，二选一：

- **双击 `tools\fix-seeder-firewall.bat`** —— 检查并修复（会自己申请管理员权限，跑完窗口停住）；
- 命令行：`powershell -NoProfile -ExecutionPolicy Bypass -File tools\fix-seeder-firewall.ps1`

非管理员启动时脚本会自己提权重开一个窗口（`-NoExit`，能看到完整输出），当前窗口直接结束。

脚本做三件事：① 定位 node 的**真实映像路径**（nvm 的 `C:\nvm4w\nodejs` 是符号链接，防火墙按真实路径匹配，
用链接路径写的规则**存在但不生效**）；② 检查 / 重建 `p2p-seeder-UDP` 规则（入站 UDP、任意端口、任意 profile、Allow）；
③ 列出本机相关规则供对照。脚本幂等，可反复执行；**nvm 换版本后路径会变，再跑一次即可**。

### 决定性归因（规则加了仍超时时用）

- **双击 `tools\test-seeder-firewall.bat`**（= 加 `-TestAll`），或命令行
  `powershell -NoProfile -ExecutionPolicy Bypass -File tools\fix-seeder-firewall.ps1 -TestAll`

临时全放行入站 UDP → 按提示重启 seeder → 观察 `in-` 会话：
出现 `[in-xxxx] 连接状态: connected` = **防火墙结案**；仍超时 = 排除防火墙，转 NAT / 打洞（单层 NAT 或 TURN 兜底）。
回车后脚本会自动删除测试规则。

> **2026-12-06 实测**：推流机 `.155` 上出站 4 条会话全通、供片 27 片，入站 20+ 次全部超时，
> 且对方 mDNS 解析到 `192.168.31.183`（同网段）⇒ 网络可达、纯粹是本机入站被拦，正是这套脚本要修的。
> 更早一次的记录（`.183` 上规则正确却仍失败）见 [`docs/2026-12-05-seeder入站超时定位.md`](../docs/2026-12-05-seeder入站超时定位.md)。

## 日志

`logs/seeder-YYYYMMDD.log`（自动创建，按天，含 ICE 状态轨迹/会话事件/answer 失败）。

排错速查：

| 日志现象 | 含义 |
|---|---|
| `tracker 已连接` 后安静 | 正常等待观众 offer（首连失败不重连是 p2pml 语义） |
| `answer SDP xx B 候选 N 个（host×a srflx×b …）` | 看括号里的类型：**没有 srflx/relay = 到 STUN/TURN 不可达**，跨网入站一定失败 |
| `⚠️ 本机无 srflx/relay 候选` | 同上，换自有公网机的 STUN/TURN（见 config.js `seeder.iceServers` 注释） |
| `ICE 状态: checking` → `failed`/`disconnected` | 打洞失败（NAT/防火墙），走防火墙/TURN 路线 |
| `ICE 状态: connected` + `DataChannel 已打开` | 建联成功，开始供片 |
| `DataChannel 已打开（构造时已是 open，补发公告）` | 正常：入站会话构造时通道已开，这里补发 kind 0（**2026-12-05 之前这里漏发，导致「连上却 0 字节」**） |
| `收到命令 c=1` + `供片 seg_X NNNB 已发` | 真正在供片；心跳 `累计上传` 应同步增长 |
| `DataChannel 已打开` 但始终没有 `收到命令 c=1` | 对方没发请求：查观众侧是否起播（不是打洞问题） |
| `应答 offer 失败（in-xxxx）：等待入站通道超时` | 20 秒内通道未打开（多半=打洞失败），已自动释放资源 |
| `announce(started) 发出，offers=N` | 启动即发布 offer（N=0 说明本轮生成失败，会退化为不带 offers 的 announce） |
| `选中路径: host=… ↔ srflx/prflx/relay=…` | 最终选中的候选对：host/srflx=直连，relay=走 TURN 中继 |
| `心跳 在线:N（入a/出b） 会话:M … kind0 发/收 kind1收 供片 上传 relay会话` | 在线 = 通道真开着的；kind0/kind1/供片/上传是进程内累计值（重启归零） |

## 自测（不依赖 tracker/浏览器）

```powershell
npm run selftest   # werift 回环：建联 → kind1 请求 → 供片 → 字节完整性比对
```

## 网络诊断工具（`lab/tools/`）

打洞/供片出问题时先跑这几个，别靠猜：

| 命令（在 `lab/` 下） | 看什么 |
|---|---|
| `node tools/ice-probe.js` | 本机有没有 srflx/relay 候选（没有 = 到 STUN/TURN 不通，入站必死） |
| `node tools/nat-probe.js 192.168.31.183` | 同一 socket 对多个 STUN 的映射端口：端口不同 = 对称型 NAT，只能 TURN |
| `node tools/answer-dump.js` | werift 的 answer SDP 是否 Chrome 可接受（setup/mid/sctp-port 等 7 项） |
| `node tools/controlled-check-test.js` | 应答方是否会主动发 ICE 探测（区分「代码不动」和「网络不通」） |

## 依赖

`werift`（纯 JS WebRTC，零原生编译）、`debug`。Node ≥18（建议 22 LTS）。
