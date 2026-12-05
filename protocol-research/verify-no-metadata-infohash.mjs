// 验证：FFmpeg 媒体级 playlist（无 master、无 BANDWIDTH/CODECS）场景下，
// p2pml-hlsjs getVideoStreamProperties 产出的 properties 是否退化为常量串，
// 并反推其 identityHash/infoHash 是否命中生产观察值 6GSYnb9zXsDhRZuI1qUD。
// 只 import 生产 lib 计算，不重写算法。
import {
    computeStreamIdentityHash,
    buildStreamSwarmId,
    computeInfoHash,
} from "./pkg-core/package/lib/stream-identity.js";

const target = "6GSYnb9zXsDhRZuI1qUD";
const swarmId = "livejs-p2p-v1";

const candidates = [
    // hls.js Level: bitrate=0 时 maxBitrate getter = max(realBitrate=0, bitrate=0) = 0
    // → getVideoStreamProperties isMissingMetadata=true，其余字段全部 undefined
    ["bitrate=0（无 BANDWIDTH，hls.js 初始 0）",
     { bitrate: 0 }],
    // hls.js Level 构造：width=data.width||0、height=data.height||0；无 CODECS → videoCodec=undefined；
    // attrs["FRAME-RATE"]/attrs["VIDEO-RANGE"] 无属性 → undefined；bitrate=NaN 时 isMissingMetadata=false
    ["bitrate=NaN（无 BANDWIDTH，b 为 NaN）",
     { bitrate: NaN, codecs: undefined, width: 0, height: 0, frameRate: undefined, videoRange: undefined }],
];

for (const [label, props] of candidates) {
    const identityHash = computeStreamIdentityHash(props);
    const streamSwarmId = buildStreamSwarmId(swarmId, "main", identityHash);
    const infoHash = computeInfoHash(streamSwarmId);
    console.log(`[${label}]`);
    console.log(`  properties   = ${JSON.stringify(props)}`);
    console.log(`  identityHash = ${identityHash}`);
    console.log(`  streamSwarmId= ${streamSwarmId}`);
    console.log(`  infoHash     = ${infoHash}${infoHash === target ? "   <<< MATCH 生产观察值" : ""}`);
}
