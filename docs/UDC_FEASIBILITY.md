# 自定义曲线（UDC）官方 SDK 1.47.0 可行性评估报告

- 评估日期：2026-12-01（Asia/Shanghai）
- 依据基线：Nikon 官方 NEF/NRW Image SDK `1.47.0`（`NkImgSDK.dll 1.47.0.3000`）公开头文件 `Include/Nkfl_Interface.h`、官方文档 `Doc/NikonImageSDKLibraryE_1.47.0.docx`，以及本地精选 10 款日常综合 `.NP3` 样本。
- 评估结论：**Nikon Image SDK `1.47.0` 不存在公开可用的外部自定义曲线（UDC）注入接口，原生官方 SDK 映射当前不可行（Blocked by Public ABI）；必须继续在 SDK 显影中显式拒绝含 UDC（`tag=0x00000002`）的 `.NP3`，严禁悄悄丢弃曲线。**

---

## 1. 官方 SDK 1.47.0 公开头文件与手册核查

经逐行核查 `Include/Nkfl_Interface.h`（1714 行）与 `NikonImageSDKLibraryE_1.47.0.docx`：

1. **历史标签结构体明确标为不支持（且仅面向读取 Tag，无写入命令）**：
   - L314–340：`NkflSplinePoint`（20 点 `(x, y)`）与 `NkflTagParam_UserDefinedCurve`（含黑/白点、Gamma、`SplinePoint[20]`、`LutData[2048]`），注释注明 `It's for kNkfl_Tag_NkUserDefinedCurve`。
   - L1206：`enum eNkflTagType` 中 `// kNkfl_TagType_UserDefinedCurve = 0x8003, // not suppport` 已被官方注释禁用，且 `enum eNkflTag`（L1221–1292）与 `eNkflCommand`（L862–901）中**无任何 `SetTag` 或设置 `UserDefinedCurve` 的公开接口**。
2. **Flexible Color 参数结构体无曲线字段**：
   - `NkflFlexibleColorParams`（L568–580）仅包含 `dbContrast`、`dbHighlight`、`dbShadow`、`dbWhiteLevel`、`dbBlackLevel`、`dbSaturation`、`dbColorBlender[8][3]`、`dbColorGrading[3][3]`、`dbBlending`、`dbBalance` 共 `41` 个 `double` 字段。
   - 加上外层 `NkflRawDevelopment_PictureControl`（L585–613）中的 `dbSharpness`、`dbMiddleRangeSharp`、`dbClarity`，恰好对应当前已 100% 打通并逐字段回读验证的 **44 个静态参数**。
3. **`bUserDefinedCurve` 仅为只读/机内曲线布尔开关**：
   - `NkflRawDevelopment_PictureControl::bUserDefinedCurve`（L595）及官方英文手册第 `[1788]`/`[1790]` 条明确说明：当为 `true` 时，使用 RAW 内部既有 `UserDefinedCurve`（或传统 `kNkfl_ToneComp_UserDefinedCurve = 0x0007`），且使 `bContrast`/`dbContrast`/`dbBrightness` 失效；结构体内**没有任何控制点或 LUT 指针/数组字段可供外部传入 `.NP3` 曲线数据**。
4. **无 `.NP3` / `.NCP` 整文件导入公开命令**：
   - `eNkflCommand`（L862–901）未提供接收 `.NP3`/`.NCP` 文件路径或内存块并直接套用的公开命令；按架构红线（`nexttest.md §4.2`、`§8.5`），严禁逆向未公开二进制结构或对 `NkImgSDK.dll` 做非公开内存补丁。

---

## 2. 本地样本 `.NP3` 实测结构盘点

对 `灵活色彩对比实验/精选10款日常综合滤镜` 全部 10 套配方逐字节解析核实：

