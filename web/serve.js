// serve.js —— 零依赖静态服务（web 测试页），端口取 ../config.js 的 web.port
const http = require('http');
const fs = require('fs');
const path = require('path');
const CFG = require('../config');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || CFG.web.port;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

http
  .createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT)) {
      res.writeHead(403);
      return res.end();
    }
    fs.readFile(f, (e, d) => {
      if (e) {
        res.writeHead(404);
        return res.end('404');
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
      res.end(d);
    });
  })
  .listen(PORT, () => console.log(`[web] http://localhost:${PORT}`));
