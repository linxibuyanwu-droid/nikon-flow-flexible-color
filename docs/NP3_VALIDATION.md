# NP3官方参数显影验证（T-041）

本轮在Windows独立工程新增严格NP3解析，通过公开Nikon SDK接口应用静态Flexible Color参数。原NP3、RAW、SDK和旧探针保持原件；未使用LibRaw替代官方处理。

## 精确支持范围
支持0300/0310且基底0x20、完整静态参数、已核验禁用字段与保留位的NP3；T-052-PC 起映射 `0x1400` Quick Sharp 整数档位（`ff01` 禁用，以及 `[-2..+7]` 步长 `01` 如 `7f01`/`8001`/`8101`，同步升级 `sdk-worker.cpp` 允许官方 SDK 回读规范化置位 `bApplyQuickSharp`，仍严禁全部自动项与 `bUserDefinedCurve`），并对含 `tag=0x2` 预计算 578 字节 UDC 曲线且 `0x1900..0x1d00` 为 `'0101'` 占位符的 NP3 启用「SDK 44 参数 + 16-bit 本地曲线 LUT 后处理」（`sdk-plus-udc`，界面显式标注「SDK 参数 + 本地曲线」）。162 套随包滤镜中共 **161 套可用**（107 套纯官方 SDK 精确显影 + 54 套 SDK 参数与本地曲线混合渲染，精选 10 款日常滤镜 10/10 全部可用），仅 1 套非 Flexible Color 基底继续明确拒绝。新 `sdk-worker.exe` SHA-256：`3055fa2803e7be511aad444b3114192ec1166d6f50192a92ccccc6e7ae45bc7e`。44项为锐化/中频锐化/清晰度3项，基础明暗色彩6项，8色×3项，3色轮×3项，混合/平衡2项。数值范围和步长依据本地SDK 1.47手册Flexible Color表；每项Set后Get，控制标志与数值偏差大于0.00001即失败。

TLV截断/越界/重复/尾随、未知Schema/base/tag、自动项、未映射传统控制、未知扩展标志、UDC曲线均明确拒绝，不能忽略后继续显影。精选10套中5套解析通过，3套曲线与2套0x1400控制拒绝；这只是已支持契约边界，不代表这些滤镜损坏。仅Vitality与Negative进行了真实像素验证，其他解析通过不等于完成机型/像素验收。

## 本机调用与证据
先stage受管运行目录，再healthCheck原片；随后SdkManager.render({rawPath,np3Path,rawSha256?,np3Sha256?})。这是本机验证方法，尚无UI显影按钮或网络任务开放。np3Path必须为绝对路径普通.NP3文件；参数快照写入E盘随机验证目录，原始NP3只读。RAW/NP3/参数文件均核验摘要，失败撤销本会话RAW就绪，网络renderReady继续false。

新运行时：E:/Software/nikonapp/08-Tools/.tmp/t041-sdk-runtime。
worker SHA256：25166f4c7f413591814e8823450e9204132a8ed8fd0cd35964ffe8ed8d4971a5。
仅更新自建worker信任值；官方7组件与25Profiles的旧信任摘要不变。旧T040预览包保持原样，仍用其配套旧worker；不要混配不同阶段管理器与worker。

E:/Software/nikonapp/08-Tools/.tmp/t041-np3-sdk/：
- validate-real-sdk.cjs及real-sdk-validation.json/log：两张Z30原片×默认/Vitality/Negative，共6次成功；5568×3712、RGB16、124010496字节，44字段偏差0。
- NP3直接解析值与T034独立.params两套逐值一致。四次NP3显影5.684–6.034秒，含SDK执行及输出摘要；不可当作手机端传输吞吐量。
- pixel-comparison.json及official-np3-comparison.png：两套产生不同实际像素，默认1979结果保持T039摘要。PNG仅缩小8bit审阅图，原始16bit数据保留；不能代替成品编码/画质验收。
- preset-support.json：每套支持或拒绝原因。windows-tests.log：27/27通过，含原19项与新增8项测试；负测逐项篡改44回读参数，均拒绝。

## 旧实验差异与色域控制
首次额外检查“旧探针与新worker摘要完全相等”失败，已保留证据并查因。本机旧探针未显式设置DevelopColorMode，读到2（Adobe RGB）；本轮明确0（AppliedInCamera）。这是显影色域，与SetColorProcess(Latest)及输出sRGB ICC是不同设置。

在E盘mode-control建立只新增显式AppliedInCamera及读取默认值的旧探针副本：同一DSC_1979/Vitality/.params及其余流程不变，得到e54c8c358603ad03a1dcd8f3e48e98d6b80ce0aaf5fbcadb55dce00c49addab9，与新worker逐字节相同。control-result.json及worker.log可复核；只对这一个受控样例证明初始化差异，不能推广为NX Studio全部差异。未修改原探针、未为了凑旧摘要隐式改变显影色域。

## 尚未完成
本轮为官方参数/像素验证，不是完整产品交付。图像使用High RAW quality、Latest/FlexibleColor、明确机内显影色域与NKsRGB输出配置；RGB内部文件未封装成品ICC/EXIF。UDC、其他控制字段、JPEG/TIFF编码、NKSC与NX互通、全机型/干净主机、UI效果预览、手机任务返图/ACK、正式自动升级仍待逐项接通和验收。未构建新APK或最终Windows发布包，不宣称与NX Studio全套降噪/镜头处理一致。
