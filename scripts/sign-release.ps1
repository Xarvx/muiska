# Firma los instaladores de una versión para el actualizador de la app (src-tauri/src/app_update.rs).
#   pwsh scripts/sign-release.ps1 -Version 0.4.0
# Lee releases/<versión>/ y deja un <archivo>.sig junto a cada instalador. Hay que subir los
# .sig a la release: sin ellos, la app avisa de la versión nueva pero no puede instalarla sola.
#
# La clave privada NO está en el repositorio. Por defecto se busca en ../muiska-keys/, o en
# $env:MUISKA_UPDATE_KEY. Si se pierde, las copias ya instaladas no podrán actualizarse solas.
param(
    [Parameter(Mandatory)][string]$Version,
    [string]$Key = $env:MUISKA_UPDATE_KEY
)
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot
if (-not $Key) { $Key = Join-Path (Split-Path $root) "muiska-keys\muiska-update.key" }
if (-not (Test-Path $Key)) { throw "No está la clave de firma en $Key" }
$dir = Join-Path $root "releases\$Version"

# La app busca estos nombres exactos (asset_name en app_update.rs) y la firma los incluye.
$files = "Muiska_${Version}_x64-setup.exe", "Muiska_${Version}_x64_en-US.msi", "muiska-$Version-arm64.apk" |
    ForEach-Object { Join-Path $dir $_ }
$missing = $files | Where-Object { -not (Test-Path $_) }
if ($missing) { throw "Faltan archivos:`n$($missing -join "`n")" }

Push-Location $root
try {
    foreach ($f in $files) {
        # Directo con node: el lanzador de npx pierde el argumento vacío (la clave no lleva contraseña).
        node node_modules/@tauri-apps/cli/tauri.js signer sign -f $Key -p "" $f | Out-Null
        if ($LASTEXITCODE -or -not (Test-Path "$f.sig")) { throw "No se pudo firmar $f" }
        Write-Host "firmado $(Split-Path $f -Leaf)"
    }
} finally { Pop-Location }
