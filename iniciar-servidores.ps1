$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$apiDirectory = Join-Path $PSScriptRoot 'api'
$overlayDirectory = Join-Path $PSScriptRoot 'overlay'
$apiPort = 80
$overlayPort = 8080
$apiEnvFile = Join-Path $apiDirectory '.env'
$overlayEnvFile = Join-Path $overlayDirectory '.env'
if (Test-Path -LiteralPath $apiEnvFile) {
  foreach ($line in Get-Content -LiteralPath $apiEnvFile) {
    if ($line -match '^\s*PORT\s*=\s*(\d+)\s*(?:#.*)?$') {
      $apiPort = [int]$matches[1]
    }
  }
}
if (Test-Path -LiteralPath $overlayEnvFile) {
  foreach ($line in Get-Content -LiteralPath $overlayEnvFile) {
    if ($line -match '^\s*OVERLAY_PORT\s*=\s*(\d+)\s*(?:#.*)?$') {
      $overlayPort = [int]$matches[1]
    }
  }
}

$ports = @($apiPort, $overlayPort) | Sort-Object -Unique
foreach ($port in $ports) {
  $owners = @(
    Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique
  )
  foreach ($id in $owners) {
    Stop-Process -Id $id -Force
    Write-Host "Se cerró el proceso $id que ocupaba el puerto $port."
  }
}

$apiScript = Join-Path $apiDirectory 'server.js'
$overlayScript = Join-Path $overlayDirectory 'server.js'
$apiProcess = $null
$overlayProcess = $null
try {
  $apiProcess = Start-Process -FilePath 'node' -ArgumentList ('"' + $apiScript + '"') `
    -WorkingDirectory $apiDirectory -NoNewWindow -PassThru
  $overlayProcess = Start-Process -FilePath 'node' -ArgumentList ('"' + $overlayScript + '"') `
    -WorkingDirectory $overlayDirectory -NoNewWindow -PassThru

  $deadline = (Get-Date).AddSeconds(30)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    $listening = @(
      Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty LocalPort -Unique
    )
    if ($listening -contains $apiPort -and $listening -contains $overlayPort) {
      $ready = $true
      break
    }
    Start-Sleep -Milliseconds 500
  }

  if (-not $ready) {
    throw 'Los servidores no abrieron los puertos configurados dentro de 30 segundos.'
  }

  $apiUrl = "http://localhost:$apiPort/"
  $overlayUrl = "http://localhost:$overlayPort/"
  $chromePaths = @(
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  )
  $chrome = $chromePaths |
    Where-Object { $_ -and (Test-Path -LiteralPath $_) } |
    Select-Object -First 1
  if (-not $chrome) {
    $chromeCommand = Get-Command chrome.exe -ErrorAction SilentlyContinue
    if ($chromeCommand) {
      $chrome = $chromeCommand.Source
    }
  }

  if ($chrome) {
    Start-Process -FilePath $chrome -ArgumentList @('--new-window', $apiUrl, $overlayUrl)
  } else {
    Write-Warning 'Chrome no encontrado; se abrirán los dos enlaces en el navegador predeterminado.'
    Start-Process $apiUrl
    Start-Process $overlayUrl
  }

  Write-Host "API: $apiUrl"
  Write-Host "Menú de overlays: $overlayUrl"
  Write-Host 'Los dos servidores comparten esta consola. Pulsa Ctrl+C para detenerlos.'

  while ($true) {
    $apiRunning = Get-Process -Id $apiProcess.Id -ErrorAction SilentlyContinue
    $overlayRunning = Get-Process -Id $overlayProcess.Id -ErrorAction SilentlyContinue
    if (-not $apiRunning -or -not $overlayRunning) {
      break
    }
    Start-Sleep -Seconds 1
  }
} finally {
  foreach ($process in @($apiProcess, $overlayProcess)) {
    if ($process -and (Get-Process -Id $process.Id -ErrorAction SilentlyContinue)) {
      Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    }
  }
}
