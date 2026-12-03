# Deploy & Process Management for Infy-chan (Windows / Tethys)
# Pattern adheres to Tethys standard: scheduled task ensure loop or direct foreground run.

$action = $args[0]
$botDir = "C:\Apps\infy-chan"
$nodeExe = "C:\Program Files\nodejs\node.exe"
$taskName = "Tethys-InfyChanEnsure"

function Check-Running {
    $proc = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { 
        $_.CommandLine -match 'dist[/\\]index\.js' -and $_.CommandLine -notmatch 'openclaw'
    }
    return $proc
}

switch ($action) {
    "status" {
        $proc = Check-Running
        if ($proc) {
            Write-Host "Infy-chan is RUNNING (PID: $($proc.ProcessId))"
        } else {
            Write-Host "Infy-chan is STOPPED"
        }
    }

    "start" {
        $proc = Check-Running
        if ($proc) {
            Write-Host "Infy-chan is already running (PID: $($proc.ProcessId))."
            exit 0
        }
        Write-Host "Starting Infy-chan..."
        $argList = @("--disable-warning=ExperimentalWarning", "--env-file=.env", "dist/index.js")
        $outLog = Join-Path $botDir "logs\service.out.log"
        $errLog = Join-Path $botDir "logs\service.err.log"
        Start-Process -FilePath $nodeExe -ArgumentList $argList -WorkingDirectory $botDir -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
        Start-Sleep -Seconds 3
        $p = Check-Running
        if ($p) {
            Write-Host "Started successfully (PID: $($p.ProcessId))."
        } else {
            Write-Host "Failed to start. Check logs/infy-chan.log."
        }
    }

    "stop" {
        $proc = Check-Running
        if (-not $proc) {
            Write-Host "Infy-chan is not running."
            exit 0
        }
        Write-Host "Stopping Infy-chan (PID: $($proc.ProcessId))..."
        Stop-Process -Id $proc.ProcessId -Force
        Start-Sleep -Seconds 1
        Write-Host "Stopped."
    }

    "restart" {
        & $PSCommandPath stop
        Start-Sleep -Seconds 1
        # Force-stop skips Database.close(), so the lock row stays "fresh" for 90s
        # and a fast restart would be refused. Clear it before starting again.
        & $nodeExe "$botDir\scripts\clear-lock.mjs"
        & $PSCommandPath start
    }

    default {
        Write-Host "Usage: .\manage-service.ps1 [status|start|stop|restart]"
    }
}
