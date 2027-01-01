# Убирает программу с компьютера. База и копии остаются в C:\TyanShan.

$script:Root = $PSScriptRoot
. (Join-Path $PSScriptRoot 'lib.ps1')

if (-not (Test-Admin)) {
    Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit 0
}

Write-Host 'Касса перестанет работать на этом компьютере. База, копии и настройки останутся на диске.'
if (Read-Yes 'Убрать программу?') {
    Stop-Server
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Stop-Service $ServiceName -ErrorAction SilentlyContinue
    & sc.exe delete $ServiceName | Out-Null
    Remove-NetFirewallRule -Name $FirewallRule -ErrorAction SilentlyContinue
    $desktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
    foreach ($name in $ShortcutManage, $ShortcutSite) {
        Remove-Item -LiteralPath (Join-Path $desktop $name) -Force -ErrorAction SilentlyContinue
    }
    Write-Ok "Программа убрана. База: $Root\data, копии: $Root\backups"
}
Read-Host 'Нажмите Enter, чтобы закрыть окно' | Out-Null
