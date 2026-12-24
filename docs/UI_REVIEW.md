# T-044-PC：双主题、统一图标与确定性 UI 验收

日期：2026-12-01（Asia/Shanghai）。本轮承接并解除 T-043-PC 的 UI 测试时序熔断；保留原有四步本机显影工作流、SDK 严格校验和跨端边界。

## 主题规范

| 项目 | 日间 | 暗夜 |
| --- | --- | --- |
| 主画布 | #EDEDED | #181818 |
| 侧栏 | #F5F5F5 | #1F1F1F |
| 卡片 | #FFFFFF | #252525 |
| 边框 | #E2E2E2 | #343434 |
| 正文 / 次要文字 | #191919 / #767676 | #EAEAEA / #9A9A9A |
| 强调色 | #2D5F9A | #8AB4F8 |
| 主按钮 / 按钮文字 | #2D5F9A / #FFFFFF | #3B73B9 / #FFFFFF |
| 绿色状态 / 状态背景 | #07A160 / #E6F6EE | #4CC38A / #1E352A |
| 暗房看图区 | #141414 | #0E0E0E |

移除主背景和看图区的蓝色径向渐变及导入装饰中的彩色渐变，照片周围保持中性灰黑。默认跟随系统；用户选择继续保存在本应用 localStorage。主题切换经隔离 preload 的 `setTheme(mode)` 调用白名单 `set-theme` IPC，仅接受 system/light/dark。主进程设置 `nativeTheme.themeSource`，在系统更新事件中同步主窗口、悬浮窗口底色，原生标题栏使用系统对应亮暗外观。

`theme-validation.json` 来自加载打包代码的真实窗口：校验页面画布/卡片/看图区的计算颜色、原生 nativeTheme.themeSource、BrowserWindow 背景色、默认跟随系统，以及非法主题被拒绝。截图等待主题过渡动画结束，避免截取中间颜色。

## 图标统一

- Windows 主进程使用 `com.nikonflow.flexiblecolor` AppUserModelId；窗口和托盘同用 `assets/icon.ico`，每个窗口创建后显式 setIcon。其他平台继续使用 PNG。
- 原生启动器优先启动 `runtime/NikonFlowApp.exe`，兼容旧包的 electron.exe 回退。
- 打包脚本只修改新输出副本：将 electron.exe 重命名为 NikonFlowApp.exe，通过 Win32 BeginUpdateResourceW/UpdateResourceW/EndUpdateResourceW 移除全部旧 RT_ICON、RT_GROUP_ICON 及其语言资源，再写入 ICO 的全部帧和新分组。
- 本次 ICO 有 1 个 256×256 帧；资源写入后重新 LoadLibraryExW 并逐字节读回验证图标帧与分组，检查未残留默认 Electron 图标资源。原始 Electron 运行时和官方 SDK 原件均未改动。
- `icon-resource-verification.json` 记录源 ICO、注入后应用 EXE 的 SHA-256 及回读结果。新原生 EXE 的 --ui-check 验证实际应用启动，运行窗口的 nativeImage 读入 ICO 非空。

## 确定性时序测试

保留原有十组 UI 业务验证，包括初始能力边界、两级分类/模糊搜索、预览竞态、损坏图像、移除确认、设备/队列、目录/日志/导入、能力故障、窗口宽度与主题、主题持久化。

- 在 evaluate 闭包内使用 waitFor(predicate, timeoutMs=3000, stepMs=15)。条件超时抛错，不跳过断言。
- raw-a 模拟慢返回改为 350ms；点击后立即同步检查旧图已隐藏，避免在断言前让出事件循环。
- raw-b 等待实际可见与来源一致后，再等待 400ms，让 raw-a 的慢响应有机会返回，继续严格检查未覆盖 raw-b。
- raw-c 分别等待不可用状态或解码失败说明，再执行全部原有失败/清源断言。
- 对配对、确认、导入结束与状态推送等待实际条件；截图等待所选样片返回。新增 sdk-preview 与 set-theme 测试夹具 handler，防止等待条件暴露未注册 IPC 后产生假超时。夹具明确标为测试数据，不冒充真实 SDK 图像。

## 验收

证据根：`E:\Software\nikonapp\08-Tools\.tmp\t044-pc-polish\`。

- 四个修改的 JS/CJS 文件通过 node --check；PowerShell 打包脚本实际执行成功。
- 两轮连续 node --test tests/*.test.cjs：均 38 项、38 通过、0 失败、0 跳过（tests-round-1.log / tests-round-2.log）。
- 单独 NIKONFLOW_REAL_EXPORT_TEST=1 node --test tests/exporter.test.cjs：8 项、8 通过、0 失败。真实 Z30 与 Vitality/Negative 两种 NP3 的 JPEG/ICC/EXIF、RAW 摘要、NKSC 内容与路由通过。
- 新 NikonFlow-FlexibleColor.exe --ui-check 通过；记录 icon.ico、AppUserModelId、跟随系统与随包运行时识别。
- `workspace-light.png` / `workspace-dark.png`：加载打包代码、随包 SDK 实际显影 Vitality 样片后，分别截取柔白与炭黑外观。对应 theme-validation.json 与 theme-validation.log。
- 随包 SdkRuntime 从 t041-sdk-runtime 复制；启动只在没有已选目录时自动 stage 随包运行时，继续完整摘要验证，不自动跳过 RAW 健康检查。目录选择框默认提示随包位置。

## 保留边界

这是便携预览版；Windows 可执行文件未新增发布签名。NX Studio 对新生成 NKSC 的实际复读、手机真机接收/ACK、其他机型与干净主机仍未验证。UDC/自动项继续明确拒绝。历史 EXPORT_VALIDATION.md 记录 T-043-PC 的当时熔断状态，本轮当前结果以本文与独立 progress_pc.md 为准。

本轮未修改 server.cjs、workspace.test.cjs、Android、并行交接文件或冻结目录；未读取 next_task.md/progress.md 或任何私钥。
