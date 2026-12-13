param(
  [Parameter(Mandatory=$true)][string]$Url,
  [Parameter(Mandatory=$true)][string]$OutFile,
  [int]$Connections = 16,
  [int]$MinConnections = 2,
  [string]$Proxy = 'http://127.0.0.1:7890',
  [string]$Cookie = '',
  [string]$UserAgent = '',
  [string]$Referer = '',
  [string]$Sha256 = '',
  [switch]$NoProxy,
  [int]$Retries = 3,
  [switch]$AutoConnections,
  [int]$AutoRounds = 2,
  [int]$MaxTimeSec = 3600,
  [int]$SlowThresholdKbps = 0,
  [int]$SlowGraceSec = 30,
  [switch]$ForceProgress,
  [string]$StateFile = (Join-Path ([IO.Path]::GetTempPath()) ('fastdl-' + $PID + '.state.json')),
  [switch]$NoState
)
# fastdl.ps1 - multi-connection HTTP(S) downloader using curl.exe as the engine.
# Why: single connections to some hosts are rate-limited while N parallel ranged
# connections scale nearly linearly. Verified: a plain mirror ran 16 conns
# ~1.3 MB/s vs ~98 KB/s single; some hosts cap at roughly 4-6 conns and reject
# more, so pass the connection count verified for that host.
#
# Generic auth/anti-hotlink support: -Cookie / -UserAgent / -Referer. These are
# not site-specific; any login-gated or referer-checked host needs them.
#
# -AutoConnections: if the first round leaves parts incomplete, abort and restart
# the whole transfer at half the connections (bounded by -AutoRounds). Costs the
# partial bytes but finds a working concurrency on unknown hosts. Do NOT use it
# for one-shot URLs (each restart re-downloads from scratch).
#
# -SlowThresholdKbps / -SlowGraceSec: watchdog. If the WINDOWED throughput (5 s
# moving average, so a fast start no longer masks a slow tail) stays below the
# threshold continuously for the grace period, all workers are killed and the
# script exits 5. Default 0 disables it. Use it for hosts where a stalled
# transfer would otherwise sit until -MaxTimeSec.
#
# Progress: while parts download, one ASCII line is redrawn every 800 ms via CR in place --
#   [fastdl] [####----]  45.2%   336.7/  744.7 MB    12.3 MB/s  ETA 00:00:33
# Auto-disabled when stdout is redirected (logs stay clean); -ForceProgress overrides.
#
# ASCII only on purpose (PowerShell 5.1 reads no-BOM files as ANSI).

