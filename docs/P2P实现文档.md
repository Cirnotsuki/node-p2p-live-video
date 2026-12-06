# P2P 实现文档 · 推流端（家宽机）部署手册

> 创建：2026-12-05 · 配套文档：`开发路线-源站搬家与node原生做种.md`（路线与协议细节）
> 读者：推流端（家宽推流机，14.145.8.161）的操作者
> 当前状态：**阶段 A（源站搬家，不含做种）可立即部署**；阶段 B（node 原生做种）待 M3 研发完成
> 服务器端（云 <SERVER_IP>）配合改动由工作区会话完成，推流端**无需操作云端**

---

## 一、系统总览与机器职责

```
家宽推流机（本文档的对象）                        云服务器（<SERVER_IP>）
├── OBS → rtmp://127.0.0.1:1935（只推本地）        ├── koa 同步接收路由（token 鉴权）
├── home-origin node 服务：                        ├── 分片镜像 html/hls/<STREAM_KEY>/
│     ├── nms 收本地 RTMP 流                        ├── nms static → HTTP 兜底（观众直拉）
│     ├── ffmpeg 切片（2s/epoch/list30，唯一切片点） ├── wt-tracker :8100 → 广播 peer（信令）
│     ├── 同步器：切片增量上传云端（先 ts 后 m3u8）    ├── nms 收转推 RTMP → 老 FLV 页(ws-flv)保活
│     ├── RTMP 转推：-f flv → 云端（老页数据源）      └── koa 聊天等接口（不动）
│     └── 【阶段 B】seeder：node 原生 WebRTC 供片
观众：p2pml 拉云端 m3u8 → P2P 优先连家宽 seeder → 失败自动 HTTP 兜底云端镜像
```

- **网页端（观众页）更新流程**：观众页源文件在云服务器 `C:\www\p2p\index.html`，
  由工作区会话直接修改、**改完即生效**（IIS 站点根=工作区），推流端无需上传任何网页文件；
  观众侧只需 Ctrl+F5 强刷一次。
- **单点风险（已确认接受）**：家宽机宕机/断网 = 直播全停（云端只是镜像，无独立流源）。
  缓解：home-origin 内置看门狗自动重启；恢复后自动补传缺失分片。

## 二、推流端环境准备（对齐清单）

| # | 项目 | 要求 | 状态栏 |
|---|---|---|---|
| 1 | 操作系统 | Windows 10/11 x64 | ☐ |
| 2 | Node.js | ≥18（建议 22 LTS），装机默认路径 | ☐ |
| 3 | ffmpeg | 静态版即可（云服务器 `C:\ffmpeg\bin` 可直接拷贝；或 npmmirror 下载 b6.1.1） | ☐ |
| 4 | **上行带宽实测** | ≥20Mbps（8 人 1080p 轻量档建议 ≥25Mbps） | ☐ |
| 5 | pm2（可选，建议） | `npm i -g pm2`，用于托管 home-origin | ☐ |
| 6 | OBS | ≥29，x264，输出模式「高级」 | ☐ |

## 三、部署包与目录结构（由服务器端生成，拷贝到家宽机）

```text
home-origin/
├── index.js            # 入口：nms 收流 + ffmpeg 切片 + 同步器 + 转推（阶段 A 主体）
├── sync.js             # 分片同步器（上传队列：先 ts 后 m3u8、token、断线续传、删除同步）
├── config.json         # 配置（见下表）
├── start.bat           # 前台启动（调试用）
├── ecosystem.config.js # pm2 配置（生产用）
└── seeder/             # 【阶段 B】node 原生 WebRTC 做种（M3 完成后提供）
```

`config.json` 关键字段：

| 字段 | 示例值 | 说明 |
|---|---|---|
| rtmp.localPort | 1935 | 本地收流端口（OBS 推 `rtmp://127.0.0.1:1935/live`） |
| streamKey | <STREAM_KEY> | 流名（保持全网一致） |
| cloud.baseUrl | http://<SERVER_IP> | 云端地址 |
| cloud.syncToken | （部署时生成随机串） | 与云端 koa 路由配置一致 |
| hls.* | time=2 / list=30 / epoch | 切片参数，**与云端镜像假设严格一致，勿改** |
| relay.target | rtmp://<SERVER_IP>:1935/live | RTMP 转推目标（老 FLV 页数据源） |

