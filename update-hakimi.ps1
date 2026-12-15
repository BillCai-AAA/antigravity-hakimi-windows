# Requires: 官方 Antigravity 已安装（常规构建只读官方目录；仅在用户确认传入 -OfficialInstaller 时运行官方安装器升级官方端）
# 独立副本默认位于 %LOCALAPPDATA%\Programs\antigravity-hakimi
param(
    [switch]$AutoRelaunch,
    [switch]$AllowMissingGate,
    [switch]$NoLaunch,
    [string]$ReadyFile = '',
    [string]$OfficialInstaller = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { $Host.UI.RawUI.WindowTitle = 'Antigravity 哈基米 · 自动同步升级' } catch {}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

$copyDir = if ($env:HAKIMI_COPY_DIR) { $env:HAKIMI_COPY_DIR } else { "$env:LOCALAPPDATA\Programs\antigravity-hakimi" }
$officialDir = if ($env:HAKIMI_OFFICIAL_DIR) { $env:HAKIMI_OFFICIAL_DIR } else { "$env:LOCALAPPDATA\Programs\antigravity" }
$dataDir = if ($env:HAKIMI_WIN_DATA) { $env:HAKIMI_WIN_DATA } else { "$env:APPDATA\Antigravity Hakimi" }
$statusFile = Join-Path $dataDir "update-status.json"

function Line($t) { Write-Host $t }
function Head($t) { Write-Host ("`n=== " + $t + " ===") -ForegroundColor Cyan }
function Good($t) { Write-Host ("[OK] " + $t) -ForegroundColor Green }
function Warn($t) { Write-Host ("[!]  " + $t) -ForegroundColor Yellow }

function Get-HakimiCopyProcesses() {
    $norm = $copyDir.TrimEnd('\') + '\'
    $normLower = $norm.ToLowerInvariant()
    try {
        return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
            $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($normLower)
        })
    } catch {
        # 枚举失败保守返回哨兵，避免误以为无进程运行
        return @('ENUM_FAILED')
    }
}

function Get-OfficialClientProcesses() {
    $norm = $officialDir.TrimEnd('\') + '\'
    $normLower = $norm.ToLowerInvariant()
    try {
        return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
            if (-not $_.ExecutablePath) { return $false }
            $ep = $_.ExecutablePath.ToLowerInvariant()
            if (-not $ep.StartsWith($normLower)) { return $false }
            $leaf = [System.IO.Path]::GetFileName($ep)
            return ($leaf -eq 'antigravity.exe' -or $leaf -eq 'language_server.exe')
        })
    } catch {
        return @('ENUM_FAILED')
    }
}

function Write-JsonNoBom([string]$Path, $Obj) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
    $json = ($Obj | ConvertTo-Json -Depth 4) + "`n"
    [System.IO.File]::WriteAllText($Path, $json, $utf8NoBom)
}

function Write-BlockedStatus([string]$TargetVersion, [string[]]$FailedItems, [string]$Reason) {
    try {
        Write-JsonNoBom $statusFile ([ordered]@{
            status        = "blocked"
            targetVersion = $TargetVersion
            failedAnchors = @($FailedItems)
            reason        = $Reason
            updatedAt     = (Get-Date).ToString("o")
        })
    } catch {
        Warn ("写入更新状态文件失败: " + $_.Exception.Message)
    }
}

function Write-NeedsConfirmStatus([string]$TargetVersion, [string]$Reason) {
    try {
        Write-JsonNoBom $statusFile ([ordered]@{
            status        = "needs-confirm"
            targetVersion = $TargetVersion
            failedAnchors = @("language_server.exe 账号校验补丁位置")
            reason        = $Reason
            updatedAt     = (Get-Date).ToString("o")
        })
    } catch {
        Warn ("写入待确认状态文件失败: " + $_.Exception.Message)
    }
}

function Clear-BlockedStatus() {
    try {
        if (Test-Path -LiteralPath $statusFile) {
            Remove-Item -LiteralPath $statusFile -Force -ErrorAction SilentlyContinue
        }
    } catch {}
}

