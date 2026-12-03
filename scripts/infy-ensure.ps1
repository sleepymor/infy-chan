# Keep Infy-chan alive on Tethys. Safe to run every minute from Task Scheduler.
$ErrorActionPreference = "Continue"
$botDir = "C:\Apps\infy-chan"
$log = Join-Path $botDir "logs\ensure.log"
$nodeExe = "C:\Program Files\nodejs\node.exe"
$stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"

function Get-InfyProcess {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.CommandLine -match '(?i)(?:C:\\Apps\\infy-chan[/\\]dist[/\\]index\.js|--env-file=\.env\s+dist[/\\]index\.js)' -and
            $_.CommandLine -notmatch '(?i)openclaw'
        }
}

$running = @(Get-InfyProcess)
if ($running.Count -gt 0) { exit 0 }

try {
    # Clear the single-instance DB lock before spawning.
    #
    # infy-chan guards its SQLite database with an `instance_heartbeat_ms` row and
    # refuses to start while that heartbeat is younger than LOCK_STALE_MS (90s).
    # This task runs every 60s, so a bot that died at T is respawned at T+60 with a
    # heartbeat only ~60s old - under the 90s threshold - and the new instance
    # aborts with "another instance owns the database lock". Every subsequent
    # minute repeats exactly that, so the bot stays down permanently and needs a
    # manual clear-lock.mjs. Observed 2026-11-01: five spawns in a row
    # (21:45-21:53) all died this way.
    #
    # Safe to call unconditionally here because Get-InfyProcess above already
    # proved no infy-chan node process exists, so the heartbeat can only belong to
    # a dead instance. manage-service.ps1 does the same thing on restart.
    & $nodeExe (Join-Path $botDir "scripts\clear-lock.mjs") 2>&1 | ForEach-Object {
        Add-Content -Path $log -Value "$stamp : clear-lock: $_"
    }

    $stdout = Join-Path $botDir "logs\process.stdout.log"
    $stderr = Join-Path $botDir "logs\process.stderr.log"
    Add-Content -Path $log -Value "$stamp : Infy-chan absent, starting detached"
    $p = Start-Process -FilePath $nodeExe `
        -ArgumentList @("--disable-warning=ExperimentalWarning", "--env-file=.env", "dist/index.js") `
        -WorkingDirectory $botDir -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
    Add-Content -Path $log -Value "$stamp : spawned PID $($p.Id)"
} catch {
    Add-Content -Path $log -Value "$stamp : FAILED $($_.Exception.Message)"
    exit 1
}
exit 0
