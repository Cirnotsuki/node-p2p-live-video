/**
 * verify-infohash.mjs — 验证 p2p-media-loader-core@4.0.0 的 infoHash 派生算法
 *
 * 直接 import 生产 lib（pkg-core/package/lib/stream-identity.js）运行，不重写算法。
 * 将来拿到真实流的 manifest（HLS master playlist 的 EXT-X-STREAM-INF）后，
 * 把 bitrate / codecs / resolution 等填进命令行参数即可复算 infoHash，
 * 与 tracker/生产观察到的 infoHash 比对，验证 Q1 结论。
 *
 * 用法示例:
 *   node verify-infohash.mjs --swarmId livejs-p2p-v1 --streamType main \
 *     --bitrate 3000000 --codecs "avc1.640028,mp4a.40.2" --width 1920 --height 1080
 *
 * 已知真实属性无法重建时，也可以只验证 swarmId 部分:
 *   node verify-infohash.mjs --swarmId livejs-p2p-v1 --streamType main --identityHash <base64>
 *   node verify-infohash.mjs --prehash "v2-livejs-p2p-v1-main-<identityHash>"
 */
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { createHash } from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
const libUrl = (rel) =>
  pathToFileURL(path.join(here, "pkg-core", "package", "lib", rel)).href;

const { computeStreamSwarmId, computeStreamIdentityHash, buildStreamSwarmId, computeInfoHash, PEER_PROTOCOL_VERSION } =
  await import(libUrl("stream-identity.js"));
const { sha1 } = await import(libUrl("utils/hash.js"));

// ---- 自检 1：lib 内置 sha1 与 Node crypto 对拍 ----
const s = "abc";
const libHex = Buffer.from(sha1(s), "binary").toString("hex");
const refHex = createHash("sha1").update(s, "utf8").digest("hex");
console.log(`[selftest] sha1("abc") lib = ${libHex}`);
console.log(`[selftest] sha1("abc") node = ${refHex}  ${libHex === refHex ? "MATCH" : "MISMATCH!!"}`);

// ---- 自检 2：computeInfoHash 输出恒为 20 字符标准 Base64（15 字节、无填充） ----
const ih = computeInfoHash(computeStreamSwarmId({
  swarmId: "selftest-swarm",
  streamType: "main",
  properties: { bitrate: 1, codecs: "avc1.640028", width: 16, height: 9 },
}));
console.log(`[selftest] infoHash = "${ih}"  len=${ih.length}  ${/^[A-Za-z0-9+/]{20}$/.test(ih) ? "FORMAT OK" : "FORMAT BAD!!"}`);

// ---- 解析命令行 ----
const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i += 2) opt[args[i].replace(/^--/, "")] = args[i + 1];

const num = (v) => (v === undefined ? undefined : Number(v));
const props = {
  bitrate: num(opt.bitrate),
  codecs: opt.codecs,
  width: num(opt.width),
  height: num(opt.height),
  language: opt.language,
  channels: opt.channels !== undefined ? Number(opt.channels) : undefined,
  name: opt.name,
  frameRate: opt.frameRate !== undefined ? Number(opt.frameRate) : undefined,
  videoRange: opt.videoRange,
};
const swarmId = opt.swarmId;
const streamType = opt.streamType ?? "main";

if (!swarmId) {
  console.log("\n未提供 --swarmId，只做了自检。完整调用示例见文件头注释。");
  process.exit(0);
}

console.log(`\nPEER_PROTOCOL_VERSION = ${PEER_PROTOCOL_VERSION}`);

if (opt.prehash) {
  // 直接从完整 pre-hash 串（即 streamSwarmId）计算
  console.log(`streamSwarmId (given) = ${opt.prehash}`);
  console.log(`infoHash              = ${computeInfoHash(opt.prehash)}`);
} else if (opt.identityHash) {
  // 已知 identityHash，只需拼接 swarmId 前缀
  const ssi = buildStreamSwarmId(swarmId, streamType, opt.identityHash);
  console.log(`identityHash (given)  = ${opt.identityHash}`);
  console.log(`streamSwarmId         = ${ssi}`);
  console.log(`infoHash              = ${computeInfoHash(ssi)}`);
} else {
  // 完整链路：properties 归一化 → identityHash → streamSwarmId → infoHash
  const identityHash = computeStreamIdentityHash(props);
  const ssi = computeStreamSwarmId({ swarmId, streamType, properties: props });
  const normalized = [
    props.bitrate ?? 0,
    props.codecs ? props.codecs.split(",").map(c => c.trim().toLowerCase()).sort().join(",") : "",
    props.width ?? "",
    props.height ?? "",
    props.language && props.language !== "und" ? props.language.slice(0, 2).toLowerCase() : "",
    props.channels ? String(props.channels).split("/")[0] : "",
    props.name ? props.name.toLowerCase().trim() : "",
    props.frameRate !== undefined && !isNaN(Number(props.frameRate)) ? Number(props.frameRate).toString() : "",
    props.videoRange ? props.videoRange.toUpperCase().trim() : "",
  ].join("-");
  console.log(`properties            = ${JSON.stringify(props)}`);
  console.log(`normalized string     = "${normalized}"`);
  console.log(`  (lib 内部同形:       "${normalized}" 一致性自行比对下行)`);
  console.log(`identityHash          = ${identityHash}  (len ${identityHash.length})`);
  console.log(`streamSwarmId         = ${ssi}`);
  console.log(`infoHash              = ${computeInfoHash(ssi)}`);
  console.log(`(normalized 为手工复算，仅展示拼接格式；lib 未导出该中间串)`);
}
