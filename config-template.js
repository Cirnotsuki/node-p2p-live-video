// config-template.js —— 配置模板（只读参照，勿直接挂载使用）
//
// 使用方法：
//   1. 复制本文件为同目录下的 config.js，填好【必填】项；
//   2. config.js 已被 .gitignore 排除（内含密钥与环境信息，不入库），本模板长期入库；
//   3. 标注约定：【必填】留空功能不可用 ｜【红线】改前必读对应文档并全链路验证 ｜【可选】留空走默认。
// 部署注意：home 单独拷贝到家宽机时，需将 config.js 一并拷到 home 的上一级目录
//（M1 部署方案里统一处理打包）。
module.exports = {
  // 直播流身份（全网一致；任何端不一致即拆散 swarm / 串包，详见 WIRE-PROTOCOL.md §1）
  stream: {
    key: '', // 【必填】流名/推流密钥：OBS 推 rtmp://127.0.0.1:<rtmpPort>/live/<key>，
             // 同时是切片目录名（home/html/hls/<key>/）；当前生产值由部署方提供（不入库）
    swarmId: '', // 【必填·红线】P2P 全网身份；当前生产值 livejs-p2p-v1，
             // 派生 infoHash 已实测复算命中（值由 swarmId 派生，见 WIRE-PROTOCOL.md §1）；换值=全体观众换 swarm
  },

  // home —— 家宽源站（lab/home）
  home: {
    rtmpPort: 1935, // 本地收流端口（OBS 推 rtmp://127.0.0.1:<port>/live/<key>）
    httpPort: 8000, // 本地 HTTP（m3u8/切片静态服务，本地验证与播放器拉流用）
    ffmpegPath: 'ffmpeg', // 【可选】PATH 能找到就填 ffmpeg；否则填绝对路径
                          //（Windows 建议正斜杠，如 C:/ffmpeg/bin/ffmpeg.exe）
    // 红线：2s 片 / epoch 序号 / 30 片=60s 窗口（与技术实现文档 §3.1 一致，勿随意改）
    // 影响面：切片粒度=P2P 传输单元；窗口深度=落后观众可回退范围；改动需全链路空窗验证
    hls: { time: 2, listSize: 30 },
    paths: { htmlDir: 'html', logDir: 'logs' }, // 相对 home 目录；切片输出与日志落盘位置
  },

  // server —— 云端侧（lab/server）
  server: {
    port: 3000, // 聊天/同步 API（环境变量 PORT 可覆盖）
    dataDir: 'server/data', // 聊天数据（相对 lab 根；与生产 koa.js 数据格式一致）
    cloud: {
      baseUrl: '', // 【必填（部署时）】云端地址，当前生产值填云端 IP（本文件不入库，值由部署方提供）
      syncToken: '', // 【必填（部署时）】云端 sync-config.json 里的 token（T2 生成）；
                     // 与云端同步路由一致；禁止写进日志
    },
  },

  // sync —— 分片同步（M1-A：home → 镜像目标；本地联调指向 lab/server，部署时改云端）
  sync: {
    baseUrl: '', // 【必填】home 同步器上传目标：本地联调 http://127.0.0.1:3000；
                 // 部署/试验版填云端 http://<云端IP>:3000（与 server.cloud.baseUrl 同主机）
    token: '<同步令牌>', // 【必填】与接收端一致；本地联调用 dev 值，
                             // 部署换云端 sync-config.json 的新值；禁止写入日志
    hmacSecret: '<HMAC 密钥>', // 【必填】同上，与 token 配对使用
    retentionMs: 120000, // 删除保护期（裁决 P12：≥120s）；窗口淘汰的旧片过保护期后才从镜像删除
    reconcileMs: 30000, // 对账周期：按云端缺失清单补传（断线补传入口）
    rateLimitBps: 0, // 同步限速字节/秒；0=不限（本地回环用）。
                     // 生产按裁决 N10 动态计算：B_sync_min = R × 1.15（R=总码率），禁止写死 1~2Mbps
    mirrorDir: 'mirror/hls', // 镜像目录（相对 lab/server；生产部署改为 html/hls 由 nms 静态直接服务）
    maxFileMB: 16, // 单文件上限；须远大于最大切片体积（4000k/2s ≈ 1.1MB，留足余量）
  },

  // seeder —— 推流端做种器（lab/seeder，M3；werift + 官方 p2pml 线协议）
  seeder: {
    trackerUrl: '', // 【必填】信令服务器：本地 ws://127.0.0.1:8100；云端 ws://<云端IP>:8100
    hlsDir: '', // 【可选】供片源目录，相对 lab 根；留空 = home/html/hls/<stream.key>
    infoHash: '', // 【可选】留空则按 stream.swarmId 派生并自检（派生值应与生产对拍一致）
    offersPerAnnounce: 5, // 每轮 announce 携带的 offer 数（p2pml 默认 5）
    maxPeers: 20, // 软上限；超限时入站 offer 静默丢弃（对齐 claimPeer false）
    // ICE 打洞服务器：日志出现「本机无 srflx/relay 候选」= 到 STUN 不可达，跨网入站必失败；
    // 换自有公网机 coturn（STUN + TURN 各一条），示例：
    //   { urls: 'stun:<公网IP>:3478' }, { urls: 'turn:<公网IP>:3478?transport=udp', username: '<用户>', credential: '<口令>' }
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], // 【可选】STUN/TURN 列表
  },

  // tracker —— 本地信令中继（tools/wt-tracker-lite.js，零依赖；生产用云端 wt-tracker）
  tracker: {
    port: 8100, // WebSocket 端口；需与 seeder.trackerUrl 的端口一致
    host: '0.0.0.0', // 监听地址；仅本机联调可填 127.0.0.1
    path: '/*', // WS 端点路径（/* = 任意路径都接受）
    maxPayloadLength: 65536, // 单条 WS 消息上限（字节）
    idleTimeout: 240, // 无活动超时（秒），超时断开、浏览器自动重连
    announceInterval: 30, // 下发给客户端的 announce 间隔（秒）
    maxOffers: 20, // 单次 announce 最多中继的 offer 数
    preferSameIp: false, // 【可选】同来源 IP 加权配对；默认 false=均匀随机（双层 NAT/CGNAT 下同 IP 不可信）
    sameIpWeight: 4, // 【可选】同 IP 对端权重（1 = 与其他人等权）
    seederWeight: 2, // 【可选】同 IP 组内 seeder 的额外倍率（加权，不硬选）
    allowOrigins: [], // 【可选】空 = 不限来源；生产填 ['http://<云端IP>']
  },

  // web —— 观众侧（lab/web）
  web: {
    port: 8080, // 静态测试页端口（npm run web；PoC 页用 ?swarm= 隔离，禁连生产 swarm）
  },
};
