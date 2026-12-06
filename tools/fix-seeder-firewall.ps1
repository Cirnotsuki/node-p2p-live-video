<#
.SYNOPSIS
  修复 / 检查「seeder 收不到观众入站 UDP」的 Windows 防火墙问题。

.DESCRIPTION
  seeder 用 werift 监听随机 UDP 端口等观众的 ICE 探测包。Windows 防火墙默认拦 node.exe 的入站 UDP，
  症状是：seeder 主动发的 offer 全通（回包有 conntrack 放行），但观众发来的 offer 永远卡在
  `ICE 状态: checking`，20 秒后 `应答 offer 失败：等待入站通道超时`。

  坑：nvm4w 的 C:\nvm4w\nodejs\node.exe 是指向真实版本目录的符号链接，
      防火墙按「真实映像路径」匹配 —— 用符号链接路径写的规则存在但不生效。

  必须在「跑 seeder 的那台机器」上、以管理员身份运行。

.EXAMPLE
  .\fix-seeder-firewall.ps1
  检查并按 node 的真实映像路径补齐规则（幂等，可反复执行）。

.EXAMPLE
  .\fix-seeder-firewall.ps1 -TestAll
  额外临时放行「所有程序的入站 UDP」做决定性测试：重启 seeder 看 in- 会话能否 connected，
  回车后自动删除测试规则。测试通过 = 防火墙结案。
#>
param(
  [switch]$TestAll,
  [switch]$OpenServicePorts,
  [string]$RuleName = 'p2p-seeder-UDP',
  [string]$TestRuleName = 'p2p-test-UDP-all'
)

$ErrorActionPreference = 'Stop'

function Ensure-Admin {
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator
  )
  if ($isAdmin) { return $true }
  # 非管理员：用管理员身份重新拉起本脚本（-NoExit 让窗口留着看输出），当前窗口直接结束
  Write-Host '需要管理员权限：正在以管理员身份重新启动……' -ForegroundColor Yellow
  $argList = @('-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath)
  if ($TestAll) { $argList += '-TestAll' }
  if ($OpenServicePorts) { $argList += '-OpenServicePorts' }
  try {
    Start-Process -FilePath 'powershell' -Verb RunAs -ArgumentList $argList | Out-Null
  } catch {
    throw '提权被取消：请右键 PowerShell → 以管理员身份运行，再执行本脚本'
  }
  return $false
}

function Get-RealNodePath {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) {
    throw '找不到 node.exe：请先 nvm use 好本机要用的版本，再运行本脚本'
  }
  $item = Get-Item $cmd.Source
  # nvm4w 的 C:\nvm4w\nodejs 是符号链接目录，node.exe 本身也带 Target（PS 5.1 下 LinkType 可能为空，
  # 所以不能只看 LinkType，只要 Target 有值就必须取真实路径，否则规则会写成「存在但不生效」）。
  if ($item.Target) {
    $target = @($item.Target)[0]
    if (-not [System.IO.Path]::IsPathRooted($target)) {
      $target = Join-Path (Split-Path $item.FullName -Parent) $target
    }
    if (-not (Test-Path $target)) {
      throw "解析出的 node 真实路径不存在：$target（请检查 nvm 安装）"
    }
    return (Resolve-Path $target).Path
  }
  # 目录本身是链接时，也要把父目录解开
  $dir = Split-Path $item.FullName -Parent
  $dirItem = Get-Item $dir
  if ($dirItem.Target) {
    $realDir = @($dirItem.Target)[0]
    if (Test-Path (Join-Path $realDir (Split-Path $item.FullName -Leaf))) {
      return (Resolve-Path (Join-Path $realDir (Split-Path $item.FullName -Leaf))).Path
    }
  }
  return $item.FullName
}

function Get-RuleProgram([string]$name) {
  $rule = Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
  if (-not $rule) { return $null }
  $prog = ($rule | Get-NetFirewallApplicationFilter).Program
  return $prog
}

# ---------- 0. 权限检查（不够就提权重启，然后结束当前实例）----------
if (-not (Ensure-Admin)) { return }

# ---------- 1. 定位真实 node 路径 ----------
$realNode = Get-RealNodePath
$cmdNode = (Get-Command node).Source
Write-Host ''
Write-Host '[1] node 路径' -ForegroundColor Cyan
Write-Host "    调用路径 : $cmdNode"
Write-Host "    真实映像 : $realNode"
if ($cmdNode -ne $realNode) {
  Write-Host '    （两者不同 = 走了 nvm 符号链接，防火墙必须按「真实映像」匹配）' -ForegroundColor Yellow
}

