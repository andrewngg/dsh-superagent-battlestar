#requires -Version 5.1
<#
.SYNOPSIS
  在编码机/工作机本机重启 BattleStar 设备代理（device-agent/agent.js），用于旧代理不响应 Hub 的
  restart_agent 指令时的一次性手动重启。

.DESCRIPTION
  旧版本设备代理进程不认识 restart_agent 命令，且 Hub 只能通过心跳下发指令、无法远程执行命令，
  所以必须在「那台机器」上手动重启。本脚本自动做三件事，避免手抄一长串启动参数：
  1) 从 Win32_Process 里找出命令行匹配 device-agent/agent.js 的 node 进程（排除 Hub 本身）；
  2) 记录它的完整命令行与工作目录，用 Stop-Process -Force 结束（硬杀不会触发优雅注销，
     设备令牌保留在 %USERPROFILE%\.super-butler 的状态文件里，重启后直接复用，不用重新加入）；
  3) 用同样的 node.exe、同样的参数与工作目录后台拉起新进程，把 stdout/stderr 写入 %TEMP% 日志。

  默认只列出现状（-List 行为），加 -Restart 才真正重启；这样在错误的机器上运行也不会误杀。
  也可以先用 -WhatIf 看将要结束/启动什么。

.PARAMETER Match
  进程命令行匹配的正则，默认匹配 device-agent[\\/]agent.js。

.PARAMETER DeviceName
  只重启名字包含该片段的设备（按命令行里的 --name 值匹配），多设备同机时用。

.PARAMETER List
  只列出匹配的代理进程，不重启（默认行为）。

.PARAMETER Restart
  真正执行「结束旧进程 → 用相同参数启动新进程」。

.EXAMPLE
  # 在 G.Designer 那台机器上先看看将影响哪个进程
  powershell -ExecutionPolicy Bypass -File scripts\restart-device-agent.ps1 -List

.EXAMPLE
  # 确认无误后重启
  powershell -ExecutionPolicy Bypass -File scripts\restart-device-agent.ps1 -Restart

.EXAMPLE
  # 同一台机器跑了多个代理时，只重启其中一个
  powershell -ExecutionPolicy Bypass -File scripts\restart-device-agent.ps1 -Restart -DeviceName "ComfyUI"
