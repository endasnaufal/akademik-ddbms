# Menjalankan benchmark autocannon untuk konfigurasi 1, 2, dan 3 shard.
# Untuk setiap konfigurasi: reset container + data, seed 100 mahasiswa,
# tambah 4 mata kuliah, lalu ukur /students/7, /students, dan /courses.
#
# Pemakaian (dari folder akademik-ddbms):
#   powershell -NoProfile -ExecutionPolicy Bypass -File bench\run-benchmark.ps1
#
# Hasil mentah disimpan di bench\results-<N>shard-<endpoint>.txt
# Log API dan seed disimpan di bench\logs\.

param(
  [int[]]$Configs = @(1, 2, 3)
)

$ErrorActionPreference = "Continue"
$ProjectDir = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectDir

$benchDir = Join-Path $ProjectDir "bench"
$logDir = Join-Path $benchDir "logs"
New-Item -ItemType Directory -Force -Path $benchDir, $logDir | Out-Null

function Stop-Api {
  $conns = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue
    if ($p -and $p.CommandLine -match 'server\.js') {
      Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 800
    }
  }
}

function Wait-Pg {
  $deadline = (Get-Date).AddSeconds(90)
  while ((Get-Date) -lt $deadline) {
    $all = $true
    foreach ($name in @('akademik-shard1', 'akademik-shard2', 'akademik-shard3')) {
      $status = (& docker inspect --format '{{.State.Health.Status}}' $name 2>$null)
      if ("$status".Trim() -ne 'healthy') { $all = $false; break }
    }
    if ($all) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Start-Api([int]$n) {
  $apiOut = Join-Path $logDir "api-${n}shard.out.log"
  $apiErr = Join-Path $logDir "api-${n}shard.err.log"
  $proc = Start-Process -FilePath (Get-Command node).Source -ArgumentList @("server.js", "--shards=$n") `
    -WorkingDirectory $ProjectDir -RedirectStandardOutput $apiOut -RedirectStandardError $apiErr `
    -PassThru -WindowStyle Hidden
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri "http://localhost:3000/health" -UseBasicParsing -TimeoutSec 3
      if ($r.StatusCode -eq 200) { return $proc }
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  throw "API dengan --shards=$n tidak merespons /health"
}

foreach ($n in $Configs) {
  Write-Host "===== KONFIGURASI $n SHARD ====="
  Stop-Api

  & docker compose down -v *> $null
  if ($LASTEXITCODE -ne 0) { throw "docker compose down gagal (config $n)" }
  Remove-Item (Join-Path $ProjectDir "data\txlog.jsonl") -ErrorAction SilentlyContinue
  & docker compose up -d *> $null
  if ($LASTEXITCODE -ne 0) { throw "docker compose up gagal (config $n)" }
  if (-not (Wait-Pg)) { throw "Container shard tidak sehat untuk konfigurasi $n" }

  $api = Start-Api $n
  Write-Host "API berjalan (PID $($api.Id)) dengan --shards=$n"

  $seedOut = (& node seed.js 2>&1 | Out-String)
  $seedOut | Out-File -Encoding utf8 (Join-Path $logDir "seed-${n}shard.txt")
  ($seedOut -split "`r?`n" | Where-Object { $_ -match 'Seed selesai' }) | ForEach-Object { Write-Host "  $_" }

  $courses = @(
    @{ id = 1; code = 'IF101'; name = 'Pemrograman Dasar';   credits = 3; quota = 40 },
    @{ id = 2; code = 'IF201'; name = 'Basis Data';          credits = 3; quota = 30 },
    @{ id = 3; code = 'IF301'; name = 'Sistem Terdistribusi'; credits = 3; quota = 20 },
    @{ id = 4; code = 'IF401'; name = 'Kapita Selekta';      credits = 2; quota = 1 }
  )
  foreach ($course in $courses) {
    $body = $course | ConvertTo-Json -Compress
    $resp = Invoke-RestMethod -Method Post -Uri "http://localhost:3000/courses" -ContentType "application/json" -Body $body
    Write-Host "  mata kuliah $($course.id) $($course.code) $($course.name): $($resp.status)"
  }

  $endpoints = @(
    @{ key = 'students-7'; path = '/students/7' },
    @{ key = 'students';   path = '/students' },
    @{ key = 'courses';    path = '/courses' }
  )
  foreach ($ep in $endpoints) {
    $base = Join-Path $benchDir "results-${n}shard-$($ep.key)"
    Write-Host "  [autocannon] $($ep.path) (c=20, d=15) ..."
    cmd /c "chcp 65001 >nul & npx autocannon -c 20 -d 15 http://localhost:3000$($ep.path) > `"$base.txt`" 2>&1"
    if ($LASTEXITCODE -ne 0) { throw "autocannon gagal untuk $($ep.path) (config $n)" }
    Write-Host "    -> $base.txt"
  }

  Stop-Process -Id $api.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 800
}

& node bench\summarize.js
if ($LASTEXITCODE -ne 0) { throw "Gagal membuat ringkasan benchmark" }

Write-Host "Benchmark selesai."