function Relaunch-Hakimi() {
    $exe = Join-Path $copyDir "Antigravity.exe"
    if (-not (Test-Path -LiteralPath $exe)) { return }
    Good "正在重新启动 Antigravity 哈基米..."
    try {
        Start-Process -FilePath "explorer.exe" -ArgumentList ('"' + $exe + '"') | Out-Null
    } catch {
        Warn ("通过资源管理器启动失败: " + $_.Exception.Message)
    }
    Start-Sleep -Seconds 4
    $running = Get-HakimiCopyProcesses
    if ($running.Count -eq 0) {
        try { Start-Process -FilePath $exe -WorkingDirectory $copyDir | Out-Null } catch {}
    }
}

function Invoke-NodeStep([string[]]$NodeArgs) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & node @NodeArgs 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
    return [ordered]@{ Output = @($out); ExitCode = $code }
}

function Test-NodeVersionSufficient([string]$RawVersion) {
    if ($RawVersion -match 'v?(\d+)\.(\d+)\.(\d+)') {
        $maj = [int]$Matches[1]
        $min = [int]$Matches[2]
        $pat = [int]$Matches[3]
        if ($maj -gt 22) { return $true }
        if ($maj -eq 22 -and $min -gt 12) { return $true }
        if ($maj -eq 22 -and $min -eq 12 -and $pat -ge 0) { return $true }
    }
    return $false
}

function Invoke-NpmInstallDeps() {
    $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
    if (-not $npmCmd) {
        return [ordered]@{ Ok = $false; Detail = "未检测到 npm 命令，请重新安装 Node.js 22.12.0 及以上版本（勾选 npm）。" }
    }
    $lockFile = Join-Path $here "package-lock.json"
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if (Test-Path -LiteralPath $lockFile -PathType Leaf) {
            Line "正在执行 npm ci 安装构建依赖..."
            & $npmCmd.Source ci --no-audit --no-fund 2>&1 | ForEach-Object { Write-Host $_ }
            if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath (Join-Path $here "node_modules\@electron\asar\package.json") -PathType Leaf)) {
                return [ordered]@{ Ok = $true; Detail = "" }
            }
            Warn "npm ci 未成功，自动回退尝试 npm install..."
        }
        Line "正在执行 npm install 安装构建依赖..."
        & $npmCmd.Source install --no-audit --no-fund 2>&1 | ForEach-Object { Write-Host $_ }
        if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath (Join-Path $here "node_modules\@electron\asar\package.json") -PathType Leaf)) {
            return [ordered]@{ Ok = $true; Detail = "" }
        }
        return [ordered]@{ Ok = $false; Detail = "npm 安装失败（退出码 $LASTEXITCODE）。请检查网络连接或 npm 镜像/代理配置后，在本目录手动执行 npm install 重试。" }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Stop-Here([string]$t, [switch]$RelaunchOnFail) {
    Warn $t
    Write-Host ''
    try {
        $errLog = Join-Path $dataDir "last-update-error.txt"
        New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
        [System.IO.File]::WriteAllText($errLog, ("[" + (Get-Date).ToString("o") + "] " + $t + "`n"), $utf8NoBom)
    } catch {}
    if ($RelaunchOnFail) {
        Relaunch-Hakimi
    } elseif ($AutoRelaunch) {
        Start-Sleep -Seconds 5
    }
    exit 1
}

Head "Antigravity 哈基米 · 只读官方源同步与装配流程"

