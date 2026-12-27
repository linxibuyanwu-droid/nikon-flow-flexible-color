# Nikon Flow - 灵活色彩（Windows V5） / Nikon Flow Flexible Color

![Nikon Flow - 灵活色彩 V5 宣传横幅](docs/assets/promo-banner.jpg)

面向尼康 Z 系列相机（以 **Nikon Z30** 为主要实测机型）的桌面端 **RAW / `.NP3` 灵活色彩显影工作台与跨端桥接服务**（Electron + Node.js HTTPS + 独立 x64 C++ Nikon Image SDK Worker 架构，当前版本 **`v5.0.0-preview.42`**）。

> ⚠️ **版权与合规声明**  
> 本仓库与 Release **仅包含开源代码与纯净便携程序包（不含商业组件）**，**不包含**：
> 1. **Nikon 官方商业 Image SDK（`1.47.0.3000`）** 及其 `Profiles/` 色彩配置文件；
> 2. **基于官方 SDK 编译的 `sdk-worker.exe`**；
> 3. **受版权保护的 `.NP3` / `.NCP` 云创滤镜原件**与派生运行时。

---

## 一、下载即用 · 3 步快速上手（普通用户看这里）

如果你只是下载成品来使用，**不需要安装 Node.js 或 Visual Studio**，只需 3 步：

