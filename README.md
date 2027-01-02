# Nikon Flow - 灵活色彩（Windows V5） / Nikon Flow Flexible Color

面向尼康 Z 系列相机（以 **Nikon Z30** 为主要实测机型）的桌面端 **RAW / `.NP3` 灵活色彩显影工作台与跨端桥接服务**（Electron + Node.js HTTPS + 独立 x64 C++ Nikon Image SDK Worker 架构，当前版本 **`v5.0.0-preview.44`**）。

> **版权与合规声明**
> 本仓库与 OSS Release **仅包含开源代码与纯净便携程序包**，不包含 Nikon 官方商业 Image SDK（`1.47.0.3000`）及其 `Profiles/`、基于官方 SDK 编译的 `sdk-worker.exe`、受版权保护的 `.NP3` / `.NCP` 云创滤镜原件与派生运行时（`SdkRuntime/`、`SdkLutRuntime/`、`Z30SdkRuntime/`、`BundledCloudArchive/`）。

---

## 一、快速上手（普通用户）

1. 从 Releases 下载 `NikonFlow-FlexibleColor-v5.0.0-preview.44-win-x64-oss.zip` 并完整解压到本地文件夹（**不要**在压缩包内直接双击运行）。
2. 双击 `NikonFlow-FlexibleColor.exe` 或 `启动 Nikon Flow-灵活色彩.cmd` 启动。
3. 导入组件：
   - **官方 Nikon SDK（14/16-bit 精渲）**：前往 [尼康官网申请](https://sdk.nikonimaging.com/apply/) 获取 `1.47.0.3000`（Windows x64），在软件 **「日志与设置」→「更新 / 更换 SDK 文件夹」** 选择包含 `Bin/x64/Release/` 与 `Profiles/` 的目录即可。
   - **`.NP3` / `.cube` 配方**：可在「我的滤镜库」点击「同步云创」在线拉取，或拖入本地 `.NP3` / `.cube`；已转换的 `65³ / 33³` `.cube` 可在「更多导入 / 工具 → 导入即刻 LUT (.cube) / 导入 LUT 文件夹」直接自动匹配绑定原 `.NP3`。
   - **无官方 SDK 也可即刻导出**：左下角切至 **「即刻」**，即可配合已导入的同源 `.cube` LUT 直接完成预览与批量导出（注：即刻模式 `16-bit TIFF` 基于内嵌 8-bit 图像源插值输出；正式 14/16-bit RAW 精渲请切回「官方」）。
   - **手机协作**：确保电脑与手机在同一局域网，扫码或输入 6 位配对码即可上传显影与逐件返图 ACK。

> 所有运行数据保存在程序旁 `NikonFlowData\` 目录；缓存目录支持任意非系统本地磁盘。自动清理仅针对过期中间缓存（`>72h` 未用缓存、`>24h` 残余 `.part/.tmp` 与未被索引引用的孤儿 `.bin`），**绝不删除任何 `.cube`、`.np3`、`.ncp` 或在册 LUT 文件**。

---

## 二、常用快捷键（工作台 / 全局非输入态）

- `Ctrl+O`：导入文件
- `Ctrl+F`：跳转到滤镜库并聚焦搜索框
- `←` / `→`：切换上一张 / 下一张 RAW
- `\`：切换左右分屏对比
- `1` / `2`：切换「官方」/「即刻」引擎
- `Ctrl+Enter`：触发导出（按钮可用时）或当前预览

---

## 三、开发与构建

```powershell
npm install
npm start
node --test --test-concurrency=1 tests/*.test.cjs
```

- `scripts/build-sdk-worker.ps1`：基于官方 SDK 编译 `sdk-worker.exe`。
- `scripts/package.ps1`：打包完整便携测试目录。
- `scripts/package-oss.ps1`：剥离商业组件生成合规 `-oss.zip` 并校验 `SHA256SUMS-oss.txt`、`app.asar` 与 UTF-8 `README-首次运行必读.txt`。
- `scripts/android-fixture.cjs`：仅供本机 Java 互操作测试，禁止作为产品服务部署。

---

## 四、致谢上游项目

感谢以下开源项目与社区参考（各组件遵循其各自许可证）：

- [WonderLantern/wonder-lantern-z30](https://github.com/WonderLantern/wonder-lantern-z30) & [Miku-Z/z30-direct-isp-tool](https://github.com/Miku-Z/z30-direct-isp-tool)（Z30 灵活色彩参数研究与离线白盒引擎对照；MIT / MIT-NC / Community License）
- [YCX81/lut-to-np3](https://github.com/YCX81/lut-to-np3)（`.NP3` 容器与显影管线社区参考）
- [Electron](https://www.electronjs.org/)、`qrcode`、`selfsigned`（桌面端与局域网 HTTPS 配对组件）
- 注：尼康官方 **NEF / NRW Image SDK** 为商业组件，不包含在本仓库或 OSS Release 中，需由用户自行申请并在本地导入。