# 先校验 hakimi.js 与 Node 运行时（>= 22.12.0）确实可用，再发出 ReadyFile 握手通知主应用退出（P1-F）
if (-not (Test-Path -LiteralPath (Join-Path $here "hakimi.js") -PathType Leaf)) {
    Stop-Here "找不到 hakimi.js，已中止同步。"
}
$nodeCheck = Invoke-NodeStep @("--version")
if ($nodeCheck.ExitCode -ne 0) {
    Stop-Here "未检测到可用的 Node.js 运行时。请安装 Node.js 22.12.0 及以上版本（https://nodejs.org）后重试。"
}
$nodeVerStr = [string](($nodeCheck.Output | Where-Object { $_ } | Select-Object -First 1))
if (-not (Test-NodeVersionSufficient $nodeVerStr)) {
    Stop-Here ("当前 Node.js 版本为 " + ($nodeVerStr.Trim()) + "，低于最低要求 v22.12.0（@electron/asar 依赖要求）。请升级至 Node.js 22.12.0 及以上版本（https://nodejs.org）后重试。")
}
Good ("Node.js 版本校验通过：" + $nodeVerStr.Trim())

# 新用户首次克隆后自动检查并补装 @electron/asar 依赖（绝不误写 update-status.json 锚点损坏记录）
$asarPkg = Join-Path $here "node_modules\@electron\asar\package.json"
if (-not (Test-Path -LiteralPath $asarPkg -PathType Leaf)) {
    Head "0/3 首次运行：自动安装构建依赖 (@electron/asar)"
    $depRes = Invoke-NpmInstallDeps
    if (-not $depRes.Ok) {
        Stop-Here ("自动安装构建依赖失败：" + $depRes.Detail)
    }
    Good "构建依赖 @electron/asar 已就绪"
}

if ($ReadyFile) {
    try { [System.IO.File]::WriteAllText($ReadyFile, "ready", $utf8NoBom) } catch {}
}

if ($AutoRelaunch) {
    $waitSec = 0
    while ($waitSec -lt 30) {
        $procs = Get-HakimiCopyProcesses
        if ($procs.Count -eq 0) { break }
        if ($waitSec -eq 0) { Line "正在等待哈基米副本进程退出以释放文件..." }
        Start-Sleep -Seconds 1
        $waitSec++
    }
}

$stillRunning = Get-HakimiCopyProcesses
if ($stillRunning.Count -gt 0) {
    if ($stillRunning[0] -eq 'ENUM_FAILED') {
        Stop-Here "无法确认哈基米副本进程状态，请确认哈基米已完全退出后重试。"
    }
    Stop-Here "哈基米副本正在运行。请先完全退出（含任务栏托盘图标），再重新运行本脚本（不影响独立运行的官方版）。"
}
Good "哈基米副本未运行"

if ($OfficialInstaller) {
    Head "0.5/3 运行已确认的官方安装包更新本机官方客户端"
    if (-not (Test-Path -LiteralPath $OfficialInstaller -PathType Leaf) -or ($OfficialInstaller -notmatch '\.exe$')) {
        Stop-Here ("找不到有效的官方安装包：" + $OfficialInstaller) -RelaunchOnFail:$AutoRelaunch
    }
    $offProcs = Get-OfficialClientProcesses
    if ($offProcs.Count -gt 0) {
        if ($offProcs[0] -eq 'ENUM_FAILED') {
            Stop-Here "无法确认官方 Antigravity 客户端进程状态，请先关闭官方客户端后重试。" -RelaunchOnFail:$AutoRelaunch
        }
        Stop-Here "检测到本机官方 Antigravity 客户端正在运行，请先完全退出官方客户端后再重试升级。" -RelaunchOnFail:$AutoRelaunch
    }
    Line ("正在执行官方安装包：" + (Split-Path -Leaf $OfficialInstaller))
    $instProc = Start-Process -FilePath $OfficialInstaller -ArgumentList '/S' -Wait -PassThru
    if ($instProc.ExitCode -ne 0) {
        Stop-Here ("官方安装包执行失败（退出码 " + $instProc.ExitCode + "），旧版哈基米副本未改动。") -RelaunchOnFail:$AutoRelaunch
    }
    Start-Sleep -Seconds 2
    Good "官方客户端已升级完成，开始检测注入锚点与账号补丁"
}

Head "1/3 检查官方版本与注入锚点（只读官方目录）"
$checkRes = Invoke-NodeStep @("hakimi.js", "check")
$checkRes.Output | ForEach-Object { Write-Host $_ }

