# Node P2P Live Streaming System

[English](README.en.md) | 简体中文

Web-based live streaming with WebRTC P2P segment distribution: **a 10 Mbps server uplink supports multiple simultaneous viewers through peer-to-peer segment sharing**.
The streaming machine slices the stream and syncs it to the cloud, forming an HTTP fallback mirror; viewers share segments with each other over WebRTC DataChannels (P2P).
The higher the hit ratio, the lower the server bandwidth load — the P2P ratio is displayed live in the viewer page status bar.

## Architecture Overview

```
OBS ──RTMP──> Streaming machine                Cloud server                        Viewer browser
             ├─ home   slice (2s/seg, epoch) ─sync─> ├─ server:3000  sync ingest / mirror static / chat   ├─ web viewer page
             │          (html/hls local archive)     │                (index.m3u8 generated on the fly)   │   hls.js + p2pml
             └─ seeder   seeder ──WebRTC DataChannel─┼─ tracker:8100  offer/answer signaling relay     ←┤   peers serve each other
                                                     └─ IIS:80        viewer page site root
```

- **HTTP fallback**: every viewer can pull segments from the cloud mirror (`ACAO=*`, cross-origin friendly) — playback continues even when P2P is unavailable;
- **P2P acceleration**: viewers serve segments to each other; the hit ratio is displayed live (`P2P chunks: xxxx (xx%)`) — the higher it is, the less the server carries;
- **Signaling**: self-hosted lite tracker (8100) relays offer/answer; swarms do not span trackers — members of one swarm must share at least one tracker.

## Directory Layout

