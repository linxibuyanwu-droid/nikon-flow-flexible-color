# Nikon Flow - 灵活色彩（Windows V5） / Nikon Flow Flexible Color

面向尼康 Z 系列相机（以 **Nikon Z30** 为主要实测机型）的桌面端 **RAW / `.NP3` 灵活色彩显影工作台与跨端桥接服务**（Electron + Node.js HTTPS + 独立 x64 C++ Nikon Image SDK Worker 架构，当前源码版本 **`5.0.0-preview.38`**）。

> ⚠️ **版权与合规声明**  
> 本仓库**仅包含开源代码与构建脚本**，**不包含**以下版权受限内容，需由使用者自行在授权范围内准备：
> 1. **Nikon 官方商业 Image SDK（`1.47.0.3000`）** 及其 `Profiles/` 色彩配置文件；
> 2. **基于官方 SDK 编译的 `sdk-worker.exe`**；
> 3. **受版权保护的 `.NP3` / `.NCP` 云创滤镜原件**与派生运行时（`SdkRuntime/`、`SdkLutRuntime/`、`Z30SdkRuntime/`）。

---

## 一、环境准备（Windows x64）

| 组件 | 要求 |
| --- | --- |
| 操作系统 | Windows 10 / 11（64 位 x64） |
| Node.js | 建议 Node.js 20+（含 `npm`） |
| C++ 编译工具链 | **Visual Studio 2022 Build Tools**（勾选「使用 C++ 的桌面开发」，提供 `vcvars64.bat` 与 `cl.exe`） |
| Nikon 官方 SDK | **NEF / NRW Image SDK `1.47.0.3000`**（Windows x64 版） |

---

## 二、完整从零配置教程（申请 SDK → 编译 Worker → 运行）

### 第 1 步：去尼康官网申请并下载官方 SDK