### 第 1 步：下载并解压便携版
从本仓库 [Releases](https://github.com/linxibuyanwu-droid/nikon-flow-flexible-color/releases)（或 [Nikon Flow 下载中心](https://linxibuyanwu-droid.github.io/)）下载 **`NikonFlow-FlexibleColor-v5.0.0-preview.42-win-x64-oss.zip`** 并完整解压到本地文件夹（**不要**在压缩包里直接双击运行）。

### 第 2 步：启动程序
双击解压目录里的 **`NikonFlow-FlexibleColor.exe`**（若被拦截或想看日志，双击 **`启动 Nikon Flow-灵活色彩.cmd`**）。

### 第 3 步：在软件内导入 SDK 与滤镜
1. **导入 Nikon 官方 SDK（必须，只需一次）**：
   - 如尚未获取官方 SDK，请先前往尼康官网申请下载 **NEF / NRW Image SDK `1.47.0.3000`（Windows x64）**：[https://sdk.nikonimaging.com/apply/](https://sdk.nikonimaging.com/apply/)；
   - 打开软件 → 进入 **「日志与设置」→「选择 SDK 并验证 RAW」**，直接选择你准备好的 **SDK 运行目录（含 `Bin/x64/Release/` 与 `Profiles/`）** 即可完成导入与校验；
   - 随后选一张本地 `.NEF` / `.NRW` 测试显影是否正常（*若你只有官网原始 SDK 包而缺少 `sdk-worker.exe`，请看下方第二节第 2 步编译生成*）。
2. **获取与导入 `.NP3` 灵活色彩滤镜（两种方式）**：
   - **在线拉取云创配方**：软件内置 `CloudArchive` 同步模块（支持从公开云创档案与 `imagingcloud.nikon.com.cn` 拉取 `.NP3` 配方并核验 SHA-256），可在软件内手动触发同步，无需仓库预置 `.NP3` 原件；
   - **本地手动导入**：也可直接把你的 `.NP3` / `.NCP` 滤镜文件**拖进软件主窗 / 悬浮窗**即可使用。
3. **连接手机端 Nikon Flow（可选）**：
   - 确保电脑和手机在同一局域网 → 在手机端扫码或输入六位配对码，即可实现 RAW 自动上传显影与返图闭环。

> **小提示**：所有运行数据都保存在程序旁边的 `NikonFlowData\` 目录中；后续升级新版时，只要保留原来的 `NikonFlowData\` 和 SDK 目录即可。

---

## 二、开发者指南：从源码运行与编译 `sdk-worker.exe`

### 1. 环境准备（Windows x64）

| 组件 | 要求 |
| --- | --- |
| 操作系统 | Windows 10 / 11（64 位 x64） |
| Node.js | 建议 Node.js 20+（含 `npm`） |
| C++ 编译工具链 | **Visual Studio 2022 Build Tools**（勾选「使用 C++ 的桌面开发」，提供 `vcvars64.bat` 与 `cl.exe`） |
| Nikon 官方 SDK | **NEF / NRW Image SDK `1.47.0.3000`**（Windows x64 版，官网申请：[sdk.nikonimaging.com/apply](https://sdk.nikonimaging.com/apply/)） |

解压官方 SDK（假设为 `D:\NikonSDK\Win`），确认包含：
- `Include\Nkfl_Interface.h`
- `Bin\x64\Release\` 下的 7 个原厂文件：`NkImgSDK.dll`、`Elm.dll`、`Elm.nlf`、`tbb.dll`、`tbbmalloc.dll`、`RCSigProc.dll`、`prm.bin`
- `Profiles\`（已验证版含 **25 个官方色彩配置文件**，含 `NKsRGB.icm`）

> `scripts/build-sdk-worker.ps1` 会自动校验 `NkImgSDK.dll`、`Elm.dll`、`RCSigProc.dll` 的 Nikon 官方 Authenticode 数字签名。

### 2. 编译 `sdk-worker.exe` 生成完整 `sdk-runtime` 目录

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build-sdk-worker.ps1 `
  -SdkWinRoot "D:\NikonSDK\Win" `
  -Output "E:\Software\nikonapp\08-Tools\.tmp\sdk-runtime"
```

> 默认校验 `-Output` 位于 `E:\Software\nikonapp\08-Tools\.tmp\` 下且必须是尚不存在的新目录；在其他盘符开发时请按需调整脚本第 7–12 行的路径校验。

编译产物结构如下（**同时可直接拷贝至 [Linux ARM64 服务端](https://github.com/linxibuyanwu-droid/nikon-flow-linux-arm64) 的 `/data/nikonflow/sdk/` 复用**）：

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
│   └── sdk-worker.exe       ← 本步骤编译生成
├── Profiles/
│   ├── NKsRGB.icm
│   └── （其余 24 个官方 Profiles 原文件）
└── sdk-runtime-build.json
```

### 3. 安装依赖、启动与测试

```powershell
npm install
npm start
npm test
```

> 完整细节与校验边界见 [docs/SDK_VALIDATION.md](docs/SDK_VALIDATION.md)。`scripts/package.ps1` 默认校验本地非公开资源目录，二次开发建议直接 `npm start`。

---

## 三、主要功能与目录结构

- **跨端色彩桥接**：配合 [Android 版 Nikon Flow](https://github.com/linxibuyanwu-droid/nikon-flow-android) 实现局域网 HTTPS 分块上传、自动配对、任务调度与显影返图。
- **RAW / `.NP3` 显影工作台**：支持多文件拖入、受管副本库、模糊搜索、配方锁定与成品编码导出。
- **滤镜库直导 `.cube` 自动匹配 `.NP3` 与「即刻」全分辨率导出**：支持在「我的滤镜库」直接多选 `.cube` 文件或导入整个 `.cube` 文件夹，按 `# NP3_SHA256` / 文件名 / `TITLE` 自动识别绑定原 `.NP3`（同批自动优选 `65³`、原 `.NP3` 命名不变、无需打包多功能包）；左下角切换「即刻」后，即时预览与批量导出均使用已导入的同源 LUT / 白盒引擎，且不强依赖官方 Nikon SDK。
- **`NP3 → LUT` 中间缓存 `>72h` 自动清理与 UI 精简**：默认开启 `72h` 未使用中间缓存自动清理开关与「立即清理过期缓存」按钮（严禁删 `.cube`、运行中自动跳过、拒绝符号链接与目录重叠）；移除冗余手机包 UI 入口，设置页保留同源 LUT 备份与高级 `.cube` 绑定。
- **高还原度 UDC 曲线域**：含 `978 B` UDC 曲线的 `.NP3` 在 `desktop/exporter.cjs` 中切换至 **`Rec.601 Y` 亮度域叠加**（`applyUdcLuma601Lut16`），保持 `Cb`/`Cr` 色度分量不被暗部黑位抬升歪曲。

| 目录 / 文件 | 说明 |
| --- | --- |
| `desktop/` | Electron 主进程、HTTPS 桥接服务、`.NP3` 解析与导出逻辑 |
| `native/` | x64 C++ Nikon Image SDK Worker 源码（`sdk-worker.cpp`） |
| `scripts/` | `build-sdk-worker.ps1`、`package-oss.ps1`（自动剥离生成 OSS Release 包并做合规扫描）、打包与回归工具脚本 |
| `tests/` | 单元测试与集成测试 |
| `docs/` | SDK 验证、UDC 可行性、桥接协议与更新记录 |
| `resources/` | 桥接协议与接口文档（见 `resources/bridge-pack/bridge/`） |

---

## 四、视觉宣传与产品海报

> 以下为功能主题宣传视觉示意，设备界面非逐像素截图，实际功能以机型与版本为准。

- **横版宣传图（16:9 · 1344×756）**：[查看原图](https://raw.githubusercontent.com/linxibuyanwu-droid/nikon-flow-flexible-color/main/docs/assets/promo-banner.jpg)
- **竖版产品海报（3:4 · 864×1152）**：[查看原图](https://raw.githubusercontent.com/linxibuyanwu-droid/nikon-flow-flexible-color/main/docs/assets/poster-main.jpg)

![Nikon Flow - 灵活色彩 V5 产品海报](docs/assets/poster-main.jpg)