# ---------- 2. 检查 / 修复规则 ----------
Write-Host ''
Write-Host '[2] 入站 UDP 规则' -ForegroundColor Cyan
$current = Get-RuleProgram $RuleName
if ($current) {
  Write-Host "    现有规则 $RuleName 绑定: $current"
  if ($current -ne $realNode) {
    Write-Host '    绑定路径不匹配 ⇒ 删除并按真实路径重建' -ForegroundColor Yellow
    Remove-NetFirewallRule -DisplayName $RuleName
    $current = $null
  } else {
    $rule = Get-NetFirewallRule -DisplayName $RuleName
    if (-not $rule.Enabled -or $rule.Action -ne 'Allow') {
      Write-Host '    规则存在但未启用/不是 Allow ⇒ 重新设置' -ForegroundColor Yellow
      Set-NetFirewallRule -DisplayName $RuleName -Enabled True -Action Allow
    } else {
      Write-Host '    绑定正确、已启用、动作为 Allow ⇒ 无需改动' -ForegroundColor Green
    }
  }
}
if (-not $current) {
  New-NetFirewallRule -DisplayName $RuleName `
    -Direction Inbound -Protocol UDP -Program $realNode `
    -Action Allow -Profile Any -Enabled True | Out-Null
  Write-Host "    已创建规则 $RuleName（入站 UDP、任意端口、任意网络配置、按真实路径）" -ForegroundColor Green
}

# 顺带列出该 node 版本上其他入站规则，便于对照
Write-Host ''
Write-Host '[3] 现有相关规则（仅供参考）' -ForegroundColor Cyan
Get-NetFirewallRule -Direction Inbound -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -match 'node|seeder|p2p' } |
  ForEach-Object {
    $p = ($_ | Get-NetFirewallApplicationFilter).Program
    $proto = ($_ | Get-NetFirewallPortFilter).Protocol
    Write-Host ("    {0,-18} proto={1,-4} enabled={2,-5} program={3}" -f $_.DisplayName, $proto, $_.Enabled, $p)
  }

# ---------- 3.5 可选：放通本机服务端口（局域网访问页面 / RTMP / tracker 用）----------
if ($OpenServicePorts) {
  Write-Host ''
  Write-Host '[3.5] 本机服务端口（入站 TCP）' -ForegroundColor Cyan
  $ports = @(
    @{ Port = 1935; Name = 'p2p-live-rtmp-1935';  Desc = 'OBS 推流（home）' },
    @{ Port = 8000; Name = 'p2p-live-http-8000';  Desc = 'home HTTP 直出' },
    @{ Port = 3000; Name = 'p2p-live-api-3000';   Desc = 'server API / 镜像' },
    @{ Port = 8100; Name = 'p2p-live-track-8100'; Desc = 'wt-tracker 信令' },
    @{ Port = 8080; Name = 'p2p-live-web-8080';   Desc = 'web 本地预览' }
  )
  foreach ($p in $ports) {
    $exists = Get-NetFirewallRule -DisplayName $p.Name -ErrorAction SilentlyContinue
    if ($exists) {
      Write-Host ("    {0,-22} TCP/{1,-5} 已存在" -f $p.Name, $p.Port)
    } else {
      New-NetFirewallRule -DisplayName $p.Name -Direction Inbound -Protocol TCP `
        -LocalPort $p.Port -Action Allow -Profile Any -Enabled True | Out-Null
      Write-Host ("    {0,-22} TCP/{1,-5} 已放通（{2}）" -f $p.Name, $p.Port, $p.Desc) -ForegroundColor Green
    }
  }
}
# ---------- 4. 可选：全放行 UDP 的决定性测试 ----------
if ($TestAll) {
  Write-Host ''
  Write-Host '[4] 决定性测试：临时放行所有入站 UDP' -ForegroundColor Cyan
  Remove-NetFirewallRule -DisplayName $TestRuleName -ErrorAction SilentlyContinue
  New-NetFirewallRule -DisplayName $TestRuleName -Direction Inbound -Protocol UDP -Action Allow -Profile Any -Enabled True | Out-Null
  Write-Host "    已临时创建 $TestRuleName" -ForegroundColor Yellow
  Write-Host '    现在去重启 seeder，观察日志里 in- 会话：'
  Write-Host '      - 出现 `[in-xxxx] 连接状态: connected` ⇒ 防火墙就是元凶，本脚本第 2 步的规则已生效；'
  Write-Host '      - 仍是 `应答 offer 失败：等待入站通道超时` ⇒ 排除防火墙，转向 NAT / 打洞问题（需要 TURN 或单层 NAT）。'
  Write-Host ''
  Read-Host '    看完后按回车删除这条测试规则'
  Remove-NetFirewallRule -DisplayName $TestRuleName -ErrorAction SilentlyContinue
  Write-Host "    已删除 $TestRuleName" -ForegroundColor Green
}

Write-Host ''
Write-Host '完成。改动只影响本机防火墙，不影响已在运行的其它入站规则。' -ForegroundColor Green
