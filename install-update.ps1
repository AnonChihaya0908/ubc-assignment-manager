param(
  [Parameter(Mandatory=$true)][string]$Archive,
  [Parameter(Mandatory=$true)][string]$AppDirectory,
  [Parameter(Mandatory=$true)][string]$StageDirectory,
  [Parameter(Mandatory=$true)][string]$Version,
  [Parameter(Mandatory=$true)][int]$ParentPid,
  [string]$HealthUrl = 'http://127.0.0.1:43873/api/state',
  [int]$HealthAttempts = 30,
  [switch]$Launch
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$product = 'UBC作业管理工具'
$appRoot = [IO.Path]::GetFullPath($AppDirectory).TrimEnd('\')
$stageRoot = [IO.Path]::GetFullPath($StageDirectory).TrimEnd('\')
$updatesRoot = [IO.Path]::GetFullPath((Split-Path -Parent $stageRoot)).TrimEnd('\')
$attempt = Split-Path -Leaf $stageRoot
$resultPath = Join-Path $updatesRoot 'last-update.json'
$readyPath = Join-Path $stageRoot 'ready'
$applyPath = Join-Path $stageRoot 'apply'
$backup = Join-Path $appRoot ".update-backup-$attempt"
$extracted = Join-Path $stageRoot 'extracted'
$folders = @('lib', 'public', 'runtime')
$files = @("$product.exe", "卸载 $product.exe", 'app.js', 'notify.ps1', 'tray.ps1', 'README.md', 'package.json', 'install-update.ps1')
$backedUp = @()
$replacing = @()
$backupCreated = $false
$keepBackup = $false
$parentExited = $false
$newProcess = $null

function Assert-Child([string]$parent, [string]$target) {
  $full = [IO.Path]::GetFullPath($target)
  if (-not $full.StartsWith($parent + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "目标路径超出允许范围：$full"
  }
  return $full
}

function Write-Result([string]$state, [string]$detail) {
  $data = @{
    state = $state; version = $Version; detail = $detail; attempt = $attempt
    appDirectory = $appRoot; at = (Get-Date).ToUniversalTime().ToString('o')
  } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($resultPath, $data)
}

function Quote-Argument([string]$value) {
  # Start-Process joins the argument list into a Windows command line.
  return '"' + $value + '"'
}

function Start-App {
  $runtime = Assert-Child $appRoot (Join-Path $appRoot 'runtime\node.exe')
  $script = Assert-Child $appRoot (Join-Path $appRoot 'app.js')
  $arguments = @((Quote-Argument $script))
  if ($env:PRAIRIELEARN_NO_OPEN -eq '1') { $arguments += '--no-open' }
  Start-Process -FilePath $runtime -ArgumentList $arguments -WorkingDirectory $appRoot -WindowStyle Hidden -PassThru
}

if ($appRoot -eq [IO.Path]::GetPathRoot($appRoot).TrimEnd('\') -or $attempt -notmatch '^download-[a-zA-Z0-9-]+$') {
  throw '更新路径无效。'
}
if ($stageRoot -eq $appRoot -or $stageRoot.StartsWith($appRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $appRoot.StartsWith($stageRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw '暂存目录和应用目录必须独立。' }
Assert-Child $updatesRoot $stageRoot | Out-Null

if ($Launch) {
  try {
    $arguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', (Quote-Argument $PSCommandPath), '-Archive', (Quote-Argument $Archive),
      '-AppDirectory', (Quote-Argument $appRoot), '-StageDirectory', (Quote-Argument $stageRoot),
      '-Version', (Quote-Argument $Version), '-ParentPid', $ParentPid,
      '-HealthUrl', (Quote-Argument $HealthUrl), '-HealthAttempts', $HealthAttempts)
    $powerShell = Join-Path $PSHOME 'powershell.exe'
    $worker = Start-Process -FilePath $powerShell -ArgumentList $arguments -WorkingDirectory $updatesRoot -WindowStyle Hidden -PassThru
    $deadline = (Get-Date).AddSeconds(35)
    while (-not $worker.HasExited -and (Get-Date) -lt $deadline) {
      if (Test-Path -LiteralPath $readyPath -PathType Leaf) { exit 0 }
      Start-Sleep -Milliseconds 100
    }
    if (-not $worker.HasExited) {
      $worker.Kill()
      $worker.WaitForExit()
      Write-Result 'failed' '等待更新安装程序确认超时。请重试，或手动更新。'
    }
  } catch {
    Write-Result 'failed' ("无法启动更新安装程序。" + $_.Exception.Message)
  }
  exit 1
}

try {
  if (-not (Test-Path -LiteralPath $appRoot -PathType Container)) { throw '应用目录不存在。' }
  $archivePath = Assert-Child $stageRoot $Archive
  if (-not (Test-Path -LiteralPath $archivePath -PathType Leaf)) { throw '更新包不存在。' }
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw '目标版本号无效。' }
  if ($HealthUrl -notmatch '^http://127\.0\.0\.1:\d+/api/state$' -or $HealthAttempts -lt 1 -or $HealthAttempts -gt 30) { throw '健康检查参数无效。' }

  $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
  [IO.Directory]::CreateDirectory($extracted) | Out-Null
  $zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
  try {
    $total = [long]0
    $prefix = "$product/"
    foreach ($entry in $zip.Entries) {
      $entryName = $entry.FullName.Replace('\', '/')
      if (-not $entryName.StartsWith($prefix, [StringComparison]::Ordinal) -or
          $entryName -match '(^|/)\.\.(/|$)' -or $entryName.Contains(':') -or
          $entryName -match '/\.local-data(/|$)') { throw '更新包包含不允许的路径。' }
      $relative = $entryName.Substring($prefix.Length)
      if ($relative -and -not ($files -contains $relative) -and
          -not ($relative -match '^(lib|public|runtime)/')) { throw '更新包包含未预期的文件。' }
      $total += $entry.Length
      if ($total -gt 500MB) { throw '更新包解压后过大。' }
    }
  } finally { $zip.Dispose() }
  [IO.Compression.ZipFile]::ExtractToDirectory($archivePath, $extracted)
  $source = Assert-Child $extracted (Join-Path $extracted $product)
  foreach ($item in $folders + $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $source $item))) { throw "更新包缺少 $item。" }
  }
  $manifest = Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw | ConvertFrom-Json
  if ($manifest.version -ne $Version) { throw '更新包版本与 GitHub Release 不一致。' }

  [IO.File]::WriteAllText($readyPath, '')
  $deadline = (Get-Date).AddSeconds(15)
  while (-not (Test-Path -LiteralPath $applyPath -PathType Leaf)) {
    if ((Get-Date) -ge $deadline) { throw '旧版应用未确认安装，更新已取消。' }
    Start-Sleep -Milliseconds 100
  }
  if ($parent -and -not $parent.WaitForExit(40000)) { throw '旧版应用未退出，安装已取消。' }
  $parentExited = $true
  Assert-Child $appRoot $backup | Out-Null
  if (Test-Path -LiteralPath $backup) { throw '应用目录已有本次更新的备份。请重试。' }
  [IO.Directory]::CreateDirectory($backup) | Out-Null
  $backupCreated = $true
  foreach ($item in $folders + $files) {
    $original = Assert-Child $appRoot (Join-Path $appRoot $item)
    $saved = Assert-Child $backup (Join-Path $backup $item)
    if (Test-Path -LiteralPath $original) {
      Move-Item -LiteralPath $original -Destination $saved
      $backedUp += $item
    }
  }
  foreach ($item in $folders + $files) {
    $destination = Assert-Child $appRoot (Join-Path $appRoot $item)
    $replacing += $item
    Copy-Item -LiteralPath (Join-Path $source $item) -Destination $destination -Recurse
  }
  $newProcess = Start-App
  $ready = $false
  for ($i = 0; $i -lt $HealthAttempts; $i++) {
    Start-Sleep -Seconds 1
    if ($newProcess.HasExited) { break }
    try {
      $state = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
      if ($state.version -eq $Version) { $ready = $true; break }
    } catch { }
  }
  if (-not $ready) { throw '新版应用未能启动。' }
  Write-Result 'success' "已更新到 $Version。"
} catch {
  $detail = $_.Exception.Message
  try {
    if ($newProcess -and -not $newProcess.HasExited) {
      $newProcess.Kill()
      if (-not $newProcess.WaitForExit(8000)) { throw '新版应用未能关闭。' }
    }
    foreach ($item in $replacing) {
      $original = Assert-Child $appRoot (Join-Path $appRoot $item)
      if (Test-Path -LiteralPath $original) { Remove-Item -LiteralPath $original -Recurse -Force }
    }
    foreach ($item in $backedUp) {
      $original = Assert-Child $appRoot (Join-Path $appRoot $item)
      $saved = Assert-Child $backup (Join-Path $backup $item)
      Move-Item -LiteralPath $saved -Destination $original
    }
    if ($parentExited) { $detail += ' 已恢复旧版。' }
  } catch {
    $keepBackup = $true
    $detail += " 恢复旧版失败，备份位置：$backup。原因：$($_.Exception.Message)"
  }
  Write-Result 'failed' $detail
  if ($parentExited -and -not $keepBackup) {
    try { Start-App | Out-Null }
    catch {
      Write-Result 'failed' ($detail + ' 旧版未能自动打开，请从应用目录启动。')
    }
  }
} finally {
  if ($backupCreated -and -not $keepBackup -and (Test-Path -LiteralPath $backup -PathType Container)) {
    $backupPath = Assert-Child $appRoot $backup
    Remove-Item -LiteralPath $backupPath -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $stageRoot -PathType Container) {
    $completedStage = Assert-Child $updatesRoot $stageRoot
    Remove-Item -LiteralPath $completedStage -Recurse -Force -ErrorAction SilentlyContinue
  }
}
