# 更新记录

## v5.0.0-preview.43（T-098-PC）

- **P0 修复**：将 `verifyDecodedJpeg` 上提至 `desktop/main.cjs` 模块顶层，彻底修复顶层 `drainBatches()` 调用 `decodeInstantFullBase(rawItem, verifyDecodedJpeg)` 必现 `ReferenceError` 导致「即刻」批量导出全部失败的问题。
- **自动缓存清理（严格保留全部 LUT）**：
  - `sdk-lut-runtime.cjs`：升级 `33³ → 65³` 成功后立即删除旧 `*_33.bin`；新增 `cleanOrphanFiles()` 清理未被引用的孤儿 `.bin` 与 `>24h` `.tmp/.part`（100% 保留 `index.json`、在册 LUT 与全部 `.cube/.np3/.ncp`）；支持批量导入 `{ deferSave: true }` 与非 `[0..1]` 输入域拒绝。
  - `np3-lut-converter.cjs`：`cleanExpiredCache()` 同时保护 `.cube/.np3/.ncp`，并清理 `>24h` 残余 `.part/.tmp`；`isKnownOutputFile()` 改用 `realpath` + 符号链接拒绝防越界。
  - `render-cache.cjs`：新增 `cleanStaleTemps()` 清理 `>24h` 临时文件与孤儿缓存（严格保护 `.cube/.np3/.ncp` 与 `index.json`）。
  - `main.cjs` / `ipc-lut.cjs`：启动后延迟及每 6h 空闲自动串联清理 `np3-lut-cache`、`sdk-lut-cache`、`render-cache` 与 `storage.root` 残余临时文件，写汇总日志且不崩启动。
- **稳定性与安全**：
  - 统一 `.cube` 体积上限为 `24 MiB`；`sdk-lut-matcher.cjs` 支持异步让出事件循环（防大批量导入卡死 UI），并在存在任意来源（含内置）`65³` 时跳过 `33³` 降级导入。
  - 移除 `main.cjs` 的 E 盘硬限与硬编码个人路径；`delete-batch` 手机分支补齐 `sha256`/文件标识 TOCTOU 复核；合并重复 `before-quit`；`pairing.cjs` `timingSafeEqual` 补长度守卫；`instant-exporter.cjs` 复用 `cameraMetadata()`、失败回滚新建产物、`makeNksc` 传入真实版本号并标注 `tiff16Source`。
  - `np3_to_cube_cli.py` 取消时主动终止活跃子进程并 `shutdown(wait=False, cancel_futures=True)`。
- **打包与 UI/UX**：
  - `scripts/package-oss.ps1` 改用 UTF-8 临时 `.py` 文件，彻底修复 `README-首次运行必读.txt` 文件名乱码并强制校验版本与零 `?` / 零 `.pyc`。
  - 完善无官方 SDK / OSS 引导文案与动态 `.NP3` 计数；区分「即刻 / 官方」批次状态与徽章；`#import-status` 展示直导 `.cube` 未匹配与错误明细；滤镜库低频导入入口收拢进「更多导入 / 工具 ▾」（保留全部 DOM ID）并修复窄屏换行；赞赏二维码深色模式白底框与状态色浅/深对比度优化；竖排按钮 DPI 居中、`--sidebar-width` 联动浮层与全局细滚动条；新增 `Ctrl+O` / `Ctrl+F` / `\` / `1` / `2` / `Ctrl+Enter` 快捷键。

## v5.0.0-preview.42（T-097-PC）

- 新增滤镜库直导 `.cube` / 文件夹自动匹配原 `.NP3` 与双引擎（即刻 / 官方）导出分流；`np3_to_cube_cli.py` 追加 `# NP3_SHA256` 与 `# NP3_FILE` 注释头。

## v5.0.0-preview.41（T-096-PC）

- 移除冗余手机包 UI 入口，新增 `>72h` 中间缓存自动清理与 `scripts/package-oss.ps1` 三产物规范。

## 5.0.0-preview.1 / Android 5.3.0 测试版

- 初始 Windows V5 架构、原创图标、受管副本库、HTTPS 桥接与日志/缓存基础。