| 状态 | 数量 | 样本清单 | 技术特征与拒绝原因 |
| --- | ---: | --- | --- |
| **已完全支持（静态 44 参数）** | **5 套** | `01_NEGATIVE_CY_BU.NP3`、`02_NEGA_BU_01A.NP3`、`03_vitality_film_pman.NP3`、`05_CC_Clean_Universal.np3`、`06_fufu_Cinematic_Contrast.np3` | Schema `0300`/`0310`、Base `0x20`、44 参数回读最大误差 `<= 0.00001`、禁用传统与自动标志均一致 |
| **含 UDC（`tag=0x00000002`）** | **3 套** | `04_japanesque_aras.NP3`、`09_clrportrait_tsakai.NP3`、`10_CineBias-CC_3e542a.NP3` | TLV 均含 `tag=0x2`（`578` 字节，魔数 `49 30` `'I0'`，含样条控制点与参数）；`04`/`10` 同时含 `0x1400` 非禁用值（`8001` / `7f01`） |
| **含未映射传统控制（`tag=0x1400`）** | **2 套** | `07_CyanFilms2_By_Cer7.np3`、`08_CLR_TEALOR_01A.NP3` | 无 `0x2`，但 `0x1400` 为 `8001`（非已验证禁用编码 `ff01`） |

> 结论：这 5 套被拒绝的 `.NP3` 均不是文件损坏，而是因为其中 3 套携带自定义曲线 `tag=0x2`、4 套携带未映射控制 `0x1400`（其中 `04` 和 `10` 同时包含两类）。若强行忽略这两个字段只传 44 参数，会导致明暗反差/影调严重失真，违反“禁止悄悄丢弃色彩内容”铁律。

---

## 3. 工程决策与后续合规演进路径

1. **当前版本进展（T-052-PC 已落地）**：
   - `desktop/np3.cjs` 完整映射 `0x1400` Nikon Quick Sharp 整数档位（`ff01` 及 `[-2..+7]`，`7f01`/`8001`/`8101`）并配合 `sdk-worker.cpp` 处理官方 SDK 回读 `bApplyQuickSharp` 规范化标志，仍严格拒绝自动项及非 Flexible 基底；
   - 已落地 **演进路径 B（官方 SDK 44 参数出 16-bit 中间图 + `tag=0x2` 官方预计算 257 点 15-bit 曲线转 65536 级 16-bit LUT 后处理）**，要求 `0x1900..0x1d00` 全部为尼康曲线接管占位 `'0101'`、保留位 `49..63` 全零且 `lut257 ∈ [0, 32767]`；
   - 162 套随包滤镜可用数由 `67` 提升至 **`161 / 162`（99.4%：`107` 套纯官方 SDK 精确显影 `sdk-exact` + `54` 套 `sdk-plus-udc`，精选 10 款 10/10 全解锁）**，并在预览来源、滤镜库角标、搜索与清单中明确标注「SDK 参数 + 本地曲线」，原 `.NP3` 字节继续无损封装至 `.nksc` 旁车。
2. **演进路径 A — 无损官方旁车（待 NX Studio 实测复读验证后可开放）**：
   - `makeNksc()` 将原始 `.NP3` 完整字节（包含 `tag=0x2` 曲线）无损封装进 `NKSC_PARAM/<原名>.NEF.nksc` 的 `ExportData`/`CustomData`；
   - 若 NX Studio 实测复读确认能正确还原曲线，未来可单独为含 UDC 的 `.NP3` 开放「**仅导出 原始 NEF + 完整 NKSC 旁车**」模式（明确禁用官方 SDK JPEG 输出，避免用缺曲线的 JPEG 误导用户）。
3. **演进路径 B — 跟踪新版 SDK 或显式标注混合管线**：
   - 持续跟踪 Nikon 官网新版 Image SDK 是否在 `NkflFlexibleColorParams` 中补充自定义曲线结构体；
   - 若后续产品明确要求在 PC 端输出含 UDC 的 JPEG，需另立专项评估「官方 SDK 44 参数 16-bit 线性/中间输出 + 经校准的 16-bit 样条曲线后处理 LUT」，且必须在界面显式标注为“SDK 参数 + 本地曲线混合渲染”，不得冒充 100% 官方曲线管线。
