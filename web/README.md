# web · 观众侧页面（实验室/PoC 用）

> 生产观众页在 `../p2p/index.html`（线上运行，勿动）；本目录承载 PoC 与实验页面。
> 约定（M0-解答.md P11 / 解答2 §7.2）：
> - PoC 必须使用独立测试 swarm（`?swarm=poc-...`），禁止连接生产 swarm；
> - PoC 信令：自建测试 tracker（上线后）或公共 tracker，Origin 白名单注意本目录的
>   `http://localhost:8080`；
> - 页面通过任意静态服务打开（`npm run serve`），不要用 file:// 双击。
>
> 待实现：跨网络 PoC 测试页（阶段 C，配合 lab/home 的 Seeder 验证）。