1. 访问 **Nikon Imaging SDK 官方申请页面**：  
   👉 [https://sdk.nikonimaging.com/apply/](https://sdk.nikonimaging.com/apply/)
2. 按提示填写信息并同意官方许可协议，审核通过后下载 **NEF / NRW Image SDK（Windows x64，验证版本 `1.47.0.3000`）**。
3. 将 SDK 压缩包解压到本地目录（假设路径为 `D:\NikonSDK\Win`），确认包含以下内容：
   - `Include\Nkfl_Interface.h`（官方头文件）
   - `Bin\x64\Release\` 下的 7 个官方文件：`NkImgSDK.dll`、`Elm.dll`、`Elm.nlf`、`tbb.dll`、`tbbmalloc.dll`、`RCSigProc.dll`、`prm.bin`
   - `Profiles\` 目录（已验证版含 **25 个官方色彩配置文件**，含 `NKsRGB.icm`）

> `scripts/build-sdk-worker.ps1` 会自动校验 `NkImgSDK.dll`、`Elm.dll`、`RCSigProc.dll` 的 Nikon 官方 Authenticode 数字签名，请确保使用官网原件。

---

### 第 2 步：编译 `sdk-worker.exe` 并生成运行时目录

克隆本仓库后，在 **PowerShell** 中运行 `scripts/build-sdk-worker.ps1`：

```powershell
# 示例：将 -SdkWinRoot 换成你实际解压的官方 SDK 目录
# 如果 VS2022 Build Tools 安装在其他路径，请通过 -VcVars 指定 vcvars64.bat 的实际位置
powershell -ExecutionPolicy Bypass -File scripts/build-sdk-worker.ps1 `
  -SdkWinRoot "D:\NikonSDK\Win" `
  -Output "E:\Software\nikonapp\08-Tools\.tmp\sdk-runtime"
```

> **路径提示**：脚本默认校验 `-Output` 位于本地临时目录 `E:\Software\nikonapp\08-Tools\.tmp\` 下且必须是**尚不存在的新目录**（防止覆盖旧版本）。如你在其他盘符开发，请按需调整 `scripts/build-sdk-worker.ps1` 第 7–12 行的 `$env:TEMP` / `$tempRoot` 校验路径。

编译完成后，输出目录结构如下（**此目录同时可直接拷贝到 [Linux ARM64 服务端](https://github.com/linxibuyanwu-droid/nikon-flow-linux-arm64) 的 `/data/nikonflow/sdk/` 使用**）：

```text
sdk-runtime/
├── Bin/x64/Release/
│   ├── NkImgSDK.dll
│   ├── Elm.dll
│   ├── Elm.nlf
│   ├── tbb.dll
│   ├── tbbmalloc.dll
│   ├── RCSigProc.dll
│   ├── prm.bin
│   └── sdk-worker.exe       ← 本步骤自动编译生成
├── Profiles/
│   ├── NKsRGB.icm
│   └── （其余 24 个官方 Profiles 原文件）
└── sdk-runtime-build.json   ← 版本与 SHA-256 校验清单
```

---

### 第 3 步：安装依赖并启动桌面端

```powershell
npm install
npm start
```

启动后，在应用内进入 **「日志与设置」→「选择 SDK 并验证 RAW」**：
1. 选择第 2 步生成的 `sdk-runtime` 目录；
2. 选择一张本地真实 `.NEF` / `.NRW` 照片进行验证（流程细节与校验边界见 [docs/SDK_VALIDATION.md](docs/SDK_VALIDATION.md)）。

---

### 第 4 步：（可选）导入或在线同步 `.NP3` 云创滤镜

本仓库不包含受版权保护的 `.NP3` 文件，开源版支持在缺少 `BundledCloudArchive/` 时干净冷启动。你有两种方式获取滤镜：
- **在线同步（推荐）**：启动后进入 **「日志与设置」→「同步与恢复」**（或勾选「启动后及每 24 小时自动同步云创」），程序将自动从线上档案源拉取目录与 `.NP3` 配方（逐个校验 SHA-256）；
- **本地导入**：通过应用内拖拽/导入功能自行添加你合法获取的 `.NP3` / `.NCP` 预设。

---

### 第 5 步：测试与本地打包说明

```powershell
# 运行全部回归测试
npm test
```

> **关于 `scripts/package.ps1` 打包**：完整便携打包脚本会校验本地 `assets/bundled-cloud-archive`、`Z30SdkRuntime`、`SdkLutRuntime` 等非公开资源目录以及本地 Electron 运行时路径（`-ElectronRuntime`）。如果你仅做二次开发，建议直接使用 `npm start` 启动调试，或按需自行裁剪 `scripts/package.ps1` 中的可选资源校验。

---

## 三、主要功能与项目结构

- **跨端色彩桥接**：为 [Android 版 Nikon Flow](https://github.com/linxibuyanwu-droid/nikon-flow-android) 提供局域网 HTTPS 分块上传、自动配对、任务调度与显影返图闭环。
- **RAW / `.NP3` 显影工作台**：支持多文件拖入、受管副本库、模糊搜索、配方锁定与成品编码导出。
- **高还原度 UDC 曲线域**：含 `978 B` UDC 曲线的 `.NP3` 在 `desktop/exporter.cjs` 中切换至 **`Rec.601 Y` 亮度域叠加**（`applyUdcLuma601Lut16`），保持 `Cb`/`Cr` 色度分量不被暗部黑位抬升歪曲。

| 目录 / 文件 | 说明 |
| --- | --- |
| `desktop/` | Electron 主进程、HTTPS 桥接服务、`.NP3` 解析与导出逻辑 |
| `native/` | x64 C++ Nikon Image SDK Worker 源码（`sdk-worker.cpp`） |
| `scripts/` | `build-sdk-worker.ps1`、打包与回归工具脚本 |
| `tests/` | 单元测试与集成测试 |
| `docs/` | SDK 验证、UDC 可行性、桥接协议与更新记录 |
| `resources/` | 桥接协议与接口文档（见 `resources/bridge-pack/bridge/`） |

## 四、最新记录

- **`v5.0.0-preview.38`（当前仓库源码）**：同步自本地活跃开发目录 `windows-v5.0.0`（含 `preview.37` 的 `Rec.601 Y` UDC 曲线域叠加改进）。