#>
param(
  [string]$Match = 'device-agent[\\/]agent\.js',
  [string]$DeviceName = '',
  [switch]$List,
  [switch]$Restart,
  [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'

function Split-CommandLine([string]$line) {
  $tokens = New-Object System.Collections.Generic.List[string]
  $current = ''
  $inQuotes = $false
  foreach ($ch in $line.ToCharArray()) {
    if ($ch -eq '"') {
      $inQuotes = -not $inQuotes
      continue
    }
    if (-not $inQuotes -and ($ch -eq ' ' -or $ch -eq "`t")) {
      if ($current.Length -gt 0) {
        $tokens.Add($current)
        $current = ''
      }
      continue
    }
    $current += $ch
  }
  if ($current.Length -gt 0) { $tokens.Add($current) }
  return ,$tokens
}

function Quote-Arg([string]$value) {
  if ($value -match '\s') { return '"' + $value + '"' }
  return $value
}

function Get-RawNodeProcesses {
  # 首选 CIM；某些受限环境（沙箱/精简系统）会拒绝 CIM 资源，退回 wmic。
  try {
    return @(Get-CimInstance Win32_Process -Filter "name='node.exe'" |
      ForEach-Object { [pscustomobject]@{ CommandLine = $_.CommandLine; ProcessId = $_.ProcessId; WorkingDirectory = $_.WorkingDirectory } })
  } catch {
    Write-Host ("CIM 不可用（{0}），改用 wmic…" -f $_.Exception.Message) -ForegroundColor DarkYellow
  }
  try {
    $csv = & wmic process where "name='node.exe'" get CommandLine,ProcessId,WorkingDirectory /format:csv 2>$null
    return @($csv | ConvertFrom-Csv | Where-Object { $_.CommandLine } |
      ForEach-Object { [pscustomobject]@{ CommandLine = $_.CommandLine; ProcessId = [int]$_.ProcessId; WorkingDirectory = $_.WorkingDirectory } })
  } catch {
    Write-Host '无法枚举 node 进程：CIM 与 wmic 都被拒绝（常见于受限沙箱/精简系统）。' -ForegroundColor Yellow
    Write-Host '请改用「管理员 PowerShell」重跑本脚本，或手动三步：' -ForegroundColor Yellow
    Write-Host '  1) Get-CimInstance Win32_Process -Filter "name=''node.exe''" | Where-Object { $_.CommandLine -match ''device-agent/agent.js'' } | Select-Object ProcessId, CommandLine' -ForegroundColor DarkGray
    Write-Host '  2) Stop-Process -Id <上面查到的 PID> -Force' -ForegroundColor DarkGray
    Write-Host '  3) 用第 1 步打印的完整命令行（cd 到同一工作目录）重新运行 node' -ForegroundColor DarkGray
    exit 2
  }
}

function Get-AgentProcesses {
  Get-RawNodeProcesses |
    Where-Object { $_.CommandLine -and $_.CommandLine -match $Match -and $_.CommandLine -notmatch 'hub[\\/]server\.js' } |
    ForEach-Object {
      $tokens = Split-CommandLine $_.CommandLine
      $deviceName = ''
      for ($i = 0; $i -lt $tokens.Count - 1; $i += 1) {
        if ($tokens[$i] -eq '--name') { $deviceName = $tokens[$i + 1] }
      }
      [pscustomobject]@{
        ProcessId = $_.ProcessId
        DeviceName = $deviceName
        NodeExe = if ($tokens.Count -gt 0) { $tokens[0] } else { '' }
        Arguments = if ($tokens.Count -gt 1) { ($tokens[1..($tokens.Count - 1)] | ForEach-Object { Quote-Arg $_ }) -join ' ' } else { '' }
        WorkingDirectory = $_.WorkingDirectory
        ScriptPath = ($tokens | Where-Object { $_ -match $Match } | Select-Object -First 1)
        CommandLine = $_.CommandLine
      }
    }
}

$processes = @(Get-AgentProcesses)
if ($DeviceName) {
  $processes = @($processes | Where-Object { $_.CommandLine -match [regex]::Escape($DeviceName) })
}

if (-not $processes) {
  Write-Host "没有找到命令行匹配 '$Match' 的 node 代理进程。" -ForegroundColor Yellow
  Write-Host '如果代理已停止，直接用原来的启动命令重新运行即可（例如：' -NoNewline
  Write-Host 'node device-agent/agent.js --hub http://127.0.0.1:7317 --config <config.json>）' -ForegroundColor DarkGray
  exit 0
}

Write-Host ("找到 {0} 个设备代理进程：" -f $processes.Count) -ForegroundColor Cyan
foreach ($proc in $processes) {
  $name = if ($proc.DeviceName) { $proc.DeviceName } else { '(未指定 --name)' }
  Write-Host ("  PID {0}  {1}" -f $proc.ProcessId, $name)
  Write-Host ("    脚本：{0}" -f $proc.ScriptPath) -ForegroundColor DarkGray
  Write-Host ("    工作目录：{0}" -f $proc.WorkingDirectory) -ForegroundColor DarkGray
}

if ($List -or -not $Restart) {
  if (-not $Restart) {
    Write-Host ''
    Write-Host '这是只读模式；确认影响范围后加 -Restart 才会真正重启。' -ForegroundColor Yellow
  }
  exit 0
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
foreach ($proc in $processes) {
  $workDir = $proc.WorkingDirectory
  if (-not $workDir -and $proc.ScriptPath) {
    # 兜底：<repo>/device-agent/agent.js → <repo>
    $workDir = Split-Path -Parent (Split-Path -Parent $proc.ScriptPath)
  }
  if (-not $workDir -or -not (Test-Path -LiteralPath $workDir)) {
    Write-Host ("PID {0}: 拿不到工作目录，跳过（请手动重启）" -f $proc.ProcessId) -ForegroundColor Yellow
    continue
  }
  $logBase = Join-Path $env:TEMP ("butler-agent-$stamp-" + $proc.ProcessId)
  $outLog = $logBase + '.out.log'
  $errLog = $logBase + '.err.log'

  if ($WhatIf) {
    Write-Host ("[WhatIf] 结束 PID {0}，然后用 {1} 在 {2} 下启动：{3}" -f $proc.ProcessId, $proc.NodeExe, $workDir, $proc.Arguments) -ForegroundColor Cyan
    continue
  }

  Write-Host ("结束 PID {0}（硬杀，不会触发注销，令牌保留）…" -f $proc.ProcessId)
  try {
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop
  } catch {
    Write-Host ("  结束失败：{0}" -f $_.Exception.Message) -ForegroundColor Yellow
    continue
  }
  Start-Sleep -Seconds 2

  try {
    $newProc = Start-Process -FilePath $proc.NodeExe -ArgumentList $proc.Arguments `
      -WorkingDirectory $workDir -WindowStyle Hidden `
      -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
    Write-Host ("  新代理已启动：PID {0}，日志 {1}" -f $newProc.Id, $outLog) -ForegroundColor Green
  } catch {
    Write-Host ("  启动失败：{0}" -f $_.Exception.Message) -ForegroundColor Red
    Write-Host ("  原命令（可在该目录下手动运行）：{0} {1}" -f $proc.NodeExe, $proc.Arguments) -ForegroundColor Yellow
  }
}

Write-Host ''
Write-Host '重启后到 Hub 那台机器上确认（30 秒内应看到该设备重新在线、uptime 归零）：' -ForegroundColor Cyan
Write-Host '  node scripts/watch-coding-machine.js --once --all'
