#Requires -Version 5.1
<#
.SYNOPSIS
  家人位置（定位上报）APK 手工构建流水线。
  无 Gradle、无 Android Studio、无 AndroidX：aapt2 + javac + d8 + jar + zipalign + apksigner。
  与 android/build-apk.ps1 同一套工具链（<repo>/toolchain）。

.DESCRIPTION
  输入：android-reporter/AndroidManifest.xml、android-reporter/res/**、android-reporter/src/**/*.java
  输出：dist/FamilyLocationReporter-<versionName>.apk（版本号取自 AndroidManifest.xml）
        已用 android-reporter/keystore/reporter.keystore 签名（首次构建自动生成，不入库）

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File android-reporter\build-apk.ps1
#>
[CmdletBinding()]
param(
    [string]$ToolchainDir = $env:BUTLER_TOOLCHAIN,
    [string]$PythonExe = $env:BUTLER_PYTHON
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# 路径与常量
# ---------------------------------------------------------------------------
$AndroidDir = $PSScriptRoot
$RepoRoot = Split-Path -Parent $AndroidDir
$BuildDir = Join-Path $AndroidDir 'build'
$GenDir = Join-Path $BuildDir 'gen'
$ClassesDir = Join-Path $BuildDir 'classes'
$DexDir = Join-Path $BuildDir 'dex'
$ResZip = Join-Path $BuildDir 'res.zip'
$UnsignedApk = Join-Path $BuildDir 'app-unsigned.apk'
$AlignedApk = Join-Path $BuildDir 'app-aligned.apk'
$DistDir = Join-Path $RepoRoot 'dist'
$ManifestPath = Join-Path $AndroidDir 'AndroidManifest.xml'

# 版本号只有一个来源：AndroidManifest.xml。APK 文件名、badging 断言都从它派生，
# 避免「脚本里写 0.1.0、manifest 里写 0.1.1」这种产物名对不上的情况。
$ManifestXml = [xml](Get-Content $ManifestPath -Raw -Encoding UTF8)
$VersionName = [string]$ManifestXml.manifest.versionName
$VersionCode = [string]$ManifestXml.manifest.versionCode
if (-not $VersionName -or -not $VersionCode) {
    throw "AndroidManifest.xml 缺少 android:versionName / android:versionCode"
}
$ApkName = "FamilyLocationReporter-$VersionName.apk"
$ApkOut = Join-Path $DistDir $ApkName
$KeystoreDir = Join-Path $AndroidDir 'keystore'
$Keystore = Join-Path $KeystoreDir 'reporter.keystore'
$PackageName = 'com.superbutler.reporter'
$MinSdk = 26
$TargetSdk = 36
$MaxApkBytes = 5MB

function Write-Step([string]$Message) {
    Write-Host ''
    Write-Host "=== $Message ===" -ForegroundColor Cyan
}

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)][string]$Exe,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    Write-Verbose ("$Exe " + ($Arguments -join ' '))
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw ("命令失败 (exit {0}): {1} {2}" -f $LASTEXITCODE, $Exe, ($Arguments -join ' '))
    }
}

function Resolve-Jdk([string]$ToolchainRoot) {
    $candidates = New-Object System.Collections.Generic.List[string]
    $candidates.Add((Join-Path $ToolchainRoot 'jdk'))
    foreach ($dir in @(Get-ChildItem $ToolchainRoot -Directory -ErrorAction SilentlyContinue)) {
        if ($dir.Name -like 'jdk*') { $candidates.Add($dir.FullName) }
        if ($dir.Name -like 'extract-jdk*') {
            $candidates.Add($dir.FullName)
            foreach ($sub in @(Get-ChildItem $dir.FullName -Directory -ErrorAction SilentlyContinue)) {
                $candidates.Add($sub.FullName)
            }
        }
    }
    foreach ($c in $candidates) {
        if (Test-Path (Join-Path $c 'bin\java.exe')) { return $c }
    }
    throw "找不到 JDK：期望 $ToolchainRoot\jdk\bin\java.exe"
}

