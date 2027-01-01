# Установка и обновление «Тянь-Шань» на компьютере кафе.
# Запускайте install.cmd из той же папки: он сам попросит права администратора.
#
#   -Root   куда ставить (по умолчанию C:\TyanShan)
#   -Port   порт сайта (по умолчанию 80, а если он занят, 8080)
#   -Silent без вопросов и с пустой базой, для автоматической проверки
param(
    [string]$Root = 'C:\TyanShan',
    [int]$Port = 0,
    [switch]$Silent
)

$script:Root = $Root
. (Join-Path $PSScriptRoot 'lib.ps1')

function Test-Computer {
    $os = Get-CimInstance Win32_OperatingSystem
    $build = [int]$os.BuildNumber
    $ramGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
    $drive = Split-Path $script:Root -Qualifier
    $freeGb = [math]::Round((Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$drive'").FreeSpace / 1GB, 0)

    if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
        throw 'Нужна обычная 64-битная Windows на процессоре Intel или AMD.'
    }
    # 22000: первая Windows 11. 20348: Windows Server 2022.
    if ($build -ge 22000 -or ($os.ProductType -ne 1 -and $build -ge 20348)) { Write-Ok "$($os.Caption), сборка $build" }
    elseif ($build -ge 17763) {
        Write-Attention "$($os.Caption): MongoDB 8 официально поддерживает Windows 11 и Windows Server 2022."
        if (-not $Silent -and -not (Read-Yes 'На этой Windows база, скорее всего, заработает, но без гарантий. Продолжить?')) { exit 1 }
    }
    else { throw "$($os.Caption) слишком старая. Нужна Windows 11." }

    Add-Type -Namespace TyanShan -Name Cpu -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(uint feature);'
    # 39: команды AVX, без них MongoDB 5 и новее не запускается.
    if (-not [TyanShan.Cpu]::IsProcessorFeaturePresent(39)) {
        $cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name
        if ($build -ge 19041) { throw "Процессор $cpu не подходит: MongoDB нужны команды AVX. Возьмите другой компьютер." }
        Write-Attention "Не удалось проверить, есть ли у процессора $cpu команды AVX."
    }
    if ($ramGb -lt 3.5) { throw "Памяти $ramGb ГБ, этого мало. Нужно 8 ГБ." }
    if ($ramGb -lt 7) { Write-Attention "Памяти $ramGb ГБ. Работать будет, но лучше 8 ГБ." } else { Write-Ok "Память $ramGb ГБ" }
    if ($freeGb -lt 10) { throw "На диске $drive свободно $freeGb ГБ. Освободите место, чтобы стало не меньше 10 ГБ." }
    Write-Ok "Свободно на диске $drive $freeGb ГБ"
}

function Install-App([string]$Node) {
    $info = Get-Json (Join-Path $PSScriptRoot 'package-info.json')
    $target = Join-Path $script:Root "app\$($info.version)"
    if (Test-Path -LiteralPath (Join-Path $target 'version.json')) { return $target }
    $archive = Join-Path $PSScriptRoot 'app.tar.gz'
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $info.sha256) {
        throw 'Файл app.tar.gz повреждён. Скачайте пакет ещё раз.'
    }
    $new = Join-Path $script:Root 'app\.new'
    Remove-Item -LiteralPath $new -Recurse -Force -ErrorAction SilentlyContinue
    Expand-With-Tar $archive $new
    Move-Item -LiteralPath (Join-Path $new $info.version) -Destination $target
    Remove-Item -LiteralPath $new -Recurse -Force
    return $target
}

function Add-Data([string]$Node, [string]$App) {
    Write-Step 'Данные кафе'
    Write-Host '  1. Перенести из Atlas всё, что уже есть: меню, сотрудников, заказы, отчёты'
    Write-Host '  2. Начать с пустой базы'
    Write-Host '  3. Решить позже'
    switch (Read-Host 'Номер') {
        '1' {
            if ((Invoke-Tool $Node $App 'import-atlas.js') -ne 0) {
                Write-Attention 'Данные не перенесены. Повторите в «Тянь-Шань управление», пункт 6'
            }
        }
        '2' {
            if ((Invoke-Tool $Node $App 'accounts.js' @('owner')) -eq 0) {
                $null = Invoke-Tool $Node $App 'backup.js' @('--local')
                $null = Invoke-Tool $Node $App 'cloud-setup.js'
            }
        }
        default { Write-Attention 'База пока пустая, войти в программу нельзя. Это делается в «Тянь-Шань управление», пункт 6' }
    }
}

# ---------------------------------------------------------------- установка

