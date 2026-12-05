# cleanup-orphans.ps1 —— 孤儿 TS 安全清理（来源：M1-C-解答.md §十，按本机路径适配）
# 用途：清理 home/html/hls 中「未被任何播放列表引用 且 修改时间早于保护期」的历史分片。
# 执行纪律（M1-C-解答 §十）：
#   1. 首次必须保持 $DryRun = $true（只预览不删除）；
#   2. 核对候选清单无误、直播正常、无上传任务引用候选文件后，才改 $DryRun = $false 执行；
#   3. 停止同步器后执行更稳妥（避免清到上传队列引用的文件）。

# HLS 流目录（本机试验机实际路径）
$Root = "X:\@DS 开发\livejs\lab\home\html\hls\jakEa6sUOi"

# 首次必须保持 true，只预览，不删除
$DryRun = $true

# 最近 120 秒内修改的文件不清理（删除保护期，裁决 P12）
$ProtectSeconds = 120

$Root = [System.IO.Path]::GetFullPath($Root)
$RootPrefix = $Root.TrimEnd('\') + '\'

if (-not (Test-Path -LiteralPath $Root -PathType Container)) {
    throw "HLS 目录不存在：$Root"
}

# 收集目录中所有 M3U8
$Playlists = Get-ChildItem -LiteralPath $Root -Filter "*.m3u8" -File -Recurse

# 收集所有播放列表引用的 TS
$ReferencedFiles = [System.Collections.Generic.HashSet[string]]::new(
    [System.StringComparer]::OrdinalIgnoreCase
)

foreach ($Playlist in $Playlists) {
    $PlaylistDir = $Playlist.DirectoryName

    $Lines = Get-Content -LiteralPath $Playlist.FullName

    foreach ($Line in $Lines) {
        $Entry = $Line.Trim()

        if ([string]::IsNullOrWhiteSpace($Entry)) {
            continue
        }

        if ($Entry.StartsWith("#")) {
            continue
        }

        # 去除 URL 查询参数和片段
        $Entry = ($Entry -split '[?#]', 2)[0]

        if ([string]::IsNullOrWhiteSpace($Entry)) {
            continue
        }

        # 只处理 TS 文件引用
        if ([System.IO.Path]::GetExtension($Entry) -ne ".ts") {
            continue
        }

        $Entry = [System.Uri]::UnescapeDataString($Entry)
        $Entry = $Entry.Replace('/', '\')

        if ([System.IO.Path]::IsPathRooted($Entry)) {
            $TargetPath = [System.IO.Path]::GetFullPath($Entry)
        }
        else {
            $TargetPath = [System.IO.Path]::GetFullPath(
                (Join-Path $PlaylistDir $Entry)
            )
        }

        # 防止路径逃逸到 HLS 目录之外
        if (-not $TargetPath.StartsWith(
            $RootPrefix,
            [System.StringComparison]::OrdinalIgnoreCase
        )) {
            continue
        }

        [void]$ReferencedFiles.Add($TargetPath)
    }
}

$Cutoff = (Get-Date).AddSeconds(-$ProtectSeconds)

# 只检查未被任何播放列表引用的 TS
$Candidates = Get-ChildItem -LiteralPath $Root -Filter "*.ts" -File -Recurse |
    Where-Object {
        $FullPath = [System.IO.Path]::GetFullPath($_.FullName)

        (-not $ReferencedFiles.Contains($FullPath)) -and
        ($_.LastWriteTime -lt $Cutoff)
    }

Write-Host "扫描目录：$Root"
Write-Host "播放列表数量：$($Playlists.Count)"
Write-Host "已引用 TS 数量：$($ReferencedFiles.Count)"
Write-Host "候选清理文件数：$($Candidates.Count)"

$Candidates |
    Select-Object FullName, Length, LastWriteTime |
    Format-Table -AutoSize

if ($DryRun) {
    Write-Host "当前为预览模式，没有删除任何文件。"
}
else {
    foreach ($File in $Candidates) {
        Remove-Item -LiteralPath $File.FullName -ErrorAction Stop
    }

    Write-Host "清理完成。"
}
