# install-wt-tracker.ps1 —— 工作区 wt-tracker 材料化脚本（幂等，可重复执行）
# 背景：wt-tracker@0.0.1 的依赖 uWebSockets.js 是 GitHub git 依赖（ssh://git@github.com/...），
#       本机无 GitHub SSH 密钥，`npm i wt-tracker` 必失败（2026-12-05 实测）。
#       故采用确定性方案：从生产区只读复制已验证的整套（wt-tracker 0.0.1 编译产物 +
#       uWebSockets.js v20.44.0 Node22 适配版），并在工作区副本修复 dist 的 tsc 编译缺陷
#       （缺 esModuleInterop 导致 `Debug is not a function`，共 3 处各 1 行）。
# 用法：powershell -ExecutionPolicy Bypass -File tools\install-wt-tracker.ps1
# 注意：node_modules 不入 git；若未来 `npm i` 把这两个目录剪掉，重跑本脚本即可恢复。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot          # 仓库根
$srcW = 'C:\www\node_modules\wt-tracker'          # 生产只读源（已编译）
$srcU = 'C:\www\node_modules\uWebSockets.js'      # 生产只读源（Node22 适配 v20.44.0）
$dstW = Join-Path $root 'node_modules\wt-tracker'
$dstU = Join-Path $root 'node_modules\uWebSockets.js'

foreach ($pair in @(@($srcW, $dstW), @($srcU, $dstU))) {
    if (-not (Test-Path $pair[0])) { throw "源不存在：$($pair[0])" }
    Copy-Item $pair[0] $pair[1] -Recurse -Force
}

# 修复 dist 编译缺陷：__importStar(require("debug")) → require("debug")
$fixed = 0
Get-ChildItem (Join-Path $dstW 'dist') -Filter '*.js' | ForEach-Object {
    $t = Get-Content $_.FullName -Raw
    if ($t -match '__importStar\(require\("debug"\)\)') {
        $t = $t -replace 'const Debug = __importStar\(require\("debug"\)\);', 'const Debug = require("debug");'
        Set-Content $_.FullName $t -NoNewline
        $fixed++
    }
}
Write-Host "修复缺陷文件数: $fixed（期望 3）"

# 自检：语法 + 版本
node --check (Join-Path $dstW 'dist\run-uws-tracker.js')
$w = Get-Content (Join-Path $dstW 'package.json') -Raw | ConvertFrom-Json
$u = Get-Content (Join-Path $dstU 'package.json') -Raw | ConvertFrom-Json
Write-Host "就绪：wt-tracker $($w.version) + uWebSockets.js $($u.version)"
Write-Host '启动（主人终端前台）：node node_modules\wt-tracker\bin\wt-tracker wt-tracker.config.json'
