# web · 观众端页面（IIS 站点根）

> 观众端一体页：P2P 观影（hls.js + p2p-media-loader，指向云端新服务镜像源）+ 聊天室（打 koa3 聊天 API，与生产语义一致）。
> 部署：服务器上把 IIS 站点根定位到本目录即可（`web.config` 已含默认文档与 .m3u8/.ts MIME）。

## 数据源

| 用途 | 地址 | 说明 |
|---|---|---|
| 视频流（m3u8/切片） | `<页面主机>:3000/mirror/hls/jakEa6sUOi/index.m3u8`（同机派生，当前部署为 114.132.229.184） | 云端新服务镜像静态（ACAO=* 已开） |
| 聊天 API | `<页面主机>:3000`（/submit、/messages，同机派生） | koa3，与生产语义一致 |
| P2P 信令 | 双写：公共（novage / openwebtorrent）+ 自建 `<页面主机>:8100`（ws/wss 随页面协议，同机派生） | 自建已启用（M3 联调前提，tracker 间 swarm 不互通）；全面切换后可移除公共条目 |
| STUN | Google + Cloudflare | 出站打洞，无入站端口 |

## URL 参数（均可覆盖默认值）

- `?src=<m3u8地址>` —— 换流
- `?swarm=<swarmId>` —— 换 swarm（**测试务必用隔离值**如 local-test，禁连生产 swarm）
- `?api=<聊天API基址>` —— 换聊天后端

## 本地预览（不经 IIS）

```powershell
npm run web        # 或 node serve.js（默认 8080）
```

浏览器开 `http://localhost:8080/`。注意：本目录**不要**用 file:// 双击打开（import map 与跨域都会失效）。

## 已知行为

- 自动播放为静音起播（浏览器策略），点击画面取消静音
- fatal 网络错误自动 `startLoad` 恢复；媒体错误自动 `recoverMediaError`
- 状态栏每 2 秒刷新：播放中 ｜ Peer 数 ｜ P2P 块数（红色片段为错误，恢复后自动清除）
- 聊天消息做了 HTML 转义（修复生产版未转义的 XSS 隐患）
