# T-043-PC 成品输出验收

日期：2026-12-01（Asia/Shanghai）。本报告对应 Windows V5 独立预览版，不表示正式发布或全机型验收。

## 已实现

- `desktop/exporter.cjs`：SDK 的小端 RGB16 按 round(value/257) 转为 8-bit BGRA，使用现有 Electron JPEG 编码器（quality=95），分段嵌入受管运行时的 `NKsRGB.icm`。降位与 JPEG 压缩均有精度损失，不称无损。写入原片 IFD0 的 Make/Model 与 SDK 返回的方向，未支持的可选 EXIF 不伪造。
- RAW 使用独占创建复制，导出前、复制后和导出后计算 SHA-256；源文件只读。每批输出使用 UUID 子目录，避免覆盖同名原件。
- NKSC 位于 `NKSC_PARAM/<原RAW文件名>.nksc`，采用本地 NX Studio 1.11 官方样本的 `nine:NineEdits/nikon::PictureControl` 结构，ExportData/CustomData 保存完整 NP3 原始字节与长度。新生成配套的 NX Studio 实际复读**尚未验证**；结构对照与 XML/摘要验证不等同于 NX 像素互通。
- `export-manifest.json` 保存 RAW/NP3 摘要、44 项实际回读参数、SDK 版本、尺寸/方向、ICC 摘要、格式路由与各成品摘要。JPG 和 RAW+NKSC 可独立选择 pc/phone/both；Android 默认 phone，desktop 默认 pc。
- SDK 管理器增加真实预览与串行导出入口；继续执行原有组件、Profiles 和 worker 摘要验证及 120 秒 worker 超时。取消为协作式：当前 worker 完成后停止，不再处理后续文件。
- 工作台接入真实 NP3 样片预览、格式和分流控件、批处理与进度、结果卡片、受管 Explorer 打开操作。RAW 健康检查本身不开放成品按钮，须再通过真实 NP3 预览。异步预览使用序号丢弃过期结果。
- 手机目标生成 `pending-send.json` 并登记现有 Queue 的 ready 结果记录。它表示待发送；本任务未修改服务端传输接口，未将队列记录冒充已发送或已 ACK。选择列表为已授权设备，在线状态仍由独立传输端检测。

## 真实成品验证

输入：`08-Tools/.tmp/t034-nikon-image-sdk/inputs/DSC_1979.NEF`，机型 `NIKON Z 30`。源 SHA-256：`9cf617a1d115a606a8629833e7d065aa94df9664e990398b8bf974cd51883f5e`。

运行时：`08-Tools/.tmp/t041-sdk-runtime`，官方 SDK `1.47.0.3000`，随便携包附于 `SdkRuntime`。

| NP3 | JPEG 尺寸 | JPEG 字节 | ICC |
| --- | --- | --- | --- |
| 03_vitality_film_pman.NP3 | 5568×3712 | 3,345,937 | NKsRGB.icm，8684 字节 |
| 01_NEGATIVE_CY_BU.NP3 | 5568×3712 | 2,927,456 | NKsRGB.icm，8684 字节 |

首轮 SDK+成品导出耗时分别为 12,220 ms、15,308 ms；其中 worker 显影为 9,267 ms、12,400 ms。最终复验的实测耗时以证据 JSON 为准。两配方输出摘要不同；Electron 与 Pillow 均成功解码 JPEG，Pillow 独立检查尺寸、ICC 及机型 EXIF。XML 解析后，NKSC CustomData 解码摘要与源 NP3 相同，RAW 复制件与源摘要相同。

## 验证与证据

证据根：`E:\Software\nikonapp\08-Tools\.tmp\t043-pc-export\`。

- `real-export-validation.json`、`real-export.log`：真实 SDK、两种 NP3、成品与摘要记录。
- `validate-real.cjs`：离线 Electron 真实成品验收脚本。
- `e2e-result.json`、`e2e-workbench.png`、`workbench.log`：加载打包后的代码与随包运行时，通过实际隔离 preload/IPC 执行导入、SDK 验证、NP3 真实预览、点击导出、结果卡片与 Explorer 打开。四步数量=4，返回官方 SDK 预览来源。
- `portable/NikonFlowData/smoke/result.json`：新原生 `.exe --ui-check` 结果，主窗、拖拽区、五个页面与悬浮窗通过。
- `tests-final.log`：最终全量测试。真实成品回归开关为 `NIKONFLOW_REAL_EXPORT_TEST=1`，TEMP/TMP 指向证据根；该测试使用证据根中的 `validate-real.cjs` 及本机既有 E 盘运行时、RAW/NP3 样本。

## 验收边界

UDC、自动项及未知字段继续由既有 NP3 解析器明确拒绝，不生成伪预览。不提供 TIFF 控件。尚未验证 NX Studio 对新生成 NKSC 的实际复读、手机真机下载与 ACK、干净 Windows 主机、其他机型及屏幕色彩一致性。不宣称完整 NX Studio 降噪/镜头处理像素等价。

不修改 `desktop/server.cjs`、`tests/workspace.test.cjs`、Android 或冻结目录；全量测试只运行现有测试文件。正式安装、签名与历史交付均不在本轮范围。

## 最终状态：BLOCKED

最终全量复验为38项、37通过、1失败。两次连续复验均卡在旧UI预览时序断言：第一次“失败状态”，第二次“加载前清空旧图”。按AGENTS.md停止继续修复。此前34/34通过为中间结果，不能代替最终验收。重型真实SDK回归独立成功；不得将实际成品或打包工作台成功当作全量测试通过。预览ZIP根目录附T043-PC-STATUS.txt声明未通过最终验收。
