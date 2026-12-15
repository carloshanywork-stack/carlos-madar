$ErrorActionPreference = 'Stop'

$v3Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$androidProject = Join-Path $v3Root 'apps\android'
$artifacts = Join-Path $v3Root '.artifacts\android'
$localData = Join-Path $v3Root '.local-data'
$sdk = Join-Path $v3Root '.tools\android-sdk'
$env:JAVA_HOME = Join-Path $v3Root '.tools\jdk17\current'
$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk
$env:ANDROID_USER_HOME = Join-Path $localData 'android-user'
$env:GRADLE_USER_HOME = Join-Path $localData 'gradle-user'
$env:TEMP = Join-Path $localData 'tmp'
$env:TMP = $env:TEMP
$isolatedJavaHome = Join-Path $localData 'java-user'
$env:JAVA_TOOL_OPTIONS = '-Duser.home="{0}" -Djava.io.tmpdir="{1}"' -f $isolatedJavaHome, $env:TEMP

foreach ($path in @($env:ANDROID_USER_HOME, $env:GRADLE_USER_HOME, $env:TEMP, $isolatedJavaHome, $artifacts)) {
    New-Item -ItemType Directory -Path $path -Force | Out-Null
}

if (!(Test-Path (Join-Path $env:JAVA_HOME 'bin\java.exe'))) { throw 'V3-local JDK 17 was not found.' }
if (!(Test-Path (Join-Path $sdk 'platforms\android-36\android.jar'))) { throw 'V3-local Android API 36 SDK was not found.' }

$previousLocation = Get-Location
try {
    Set-Location $androidProject
    & '.\gradlew.bat' --no-daemon --console plain testRepDebugUnitTest testAdminDebugUnitTest assembleRepDebug assembleAdminDebug assembleRepDebugAndroidTest assembleRepRelease assembleAdminRelease
    if ($LASTEXITCODE -ne 0) { throw "Android unit tests or build failed with exit code $LASTEXITCODE." }
} finally {
    Set-Location $previousLocation
}

$unitTestRuns = foreach ($flavor in @('Rep', 'Admin')) {
    $task = "test${flavor}DebugUnitTest"
    $reportDir = Join-Path $androidProject "app\build\test-results\$task"
    $xmlReports = @(Get-ChildItem -LiteralPath $reportDir -Filter '*.xml' -File -ErrorAction SilentlyContinue)
    $tests = 0
    $failures = 0
    $errors = 0
    $skipped = 0
    foreach ($xmlReport in $xmlReports) {
        [xml]$xml = Get-Content -LiteralPath $xmlReport.FullName -Raw
        $tests += [int]$xml.testsuite.tests
        $failures += [int]$xml.testsuite.failures
        $errors += [int]$xml.testsuite.errors
        $skipped += [int]$xml.testsuite.skipped
    }
    if ($xmlReports.Count -eq 0 -or $tests -eq 0 -or $failures -gt 0 -or $errors -gt 0 -or $skipped -gt 0) {
        throw "Android unit test results are missing or failing for $task."
    }
    [PSCustomObject]@{
        Task = $task
        Status = 'PASS'
        Tests = $tests
        Failures = $failures
        Errors = $errors
        Skipped = $skipped
    }
}

$outputs = @(
    @{ Source = 'app\build\outputs\apk\rep\debug\app-rep-debug.apk'; Name = 'MADAR-REP-3.0.0-rc.0-test.apk' },
    @{ Source = 'app\build\outputs\apk\admin\debug\app-admin-debug.apk'; Name = 'MADAR-ADMIN-3.0.0-rc.0-test.apk' }
)
$hashes = foreach ($item in $outputs) {
    $source = Join-Path $androidProject $item.Source
    if (!(Test-Path $source)) { throw "Expected APK was not produced: $source" }
    $target = Join-Path $artifacts $item.Name
    Copy-Item -LiteralPath $source -Destination $target -Force
    $algorithm = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($target)
    try { $digest = $algorithm.ComputeHash($stream) }
    finally { $stream.Dispose(); $algorithm.Dispose() }
    $hex = [System.BitConverter]::ToString($digest).Replace('-', '')
    [PSCustomObject]@{ File = $item.Name; Bytes = (Get-Item -LiteralPath $target).Length; SHA256 = $hex }
}
$releaseOutputs = @(
    @{ Source = 'app\build\outputs\apk\rep\release\app-rep-release-unsigned.apk'; Name = 'rep' },
    @{ Source = 'app\build\outputs\apk\admin\release\app-admin-release-unsigned.apk'; Name = 'admin' }
)
$releaseBuilds = foreach ($item in $releaseOutputs) {
    $source = Join-Path $androidProject $item.Source
    if (!(Test-Path $source)) { throw "Expected unsigned release variant was not produced: $source" }
    $algorithm = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($source)
    try { $digest = $algorithm.ComputeHash($stream) }
    finally { $stream.Dispose(); $algorithm.Dispose() }
    [PSCustomObject]@{
        Role = $item.Name
        File = $item.Source.Replace('app\build\outputs\apk\', '')
        Bytes = (Get-Item -LiteralPath $source).Length
        SHA256 = [System.BitConverter]::ToString($digest).Replace('-', '')
        Signed = $false
        Packaged = $false
    }
}

$report = [PSCustomObject]@{
    status = 'PASS'
    build = 'testRepDebugUnitTest testAdminDebugUnitTest assembleRepDebug assembleAdminDebug assembleRepDebugAndroidTest assembleRepRelease assembleAdminRelease'
    unitTests = $unitTestRuns
    scope = 'synthetic local unit tests, debug/test builds, AndroidTest compilation, and unsigned minified release variants; no production signing, external API, V2, or server connection'
    builtAtUtc = [DateTime]::UtcNow.ToString('o')
    artifacts = $hashes
    unsignedReleaseBuilds = $releaseBuilds
}
$reportPath = Join-Path $artifacts 'android-build.json'
$report | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $reportPath -Encoding UTF8
$report | ConvertTo-Json -Depth 5
