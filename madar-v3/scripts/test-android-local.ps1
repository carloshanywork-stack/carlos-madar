param([string]$DeviceSerial = 'emulator-5554', [switch]$ReportOnly)

$ErrorActionPreference = 'Stop'
$v3Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$androidProject = Join-Path $v3Root 'apps\android'
$sdk = Join-Path $v3Root '.tools\android-sdk'
$localData = Join-Path $v3Root '.local-data'
$artifacts = Join-Path $v3Root '.artifacts\android'
$env:JAVA_HOME = Join-Path $v3Root '.tools\jdk17\current'
$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk
$env:ANDROID_USER_HOME = Join-Path $localData 'android-user'
$env:ANDROID_AVD_HOME = Join-Path $localData 'android-avd'
$env:GRADLE_USER_HOME = Join-Path $localData 'gradle-user'
$env:TEMP = Join-Path $localData 'tmp'
$env:TMP = $env:TEMP
$env:JAVA_TOOL_OPTIONS = '-Duser.home="{0}" -Djava.io.tmpdir="{1}"' -f (Join-Path $localData 'java-user'), $env:TEMP
$env:ANDROID_SERIAL = $DeviceSerial

foreach ($path in @($env:ANDROID_USER_HOME, $env:ANDROID_AVD_HOME, $env:GRADLE_USER_HOME, $env:TEMP, $artifacts)) {
    New-Item -ItemType Directory -Path $path -Force | Out-Null
}

$exitCode = 0
if (!$ReportOnly) {
    $adb = Join-Path $sdk 'platform-tools\adb.exe'
    if (!(Test-Path $adb)) { throw 'V3-local Android platform tools were not found.' }
    & $adb start-server | Out-Null
    $state = & $adb -s $DeviceSerial get-state
    if ($LASTEXITCODE -ne 0 -or $state -ne 'device') { throw "Requested emulator is not ready: $DeviceSerial ($state)" }
    $boot = & $adb -s $DeviceSerial shell getprop sys.boot_completed
    if ($LASTEXITCODE -ne 0 -or $boot.Trim() -ne '1') { throw "Requested emulator has not completed boot: $DeviceSerial" }

    $previousLocation = Get-Location
    try {
        Set-Location $androidProject
        & '.\gradlew.bat' --no-daemon --console plain connectedRepDebugAndroidTest
        $exitCode = $LASTEXITCODE
    } finally {
        Set-Location $previousLocation
    }
}

$reportPath = Join-Path $artifacts 'android-instrumentation-test.json'
$xmlDir = Join-Path $androidProject 'app\build\outputs\androidTest-results\connected\debug\flavors\rep'
$xmlFiles = @(Get-ChildItem -LiteralPath $xmlDir -Filter '*.xml' -File -ErrorAction SilentlyContinue)
$summary = @()
foreach ($xmlFile in $xmlFiles) {
    [xml]$xml = Get-Content -LiteralPath $xmlFile.FullName -Raw
    foreach ($suite in @($xml.testsuites.testsuite) + @($xml.testsuite)) {
        if ($null -ne $suite) {
            $summary += [PSCustomObject]@{
                Name = [string]$suite.name
                Tests = [int]$suite.tests
                Failures = [int]$suite.failures
                Errors = [int]$suite.errors
                Skipped = [int]$suite.skipped
            }
        }
    }
}
$totalTests = 0
$totalFailures = 0
$totalErrors = 0
$totalSkipped = 0
foreach ($suite in $summary) {
    $totalTests += $suite.Tests
    $totalFailures += $suite.Failures
    $totalErrors += $suite.Errors
    $totalSkipped += $suite.Skipped
}
$failed = ($exitCode -ne 0) -or ($summary.Count -eq 0) -or ($totalFailures -gt 0) -or ($totalErrors -gt 0)
$report = [PSCustomObject]@{
    status = if ($failed) { 'FAIL' } else { 'PASS' }
    deviceSerial = $DeviceSerial
    androidBootCompleted = $true
    command = 'connectedRepDebugAndroidTest'
    scope = 'local synthetic instrumentation only; no external API, V2, or server connection'
    builtAtUtc = [DateTime]::UtcNow.ToString('o')
    exitCode = $exitCode
    totalTests = $totalTests
    totalFailures = $totalFailures
    totalErrors = $totalErrors
    totalSkipped = $totalSkipped
    suites = $summary
}
$report | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $reportPath -Encoding UTF8
$report | ConvertTo-Json -Depth 5
if ($failed) { throw "Android instrumentation tests failed; see $reportPath" }
