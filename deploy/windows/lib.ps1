# Общие функции установщика и «Управления». Файл в UTF-8 с BOM: без него
# Windows PowerShell 5.1 читает русский текст неправильно.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2.0

$script:ServiceName = 'TyanShanDB'
$script:TaskName = 'Tyan-Shan'
$script:FirewallRule = 'TyanShan-Site'

# Имена групп на русской Windows другие, поэтому везде их постоянные номера.
$script:SidAdmins = '*S-1-5-32-544'
$script:SidSystem = '*S-1-5-18'
$script:SidLocalService = '*S-1-5-19'
$script:SidUsers = '*S-1-5-32-545'

function Write-Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host '  [OK]  ' -ForegroundColor Green -NoNewline; Write-Host $Text }
function Write-Attention([string]$Text) { Write-Host '  [!]   ' -ForegroundColor Yellow -NoNewline; Write-Host $Text }

function Read-Yes([string]$Question) {
    while ($true) {
        $a = (Read-Host "$Question (да/нет)").Trim().ToLower()
        if ('да', 'д', 'y', 'yes' -contains $a) { return $true }
        if ('нет', 'н', 'n', 'no', '' -contains $a) { return $false }
        Write-Host 'Введите «да» или «нет».'
    }
}

function Test-Admin {
    $me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Запуск программы с ожиданием. Окно общее, поэтому вопросы и ответы видны.
# Возвращает код завершения.
function Invoke-Program([string]$File, [string[]]$Arguments) {
    $quoted = foreach ($a in $Arguments) {
        if ($a -match '[\s"]') { '"' + ($a -replace '"', '\"') + '"' } else { $a }
    }
    $p = Start-Process -FilePath $File -ArgumentList ($quoted -join ' ') -NoNewWindow -Wait -PassThru
    return $p.ExitCode
}

# Запуск одного из инструментов на Node.js из указанной версии программы.
function Invoke-Tool([string]$Node, [string]$AppDir, [string]$Tool, [string[]]$Arguments = @()) {
    $env:TS_ROOT = $script:Root
    return Invoke-Program $Node (@((Join-Path $AppDir "tools\$Tool")) + $Arguments)
}

function Assert-Tool([string]$Node, [string]$AppDir, [string]$Tool, [string[]]$Arguments = @()) {
    $code = Invoke-Tool $Node $AppDir $Tool $Arguments
    if ($code -ne 0) { throw "Шаг не выполнен (код $code). Причина написана выше." }
}

function Get-Json([string]$File) {
    return [IO.File]::ReadAllText($File) | ConvertFrom-Json
}

function Get-CurrentVersion {
    $file = Join-Path $script:Root 'app\current.json'
    if (Test-Path -LiteralPath $file) { return (Get-Json $file).version }
    return $null
}

# ---------------------------------------------------------------- загрузка программ

function Test-Signer([string]$File, [string]$Publisher) {
    $s = Get-AuthenticodeSignature -LiteralPath $File
    return ($s.Status -eq 'Valid') -and ($s.SignerCertificate.Subject -like "*$Publisher*")
}

# Тот ли это файл: по контрольной сумме или по цифровой подписи издателя.
function Test-Genuine([string]$File, $Item) {
    if (-not (Test-Path -LiteralPath $File)) { return $false }
    if ($Item.sha256 -and (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -eq $Item.sha256) { return $true }
    return [bool]($Item.publisher -and (Test-Signer $File $Item.publisher))
}

# Скачивает файл с официального сайта и проверяет, что он тот самый.
function Get-Download($Item, [string]$Cache) {
    $name = Split-Path $Item.url -Leaf
    $file = Join-Path $Cache $name
    if (Test-Genuine $file $Item) { return $file }

    # Файлы можно заранее положить рядом с установщиком, в папку downloads.
    $near = Join-Path $PSScriptRoot "downloads\$name"
    if (Test-Genuine $near $Item) { return $near }

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Write-Host "  Скачиваю $($Item.title), $($Item.size)"
    $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
    for ($try = 1; $try -le 3; $try++) {
        $code = 1
        if (Test-Path $curl) {
            $code = Invoke-Program $curl @('--fail', '--location', '--retry', '3', '--connect-timeout', '30', '--progress-bar', '--output', $file, $Item.url)
        }
        if ($code -ne 0) {
            try { Invoke-WebRequest -Uri $Item.url -OutFile $file -UseBasicParsing } catch { Write-Attention $_.Exception.Message }
        }
        if (Test-Genuine $file $Item) { return $file }
        Write-Attention "Попытка $try из 3 не удалась"
        Start-Sleep -Seconds 5
    }
    throw "Не удалось скачать $($Item.title) с $($Item.url). Проверьте интернет и запустите установку ещё раз."
}

function Expand-With-Tar([string]$Archive, [string]$Target) {
    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (-not (Test-Path $tar)) { throw 'В этой Windows нет tar.exe. Нужна Windows 10 версии 1803 или новее.' }
    $code = Invoke-Program $tar @('-xf', $Archive, '-C', $Target)
    if ($code -ne 0) { throw "Не удалось распаковать $Archive (код $code)" }
}

function Find-File([string]$Folder, [string]$Name) {
    $found = Get-ChildItem -LiteralPath $Folder -Recurse -File -Filter $Name | Select-Object -First 1
    if (-not $found) { throw "В загруженном архиве нет файла $Name" }
    return $found
}

function Install-Node($Item, [string]$Cache) {
    $dir = Join-Path $script:Root "runtime\node-$($Item.version)"
    $exe = Join-Path $dir 'node.exe'
    if (Test-Path -LiteralPath $exe) { return $exe }
    $tmp = Join-Path $Cache 'node-unpacked'
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Expand-With-Tar (Get-Download $Item $Cache) $tmp
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $found = Find-File $tmp 'node.exe'
    Copy-Item -LiteralPath (Join-Path $found.DirectoryName 'LICENSE') -Destination $dir -ErrorAction SilentlyContinue
    Copy-Item -LiteralPath $found.FullName -Destination $exe
    Remove-Item -LiteralPath $tmp -Recurse -Force
    return $exe
}

# /a только распаковывает: другая MongoDB на этом компьютере не затронута.
function Expand-Msi([string]$Msi, [string]$Target) {
    Remove-Item -LiteralPath $Target -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $Target | Out-Null
    $p = Start-Process msiexec.exe -ArgumentList "/a `"$Msi`" /qn TARGETDIR=`"$Target`"" -Wait -PassThru
    if ($p.ExitCode -ne 0) { throw "Не удалось распаковать $Msi (код $($p.ExitCode))" }
}

# Берёт из пакета MongoDB только нужные программы и лицензии.
function Install-FromMsi($Item, [string]$Cache, [string]$Folder, [string[]]$Programs) {
    $target = Join-Path $script:Root "runtime\$Folder-$($Item.version)"
    $bin = Join-Path $target 'bin'
    if (Test-Path -LiteralPath (Join-Path $bin $Programs[-1])) { return $bin }
    $msi = Get-Download $Item $Cache
    Write-Host "  Распаковываю $($Item.title), это минута или две"
    $tmp = Join-Path $Cache "$Folder-unpacked"
    Expand-Msi $msi $tmp
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    foreach ($name in $Programs) {
        $found = Find-File $tmp $name
        Get-ChildItem -LiteralPath (Split-Path $found.DirectoryName) -File | Copy-Item -Destination $target -Force
        Copy-Item -LiteralPath $found.FullName -Destination $bin -Force
    }
    Remove-Item -LiteralPath $tmp -Recurse -Force
    return $bin
}

function Install-MongoServer($Item, [string]$Cache) { return Install-FromMsi $Item $Cache 'mongodb' @('mongod.exe') }
function Install-MongoTools($Item, [string]$Cache) { return Install-FromMsi $Item $Cache 'mongodb-tools' @('mongodump.exe', 'mongorestore.exe') }

# MongoDB собрана с библиотеками Microsoft Visual C++, на чистой Windows их нет.
function Install-VcRuntime($Item, [string]$Cache) {
    $system = Join-Path $env:SystemRoot 'System32'
    $ready = $true
    foreach ($name in 'msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll') {
        $file = Join-Path $system $name
        if (-not (Test-Path $file)) { $ready = $false; continue }
        $v = (Get-Item $file).VersionInfo
        if ([version]"$($v.FileMajorPart).$($v.FileMinorPart)" -lt [version]$Item.minimum) { $ready = $false }
    }
    if ($ready) { return }
    Write-Host "  Ставлю $($Item.title)"
    $file = Join-Path $Cache 'vc_redist.x64.exe'
    Invoke-WebRequest -Uri $Item.url -OutFile $file -UseBasicParsing
    if (-not (Test-Signer $file $Item.publisher)) { throw 'У файла vc_redist.x64.exe нет подписи Microsoft, не запускаю его.' }
    $p = Start-Process $file -ArgumentList '/install /quiet /norestart' -Wait -PassThru
    # 1638: уже стоит более новая. 3010: поставлено, перезагрузка желательна.
    if (0, 1638, 3010 -notcontains $p.ExitCode) { throw "Библиотеки Visual C++ не установились (код $($p.ExitCode))" }
}

# ---------------------------------------------------------------- права, служба, автозапуск

function Set-FolderAccess {
    function Set-Acl-Of([string]$Path, [string[]]$Grants) {
        $out = & icacls.exe $Path /inheritance:r /grant:r $Grants /Q
        if ($LASTEXITCODE -ne 0) { throw "Не удалось настроить доступ к $Path : $out" }
    }
    $full = @("$SidAdmins`:(OI)(CI)F", "$SidSystem`:(OI)(CI)F")
    Set-Acl-Of $script:Root ($full + "$SidLocalService`:(OI)(CI)RX" + "$SidUsers`:(OI)(CI)RX")
    foreach ($name in 'data', 'logs', 'state', 'backups') {
        Set-Acl-Of (Join-Path $script:Root $name) ($full + "$SidLocalService`:(OI)(CI)M")
    }
    Set-Acl-Of (Join-Path $script:Root 'config') ($full + "$SidLocalService`:(OI)(CI)RX")
    $admin = Join-Path $script:Root 'config\admin.json'
    if (Test-Path -LiteralPath $admin) { Set-Acl-Of $admin @("$SidAdmins`:F", "$SidSystem`:F") }
}

function Set-DatabaseService([string]$MongoBin) {
    $exe = Join-Path $MongoBin 'mongod.exe'
    $path = "`"$exe`" --config `"$(Join-Path $script:Root 'config\mongod.cfg')`" --service"
    $svc = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'"
    if (-not $svc) {
        New-Service -Name $ServiceName -BinaryPathName $path -DisplayName 'Тянь-Шань: база данных' -StartupType Automatic | Out-Null
        $svc = Get-CimInstance Win32_Service -Filter "Name='$ServiceName'"
    }
    elseif ($svc.PathName -ne $path) {
        Stop-Service $ServiceName
    }
    $r = Invoke-CimMethod -InputObject $svc -MethodName Change -Arguments @{
        PathName = $path; StartMode = 'Automatic'; StartName = 'NT AUTHORITY\LocalService'; StartPassword = ''
    }
    if ($r.ReturnValue -ne 0) { throw "Не удалось настроить службу базы (код $($r.ReturnValue))" }
    # Упавшая база запускается снова через 5 секунд.
    & sc.exe failure $ServiceName reset= 3600 actions= restart/5000/restart/5000/restart/30000 | Out-Null
    if ((Get-Service $ServiceName).Status -ne 'Running') {
        try { Start-Service $ServiceName }
        catch { throw "База не запустилась: $($_.Exception.Message) Подробности в $(Join-Path $script:Root 'logs\mongod.log')" }
    }
}

function Stop-Server {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $TaskName }
}

function Restart-Server {
    Stop-Server
    Start-Sleep -Seconds 2
    Start-ScheduledTask -TaskName $TaskName
}

# Задание планировщика: запуск вместе с Windows, без входа в систему, и проверка
# раз в минуту. Если программа уже работает, проверка ничего не делает.
function Set-ServerTask([string]$Node) {
    $launcher = Join-Path $script:Root 'launcher.js'
    $esc = { param($t) [Security.SecurityElement]::Escape($t) }
    $xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Тянь-Шань: сервер кассы и сайт. Запускается вместе с Windows.</Description>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger>
      <Enabled>true</Enabled>
    </BootTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT1M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-19</UserId>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>$(& $esc $Node)</Command>
      <Arguments>"$(& $esc $launcher)"</Arguments>
      <WorkingDirectory>$(& $esc $script:Root)</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
    $old = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($old -and $old.Actions[0].Execute -eq $Node) {
        if ($old.State -ne 'Running') { Start-ScheduledTask -TaskName $TaskName }
        return
    }
    if ($old) { Stop-Server }
    Register-ScheduledTask -TaskName $TaskName -Xml $xml -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
}

function Set-Firewall([int]$Port) {
    Remove-NetFirewallRule -Name $FirewallRule -ErrorAction SilentlyContinue
    New-NetFirewallRule -Name $FirewallRule -DisplayName 'Тянь-Шань: планшеты кафе' `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port `
        -RemoteAddress LocalSubnet -Profile Any | Out-Null
}

# Компьютер не засыпает, пока включён в розетку. Без гибернации «Завершение
# работы» выключает Windows полностью, и автозапуск всегда срабатывает.
function Set-PowerPlan {
    & powercfg.exe /change standby-timeout-ac 0
    & powercfg.exe /change disk-timeout-ac 0
    $null = Start-Process powercfg.exe -ArgumentList '/hibernate off' -Wait -WindowStyle Hidden
    # Закрытая крышка ноутбука. На обычном компьютере такой настройки нет.
    $null = Start-Process powercfg.exe -ArgumentList '/setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0' -Wait -WindowStyle Hidden
    $null = Start-Process powercfg.exe -ArgumentList '/setactive SCHEME_CURRENT' -Wait -WindowStyle Hidden
}

# ---------------------------------------------------------------- ярлыки

$script:ShortcutManage = 'Тянь-Шань управление.lnk'
$script:ShortcutSite = 'Тянь-Шань касса.url'

function Set-Shortcuts([int]$Port) {
    $desktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
    $suffix = ''
    if ($Port -ne 80) { $suffix = ":$Port" }
    [IO.File]::WriteAllText((Join-Path $desktop $ShortcutSite), "[InternetShortcut]`r`nURL=http://localhost$suffix/`r`n")

    # Старый компонент ярлыков не принимает русское имя, поэтому через временное.
    $tmp = Join-Path $env:TEMP 'tyan-shan-manage.lnk'
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($tmp)
    $link.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $link.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $script:Root 'manage.ps1')`""
    $link.WorkingDirectory = $script:Root
    $link.Save()
    # Отметка «Запускать от имени администратора».
    $bytes = [IO.File]::ReadAllBytes($tmp)
    $bytes[0x15] = $bytes[0x15] -bor 0x20
    [IO.File]::WriteAllBytes((Join-Path $desktop $ShortcutManage), $bytes)
    Remove-Item -LiteralPath $tmp -Force
}