function Resolve-BuildTools([string]$ToolchainRoot) {
    $roots = @(
        (Join-Path $ToolchainRoot 'android-sdk\build-tools'),
        (Join-Path $ToolchainRoot 'extract-buildtools')
    )
    foreach ($root in $roots) {
        if (-not (Test-Path $root)) { continue }
        if (Test-Path (Join-Path $root 'aapt2.exe')) { return $root }
        $versions = @(Get-ChildItem $root -Directory -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending)
        foreach ($v in $versions) {
            if (Test-Path (Join-Path $v.FullName 'aapt2.exe')) { return $v.FullName }
        }
    }
    throw "找不到 Android build-tools（aapt2.exe）"
}

function Resolve-AndroidJar([string]$ToolchainRoot) {
    $roots = @(
        (Join-Path $ToolchainRoot 'android-sdk\platforms'),
        (Join-Path $ToolchainRoot 'extract-platform')
    )
    foreach ($root in $roots) {
        if (-not (Test-Path $root)) { continue }
        if (Test-Path (Join-Path $root 'android.jar')) { return (Join-Path $root 'android.jar') }
        $dirs = @(Get-ChildItem $root -Directory -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending)
        foreach ($d in $dirs) {
            $jar = Join-Path $d.FullName 'android.jar'
            if (Test-Path $jar) { return $jar }
        }
    }
    throw "找不到 android.jar"
}

# ---------------------------------------------------------------------------
# 0. 定位工具链
# ---------------------------------------------------------------------------
Write-Step '0/9 定位工具链'
if (-not $ToolchainDir) { $ToolchainDir = Join-Path $RepoRoot 'toolchain' }
$ToolchainDir = [System.IO.Path]::GetFullPath($ToolchainDir)
if (-not (Test-Path $ToolchainDir)) {
    throw "找不到工具链目录：$ToolchainDir（可用 -ToolchainDir 或 BUTLER_TOOLCHAIN 指定）"
}

$JdkDir = Resolve-Jdk $ToolchainDir
$BuildToolsDir = Resolve-BuildTools $ToolchainDir
$AndroidJar = Resolve-AndroidJar $ToolchainDir

$Java = Join-Path $JdkDir 'bin\java.exe'
$Javac = Join-Path $JdkDir 'bin\javac.exe'
$Jar = Join-Path $JdkDir 'bin\jar.exe'
$Keytool = Join-Path $JdkDir 'bin\keytool.exe'
$Aapt2 = Join-Path $BuildToolsDir 'aapt2.exe'
$ZipAlign = Join-Path $BuildToolsDir 'zipalign.exe'
$D8Jar = Join-Path $BuildToolsDir 'lib\d8.jar'
$ApkSignerJar = Join-Path $BuildToolsDir 'lib\apksigner.jar'

foreach ($tool in @($Java, $Javac, $Jar, $Keytool, $Aapt2, $ZipAlign, $D8Jar, $ApkSignerJar, $AndroidJar)) {
    if (-not (Test-Path $tool)) { throw "缺少工具：$tool" }
}

Write-Host "JDK          : $JdkDir"
Write-Host "Build-Tools  : $BuildToolsDir"
Write-Host "Platform JAR : $AndroidJar"

# ---------------------------------------------------------------------------
# 1. 图标（缺失时报错；图标已随仓库提供）
# ---------------------------------------------------------------------------
Write-Step '1/9 检查启动图标'
$IconFiles = @(
    'res\mipmap-mdpi\ic_launcher.png',
    'res\mipmap-hdpi\ic_launcher.png',
    'res\mipmap-xhdpi\ic_launcher.png',
    'res\mipmap-xxhdpi\ic_launcher.png',
    'res\mipmap-xxxhdpi\ic_launcher.png'
)
$MissingIcons = @($IconFiles | Where-Object { -not (Test-Path (Join-Path $AndroidDir $_)) })
if ($MissingIcons.Count -gt 0) {
    throw "缺少图标：$($MissingIcons -join ', ')（请从 android/res 复制 mipmap 图标到 android-reporter/res）"
}
Write-Host "图标就绪：$($IconFiles.Count) 档 mipmap"

