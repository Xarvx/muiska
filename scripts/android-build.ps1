# Compila el APK de release de Muiska para Android.
#   pwsh scripts/android-build.ps1                 → arm64, release firmado
#   pwsh scripts/android-build.ps1 -Targets aarch64,armv7
#   pwsh scripts/android-build.ps1 -Debug
#   pwsh scripts/android-build.ps1 -TargetDir X:\cargo-target\muiska   (o $env:MUISKA_TARGET_DIR)
# La firma usa src-tauri/gen/android/keystore.properties (ignorado por git).
param(
    [string[]]$Targets = @("aarch64"),
    [switch]$Debug,
    # Directorio de compilación de Cargo; útil para sacarlo de un disco lleno.
    [string]$TargetDir = $env:MUISKA_TARGET_DIR
)
$ErrorActionPreference = "Stop"

$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { Join-Path $env:LOCALAPPDATA "Android\Sdk" }
if (-not (Test-Path $sdk)) { throw "No se encontró el Android SDK en $sdk" }
$ndk = if ($env:NDK_HOME) { $env:NDK_HOME } else {
    Get-ChildItem (Join-Path $sdk "ndk") -Directory | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $ndk) { throw "No hay NDK instalado en $sdk\ndk" }
$llvm = Join-Path $ndk "toolchains\llvm\prebuilt\windows-x86_64"

# Solo para este proceso: no se modifica el entorno del sistema.
$env:ANDROID_HOME = $sdk
$env:NDK_HOME = $ndk
$env:LIBCLANG_PATH = Join-Path $llvm "bin"   # bindgen de rquickjs-sys
# libclang usada desde fuera no añade sus headers internos (stdbool.h…): se pasan a mano.
$clangInc = Get-ChildItem (Join-Path $llvm "lib\clang") -Directory | Sort-Object Name -Descending |
    Select-Object -First 1 | ForEach-Object { Join-Path $_.FullName "include" }
$sysroot = Join-Path $llvm "sysroot"
$common = "--sysroot=$($sysroot -replace '\\','/') -isystem $($clangInc -replace '\\','/')"
# El NDK exige triples con nivel de API (minSdk 24). Una variable por target de Rust.
$minSdk = 24
$clangTriples = @{
    "aarch64-linux-android"   = "aarch64-linux-android$minSdk"
    "armv7-linux-androideabi" = "armv7a-linux-androideabi$minSdk"
    "i686-linux-android"      = "i686-linux-android$minSdk"
    "x86_64-linux-android"    = "x86_64-linux-android$minSdk"
}
foreach ($rustTarget in $clangTriples.Keys) {
    $name = "BINDGEN_EXTRA_CLANG_ARGS_" + ($rustTarget -replace '-', '_')
    Set-Item "env:$name" "$common --target=$($clangTriples[$rustTarget])"
}

& (Join-Path $PSScriptRoot "android-icons.ps1")
if ($TargetDir) { $env:CARGO_TARGET_DIR = $TargetDir; Write-Host "Target dir $TargetDir" }
Write-Host "SDK $sdk`nNDK $ndk`nTargets $($Targets -join ', ')"
$tauriArgs = @("tauri", "android", "build", "--apk", "--target") + $Targets
if ($Debug) { $tauriArgs += "--debug" }
Push-Location (Join-Path $PSScriptRoot "..")
try { npx @tauriArgs; if ($LASTEXITCODE) { exit $LASTEXITCODE } } finally { Pop-Location }