$ErrorActionPreference = 'Stop'
# ---- state file: consumed by a DSH sidebar plugin; one JSON, atomically replaced ----
$statePath = if ($NoState) { $null } else { $StateFile }
function Write-State([string]$st, [int64]$done, [int64]$spd, [int64]$etaSec) {
  if (-not $statePath) { return }
  try {
    $dir = Split-Path -Parent $statePath
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $pct = 0.0
    if ($total -and $total -gt 0) { $pct = [math]::Round($done * 100.0 / $total, 1) }
    $obj = [ordered]@{
      v = 1
      pid = $PID
      state = $st
      url = $Url
      outFile = $OutFile
      total = [int64]$total
      done = [int64]$done
      pct = $pct
      speed = [int64]$spd
      etaSec = [int64]$etaSec
      usesProxy = [bool]($proxyArgs.Count -gt 0)
      proxy = if ($proxyArgs.Count -gt 0) { $Proxy } else { $null }
      updated = (Get-Date).ToString('o')
    }
    $json = $obj | ConvertTo-Json -Compress
    $tmp = "$statePath.tmp"
    [IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $statePath -Force
  } catch { }
}
$curl = 'C:\Windows\System32\curl.exe'
if (-not (Test-Path $curl)) { throw "curl.exe not found at $curl" }

$proxyArgs = @()
if (-not $NoProxy -and $Proxy) { $proxyArgs = @('-x', $Proxy) }

$hdrArgs = @()
if ($Cookie)    { $hdrArgs += @('-H', "Cookie: $Cookie") }
if ($UserAgent) { $hdrArgs += @('-A', $UserAgent) }
if ($Referer)   { $hdrArgs += @('-e', $Referer) }

# Start-Process joins the array with spaces and does not quote, so any argument
# containing a space (User-Agent, filenames) must be quoted by hand.
function Quote([string]$s) {
  if ($s -match '\s') { return '"' + ($s -replace '"', '\"') + '"' }
  return $s
}
function Join-Args([string[]]$a) {
  return (($a | ForEach-Object { Quote $_ }) -join ' ')
}

function Head-Info([string]$u) {
  $h = & $curl -sIL --max-time 60 @proxyArgs @hdrArgs $u 2>&1
  $len = $null
  $name = $null
  foreach ($line in $h) {
    if ($line -match '(?i)^content-length:\s*(\d+)') { $len = [int64]$Matches[1] }
    if ($line -match '(?i)^content-disposition:.*filename\*?=(?:UTF-8'''')?"?([^";]+)"?') { $name = $Matches[1].Trim() }
  }
  return [pscustomobject]@{ Length = $len; Name = $name }
}

Write-Host "[fastdl] probing $Url"
$info = Head-Info $Url
if ($info.Name) { Write-Host "[fastdl] filename=$($info.Name)" }
$total = $info.Length

if (-not $total) {
  Write-Host '[fastdl] no content-length from HEAD, falling back to single-stream curl'
  $a = @('-s', '-L', '--retry', "$Retries", '--max-time', "$MaxTimeSec", '-o', $OutFile) + $proxyArgs + $hdrArgs + @($Url)
  & $curl @a
  if ($Sha256) {
    $actual = (Get-FileHash $OutFile -Algorithm SHA256).Hash.ToLower()
    if ($actual -eq $Sha256.ToLower()) { Write-Host "[fastdl] sha256 OK: $actual" }
    else { Write-Host "[fastdl] SHA256 MISMATCH"; exit 4 }
  }
  return
}
Write-Host ("[fastdl] size = {0:N0} bytes ({1:N1} MB), connections = {2}" -f $total, ($total / 1MB), $Connections)
Write-State 'probing' 0 0 -1

# Plan + first round. Returns the parts, temp dir, first-round failure count.
function Start-Round([int]$conns, [int64]$size) {
  $tmpDir = Join-Path ([IO.Path]::GetTempPath()) ("fastdl-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
  $chunk = [int64][math]::Ceiling($size / $conns)
  $parts = @()
  $procs = @()
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $baseArgs = @('-s', '-L', '--max-time', "$MaxTimeSec") + $proxyArgs + $hdrArgs
  for ($i = 0; $i -lt $conns; $i++) {
    $s = $i * $chunk
    if ($s -ge $size) { break }
    $e = [math]::Min($s + $chunk - 1, $size - 1)
    $p = Join-Path $tmpDir ("part{0:D3}.bin" -f $i)
    $parts += [pscustomobject]@{ Index = $i; Start = $s; End = $e; Path = $p; Expected = ($e - $s + 1) }
    $argStr = (Join-Args $baseArgs) + ' -r ' + "$s-$e" + ' -o "' + $p + '" "' + $Url + '"'
    $procs += Start-Process -FilePath $curl -PassThru -WindowStyle Hidden -ArgumentList $argStr
  }
  Write-Host ("[fastdl] spawned {0} workers" -f $procs.Count)

  $slow = $false
  $kbps = 0
  $slowSince = 0.0
  $isConsole = $ForceProgress -or (-not [Console]::IsOutputRedirected)
  $samples = New-Object System.Collections.Generic.List[object]
  while ($true) {
    $allDone = $true
    foreach ($pr in $procs) { if (-not $pr.HasExited) { $allDone = $false; break } }
    if ($allDone) { break }
    $done = [int64]0
    foreach ($pt in $parts) { if (Test-Path $pt.Path) { $done += (Get-Item $pt.Path).Length } }
    $t = $sw.Elapsed.TotalSeconds
    $samples.Add([pscustomobject]@{ t = $t; b = $done })
    while ($samples.Count -gt 2 -and ($t - $samples[0].t) -gt 5) { $samples.RemoveAt(0) }
    $spd = 0.0
    if ($samples.Count -ge 2) {
      $dt = $samples[$samples.Count - 1].t - $samples[0].t
      if ($dt -gt 0.3) { $spd = ($samples[$samples.Count - 1].b - $samples[0].b) / $dt }
    }
    $etaSec = [int64]-1
    if ($spd -gt 0 -and $size -gt $done) { $etaSec = [int64](($size - $done) / $spd) }
    if ($isConsole) {
      $pct = if ($size -gt 0) { [math]::Round($done * 100.0 / $size, 1) } else { 0 }
      $bw = 24
      $fill = [int][math]::Floor($bw * $pct / 100)
      if ($fill -lt 0) { $fill = 0 }
      if ($fill -gt $bw) { $fill = $bw }
      $bar = ('#' * $fill) + ('-' * ($bw - $fill))
      $eta = if ($etaSec -ge 0) { [TimeSpan]::FromSeconds($etaSec).ToString('hh\:mm\:ss') } else { '--:--:--' }
      $line = "[fastdl] [{0}] {1,5:N1}%  {2,7:N1}/{3,7:N1} MB  {4,6:N1} MB/s  ETA {5}" -f $bar, $pct, ($done / 1MB), ($size / 1MB), ($spd / 1MB), $eta
      Write-Host ("`r" + $line.PadRight(112)) -NoNewline
    }
    Write-State 'downloading' $done $spd $etaSec
    if ($SlowThresholdKbps -gt 0 -and $t -ge 2) {
      $kbpsNow = $spd / 1KB
      if ($kbpsNow -lt $SlowThresholdKbps) {
        if ($slowSince -le 0) { $slowSince = $t }
        else {
          # Near the end (one part left) widen the grace x3 (at least 240 s), so a
          # slow tail cannot force a full re-download.
          $partBytes = $size / [math]::Max(1, $parts.Count)
          $nearDone = ($size - $done) -le $partBytes
          $grace = if ($nearDone) { [math]::Max($SlowGraceSec * 3, 240) } else { $SlowGraceSec }
          if (($t - $slowSince) -ge $grace) { $slow = $true; $kbps = $kbpsNow; break }
        }
      } else {
        $slowSince = 0
      }
    }
    Start-Sleep -Milliseconds 800
  }
  if ($isConsole) { Write-Host '' }
  if ($slow) {
    foreach ($pr in $procs) { try { if (-not $pr.HasExited) { $pr.Kill() } } catch {} }
    $sw.Stop()
    Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host ("[fastdl] SLOW: {0:N0} KB/s below {1} KB/s after {2}s, aborted" -f $kbps, $SlowThresholdKbps, $sw.Elapsed.TotalSeconds)
    return [pscustomobject]@{ Slow = $true; Ok = $false; FirstFail = 0; Elapsed = $sw.Elapsed.TotalSeconds; TempDir = $null; Parts = @() }
  }
  foreach ($pr in $procs) { $pr.WaitForExit() | Out-Null }
  $sw.Stop()
  $firstFail = @($parts | Where-Object { (-not (Test-Path $_.Path)) -or ((Get-Item $_.Path).Length -ne $_.Expected) }).Count
  return [pscustomobject]@{ Slow = $false; Ok = ($firstFail -eq 0); FirstFail = $firstFail; Elapsed = $sw.Elapsed.TotalSeconds; TempDir = $tmpDir; Parts = $parts }
}

# Serial retry of the incomplete parts, then assemble. Returns exit code.
function Complete-Parts($round) {
  Write-State 'assembling' $total 0 -1
  $parts = $round.Parts
  $attempt = 0
  while ($true) {
    $bad = @($parts | Where-Object { (-not (Test-Path $_.Path)) -or ((Get-Item $_.Path).Length -ne $_.Expected) })
    if ($bad.Count -eq 0) { break }
    if ($attempt -ge $Retries) { break }
    $attempt++
    Write-Host ("[fastdl] retry #{0} for {1} part(s)" -f $attempt, $bad.Count)
    foreach ($b in $bad) {
      Remove-Item $b.Path -Force -ErrorAction SilentlyContinue
      $a = @('-s', '-L', '--max-time', "$MaxTimeSec") + $proxyArgs + $hdrArgs + @('-r', "$($b.Start)-$($b.End)", '-o', $b.Path, $Url)
      & $curl @a
    }
  }

  $have = @($parts | Where-Object { (Test-Path $_.Path) -and ((Get-Item $_.Path).Length -eq $_.Expected) })
  if ($have.Count -ne $parts.Count) {
    Write-State 'failed' 0 0 -1
    Write-Host ("[fastdl] FAILED: {0}/{1} parts complete; parts left in {2}" -f $have.Count, $parts.Count, $round.TempDir)
    return 2
  }

  # Stream the parts into place so a multi-GB transfer never loads a whole part
  # into memory.
  $fs = [IO.File]::Open($OutFile, 'Create', 'Write')
  try {
    foreach ($pt in ($parts | Sort-Object Index)) {
      $in = [IO.File]::OpenRead($pt.Path)
      try { $in.CopyTo($fs) } finally { $in.Close() }
    }
  } finally { $fs.Close() }
  Remove-Item $round.TempDir -Recurse -Force -ErrorAction SilentlyContinue

  $got = (Get-Item $OutFile).Length
  Write-Host ("[fastdl] assembled {0:N0} bytes (expected {1:N0}) in {2:N1}s => {3:N0} KB/s" -f $got, $total, $round.Elapsed, ($got / $round.Elapsed / 1KB))
  if ($got -ne $total) { Write-State 'failed' 0 0 -1; Write-Host '[fastdl] SIZE MISMATCH'; return 3 }
  Write-State 'done' $total 0 0
  return 0
}

$tryConns = [math]::Max($MinConnections, $Connections)
$autoRound = 0
while ($true) {
  $round = Start-Round $tryConns $total
  if ($round.Slow) { exit 5 }
  if ($round.Ok) {
    $code = Complete-Parts $round
    if ($code -ne 0) { exit $code }
    break
  }
  if ($AutoConnections -and $autoRound -lt $AutoRounds -and $tryConns -gt $MinConnections) {
    Remove-Item $round.TempDir -Recurse -Force -ErrorAction SilentlyContinue
    $tryConns = [math]::Max($MinConnections, [int][math]::Floor($tryConns / 2))
    $autoRound++
    Write-Host ("[fastdl] auto: {0} part(s) failed, restarting with connections={1}" -f $round.FirstFail, $tryConns)
    continue
  }
  $code = Complete-Parts $round
  if ($code -ne 0) { exit $code }
  break
}

if ($Sha256) {
  $actual = (Get-FileHash $OutFile -Algorithm SHA256).Hash.ToLower()
  if ($actual -eq $Sha256.ToLower()) {
    Write-Host "[fastdl] sha256 OK: $actual"
  } else {
    Write-Host "[fastdl] SHA256 MISMATCH`n  expected: $($Sha256.ToLower())`n  actual  : $actual"
    exit 4
  }
}
Write-Host "[fastdl] done: $OutFile"
