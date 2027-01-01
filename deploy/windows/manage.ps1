# «Тянь-Шань управление»: проверка, копии, перенос данных и пароли.

$script:Root = $PSScriptRoot
. (Join-Path $PSScriptRoot 'lib.ps1')

if (-not (Test-Admin)) {
    Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit 0
}

function Get-Node {
    return (Get-ScheduledTask -TaskName $TaskName).Actions[0].Execute
}

function Invoke-Current([string]$Tool, [string[]]$Arguments = @()) {
    return Invoke-Tool (Get-Node) (Join-Path $script:Root "app\$(Get-CurrentVersion)") $Tool $Arguments
}

function Save-Logs {
    $name = "tyan-shan-logs-$(Get-Date -Format 'yyyy-MM-dd_HHmm')"
    $tmp = Join-Path $env:TEMP $name
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    Get-ChildItem -LiteralPath (Join-Path $Root 'logs') -File | ForEach-Object {
        # Открытый журнал базы нельзя скопировать обычным способом целиком, берём конец.
        Get-Content -LiteralPath $_.FullName -Tail 5000 -Encoding UTF8 -ErrorAction SilentlyContinue |
            Set-Content -LiteralPath (Join-Path $tmp $_.Name) -Encoding UTF8
    }
    Get-Item (Join-Path $Root 'state\*.json') | Copy-Item -Destination $tmp
    $zip = Join-Path ([Environment]::GetFolderPath('Desktop')) "$name.zip"
    Compress-Archive -Path (Join-Path $tmp '*') -DestinationPath $zip -Force
    Remove-Item -LiteralPath $tmp -Recurse -Force
    Write-Ok "Журналы собраны на рабочем столе: $name.zip. Паролей внутри нет"
}

function Connect-PrintAgent {
    $null = Invoke-Current 'print-agent.js'
    Write-Host ''
    Write-Host '  Чтобы printer-agent запускался вместе с сервером, укажите его папку.'
    $folder = (Read-Host '  Папка (Enter, если не нужно)').Trim().Trim('"')
    if (-not $folder) { return }
    $target = Join-Path $script:Root 'printer-agent'
    if ($folder -ne $target) {
        # В папке пользователя служебная запись Windows файлы не увидит.
        $code = Invoke-Program 'robocopy.exe' @($folder, $target, '/E', '/NJH', '/NJS', '/NFL', '/NDL', '/NP')
        if ($code -ge 8) { throw "Не удалось скопировать папку (код $code)" }
    }
    if ((Invoke-Current 'print-agent.js' @($target)) -eq 0) { Restart-Server }
}

function Connect-Remote {
    $settings = Get-Json (Join-Path $script:Root 'config\settings.json')
    $exe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
    if (-not (Test-Path $exe)) {
        Write-Host ''
        Write-Host '  Доступ из дома работает через Tailscale: сайт видят только ваши устройства.'
        Write-Host '  1. Поставьте Tailscale на этот компьютер и на свой телефон: tailscale.com/download'
        Write-Host '  2. Войдите на обоих одной учётной записью.'
        Write-Host '  3. Вернитесь в этот пункт ещё раз.'
        return
    }
    $null = Invoke-Program $exe @('set', '--unattended')
    $code = Invoke-Program $exe @('serve', '--bg', "$($settings.port)")
    if ($code -eq 0) { Write-Ok 'Адрес, который написан выше, открывайте на телефоне с включённым Tailscale' }
    else { Write-Attention 'Tailscale не включил доступ. Если выше есть ссылка, откройте её и разрешите HTTPS, потом повторите' }
}

$actions = [ordered]@{
    '1' = @('Проверить состояние', { $null = Invoke-Current 'status.js' })
    '2' = @('Показать адрес для планшетов', {
            if ((Invoke-Current 'address.js') -eq 2 -and (Read-Yes 'Записать новый адрес?')) {
                if ((Invoke-Current 'address.js' @('--accept')) -eq 0) { Restart-Server }
            }
        })
    '3' = @('Сделать копию базы сейчас', { $null = Invoke-Current 'backup.js' })
    '4' = @('Восстановить базу из копии', { $null = Invoke-Current 'restore.js' })
    '5' = @('Копии в облаке: включить или выключить', { $null = Invoke-Current 'cloud-setup.js' })
    '6' = @('Заполнить базу: перенос из Atlas или новое кафе', {
            if ((Read-Host '1: перенос из Atlas, 2: новое кафе с пустой базой') -eq '2') { $null = Invoke-Current 'accounts.js' @('owner') }
            else { $null = Invoke-Current 'import-atlas.js' }
        })
    '7' = @('Пароли и PIN: сменить демо-данные, сменить пароль владельца', {
            $null = Invoke-Current 'accounts.js' @('demo')
            if (Read-Yes 'Сменить пароль владельца?') { $null = Invoke-Current 'accounts.js' @('password') }
        })
    '8' = @('Печать: адрес, ключ и автозапуск printer-agent', { Connect-PrintAgent })
    '9' = @('Перезапустить сервер', { Restart-Server; Start-Sleep -Seconds 12; $null = Invoke-Current 'status.js' })
    '10' = @('Доступ к отчётам из дома', { Connect-Remote })
    '11' = @('Собрать журналы для поддержки', { Save-Logs })
}

while ($true) {
    Write-Host ''
    Write-Host 'Тянь-Шань управление' -ForegroundColor Cyan
    foreach ($key in $actions.Keys) { Write-Host ("  {0,2}. {1}" -f $key, $actions[$key][0]) }
    Write-Host '   0. Выход'
    $choice = (Read-Host 'Номер').Trim()
    if ($choice -eq '0') { break }
    if (-not $actions.Contains($choice)) { Write-Host 'Такого пункта нет.'; continue }
    try { & $actions[$choice][1] }
    catch { Write-Host "  [НЕТ] $($_.Exception.Message)" -ForegroundColor Red }
}
