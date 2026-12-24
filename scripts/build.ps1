param([string]$Output='E:\Software\nikonapp\08-Tools\.tmp\t036-windows-v5-build',[string]$VcVars='C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat')
$ErrorActionPreference='Stop'
$env:TEMP='E:\Software\nikonapp\08-Tools\.tmp';$env:TMP=$env:TEMP
$env:NIKONFLOW_SOURCE_ROOT=Split-Path $PSScriptRoot -Parent
$env:NIKONFLOW_BUILD_ROOT=[IO.Path]::GetFullPath($Output)
$env:NIKONFLOW_VCVARS=$VcVars
if(-not(Test-Path -LiteralPath $VcVars)){throw 'MSVC x64 build tools not found'}
New-Item -ItemType Directory -Force -Path $Output | Out-Null
$compile=@'
@echo off
call "%NIKONFLOW_VCVARS%" >nul
if errorlevel 1 exit /b 1
cd /d "%NIKONFLOW_BUILD_ROOT%"
rc /nologo /c65001 /I "%NIKONFLOW_SOURCE_ROOT%\assets" /fo launcher.res "%NIKONFLOW_SOURCE_ROOT%\native\launcher.rc"
if errorlevel 1 exit /b 1
cl /nologo /EHsc /std:c++17 /O2 /utf-8 "%NIKONFLOW_SOURCE_ROOT%\native\launcher.cpp" launcher.res /Fe:NikonFlow-FlexibleColor.exe /Fo:launcher.obj /link /SUBSYSTEM:WINDOWS /INCREMENTAL:NO user32.lib
'@
$command=Join-Path $Output 'build-launcher.cmd'
[IO.File]::WriteAllText($command,$compile,[Text.UTF8Encoding]::new($false))
& $command
if($LASTEXITCODE -ne 0){throw 'Native launcher build failed'}
