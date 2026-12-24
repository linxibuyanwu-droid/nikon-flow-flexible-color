# Nikon Flow - 灵活色彩（Windows V5） / Nikon Flow Flexible Color

面向尼康 Z 系列相机（以 **Nikon Z30** 为主要实测机型）的桌面端 **RAW / `.NP3` 灵活色彩显影工作台与跨端桥接服务**（Electron + Node HTTPS + 独立 x64 C++ Nikon Image SDK Worker 架构）。

> ⚠️ **版权与合规声明**  
> 本仓库**仅包含开源代码与工具脚本**，**不包含**任何 Nikon 官方商业 SDK（`SdkRuntime` / `SdkLutRuntime` / `Z30SdkRuntime`）、签名私钥或受版权保护的 `.NP3` / `.NCP` 云创滤镜原件。使用者需自行在授权范围内准备运行所需组件。

## 主要功能

- **跨端色彩桥接**：为 Android 端 Nikon Flow 提供局域网 HTTPS 分块上传、自动配对、任务调度与显影返图闭环。
- **RAW / `.NP3` 显影工作台**：支持多文件拖入、受管 RAW/NP3 副本库、模糊搜索、配方锁定与成品编码导出。
- **高还原度 UDC 曲线域（`v5.0.0-preview.37`）**：含 `978 B` UDC 曲线的 `.NP3` 在 `desktop/exporter.cjs` 中切换至 **`Rec.601 Y` 亮度域叠加**（`applyUdcLuma601Lut16`），保持 `Cb`/`Cr` 色度分量不被暗部黑位抬升歪曲。
- **回归测试与审计**：内置桌面回归测试与安全审计脚本。

## 项目结构

| 目录 / 文件 | 说明 |
| --- | --- |
| `desktop/` | Electron 主进程、HTTPS 桥接服务、`.NP3` 解析与导出逻辑 |
| `native/` | x64 C++ Nikon Image SDK Worker 源码 |
| `scripts/` | 打包、回归测试与构建脚本 |
| `tests/` | 单元测试与集成测试 |
| `resources/` | 桥接协议与接口文档（见 `resources/bridge-pack/bridge/`） |

## 常用命令

```powershell
# 安装依赖
npm install

# 运行回归测试
node --test tests/*.test.cjs

# 本地打包（需要自行准备合法的 SDK 运行时）
powershell -ExecutionPolicy Bypass -File scripts/package.ps1
```

## 最新版本记录

- **`v5.0.0-preview.37`（2026-12-24）**：主导出 `978 B` UDC 曲线切换至 `Rec.601 Y` 亮度域叠加，相较旧逐通道 RGB 显著降低暗部偏色误差。