# ---------------------------------------------------------------------------
# 2. 清理 + 准备输出目录
# ---------------------------------------------------------------------------
Write-Step '2/9 清理构建目录'
if (Test-Path $BuildDir) { Remove-Item $BuildDir -Recurse -Force }
foreach ($dir in @($BuildDir, $GenDir, $ClassesDir, $DexDir, $DistDir, $KeystoreDir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
}
Write-Host "构建目录：$BuildDir"

# ---------------------------------------------------------------------------
# 3. aapt2 compile：编译资源
# ---------------------------------------------------------------------------
Write-Step '3/9 aapt2 compile（资源编译）'
Invoke-Native $Aapt2 @(
    'compile',
    '--dir', (Join-Path $AndroidDir 'res'),
    '-o', $ResZip
)

# ---------------------------------------------------------------------------
# 4. aapt2 link：生成未签名 APK + R.java
# ---------------------------------------------------------------------------
Write-Step '4/9 aapt2 link（资源链接 / 生成 R.java）'
$AaptArgs = @(
    'link',
    '-o', $UnsignedApk,
    '-I', $AndroidJar,
    '--manifest', (Join-Path $AndroidDir 'AndroidManifest.xml'),
    '--java', $GenDir,
    '--auto-add-overlay',
    '--min-sdk-version', "$MinSdk",
    '--target-sdk-version', "$TargetSdk",
    $ResZip
)
$AssetsDir = Join-Path $AndroidDir 'assets'
if (Test-Path $AssetsDir) { $AaptArgs += @('-A', $AssetsDir) }
Invoke-Native $Aapt2 $AaptArgs

# ---------------------------------------------------------------------------
# 5. javac：编译 Java（含 aapt2 生成的 R.java）
# ---------------------------------------------------------------------------
Write-Step '5/9 javac（Java 源码编译）'
$Sources = @(
    @(Get-ChildItem (Join-Path $AndroidDir 'src') -Recurse -Filter '*.java' -ErrorAction SilentlyContinue |
        ForEach-Object { $_.FullName })
)
$GeneratedSources = @(
    @(Get-ChildItem $GenDir -Recurse -Filter '*.java' -ErrorAction SilentlyContinue |
        ForEach-Object { $_.FullName })
)
if ($Sources.Count -eq 0) { throw 'src/ 下没有 Java 源文件' }
$AllSources = @($Sources + $GeneratedSources)
Write-Host "Java 源文件：$($AllSources.Count) 个"
Invoke-Native $Javac (@(
        '-encoding', 'UTF-8',
        '-source', '8',
        '-target', '8',
        '-bootclasspath', $AndroidJar,
        '-Xlint:-options',
        '-d', $ClassesDir
    ) + $AllSources)

# ---------------------------------------------------------------------------
# 6. d8：class -> dex
# ---------------------------------------------------------------------------
Write-Step '6/9 d8（生成 classes.dex）'
$ClassFiles = @(
    @(Get-ChildItem $ClassesDir -Recurse -Filter '*.class' -ErrorAction SilentlyContinue |
        ForEach-Object { $_.FullName })
)
if ($ClassFiles.Count -eq 0) { throw '没有生成任何 .class 文件' }
Invoke-Native $Java (@(
        '-cp', $D8Jar,
        'com.android.tools.r8.D8',
        '--release',
        '--min-api', "$MinSdk",
        '--lib', $AndroidJar,
        '--output', $DexDir
    ) + $ClassFiles)
$DexFile = Join-Path $DexDir 'classes.dex'
if (-not (Test-Path $DexFile)) { throw 'd8 未生成 classes.dex' }

# ---------------------------------------------------------------------------
# 7. jar：把 classes.dex 放进 APK
# ---------------------------------------------------------------------------
Write-Step '7/9 jar（把 classes.dex 写入 APK）'
Push-Location $DexDir
try {
    Invoke-Native $Jar @('uf', $UnsignedApk, 'classes.dex')
}
finally {
    Pop-Location
}

# ---------------------------------------------------------------------------
# 8. zipalign + apksigner 签名
# ---------------------------------------------------------------------------
Write-Step '8/9 zipalign + apksigner（对齐与签名）'
Invoke-Native $ZipAlign @('-f', '4', $UnsignedApk, $AlignedApk)

if (-not (Test-Path $Keystore)) {
    Write-Host "生成测试签名密钥库：$Keystore"
    Invoke-Native $Keytool @(
        '-genkeypair', '-v',
        '-keystore', $Keystore,
        '-alias', 'reporter',
        '-keyalg', 'RSA',
        '-keysize', '2048',
        '-validity', '10000',
        '-storepass', 'reporter',
        '-keypass', 'reporter',
        '-dname', 'CN=Super Butler Reporter, OU=Home Lab, O=Super Butler, L=KL, C=MY'
    )
}

if (Test-Path $ApkOut) { Remove-Item $ApkOut -Force }
Invoke-Native $Java @(
    '-jar', $ApkSignerJar,
    'sign',
    '--ks', $Keystore,
    '--ks-key-alias', 'reporter',
    '--ks-pass', 'pass:reporter',
    '--key-pass', 'pass:reporter',
    '--min-sdk-version', "$MinSdk",
    '--out', $ApkOut,
    $AlignedApk
)

# ---------------------------------------------------------------------------
# 9. 验证与报告
# ---------------------------------------------------------------------------
Write-Step '9/9 验证产物'
$BadgingRaw = & $Aapt2 'dump' 'badging' $ApkOut 2>&1
$Badging = ($BadgingRaw | Out-String)
Write-Host '--- aapt2 dump badging ---'
Write-Host $Badging

Write-Host '--- apksigner verify --print-certs ---'
& $Java '-jar' $ApkSignerJar 'verify' '--print-certs' $ApkOut
if ($LASTEXITCODE -ne 0) { throw 'apksigner verify 失败' }

$ZipEntries = @((& $Jar 'tf' $ApkOut) 2>&1 | ForEach-Object { "$_" })
Write-Host '--- APK 关键条目 ---'
$requiredEntries = @(
    'AndroidManifest.xml',
    'resources.arsc',
    'classes.dex'
)
foreach ($entry in $requiredEntries) {
    $hit = $ZipEntries | Where-Object { $_ -eq $entry }
    if ($hit) { Write-Host ("  [OK]   " + $entry) }
    else { throw ("APK 内缺少关键条目：" + $entry) }
}
$MipmapEntry = $ZipEntries | Where-Object { $_ -like 'res/mipmap-*ic_launcher*' } | Select-Object -First 1
if ($MipmapEntry) { Write-Host ("  [OK]   " + $MipmapEntry) }
else { throw 'APK 内缺少启动图标资源' }

$ApkItem = Get-Item $ApkOut
$ApkSizeMb = [math]::Round($ApkItem.Length / 1MB, 2)
Write-Host ''
Write-Host ("APK: {0}" -f $ApkItem.FullName)
Write-Host ("大小: {0} bytes ({1} MB)" -f $ApkItem.Length, $ApkSizeMb)
Write-Host ("SHA256: {0}" -f (Get-FileHash $ApkOut -Algorithm SHA256).Hash)

# 断言：包名 / 版本 / SDK / 启动 Activity
$expectedBadging = @(
    "package: name='$PackageName'",
    "versionCode='$VersionCode'",
    "versionName='$VersionName'",
    "minSdkVersion:'$MinSdk'",
    "targetSdkVersion:'$TargetSdk'",
    "launchable-activity: name='$PackageName.MainActivity'",
    "uses-permission: name='android.permission.ACCESS_WIFI_STATE'",
    "uses-permission: name='android.permission.RECEIVE_BOOT_COMPLETED'"
)
foreach ($expect in $expectedBadging) {
    if ($Badging -notlike ("*" + $expect + "*")) {
        throw ("badging 校验失败，缺少：{0}" -f $expect)
    }
}
if ($ApkItem.Length -ge $MaxApkBytes) {
    throw ("APK 体积 {0} MB 超过 5 MB 目标上限" -f $ApkSizeMb)
}

# 断言：界面显示的版本号常量与 manifest 保持一致（两者不一致会导致状态页版本显示错误）
$PrefsPath = Join-Path $AndroidDir 'src/com/superbutler/reporter/Prefs.java'
$PrefsText = Get-Content $PrefsPath -Raw -Encoding UTF8
if ($PrefsText -notmatch ('APP_VERSION\s*=\s*"' + [regex]::Escape($VersionName) + '"')) {
    throw ("Prefs.APP_VERSION 与 AndroidManifest versionName ({0}) 不一致" -f $VersionName)
}
Write-Host ("  [OK]   Prefs.APP_VERSION = {0}" -f $VersionName)

Write-Host ''
Write-Host ("✅ 构建成功：dist/{0} 已生成并通过静态校验" -f $ApkName) -ForegroundColor Green
Write-Host ('安装：adb install -r "dist\' + $ApkName + '"') -ForegroundColor Green
exit 0
