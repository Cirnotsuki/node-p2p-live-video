// patch-nms-cors.js —— 修复 nms v4.x cors() 挂载顺序 bug（与生产 p2p/patches 同源问题的本地版）
// 现象：http_server.js 把 express.static 挂在 cors() 之前，静态 200 响应无 ACAO 头，
//       跨域观众页（IIS:80 → nms:8000 拉切片）会被浏览器拦截。
// 行为：把 app.use(cors()) 移到 static 挂载之前；幂等（已打补丁则跳过）；
//       源码锚点不匹配时显式报错退出（nms 升级后需人工核对）。
// 用法：node patches/patch-nms-cors.js（lab 根执行；npm install 后由 postinstall 自动触发）
const fs = require("fs");
const path = require("path");

const target = path.join(__dirname, "..", "node_modules", "node-media-server", "src", "server", "http_server.js");
const MARK = "[patch-nms-cors]";
const CORS_BLOCK = "\n    // @ts-ignore\n    app.use(cors());\n";
const STATIC_ANCHOR = "    if (Context.config.static?.router && Context.config.static?.root) {";

let src = fs.readFileSync(target, "utf8");

if (src.includes(MARK)) {
  console.log("[patch-nms-cors] 已打过补丁，跳过");
  process.exit(0);
}

if (!src.includes(STATIC_ANCHOR) || !src.includes(CORS_BLOCK)) {
  console.error(`[patch-nms-cors] 源码锚点不匹配（nms 版本可能已变化），补丁中止。`);
  console.error(`目标文件: ${target}`);
  process.exit(1);
}

// 1) 摘除原 cors 挂载行
src = src.replace(CORS_BLOCK, "\n");
// 2) 插到 static 挂载之前
src = src.replace(
  STATIC_ANCHOR,
  `    // @ts-ignore\n    // ${MARK} cors() 必须先于 static，静态响应才带 ACAO（上游顺序 bug）\n    app.use(cors());\n\n${STATIC_ANCHOR}`
);

fs.writeFileSync(target, src, "utf8");
console.log("[patch-nms-cors] 补丁完成：cors() 已移至 static 之前");
