# 更新记录

## v5.0.0-preview.44（事务整改 v2 修复与 Windows 文件系统加固）

- **P0 修复**：`exporter.cjs` / `instant-exporter.cjs` 在 payload 构造时统一将 `makeNksc()` 输出转为 UTF-8 `Buffer`，修复 `\uFEFF` BOM 引起的 2 字节长度/摘要不一致（`makeNksc()` 仍返回字符串）；`main.cjs` `drainBatches()` 改为复用顶层 `crypto`，并为 `withExportRun`/`itemReceiptPath`/`atomicJournal`/`errorText` 增加安全兜底。
- **P1/P2 修复**：
  - `pendingWritten` 仅在 `writeReceiptOnce(pending, ...)` 成功后记录，并仅在 `tx.prior && tx.doc.pendingWritten` 时拦截重复入队；移除单次导出仅补回执的 `&& batchPcDir` 限制；`pc/export-manifest.json` 改在标记 `'receipted'` 之前写入。
  - 导出共享紧凑回执路径 `itemReceiptPath()`（消除 Windows `MAX_PATH` 溢出）；`writeReceiptOnce` 在 `ENOTSUP`/`EXDEV`/`EPERM`/`UNKNOWN` 时回退独占 `'wx'` + `fsyncSync`（保留 `EEXIST` 内容校验，侧车仍严格要求 `linkSync`）；`atomicJournal()` 支持 `fsyncSync` 与最多 5 次 `EPERM`/`EACCES`/`EBUSY` 重试。
  - `instant-exporter.cjs` 在全部失败但已创建 `batchPcDir` 时仍落盘清单（带 `prior`/`plan` 兜底），跨组累计 `groupCounts`、钳制 `unprocessed >= 0` 并合并 `canceled`。
  - `main.cjs` `outputFolders()` / `managedExportCaches()` 仅将含真实 `cacheFolder`、制品或 `workRawPath` 的目录视为中转缓存，避免误展示或误清理纯电脑导出回执目录。
  - 统一 `errorText()` 安全转换非 `Error` 抛出，补齐 `unconfirmed` 兜底错误信息、`finally` 内 `saveRun()` 异常保护，以及 UI `app.js` `(b.completedCount||0)` 防 `undefined` 显示。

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