## 四、部署步骤（推流端操作）

1. ☐ 安装 Node.js 与 ffmpeg，验证：`node -v`、`ffmpeg -version`
2. ☐ 拷贝 `home-origin/` 部署包到任意目录（如 `D:\home-origin`）
3. ☐ 编辑 `config.json`（填 syncToken——**先问服务器端要 token**）
4. ☐ 前台试跑：`node index.js`
   预期输出：`[nms] RTMP listening 1935` → `[ffmpeg] 启动，等待推流…`（无流时每 2s 重试属正常）
5. ☐ OBS「设置→推流」：服务器改为 `rtmp://127.0.0.1:1935/live`，串流密钥 `<STREAM_KEY>`，开始推流
6. ☐ 验证本地切片：浏览器打开 `http://127.0.0.1:8000/hls/<STREAM_KEY>/index.m3u8`（如 nms 开了 HTTP）
   ——或直接看 home-origin 目录下 `html/hls/<STREAM_KEY>/` 是否持续新增 ts
7. ☐ 生产托管：`pm2 start ecosystem.config.js`（开机自启可再配 `pm2 startup`）
8. ☐ 通知服务器端「已上线」→ 云端切换镜像模式（服务器端操作，见 §六）

## 五、OBS 设置核对表（码率分档决策见直连率表 §五）

| 项 | 值 | 说明 |
|---|---|---|
| 输出模式 | 高级 | 关键帧选项在这里 |
| 编码器 | x264 | 预设 **medium**（同码率画质优于 veryfast） |
| 码率控制 | CBR | 720p@2000k 起步 / 1080p@4000k（等命中率数据再切） |
| 关键帧间隔 | **2 秒** | 红线级重要，切片边界跟它走 |
| 分辨率/帧率 | 1280x720 或 1920x1080 / **24fps** | 帧率已锁定 24 |
| Profile | high | |
| 音频 | 128~160 kbps | |

## 六、云端配合改动（服务器端完成，推流端知悉即可）

- [x] koa.js 新增同步接收路由（token 鉴权、仅 .ts/.m3u8、大小上限）
- [x] 云端切「镜像模式」：live.hls.js 的 ffmpeg 退役、nms 保留收转推流
  （**必须与推流端上线同步执行**，顺序：云端就绪 → 推流端开跑 → OBS 改推本地）
- [x] wt-tracker :8100 启动 + 两层防火墙放行（阶段二执行单）
- [x] p2p/index.html `announceTrackers` 切自建（双写过渡）

## 七、验证清单（上线后一次性过）

- [ ] 云端 `http://<SERVER_IP>:8000/hls/<STREAM_KEY>/index.m3u8` 持续更新，且与推流端本地 m3u8 序号一致
- [ ] 观众页播放正常（延迟 20~35 秒属「延迟换容量」设计）
- [ ] 老 FLV 页 `http://<SERVER_IP>/` 正常播放（转推 RTMP 生效）
- [ ] 掐 OBS → 云端窗口内播完自然结束 → 重开推流自动恢复（同步器续传）
- [ ] 掐某观众网络 → HTTP 兜底 → 恢复 P2P（原阶段一验证项回归）
- [ ] 服务器出口速率对比：镜像模式下出口 ≈ 仅兜底份额（显著低于改造前）

## 八、故障排查速查

| 症状 | 首查 |
|---|---|
| ffmpeg 反复重启不产片 | OBS 是否在推 / 本地 1935 是否监听（`netstat -ano \| findstr 1935`） |
| 云端 m3u8 不更新 | 同步器日志（token 错误/网络失败/顺序错乱都会打日志） |
| 同步 401/403 | config.json 的 syncToken 与云端不一致 |
| 观众全走 HTTP 无 Peer | tracker 是否可达（`new WebSocket("ws://<SERVER_IP>:8100")`）；观众是否强刷 |
| 老_FLV 页黑屏 | 转推是否在跑（转推断 = FLV 页断，HLS 不受影响） |

## 九、回滚方案（随时可退回旧架构）

推流端：OBS 服务器改回 `rtmp://<SERVER_IP>:1935/live` → 停 home-origin。
云端：退出镜像模式，重启原 live.hls.js（本地 ffmpeg 重新切片）。
两端操作合计 ≤10 分钟，无数据迁移。
