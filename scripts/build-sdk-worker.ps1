param(
 [Parameter(Mandatory=$true)][string]$SdkWinRoot,
 [string]$Output='E:\Software\nikonapp\08-Tools\.tmp\t038-sdk-runtime',
 [string]$VcVars='C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
)
$ErrorActionPreference='Stop'
$env:TEMP='E:\Software\nikonapp\08-Tools\.tmp';$env:TMP=$env:TEMP
$sourceRoot=Split-Path $PSScriptRoot -Parent
$sdk=[IO.Path]::GetFullPath($SdkWinRoot)
$destination=[IO.Path]::GetFullPath($Output).TrimEnd('\')
$tempRoot=[IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')+'\'
if(-not $destination.StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase)){throw 'SDK build output must remain under E-drive project temp'}
if(Test-Path -LiteralPath $destination){throw 'Select a new SDK runtime output directory; existing output is preserved'}
foreach($value in @($sdk,$destination,$sourceRoot,$VcVars)){if($value -match '[%"\r\n]'){throw 'Unsupported command-script path characters'}}
$bin=Join-Path $sdk 'Bin/x64/Release'
$required=@('NkImgSDK.dll','Elm.dll','Elm.nlf','tbb.dll','tbbmalloc.dll','RCSigProc.dll','prm.bin')
foreach($name in $required){$item=Get-Item -LiteralPath (Join-Path $bin $name);if($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw "Invalid SDK runtime resource: $name"}}
foreach($name in @('NkImgSDK.dll','Elm.dll','RCSigProc.dll')){
 $signature=Get-AuthenticodeSignature -LiteralPath (Join-Path $bin $name)
 if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'NIKON'){throw "Untrusted Nikon runtime: $name"}
}
if(-not(Test-Path -LiteralPath $VcVars)){throw 'MSVC x64 toolchain not found'}
$include=Join-Path $sdk 'Include'
if(-not(Test-Path -LiteralPath (Join-Path $include 'Nkfl_Interface.h'))){throw 'Official SDK header missing'}
$profiles=@(Get-ChildItem -LiteralPath (Join-Path $sdk 'Profiles') -File)
if($profiles.Count -ne 25){throw 'Expected validated SDK package with 25 profiles; other SDK versions require review'}
foreach($profile in $profiles){if($profile.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Linked SDK profile rejected'}}
$runtimeBin=Join-Path $destination 'Bin/x64/Release'
$profileOutput=Join-Path $destination 'Profiles'
New-Item -ItemType Directory -Path $runtimeBin,$profileOutput | Out-Null
foreach($name in $required){Copy-Item -LiteralPath (Join-Path $bin $name) -Destination $runtimeBin}
foreach($profile in $profiles){Copy-Item -LiteralPath $profile.FullName -Destination $profileOutput}
$env:NIKONFLOW_SDK_VCVARS=$VcVars
$env:NIKONFLOW_SDK_INCLUDE=$include
$env:NIKONFLOW_SDK_WORKER_SOURCE=Join-Path $sourceRoot 'native/sdk-worker.cpp'
$env:NIKONFLOW_SDK_WORKER_OUTPUT=$runtimeBin
$command=@'
@echo off
call "%NIKONFLOW_SDK_VCVARS%" >nul
if errorlevel 1 exit /b 1
cd /d "%NIKONFLOW_SDK_WORKER_OUTPUT%"
cl /nologo /EHsc /std:c++17 /O2 /utf-8 /I "%NIKONFLOW_SDK_INCLUDE%" "%NIKONFLOW_SDK_WORKER_SOURCE%" /Fe:sdk-worker.exe /Fo:sdk-worker.obj /link /INCREMENTAL:NO
'@
$commandPath=Join-Path $destination 'compile-sdk-worker.cmd'
[IO.File]::WriteAllText($commandPath,$command,[Text.UTF8Encoding]::new($false))
& $commandPath
if($LASTEXITCODE -ne 0){throw 'SDK worker compile failed; evidence retained'}
$manifest=[ordered]@{status='built-not-integrated';sdkVersion=(Get-Item -LiteralPath (Join-Path $runtimeBin 'NkImgSDK.dll')).VersionInfo.FileVersion;worker='Bin/x64/Release/sdk-worker.exe';requirements='Worker and full official runtime, including prm.bin, remain in the same directory';files=@()}
foreach($name in $required){$manifest.files+=@{name=$name;sha256=(Get-FileHash -LiteralPath (Join-Path $runtimeBin $name) -Algorithm SHA256).Hash}}
$manifest|ConvertTo-Json -Depth 5|Set-Content -LiteralPath (Join-Path $destination 'sdk-runtime-build.json') -Encoding UTF8
Write-Output "SDK worker built: $runtimeBin\sdk-worker.exe"