$officialVer = "unknown"
$inAnchors = $false
$failedAnchors = @()
$planGateMissing = $false
foreach ($line in $checkRes.Output) {
    $s = [string]$line
    if ($s -match "^===\s*2\.\s*anchors") { $inAnchors = $true; continue }
    if ($s -match "^===\s*[013-9]\." -or $s -match "^===\s*verdict") { $inAnchors = $false }
    if ($s -match "official install version:\s*(\S+)") {
        $officialVer = $Matches[1]
    }
    if ($inAnchors -and $s -match "\[!!\]\s*(.+?)(?:\s*<--|$)") {
        $failedAnchors += $Matches[1].Trim()
    }
    if ($s -match "PLAN_GATE:\s*missing") {
        $planGateMissing = $true
    }
}

if ($checkRes.ExitCode -ne 0) {
    if ($failedAnchors.Count -eq 0) {
        $failedAnchors = @("注入锚点结构发生变化或官方目录未就绪")
    }
    $reasonText = "官方版本 v$officialVer 检查未通过（未通过项：" + ($failedAnchors -join "；") + "），已保留当前可用版本。"
    Write-BlockedStatus -TargetVersion $officialVer -FailedItems $failedAnchors -Reason $reasonText
    Stop-Here "锚点检查未通过：已记录阻塞状态，旧版哈基米未改动且可继续使用。" -RelaunchOnFail:$AutoRelaunch
}

$allowGate = [bool]$AllowMissingGate
if ($planGateMissing -and -not $allowGate) {
    $gateReason = "官方 v$officialVer 的账号校验代码结构变了：找不到可以打补丁的位置。照常安装的话，新版将保留官方原始校验逻辑。"
    Write-NeedsConfirmStatus -TargetVersion $officialVer -Reason $gateReason
    Warn $gateReason
    if ($AutoRelaunch) {
        Stop-Here "已停止：没有改动任何文件。请在应用窗口里确认后再重新同步。" -RelaunchOnFail
    }
    $answer = Read-Host "是否照常装配（保留新版本但不打账号补丁）？输入 y 继续，直接回车停止"
    if ($answer -notmatch '^(y|yes|是|继续)$') {
        Stop-Here "已停止：没有改动任何文件，当前版本继续可用。"
    }
    $allowGate = $true
    Write-Host "已确认：照常装配。"
}

Head "2/3 构建增强包"
$buildArgs = @("hakimi.js", "build")
if ($allowGate) { $buildArgs += "--allow-missing-gate" }
$buildRes = Invoke-NodeStep $buildArgs
$buildRes.Output | ForEach-Object { Write-Host $_ }
if ($buildRes.ExitCode -ne 0) {
    Write-BlockedStatus -TargetVersion $officialVer -FailedItems @("构建阶段 (hakimi.js build) 失败") -Reason "官方版本 v$officialVer 构建失败，旧版哈基米副本未改动。"
    Stop-Here "构建失败，已安装的旧版哈基米副本未改动。" -RelaunchOnFail:$AutoRelaunch
}

Head "3/3 暂存校验与原子装配（旧副本完整保留）"
$installArgs = @("hakimi.js", "install")
if ($allowGate) { $installArgs += "--allow-missing-gate" }
$installRes = Invoke-NodeStep $installArgs
$installRes.Output | ForEach-Object { Write-Host $_ }
if ($installRes.ExitCode -ne 0) {
    Write-BlockedStatus -TargetVersion $officialVer -FailedItems @("装配阶段 (hakimi.js install) 失败") -Reason "官方版本 v$officialVer 装配未完成，原有副本已保留或回退。"
    Stop-Here "装配失败。原有副本已自动保留，或可从 antigravity-hakimi.bak-* 恢复。" -RelaunchOnFail:$AutoRelaunch
}

Clear-BlockedStatus

Head "完成"
if ($NoLaunch) {
    Good "用桌面图标「Antigravity 哈基米」启动即可。"
} else {
    Relaunch-Hakimi
    Good "已自动启动「Antigravity 哈基米」（后续也可直接从桌面图标打开）。"
}
Write-Host ''
