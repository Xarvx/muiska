# Copia el icono de Muiska al proyecto Android generado (gen/android), que
# conserva los PNG de la plantilla de Tauri si no se regeneran.
# El primer plano adaptativo se reduce al ~64 % para caber en la zona segura
# (el lanzador recorta el 33 % exterior) y se pone sobre un fondo oscuro.
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root "src-tauri/icons/icon.png"
$res = Join-Path $root "src-tauri/gen/android/app/src/main/res"
$bg = "#1A1726"

$dens = @{ "mdpi" = 1; "hdpi" = 1.5; "xhdpi" = 2; "xxhdpi" = 3; "xxxhdpi" = 4 }
$img = [System.Drawing.Image]::FromFile($src)

function Save-Icon([int]$size, [double]$scale, [string]$path, [string]$fill, [bool]$round) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = "AntiAlias"; $g.InterpolationMode = "HighQualityBicubic"; $g.PixelOffsetMode = "HighQuality"
  $g.Clear([System.Drawing.Color]::Transparent)
  if ($fill) {
    $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml($fill))
    if ($round) { $g.FillEllipse($brush, 0, 0, $size, $size) }
    else {
      $r = [int]($size * 0.22); $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
      $gp.AddArc(0, 0, $r * 2, $r * 2, 180, 90); $gp.AddArc($size - $r * 2, 0, $r * 2, $r * 2, 270, 90)
      $gp.AddArc($size - $r * 2, $size - $r * 2, $r * 2, $r * 2, 0, 90); $gp.AddArc(0, $size - $r * 2, $r * 2, $r * 2, 90, 90)
      $gp.CloseFigure(); $g.FillPath($brush, $gp)
    }
  }
  $w = [int]($size * $scale); $o = [int](($size - $w) / 2)
  $g.DrawImage($img, $o, $o, $w, $w)
  $g.Dispose(); $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
}

foreach ($d in $dens.Keys) {
  $dir = Join-Path $res "mipmap-$d"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $k = $dens[$d]
  Save-Icon ([int](108 * $k)) 0.64 (Join-Path $dir "ic_launcher_foreground.png") $null $false
  Save-Icon ([int](48 * $k)) 0.78 (Join-Path $dir "ic_launcher.png") $bg $false
  Save-Icon ([int](48 * $k)) 0.74 (Join-Path $dir "ic_launcher_round.png") $bg $true
}
$img.Dispose()

$any = Join-Path $res "mipmap-anydpi-v26"
New-Item -ItemType Directory -Force $any | Out-Null
$xml = @"
<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
  <background android:drawable="@color/ic_launcher_background"/>
  <monochrome android:drawable="@mipmap/ic_launcher_foreground"/>
</adaptive-icon>
"@
Set-Content (Join-Path $any "ic_launcher.xml") $xml -Encoding utf8
Set-Content (Join-Path $any "ic_launcher_round.xml") $xml -Encoding utf8
Set-Content (Join-Path $res "values/ic_launcher_background.xml") @"
<?xml version="1.0" encoding="utf-8"?>
<resources>
  <color name="ic_launcher_background">$bg</color>
</resources>
"@ -Encoding utf8
# Restos vectoriales de la plantilla (el logo de Tauri).
Remove-Item -ErrorAction SilentlyContinue (Join-Path $res "drawable-v24/ic_launcher_foreground.xml"), (Join-Path $res "drawable/ic_launcher_background.xml")
"Iconos de Android actualizados."