| Directory | Contents |
|---|---|
| `home/` | Origin (streaming machine): RTMP ingest (nms 1935) + FFmpeg slicing (2s segments, epoch numbering) + segment sync to cloud + file logging; entry `index.js`, modules in `lib/` |
| `seeder/` | Streaming-machine seeder: werift (WebRTC) + **vendored official p2pml wire protocol** (`vendor/pkg-core/`); answers viewer offers and serves segments from the local slice directory |
| `server/` | Cloud service (3000): chat (/submit /messages) + segment sync ingest (/sync/*, token+HMAC) + mirror static (/mirror/hls/*, index.m3u8 **generated on the fly**) + viewer connection log (logs/visitors/) + periodic cache cleanup |
| `web/` | Viewer page (IIS site root): playback (hls.js + p2p-media-loader, prebuilt `web/dist/` importmap) + chat room; `js/player.js` main logic (P2P ratio, latency watchdog, wait-for-hole-punch cold start) |
| `tools/` | `wt-tracker-lite.js` (zero-dependency WebTorrent signaling relay, replaces the uninstallable official wt-tracker), `patch-nms-cors.js` (nms CORS order fix, postinstall), `sync-selftest.js`, `cloud-logs.mjs` |
| `docs/` | Task ledger, M3 execution sheet, cloud task book / execution records, reorganization & de-sensitization log, M0 question lists |
| `protocol-research/` | p2p-media-loader v4 reverse engineering: wire protocol spec `WIRE-PROTOCOL.md`, compiled sources (origin of the seeder vendor), verification scripts |

## Deployment Guide

### 1. Cloud server (repository root)

1. **Code**: `git clone` / `git pull`;
2. **Dependencies**: `npm install` at the workspace root (installs all workspaces; postinstall applies the nms CORS patch automatically — an explicit failure on source anchor mismatch is by design, fail-fast);
3. **Config**: copy `config-template.js` to `config.js` at the workspace root (gitignored, not shipped with the repo) and fill in the real values;
4. **IIS**: point the site root at `web/` (`web.config` already carries the default document and .m3u8/.ts MIME types);
5. **Security group / firewall**: inbound TCP 3000 (API + mirror), TCP 8100 (tracker signaling); IIS 80 as before;
6. **Start**: double-click `启动服务端.bat` (server 3000 + tracker 8100 in two windows; or run `server.bat` / `tracker.bat` individually);
7. **Verify**:
   - `curl http://<server>/health` → 200;
   - `curl http://<server>:3000/mirror/hls/<stream>/index.m3u8` → 200 containing `#EXT-X-MEDIA-SEQUENCE`;
   - `curl http://<server>:8100/stats.json` → peer count (grows once viewers + seeder connect).

### 2. Streaming machine (new device, from scratch)

1. **Node**: install Node ≥18 (22 LTS recommended; nvm4w works). ⚠️ nvm's `C:\nvm4w\nodejs` is a **symbolic link** — firewall rules must reference the **real path** (`(Get-Item C:\nvm4w\nodejs\node.exe).Target`), see the firewall section below;
2. **FFmpeg**: `winget install Gyan.FFmpeg`. Note: a running home process inherits the PATH from when it started — **restart the home window after installing**; a fixed-directory install allows setting `home.ffmpegPath` in `config.js` to a full path (more robust);
3. **Code & dependencies**: clone/pull the workspace → `npm install` at the root;
4. **Config**: copy `config-template.js` to `config.js` at the repository root (`sync.baseUrl` → cloud 3000; `seeder.trackerUrl` → cloud 8100; `home.ffmpegPath` depending on the install);
5. **Firewall**: double-click `allow-firewall.bat` (self-elevating; allows node.exe **inbound UDP** — werift hole-punch probes — plus local service TCP ports). **Skipping this blocks inbound probes from cross-network viewers and P2P never establishes** (symptom: many `等待入站通道超时` / "waiting for inbound channel timeout" lines in the seeder log);
6. **OBS**: push to `rtmp://127.0.0.1:1935/live/<stream name>` (stream name = `config.stream.key`);
7. **Start**: double-click `cast.bat` (home first, seeder after 3 seconds, two windows; `cast.bat home|seeder|check` runs them individually or checks the environment);
8. **Verify**:
   - home window shows ffmpeg frame stats and growing `[sync] 诊断 uploaded` (segments have been pushed to the cloud mirror);
   - seeder window shows `tracker 已连接` (tracker connected);
   - cloud `:8100/stats.json` peers ≥ 2 (viewers + seeder).

### 3. Troubleshooting quick table (streaming machine)

| Symptom | Action |
|---|---|
| seeder `waiting for inbound channel timeout` | Inbound probes blocked: run `allow-firewall.bat` first; still failing check the nvm symbolic-link firewall rule; then check NAT (router port forwarding / DMZ, or TURN fallback) |
| `spawn ffmpeg ENOENT` | FFmpeg not installed / not in this process's PATH — after installing, **restart the home window** (home also retries automatically every 10s) |
| Viewer page `502 Bad Gateway` / `ERR_CONTENT_LENGTH_MISMATCH` | Local proxy / VPN / tunnel tools hijacking the connection — turn them off and hard-refresh (direct curl to the cloud returning 200 confirms the cloud is fine) |
| Viewer page P2P ratio 0 | Confirm `?swarm=` was not overridden, the viewer SWARM_ID and seeder infoHash pair match, and tracker 8100 is reachable from both sides |
| nms log `port undefined:8000` | nms 4.4.6 log display quirk; ports are actually listening — ignore |

Deep-dive documents: `docs/seeder-P2P供片问题交接文档.md` (self-contained handover doc), `docs/seeder入站超时定位.md`, `seeder/README.md` (firewall details).

### 4. Viewers

Open `http://<server address>/` in a browser (IIS site root = `web/`). URL parameters override defaults:
`?src=<m3u8>` `?swarm=<swarmId>` (use an isolated value for testing) `?api=<chat base URL>`.
Start-up strategy: wait for P2P hole-punching first (≤10s) before pulling the stream (no cold start from the server's HTTP); sound is on by default (if blocked by browser policy, any click / key press restores it).

## npm scripts (repository root)

| Command | Purpose |
|---|---|
| `npm run home` / `seeder` / `server` / `web` | Start each sub-project (workspace forwarding) |
| `npm run tracker` | Signaling relay (8100), local or cloud |
| `npm run check` | Syntax check of 20 js files |
| `npm run selftest --workspace seeder` | Full-loop seeder self test (no tracker / browser needed) |

## Configuration discipline

**Single source of truth: `lab/config.js`** (gitignored, not shipped with the repo; created by copying `config-template.js` and filling in the real values).
**Any config addition/removal must be mirrored in `config-template.js`** (matching key sets + per-key comments). See `AGENTS.md`.

## Key mechanics & red lines (summary)

- **Swarm consistency**: the viewer page `SWARM_ID=node-p2p-live-video` and the seeder `config.js seeder.infoHash` (`0S8LjGyqMInyE+fZw6WK`, derived from the swarmId) must match as a pair, otherwise P2P fails silently; isolated from legacy production `livejs-p2p-v1`.
- **Single slicing point**: only the home ffmpeg on the streaming machine slices; segment files are `seg_<epoch seconds>.ts` (epoch = wall clock, monotonic across restarts).
- **Mirror playlist is derived state**: the cloud keeps no static playlist file — `/mirror/hls/<stream>/index.m3u8` scans the mirror directory live and generates a **contiguous epoch run** (within the run, sn = epoch, matching seeder file names; epoch gaps truncate; MEDIA-SEQUENCE is monotonic-clamped).
- **Sync self-healing**: sync failures are reconciled automatically every 30s; both the mirror and local caches run 10-minute stale-data periodic cleanup.
- **Seeding**: every announce round must carry offers (otherwise the seeder is never distributed to); for cross-network hole-punch failures see the firewall section of `seeder/README.md` (the nvm symbolic-link pitfall).

## Capacity table (server uplink 10 Mbps, steady-state approximation)

| Tier | Bitrate (with overhead) | Hit ratio 0% | 50% | 70% | 90% |
|---|---|---|---|---|---|
| 1080p @ 4000k (current) | 4.3 Mbps | 2 viewers | 3–4 | 5 | 14 |
| 1080p @ 2500k | 2.8 Mbps | 3 | 6 | 9 | 26 |
| 720p @ 1500k | 1.7 Mbps | 5 | 10 | 16 | 48 |
| 720p/480p @ 800k | 1.0 Mbps | 10 | 19 | 31 | 91 |

Above a 70% hit ratio the bottleneck shifts to **viewer uplink** (home broadband, estimated at 30 Mbps: ~8 viewers for 4000k @ 90%).
Model: server traffic ≈ `R × (1 + (N-1)×(1-h))` ≤ 10 Mbps; below the critical point lies the "dead zone" (more viewers = worse), beyond it more viewers = more bandwidth.

## Docs index

- `docs/任务流程.md` — main task ledger (changelog newest first, full history)
- `docs/M3-做种功能执行单.md` — seeding integration execution sheet & quick troubleshooting
- `docs/seeder-P2P供片问题交接文档.md` — self-contained handover doc for the P2P serving problem (cross-model collaboration)
- `docs/seeder入站超时定位.md` — inbound channel timeout localization log
- `docs/目录整理与脱敏记录.md` — directory/config/dependency ownership & de-sensitization archive
- `docs/云端任务书.md` / `docs/云端执行记录.md` — cloud-side task book & operation records
- `docs/开发路线-源站搬家与node原生做种.md` — M1–M4 milestones and design rulings
- `protocol-research/WIRE-PROTOCOL.md` — p2pml wire protocol spec (source-confirmed grade; basis of the seeder implementation)
- `AGENTS.md` — Agent session conventions (config discipline / manual git / read-only production, etc.)

## Conventions

- git add/commit/push is done **manually by the owner**; the Agent only edits files and reports commit points;
- `C:\www` (legacy production) is strictly read-only; cloud services are started/stopped manually by the owner (bat dual windows);
- Credentials live only in `config.js`; use the `?swarm=` parameter to isolate test swarms — never touch the production swarm.
