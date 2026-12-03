# Register or replace the Infy-chan keep-alive task.
# Run from an elevated PowerShell prompt on Tethys.
$ErrorActionPreference = "Stop"
$taskName = "Tethys-InfyChanEnsure"
$scriptPath = "C:\Apps\infy-chan\scripts\infy-ensure.ps1"

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scriptPath`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Registered $taskName to run every minute as $env:USERNAME."
