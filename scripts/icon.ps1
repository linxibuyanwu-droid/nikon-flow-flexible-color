$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$base=Split-Path $PSScriptRoot -Parent
$bitmap=New-Object System.Drawing.Bitmap 256,256
$g=[System.Drawing.Graphics]::FromImage($bitmap)
$g.SmoothingMode=[System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)
$outline=New-Object System.Drawing.Drawing2D.GraphicsPath
$outline.AddArc(8,8,100,100,180,90);$outline.AddArc(148,8,100,100,270,90);$outline.AddArc(148,148,100,100,0,90);$outline.AddArc(8,148,100,100,90,90);$outline.CloseFigure()
$brush=New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml('#263f40'))
$g.FillPath($brush,$outline);$brush.Dispose()
$colors=@('#e9c779','#c9d09a','#7cb3a1','#6d9eac','#b3a0b7','#d79b8b')
for($i=0;$i -lt 6;$i++){
  $pts=@()
  foreach($pair in @(@(-90,80),@(-30,80),@(-30,28),@(-90,28))){$a=($pair[0]+$i*60)*[Math]::PI/180;$pts+=New-Object System.Drawing.PointF ([single](128+[Math]::Cos($a)*$pair[1])),([single](128+[Math]::Sin($a)*$pair[1]))}
  $brush=New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml($colors[$i]));$g.FillPolygon($brush,[System.Drawing.PointF[]]$pts);$brush.Dispose()
}
$brush=New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml('#f9f4e4'));$g.FillEllipse($brush,111,111,34,34);$brush.Dispose();$g.Dispose()
$png=Join-Path $base 'assets/icon.png';$bitmap.Save($png,[System.Drawing.Imaging.ImageFormat]::Png);$bitmap.Dispose();$outline.Dispose()
$bytes=[System.IO.File]::ReadAllBytes($png);$stream=[System.IO.File]::Create((Join-Path $base 'assets/icon.ico'));$writer=New-Object System.IO.BinaryWriter $stream
$writer.Write([uint16]0);$writer.Write([uint16]1);$writer.Write([uint16]1);$writer.Write([byte]0);$writer.Write([byte]0);$writer.Write([byte]0);$writer.Write([byte]0);$writer.Write([uint16]1);$writer.Write([uint16]32);$writer.Write([uint32]$bytes.Length);$writer.Write([uint32]22);$writer.Write($bytes);$writer.Dispose()
Write-Output 'Generated original SVG/PNG/ICO application icon.'
