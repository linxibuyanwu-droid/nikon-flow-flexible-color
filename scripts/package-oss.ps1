param(
  [Parameter(Mandatory = $true)][string]$PortableDir,
  [string]$Version = '',
  [string]$OutDir = '',
  [string]$ReadmePath = ''
)
$ErrorActionPreference = 'Stop'

$resolvedPortable = [IO.Path]::GetFullPath($PortableDir).TrimEnd('\', '/')
if (-not (Test-Path -LiteralPath $resolvedPortable -PathType Container)) {
  throw "Portable directory not found: $resolvedPortable"
}
if (-not $OutDir) {
  $OutDir = Split-Path -Path $resolvedPortable -Parent
}
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null

$repoRoot = Split-Path -Path $PSScriptRoot -Parent
if (-not $Version) {
  $pkg = Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $Version = [string]$pkg.version
}
if (-not $Version) { throw 'Version could not be determined' }

$zipRootName = "NikonFlow-FlexibleColor-v$Version-win-x64-oss"
$zipPath = Join-Path $OutDir "$zipRootName.zip"
$sumsPath = Join-Path $OutDir 'SHA256SUMS-oss.txt'

if (-not $ReadmePath) {
  $defaultReadme = @(
    "Nikon Flow - 灵活色彩（Windows V5）v$Version 开源合规便携版",
    "==================================================================",
    "",
    "本公开压缩包遵循仓库版权与合规声明，仅包含应用程序本体与工具脚本，不包含：",
    "  - Nikon 官方商业 Image SDK（1.47.0.3000）及 Profiles/（SdkRuntime/）",
    "  - 基于官方 SDK 编译的 sdk-worker.exe",
    "  - 受版权保护的 .NP3 / .NCP 云创滤镜原件及派生运行时（BundledCloudArchive/、SdkLutRuntime/、Z30SdkRuntime/）",
    "  - 任何个人运行数据（NikonFlowData/）",
    "",
    "使用说明：",
    "  - 解压后双击 NikonFlow-FlexibleColor.exe 或 启动 Nikon Flow-灵活色彩.cmd 即可冷启动；",
    "  - 通过「日志与设置」->「更新 / 更换 SDK 文件夹」导入本机官方 Nikon Image SDK；",
    "  - 通过「日志与设置」->「同步与恢复」在线拉取或手动导入 .NP3 配方。",
    "",
    "仓库主页：https://github.com/linxibuyanwu-droid/nikon-flow-flexible-color"
  ) -join "`r`n"
  $tmpReadme = Join-Path ([IO.Path]::GetTempPath()) "nf-oss-readme-$Version.txt"
  [IO.File]::WriteAllText($tmpReadme, $defaultReadme + "`r`n", [Text.UTF8Encoding]::new($false))
  $ReadmePath = $tmpReadme
  $cleanupReadme = $true
} else {
  $cleanupReadme = $false
}

$tmpPy = Join-Path ([IO.Path]::GetTempPath()) "nf-oss-pack-$Version-$([guid]::NewGuid().ToString('N').Substring(0,8)).py"
try {
  $pyScript = @'
# -*- coding: utf-8 -*-
import hashlib, json, os, re, struct, sys, zipfile

src_dir, zip_path, sums_path, root_name, readme_path, expected_ver = sys.argv[1:7]

EXCLUDED_TOP_DIRS = {
    'sdkruntime',
    'bundledcloudarchive',
    'z30sdkruntime',
    'sdklutruntime',
    'nikonflowdata',
    '__pycache__',
}
FORBIDDEN_EXTS = {
    '.np3', '.ncp', '.nef', '.nrw', '.icm', '.icc', '.cube', '.pyc',
    '.patch', '.bak', '.pem', '.key', '.jks', '.keystore',
    '.p12', '.pfx', '.env', '.nlf',
}
FORBIDDEN_NAME_TOKENS = (
    'nkimgsdk', 'elm.dll', 'elm.nlf', 'rcsigproc', 'tbb.dll', 'tbbmalloc',
    'sdk-worker', 'z_30_0120', 'eg209020', 'license-mit-nc', 'prm.bin',
    'admin.json', 'tls.json', 'devices.json', 'jobs.json', 'server-config.json',
    '__pycache__',
)
ALLOWED_BIN_NAMES = {'snapshot_blob.bin', 'v8_context_snapshot.bin'}
README_ARC_LEAF = 'README-\u9996\u6b21\u8fd0\u884c\u5fc5\u8bfb.txt'

def is_violation(rel_path):
    norm = rel_path.replace('\\', '/').lower()
    parts = [p for p in norm.split('/') if p]
    if any(p in EXCLUDED_TOP_DIRS for p in parts):
        return f'forbidden-dir:{rel_path}'
    base = parts[-1] if parts else ''
    _, ext = os.path.splitext(base)
    if ext in FORBIDDEN_EXTS:
        return f'forbidden-ext:{rel_path}'
    if ext == '.bin' and base not in ALLOWED_BIN_NAMES:
        return f'unexpected-bin:{rel_path}'
    if any(tok in norm for tok in FORBIDDEN_NAME_TOKENS):
        return f'forbidden-token:{rel_path}'
    return None

def scan_asar(asar_file):
    with open(asar_file, 'rb') as f:
        data = f.read()
    header_size = struct.unpack_from('<I', data, 4)[0]
    json_len = struct.unpack_from('<I', data, 12)[0]
    header = json.loads(data[16:16 + json_len].decode('utf-8'))
    payload_base = 8 + header_size
    violations = []
    file_count = 0
    pkg_ver = None
    def walk(node, rel):
        nonlocal file_count, pkg_ver
        for name, info in (node.get('files') or {}).items():
            sub = f'{rel}/{name}' if rel else name
            if 'files' in info:
                walk(info, sub)
            else:
                file_count += 1
                v = is_violation(sub)
                if v:
                    violations.append(f'asar:{v}')
                if sub == 'package.json':
                    off = payload_base + int(info['offset'])
                    raw = data[off:off + int(info['size'])]
                    pkg_ver = json.loads(raw.decode('utf-8')).get('version')
    walk(header, '')
    return file_count, pkg_ver, violations

# Remove previous output if re-running intentionally
if os.path.exists(zip_path):
    os.remove(zip_path)

readme_arc = f'{root_name}/{README_ARC_LEAF}'
written = 0
with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
    for cur, dirs, files in os.walk(src_dir):
        rel_cur = os.path.relpath(cur, src_dir)
        if rel_cur == '.':
            dirs[:] = sorted([d for d in dirs if d.lower() not in EXCLUDED_TOP_DIRS])
        else:
            dirs[:] = sorted([d for d in dirs if d.lower() != '__pycache__'])
        files.sort()
        for fname in files:
            full = os.path.join(cur, fname)
            rel = os.path.relpath(full, src_dir).replace(os.sep, '/')
            arc = f'{root_name}/{rel}'
            zf.write(full, arc)
            written += 1
    zf.write(readme_path, readme_arc)
    written += 1

# Full CRC + compliance + UTF-8 README integrity scan
violations = []
with zipfile.ZipFile(zip_path, 'r') as zf:
    bad = zf.testzip()
    if bad is not None:
        raise RuntimeError(f'ZIP CRC failed: {bad}')
    names = zf.namelist()
    for n in names:
        if '?' in n:
            raise RuntimeError(f'Corrupted entry name containing "?": {n!r}')
        inner = n[len(root_name) + 1:] if n.startswith(root_name + '/') else n
        v = is_violation(inner)
        if v:
            violations.append(f'zip:{v}')
    if readme_arc not in names:
        raise RuntimeError(f'Missing exact UTF-8 README entry: {readme_arc!r}')
    readme_text = zf.read(readme_arc).decode('utf-8')
    if f'v{expected_ver}' not in readme_text:
        raise RuntimeError(f'README inside OSS zip does not contain v{expected_ver}')

asar_path = os.path.join(src_dir, 'runtime', 'resources', 'app.asar')
asar_files, asar_ver, asar_violations = scan_asar(asar_path)
violations.extend(asar_violations)

if asar_ver != expected_ver:
    raise RuntimeError(f'ASAR package.json version mismatch: got {asar_ver}, expected {expected_ver}')
if violations:
    os.remove(zip_path)
    raise RuntimeError('Compliance violations detected: ' + '; '.join(violations[:20]))

sha = hashlib.sha256()
with open(zip_path, 'rb') as f:
    for chunk in iter(lambda: f.read(1024 * 1024), b''):
        sha.update(chunk)
digest = sha.hexdigest().upper()
zip_name = os.path.basename(zip_path)
with open(sums_path, 'w', encoding='utf-8', newline='\n') as f:
    f.write(f'{digest}  {zip_name}\n')

print(json.dumps({
    'ok': True,
    'version': expected_ver,
    'zipPath': zip_path,
    'zipName': zip_name,
    'sumsPath': sums_path,
    'bytes': os.path.getsize(zip_path),
    'entries': written,
    'sha256': digest,
    'asarFiles': asar_files,
    'asarVersion': asar_ver,
    'readmeEntry': README_ARC_LEAF,
    'readmeVersionVerified': True,
    'violations': 0,
    'badCrc': None,
}, ensure_ascii=False))
'@
  [IO.File]::WriteAllText($tmpPy, $pyScript, [Text.UTF8Encoding]::new($false))
  python -X utf8 $tmpPy $resolvedPortable $zipPath $sumsPath $zipRootName $ReadmePath $Version
  if ($LASTEXITCODE -ne 0) { throw 'OSS packaging or compliance scan failed' }
} finally {
  if ($tmpPy -and (Test-Path -LiteralPath $tmpPy)) {
    Remove-Item -LiteralPath $tmpPy -Force -ErrorAction SilentlyContinue
  }
  if ($cleanupReadme -and $ReadmePath -and (Test-Path -LiteralPath $ReadmePath)) {
    Remove-Item -LiteralPath $ReadmePath -Force -ErrorAction SilentlyContinue
  }
}
