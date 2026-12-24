param([string]$ElectronRuntime='E:\Software\MistBridge\node_modules\electron\dist',[string]$Output='E:\Software\nikonapp\08-Tools\.tmp\t036-windows-v5-build\portable')
$ErrorActionPreference='Stop'
$env:TEMP=Split-Path $Output -Parent;$env:TMP=$env:TEMP
$base=Split-Path $PSScriptRoot -Parent
if(-not (Test-Path -LiteralPath (Join-Path $ElectronRuntime 'electron.exe'))){throw 'Electron runtime not found'}
if(Test-Path -LiteralPath (Join-Path $Output 'runtime')){throw 'Output already exists; select a new empty output directory'}
New-Item -ItemType Directory -Force -Path $Output | Out-Null
Copy-Item -LiteralPath $ElectronRuntime -Destination (Join-Path $Output 'runtime') -Recurse -Force
# 只修改本次输出副本；先移除默认图标的所有语言资源，再写入原创 ICO 全部帧。
if(-not ('NikonFlow.IconResources' -as [type])){
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
namespace NikonFlow {
 public static class IconResources {
  delegate bool NameCallback(IntPtr module,IntPtr type,IntPtr name,IntPtr param);
  delegate bool LanguageCallback(IntPtr module,IntPtr type,IntPtr name,ushort language,IntPtr param);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr BeginUpdateResourceW(string file,bool deleteExisting);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool UpdateResourceW(IntPtr update,IntPtr type,IntPtr name,ushort language,byte[] data,uint size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool EndUpdateResourceW(IntPtr update,bool discard);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr LoadLibraryExW(string file,IntPtr handle,uint flags);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool EnumResourceNamesW(IntPtr module,IntPtr type,NameCallback callback,IntPtr param);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool EnumResourceLanguagesW(IntPtr module,IntPtr type,IntPtr name,LanguageCallback callback,IntPtr param);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr FindResourceExW(IntPtr module,IntPtr type,IntPtr name,ushort language);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr LoadResource(IntPtr module,IntPtr resource);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr LockResource(IntPtr resource);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint SizeofResource(IntPtr module,IntPtr resource);
  [DllImport("kernel32.dll")] static extern bool FreeLibrary(IntPtr module);
  class Entry { public IntPtr Type,Name; public ushort Language; }
  static void Check(bool ok,string step){if(!ok)throw new Win32Exception(Marshal.GetLastWin32Error(),step);}
  static IntPtr Open(string file){IntPtr module=LoadLibraryExW(file,IntPtr.Zero,0x22);Check(module!=IntPtr.Zero,"LoadLibraryExW");return module;}
  static List<Entry> Entries(IntPtr module,List<IntPtr> allocated){
   var entries=new List<Entry>();
   foreach(int typeId in new[]{3,14}){
    NameCallback callback=(m,t,n,p)=>{
     IntPtr name=n;if((n.ToInt64()>>16)!=0){name=Marshal.StringToHGlobalUni(Marshal.PtrToStringUni(n));allocated.Add(name);}
     LanguageCallback languages=(lm,lt,ln,language,lp)=>{entries.Add(new Entry{Type=t,Name=name,Language=language});return true;};
     Check(EnumResourceLanguagesW(m,t,n,languages,IntPtr.Zero),"EnumResourceLanguagesW");GC.KeepAlive(languages);return true;
    };
    bool ok=EnumResourceNamesW(module,new IntPtr(typeId),callback,IntPtr.Zero);
    if(!ok&&Marshal.GetLastWin32Error()!=1813)Check(false,"EnumResourceNamesW");GC.KeepAlive(callback);
   }
   return entries;
  }
  static byte[] Resource(IntPtr module,int type,int id){
   IntPtr resource=FindResourceExW(module,new IntPtr(type),new IntPtr(id),0);Check(resource!=IntPtr.Zero,"FindResourceExW");
   uint size=SizeofResource(module,resource);Check(size>0,"SizeofResource");
   IntPtr loaded=LoadResource(module,resource);Check(loaded!=IntPtr.Zero,"LoadResource");IntPtr data=LockResource(loaded);Check(data!=IntPtr.Zero,"LockResource");
   var bytes=new byte[checked((int)size)];Marshal.Copy(data,bytes,0,bytes.Length);return bytes;
  }
  static bool Equal(byte[] a,byte[] b){if(a.Length!=b.Length)return false;for(int i=0;i<a.Length;i++)if(a[i]!=b[i])return false;return true;}
  public static int ReplaceAndVerify(string file,string icoFile){
   byte[] ico=File.ReadAllBytes(icoFile);if(ico.Length<6||BitConverter.ToUInt16(ico,0)!=0||BitConverter.ToUInt16(ico,2)!=1)throw new InvalidDataException("Invalid ICO header");
   int count=BitConverter.ToUInt16(ico,4);if(count<1||count>256||ico.Length<6+16*count)throw new InvalidDataException("Invalid ICO directory");
   byte[] group=new byte[6+count*14];Array.Copy(ico,0,group,0,6);var frames=new List<byte[]>();
   for(int i=0;i<count;i++){
    int source=6+16*i;uint size=BitConverter.ToUInt32(ico,source+8),offset=BitConverter.ToUInt32(ico,source+12);
    if(size==0||offset<6+16*count||(ulong)offset+size>(ulong)ico.Length)throw new InvalidDataException("Invalid ICO frame bounds");
    var frame=new byte[checked((int)size)];Array.Copy(ico,checked((int)offset),frame,0,frame.Length);frames.Add(frame);
    Array.Copy(ico,source,group,6+14*i,12);Array.Copy(BitConverter.GetBytes((ushort)(i+1)),0,group,6+14*i+12,2);
   }
   var allocated=new List<IntPtr>();List<Entry> old;IntPtr module=Open(file);
   try{old=Entries(module,allocated);}finally{FreeLibrary(module);}
   IntPtr update=IntPtr.Zero;
   try{
    update=BeginUpdateResourceW(file,false);Check(update!=IntPtr.Zero,"BeginUpdateResourceW");
    foreach(var entry in old)Check(UpdateResourceW(update,entry.Type,entry.Name,entry.Language,null,0),"Remove original icon resource");
    for(int i=0;i<count;i++)Check(UpdateResourceW(update,new IntPtr(3),new IntPtr(i+1),0,frames[i],(uint)frames[i].Length),"Write RT_ICON");
    Check(UpdateResourceW(update,new IntPtr(14),new IntPtr(1),0,group,(uint)group.Length),"Write RT_GROUP_ICON");
    IntPtr completed=update;update=IntPtr.Zero;Check(EndUpdateResourceW(completed,false),"EndUpdateResourceW");
   }finally{if(update!=IntPtr.Zero)EndUpdateResourceW(update,true);foreach(IntPtr memory in allocated)Marshal.FreeHGlobal(memory);}
   module=Open(file);allocated=new List<IntPtr>();
   try{
    if(!Equal(Resource(module,14,1),group))throw new InvalidDataException("RT_GROUP_ICON readback mismatch");
    for(int i=0;i<count;i++)if(!Equal(Resource(module,3,i+1),frames[i]))throw new InvalidDataException("RT_ICON readback mismatch");
    var actual=Entries(module,allocated);if(actual.Count!=count+1)throw new InvalidDataException("Unexpected leftover icon resources");
   }finally{FreeLibrary(module);foreach(IntPtr memory in allocated)Marshal.FreeHGlobal(memory);}
   return count;
  }
 }
}
'@
}
$runtimeExe=Join-Path $Output 'runtime/NikonFlowApp.exe'
Move-Item -LiteralPath (Join-Path $Output 'runtime/electron.exe') -Destination $runtimeExe
$iconFrames=[NikonFlow.IconResources]::ReplaceAndVerify($runtimeExe,(Join-Path $base 'assets/icon.ico'))
@{frames=$iconFrames;groupId=1;language=0;allFramesReadbackMatch=$true;defaultIconResourcesRemoved=$true;sourceIconSha256=(Get-FileHash -LiteralPath (Join-Path $base 'assets/icon.ico') -Algorithm SHA256).Hash;runtimeExeSha256=(Get-FileHash -LiteralPath $runtimeExe -Algorithm SHA256).Hash} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path (Split-Path $Output -Parent) 'icon-resource-verification.json') -Encoding utf8
$appDir=Join-Path $Output 'runtime/resources/app';New-Item -ItemType Directory -Force -Path $appDir | Out-Null
$snapshot=Join-Path $base 'assets/bundled-cloud-archive'
node -e "require(process.argv[1]).verifyCloudBundle(process.argv[2])" (Join-Path $base 'desktop/imports.cjs') $snapshot
if($LASTEXITCODE -ne 0){throw 'Cloud snapshot validation failed'}
Copy-Item -LiteralPath $snapshot -Destination (Join-Path $Output 'BundledCloudArchive') -Recurse
# Copy independent Z30SdkRuntime beside SdkRuntime / BundledCloudArchive (never inside app.asar)
$z30Src=Join-Path $base 'Z30SdkRuntime'
if(-not (Test-Path -LiteralPath (Join-Path $z30Src 'z30-sdk.cjs'))){throw 'Z30SdkRuntime/z30-sdk.cjs not found'}
if(-not (Test-Path -LiteralPath (Join-Path $z30Src 'LICENSE-MIT-NC.txt'))){throw 'Z30SdkRuntime/LICENSE-MIT-NC.txt not found'}
if(-not (Test-Path -LiteralPath (Join-Path $z30Src 'assets/manifest.json'))){throw 'Z30SdkRuntime/assets/manifest.json not found'}
$z30Bad=Get-ChildItem -LiteralPath $z30Src -Recurse -File | Where-Object { $_.Extension -in @('.py','.npz','.pem') -or $_.FullName -match 'NikonFlowData' }
if($z30Bad){throw ('Unexpected files in Z30SdkRuntime: ' + ($z30Bad.Name -join ', '))}
$z30Dst=Join-Path $Output 'Z30SdkRuntime'
Copy-Item -LiteralPath $z30Src -Destination $z30Dst -Recurse -Force
node -e "
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const dir=process.argv[1];
const manifest=JSON.parse(fs.readFileSync(path.join(dir,'assets','manifest.json'),'utf8'));
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
if(manifest.license!=='MIT-NC')throw Error('Unexpected license');
if(sha(fs.readFileSync(path.join(dir,'LICENSE-MIT-NC.txt')))!==manifest.licenseSha256)throw Error('License SHA-256 mismatch');
for(const [k,m] of Object.entries(manifest.assets)){
 const buf=fs.readFileSync(path.join(dir,'assets',m.file));
 if(buf.length!==m.bytes||sha(buf)!==m.sha256)throw Error('Z30 asset mismatch: '+k);
}
require(path.join(dir,'z30-sdk.cjs')).createZ30Sdk(dir);
" $z30Dst
if($LASTEXITCODE -ne 0){throw 'Z30SdkRuntime validation failed'}
# Copy standalone NP3 -> CUBE CLI beside SdkRuntime / Z30SdkRuntime (never inside app.asar, zero MIT-NC code)
$np3LutSrc=Join-Path $base 'scripts/np3_to_cube_cli.py'
if(-not (Test-Path -LiteralPath $np3LutSrc)){throw 'scripts/np3_to_cube_cli.py not found'}
$np3LutDst=New-Item -ItemType Directory -Force -Path (Join-Path $Output 'Np3LutTools')
Copy-Item -LiteralPath $np3LutSrc -Destination (Join-Path $np3LutDst.FullName 'np3_to_cube_cli.py') -Force
# Copy independent SdkLutRuntime (11 verified SDK-homogeneous 65^3 uint16 LUTs, zero MIT-NC code)
$sdkLutSrc=Join-Path $base 'SdkLutRuntime'
if(-not (Test-Path -LiteralPath (Join-Path $sdkLutSrc 'manifest.json'))){throw 'SdkLutRuntime/manifest.json not found'}
$sdkLutDst=Join-Path $Output 'SdkLutRuntime'
Copy-Item -LiteralPath $sdkLutSrc -Destination $sdkLutDst -Recurse -Force
node -e "
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const dir=process.argv[1];
const manifest=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
if(!Array.isArray(manifest.entries)||!manifest.entries.length)throw Error('Empty SdkLutRuntime manifest');
for(const e of manifest.entries){
 const buf=fs.readFileSync(path.join(dir,'luts',e.file));
 if(buf.length!==e.bytes||sha(buf)!==e.sha256)throw Error('SdkLut asset mismatch: '+e.file);
}
" $sdkLutDst
if($LASTEXITCODE -ne 0){throw 'SdkLutRuntime validation failed'}
$assets=New-Item -ItemType Directory -Path (Join-Path $appDir 'assets')
Get-ChildItem (Join-Path $base 'assets') | Where-Object {$_.Name -notin @('bundled-cloud-archive','bundled-filter-catalog.json')} | ForEach-Object {Copy-Item -LiteralPath $_.FullName -Destination $assets.FullName -Recurse}
foreach($name in @('desktop','package.json')){Copy-Item -LiteralPath (Join-Path $base $name) -Destination $appDir -Recurse -Force}
New-Item -ItemType Directory -Force -Path (Join-Path $appDir 'node_modules') | Out-Null
Get-ChildItem -LiteralPath (Join-Path $base 'node_modules') -Directory | Where-Object {$_.Name -ne 'electron' -and $_.Name -ne '.bin'} | ForEach-Object {Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $appDir 'node_modules') -Recurse -Force}
node (Join-Path $base 'scripts/pack-protected.cjs') $appDir
if($LASTEXITCODE -ne 0){throw 'Protected ASAR encapsulation failed'}
$launch=@'
@echo off
set "NIKONFLOW_DATA=%~dp0NikonFlowData"
set "TEMP=%~dp0NikonFlowData\temp"
set "TMP=%~dp0NikonFlowData\temp"
if not exist "%TEMP%" mkdir "%TEMP%"
if exist "%~dp0runtime\NikonFlowApp.exe" (
  start "" "%~dp0runtime\NikonFlowApp.exe" %*
) else (
  start "" "%~dp0runtime\electron.exe" %*
)
'@
Set-Content -LiteralPath (Join-Path $Output '启动 Nikon Flow-灵活色彩.cmd') -Value $launch -Encoding Default
Copy-Item -LiteralPath (Join-Path $base 'assets/icon.ico') -Destination (Join-Path $Output 'NikonFlow.ico') -Force
$launcher=Join-Path (Split-Path $Output -Parent) 'NikonFlow-FlexibleColor.exe'
if(-not(Test-Path -LiteralPath $launcher)){throw 'Build native launcher before packaging'}
Copy-Item -LiteralPath $launcher -Destination (Join-Path $Output 'NikonFlow-FlexibleColor.exe')
# Compile the system WIC encoder without downloads; all intermediates stay beside this package.
$wicBuild=Join-Path (Split-Path $Output -Parent) 'build-wic-package.cmd'
$wicSource=Join-Path $base 'native/wic-jpeg.cpp'
$wicTarget=Join-Path $Output 'runtime/wic-jpeg.exe'
$wicObj=Join-Path (Split-Path $Output -Parent) 'wic-package.obj'
$wicCommand=@"
@echo off
call "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
cl /nologo /EHsc /std:c++17 /O2 /utf-8 "$wicSource" /Fe:"$wicTarget" /Fo:"$wicObj" /link /INCREMENTAL:NO ole32.lib oleaut32.lib windowscodecs.lib
"@
[IO.File]::WriteAllText($wicBuild,$wicCommand,[Text.UTF8Encoding]::new($false))
& $wicBuild
if($LASTEXITCODE -ne 0){throw 'WIC JPEG native encoder build failed'}
Write-Output ('Packaged portable preview: '+$Output)
