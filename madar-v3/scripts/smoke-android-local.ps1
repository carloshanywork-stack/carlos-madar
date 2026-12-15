param([string]$DeviceSerial = 'emulator-5554')

$ErrorActionPreference = 'Stop'
$v3Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$sdk = Join-Path $v3Root '.tools\android-sdk'
$artifacts = Join-Path $v3Root '.artifacts\android'
$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk
$env:ANDROID_USER_HOME = Join-Path $v3Root '.local-data\android-user'
$env:ANDROID_AVD_HOME = Join-Path $v3Root '.local-data\android-avd'
New-Item -ItemType Directory -Path $artifacts -Force | Out-Null
$adb = Join-Path $sdk 'platform-tools\adb.exe'
if (!(Test-Path $adb)) { throw 'V3-local Android platform tools were not found.' }
& $adb start-server | Out-Null
$state = & $adb -s $DeviceSerial get-state
if ($LASTEXITCODE -ne 0 -or $state -ne 'device') { throw "Requested emulator is not ready: $DeviceSerial ($state)" }

function Get-UiHierarchy([string]$Serial) {
    $devicePath = '/sdcard/madar-v3-ui-smoke.xml'
    & $adb -s $Serial shell uiautomator dump $devicePath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the emulator accessibility tree.' }
    try { return (& $adb -s $Serial shell cat $devicePath) -join "`n" }
    finally { & $adb -s $Serial shell rm $devicePath | Out-Null }
}

function Save-DeviceScreenshot([string]$Serial, [string]$Path) {
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $adb
    $startInfo.Arguments = "-s $Serial exec-out screencap -p"
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.CreateNoWindow = $true
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    if (!$process.Start()) { throw 'Could not start the V3-local screenshot capture.' }
    $file = [System.IO.File]::Create($Path)
    try { $process.StandardOutput.BaseStream.CopyTo($file) }
    finally { $file.Dispose() }
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { throw "Screenshot capture failed for $Serial." }
    $process.Dispose()
}

$apps = @(
    @{ Package = 'com.madar.v3.rep.test'; Activity = 'com.madar.v3.android.MainActivity'; Screenshot = 'rep-entry.png' },
    @{ Package = 'com.madar.v3.admin.test'; Activity = 'com.madar.v3.android.MainActivity'; Screenshot = 'admin-entry.png' }
)
$systemAlerts = @()
$screenshots = foreach ($app in $apps) {
    $installed = & $adb -s $DeviceSerial shell pm path $app.Package
    if ($LASTEXITCODE -ne 0 -or !$installed) { throw "App is not installed on the emulator: $($app.Package)" }
    $launch = & $adb -s $DeviceSerial shell am start -W -n "$($app.Package)/$($app.Activity)"
    $launchText = $launch -join "`n"
    if ($LASTEXITCODE -ne 0 -or $launchText -notmatch 'Status:\s+ok') { throw "App did not launch: $($app.Package)`n$launchText" }
    Start-Sleep -Seconds 2
    $foreground = & $adb -s $DeviceSerial shell dumpsys activity activities
    if (($foreground -join "`n") -notmatch [regex]::Escape($app.Package)) { throw "App was not foregrounded: $($app.Package)" }
    $ui = Get-UiHierarchy $DeviceSerial
    if ($ui -match '(?i)(isn''t responding|is not responding|not responding|android:id/aerr_(close|wait))') {
        $systemAlerts += $app.Package
    }
    $target = Join-Path $artifacts $app.Screenshot
    Save-DeviceScreenshot $DeviceSerial $target
    $algorithm = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($target)
    try { $digest = $algorithm.ComputeHash($stream) }
    finally { $stream.Dispose(); $algorithm.Dispose() }
    [PSCustomObject]@{ Package = $app.Package; Screenshot = $app.Screenshot; Bytes = (Get-Item -LiteralPath $target).Length; SHA256 = [System.BitConverter]::ToString($digest).Replace('-', '') }
}

$report = [PSCustomObject]@{
    status = if ($systemAlerts.Count -gt 0) { 'BLOCKED' } else { 'PASS' }
    deviceSerial = $DeviceSerial
    apiLevel = (& $adb -s $DeviceSerial shell getprop ro.build.version.sdk).Trim()
    deviceModel = (& $adb -s $DeviceSerial shell getprop ro.product.model).Trim()
    scope = 'rep/admin debug shell launch and screenshot; synthetic emulator only; no API, V2, or server connection'
    systemAnrDetected = ($systemAlerts.Count -gt 0)
    systemAnrApps = $systemAlerts
    blocker = if ($systemAlerts.Count -gt 0) { 'Android system or launcher displayed an unresponsive-app dialog; captured images are obscured and are not accepted as clean visual evidence.' } else { $null }
    capturedAtUtc = [DateTime]::UtcNow.ToString('o')
    apps = $screenshots
}
$reportPath = Join-Path $artifacts 'android-ui-smoke.json'
$report | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $reportPath -Encoding UTF8
$report | ConvertTo-Json -Depth 5
if ($systemAlerts.Count -gt 0) { exit 2 }
