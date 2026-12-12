#requires -Version 5.1
<#
.SYNOPSIS
  等待当前运行中的任务结束 → 重启 Hub → 让所有在线设备代理重启以加载新代码。

.DESCRIPTION
  用于代码发版后把 hub/lib/*.js、device-agent/* 的改动真正生效：
  1) 轮询快照，等 `-WaitTaskId` 指定的任务离开 running（Hub 重启会取消正在跑的任务）；
  2) 用端口反查 Hub 进程并结束（taskkill 在沙箱里会被拒绝，这里用 .NET Kill）；
  3) Start-Process 带日志重定向启动 hub/server.js（避免继承已断开的 stdio 导致 POST 挂起）；
  4) 等 /api/health 通过后，对所有在线设备 POST /api/devices/:id/restart-agent。

  管理员令牌从 hub/data/state.json 读取（不打印）。
#>
param(
  [string]$WaitTaskId = '',
  [int]$WaitTimeoutSec = 1800,
  [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
  [int]$Port = 7317
)

$ErrorActionPreference = 'Stop'
$logDir = Join-Path $RepoRoot 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$outLog = Join-Path $logDir ("hub-$stamp.out.log")
$errLog = Join-Path $logDir ("hub-$stamp.err.log")
$selfLog = Join-Path $logDir ("deploy-$stamp.log")

function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Message
  Write-Host $line
  Add-Content -LiteralPath $selfLog -Value $line -Encoding UTF8
}

$statePath = Join-Path $RepoRoot 'hub\data\state.json'
$state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
$token = $state.adminToken
if (-not $token) { throw "state.json 里没有 adminToken" }
$headers = @{ 'x-butler-token' = $token }

function Invoke-Hub([string]$Path, [string]$Method = 'GET', $Body = $null) {
  $params = @{ Uri = "http://127.0.0.1:$Port$Path"; Method = $Method; Headers = $headers; TimeoutSec = 10 }
  if ($null -ne $Body) {
    $params.Body = ($Body | ConvertTo-Json -Depth 5)
    $params.ContentType = 'application/json'
  }
  Invoke-RestMethod @params
}

if ($WaitTaskId) {
  $deadline = (Get-Date).AddSeconds($WaitTimeoutSec)
  while ($true) {
    try {
      $task = Invoke-Hub "/api/tasks/$WaitTaskId"
      $status = $task.task.status
      Write-Log "等待任务 $WaitTaskId 结束（当前 $status）"
      if ($status -ne 'running' -and $status -ne 'assigned' -and $status -ne 'waiting') { break }
    } catch {
      Write-Log "查询任务失败（Hub 可能已停止）：$($_.Exception.Message)"
    }
    if ((Get-Date) -gt $deadline) {
      Write-Log '等待超时，放弃重启（任务仍在跑，避免中断）'
      exit 2
    }
    Start-Sleep -Seconds 20
  }
}

$lockPath = Join-Path $RepoRoot 'hub\data\hub.lock.json'
$procId = 0
if (Test-Path -LiteralPath $lockPath) {
  try {
    $lock = Get-Content -LiteralPath $lockPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($lock.pid) { $procId = [int]$lock.pid }
  } catch {
    Write-Log "读取锁文件失败：$($_.Exception.Message)"
  }
}
if ($procId -le 0) {
  # 沙箱里 Get-NetTCPConnection 可能被拒绝，拿不到端口占用就当作没有进程，交给新进程自己报错。
  try {
    $conn = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop | Select-Object -First 1
    if ($conn) { $procId = [int]$conn.OwningProcess }
  } catch {
    Write-Log "端口反查不可用（$($_.Exception.Message)）"
  }
}
if ($procId -gt 0) {
  $killed = $false
  try {
    $oldProc = [System.Diagnostics.Process]::GetProcessById($procId)
    if (-not $oldProc.HasExited) {
      Write-Log "结束旧 Hub 进程 $procId"
      $oldProc.Kill()
      $oldProc.WaitForExit(10000) | Out-Null
      $killed = $true
    }
  } catch {
    Write-Log "结束进程 $procId 失败：$($_.Exception.Message)"
  }
  if ($killed) {
    Start-Sleep -Seconds 2
    Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
  }
} else {
  Write-Log "没有发现运行中的 Hub 进程，直接启动"
}

$node = (Get-Command node -ErrorAction Stop).Source
$arguments = @('hub/server.js')
$proc = Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $RepoRoot `
  -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
Write-Log "新 Hub 已启动：PID $($proc.Id)，日志 $outLog"

$deadline = (Get-Date).AddSeconds(60)
$healthy = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 5
    if ($h.ok) { $healthy = $true; break }
  } catch { }
}
if (-not $healthy) {
  Write-Log 'Hub 健康检查失败，请查看日志'
  exit 1
}
Write-Log "Hub 健康检查通过（$($h.version)）"

Start-Sleep -Seconds 3
$snapshot = Invoke-Hub '/api/snapshot?limit=1'
$online = @($snapshot.devices | Where-Object { $_.online })
Write-Log "在线设备 $($online.Count) 台，下发 restart_agent"
foreach ($device in $online) {
  try {
    $r = Invoke-Hub "/api/devices/$($device.id)/restart-agent" 'POST' @{}
    Write-Log "  $($device.name)（$($device.id)）→ $($r.ok) $($r.commandId)"
  } catch {
    Write-Log "  $($device.name) 失败：$($_.Exception.Message)"
  }
}

Write-Log '完成'