if (-not (Test-Admin)) {
    $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Root `"$Root`" -Port $Port"
    if ($Silent) { $arguments += ' -Silent' }
    Start-Process powershell.exe -Verb RunAs -ArgumentList $arguments
    exit 0
}

$transcript = $false
$failed = $false
try {
    $updating = [bool](Get-CurrentVersion)
    Write-Host ''
    if ($updating) { Write-Host "Обновление «Тянь-Шань» в $Root" -ForegroundColor White }
    else {
        Write-Host "Установка «Тянь-Шань» в $Root" -ForegroundColor White
        Write-Host ''
        Write-Host 'Что будет сделано на этом компьютере:'
        Write-Host '  - скачаны Node.js и MongoDB с их официальных сайтов, около 800 МБ;'
        Write-Host '  - добавлены служба базы и задание, которое запускает кассу вместе с Windows;'
        Write-Host '  - открыт один порт для планшетов, только внутри сети кафе;'
        Write-Host '  - отключены сон и гибернация, пока компьютер включён в розетку;'
        Write-Host '  - на рабочем столе появятся два ярлыка.'
        Write-Host ''
        if (-not $Silent -and -not (Read-Yes 'Продолжить?')) { exit 0 }
    }

    Write-Step 'Проверяю компьютер'
    Test-Computer

    foreach ($name in 'app', 'runtime', 'config', 'data\db', 'logs', 'state\tmp', 'backups', 'cache') {
        New-Item -ItemType Directory -Force -Path (Join-Path $Root $name) | Out-Null
    }
    Set-FolderAccess
    Start-Transcript -Path (Join-Path $Root "logs\install-$(Get-Date -Format 'yyyy-MM-dd_HHmm').log") | Out-Null
    $transcript = $true

    Write-Step 'Загружаю программы'
    $runtime = Get-Json (Join-Path $PSScriptRoot 'runtime.json')
    $cache = Join-Path $Root 'cache'
    $node = Install-Node $runtime.node $cache
    Install-VcRuntime $runtime.vcredist $cache
    $mongoBin = Install-MongoServer $runtime.mongodb $cache
    $toolsBin = Install-MongoTools $runtime.tools $cache
    Write-Ok "Node.js $($runtime.node.version), MongoDB $($runtime.mongodb.version)"

    Write-Step 'Настраиваю базу'
    $app = Install-App $node
    $arguments = @('--mongo-bin', $mongoBin, '--tools-bin', $toolsBin)
    if ($Port) { $arguments += @('--port', "$Port") }
    Assert-Tool $node $app 'setup.js' $arguments
    Set-FolderAccess
    Set-DatabaseService $mongoBin
    Assert-Tool $node $app 'db-init.js'

    Write-Step 'Ставлю сервер и сайт'
    $settings = Get-Json (Join-Path $Root 'config\settings.json')
    foreach ($name in 'lib.ps1', 'manage.ps1', 'uninstall.ps1') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $Root -Force
    }
    if ($updating) { $null = Set-ServerTask $node }
    Assert-Tool $node $app 'activate.js'
    Set-ServerTask $node
    Set-Firewall $settings.port
    Set-PowerPlan
    Set-Shortcuts $settings.port
    Write-Ok 'Автозапуск, доступ для планшетов и электропитание настроены'

    if (-not $Silent -and (Invoke-Tool $node $app 'accounts.js' @('has-data')) -ne 0) { Add-Data $node $app }

    Write-Step 'Проверка'
    Start-Sleep -Seconds 5
    $null = Invoke-Tool $node $app 'status.js'
    $null = Invoke-Tool $node $app 'address.js'
    Remove-Item -LiteralPath $cache -Recurse -Force -ErrorAction SilentlyContinue

    Write-Host ''
    Write-Host 'Готово.' -ForegroundColor Green
    if (-not $updating) {
        Write-Host 'Осталось сделать вам:'
        Write-Host '  1. В роутере закрепить адрес этого компьютера (MAC написан выше).'
        Write-Host '  2. В BIOS включить запуск после подачи питания: AC Power Recovery, Power On.'
        Write-Host '  3. Перезагрузить компьютер и, не входя в Windows, открыть адрес на планшете.'
    }
}
catch {
    $failed = $true
    Write-Host ''
    Write-Host "  [НЕТ] $($_.Exception.Message)" -ForegroundColor Red
    Write-Host '  Ничего страшного: исправьте причину и запустите install.cmd ещё раз, он продолжит.'
    if ($transcript) { Write-Host "  Журнал: $(Join-Path $Root 'logs')" }
}
finally {
    if ($transcript) { Stop-Transcript | Out-Null }
    if (-not $Silent) {
        Write-Host ''
        Read-Host 'Нажмите Enter, чтобы закрыть окно' | Out-Null
    }
}
if ($failed) { exit 1 }
