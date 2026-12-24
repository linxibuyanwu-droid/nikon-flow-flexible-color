# 色彩桥 API 1：本次实际可测试接口（含 T-045-PC 结果交付与 ACK 闭环）

基址 `https://<内网IPv4>:<port>/v1/color-bridge/`，TLS最低1.2，固定配对叶证书SHA-256；拒绝跨主机重定向。独立于相机协议和现有集群v1。

二维码 `nfpair://v2?role=color-bridge&host=...&port=...&fingerprint=...&nonce=...&expires=<epoch-ms>&code=<6digits>`；有效期5分钟。仅识别不自动配对，需手机核对指纹和电脑确认。手动配对须同样填写完整指纹。

| 方法/路径 | 内容与结果 |
| --- | --- |
| POST pair/request | `{code,name}`；202返回`requestId,claim`；电脑确认前无永久令牌 |
| POST pair/claim | `{requestId,claim}`；等待202，确认200返回`deviceId,token`；短时有效、只领取一次 |
| GET capabilities | Bearer鉴权；`apiVersion,sdk,uploadTypes,maxChunk,renderReady,resultTransfer,ackRequired,supportsRange,formats`；仅在SDK RAW健康+预览验收通过且编码器就绪时 `renderReady=true` |
| POST files | `{name,bytes,sha256}`，仅NEF/NRW/NP3；201返回`fileId,offset`；配额独立于设备 |
| GET files/{fileId} | 所属设备鉴权；返回`offset,state`；用于断点续传 |
| PUT files/{fileId} | 原始分块、Content-Length和X-Offset；返回下一偏移；服务端最大8MiB，Android每块1MiB；错位409 |
| GET jobs | 仅当前设备任务（严格脱敏，剥离PC绝对路径，仅含`phone=true`成品摘要列表）；每次查询写入脱敏 `jobs.queried` 传输日志（手机取件由手机主动查询触发，Windows 无单方面发手机系统通知通道） |
| POST jobs | `{rawFileId,np3FileId,idempotencyKey,formats?,batchId?,batchTotal?,batchMode?,sessionId?,batchFolderName?}`；未过门禁返409；过门禁后按`deviceId+idempotencyKey`去重，新建返201、复用返200；支持合并多张手机任务到同批次；`batchMode="live_shoot"` 按 `liveShootGapMinutes`（默认 30 分钟）自动复用或新建结尾带 `-` 的运行文件夹 |
| GET/PUT policy | 查询/乐观锁更新双向策略（`formats,jpgTarget,rawTarget,jpegQualityPreset,jpegQuality,autoDeletePhoneRawOnAck,deleteCameraRawAfterDone,deleteCameraJpgAfterDone,policyVersion`）并附带 `backupSettings` (`liveShootGapMinutes`, `autoStartNewBackupFolder`) |
| GET filters/manifest | 返回电脑端全部灵活色彩清单（含 `sha256,displayName,creator,originTag,group,collection,updatedAt`） |
| POST filters/sync | `{mode:"latest"\|"merge"\|"prefer_pc"\|"prefer_phone",updatedAt?,items:[...]}`；对比双端滤镜与分类差异，返回 `pcOnly`、`phoneOnly`、`categoryUpdates` |
| POST filters/upload | 接收手机上传 `.NP3`（JSON `contentBase64` 或 `octet-stream` + `X-File-Name` / `X-File-SHA256`），核验通过后直接入库电脑滤镜库 |
| GET/HEAD filters/by-sha/{sha256} | 按 SHA-256 流式下载原始 `.NP3` 供手机一键同步入库 |
| POST live-session/start / end / GET live-session | 管理即拍即传持续文件夹会话（末尾 `-`，按断连超时自动延续或新建） |
| GET jobs/{jobId} | 所属设备单任务脱敏详情；跨设备或不存在返404 |
| POST jobs/{jobId}/cancel | 取消排队或未就绪任务；已`ready/delivering/acknowledged`返409 |
| GET/HEAD jobs/{jobId}/artifacts/{artifactId} | 流式下载所属设备且`phone=true`的成品；支持`Range: bytes=...`返回`206 Partial Content`（非法返416）；响应头附带`X-Artifact-Sha256`、`X-Artifact-Kind`、`Accept-Ranges: bytes`；首次GET将`ready`推进为`delivering` |
| POST jobs/{jobId}/artifacts/{artifactId}/ack | `{sha256,bytes}`；严格比对期望SHA-256与字节数，不符返409；校验一致标记单件收妥并幂等返回200；仅当同组全部`phone=true`成品均ACK后整组收敛为`acknowledged`，同步更新`pending-send.json`并安全解除不再被引用的源输入租约 |

最终上传与返图均以大小与SHA-256双重校验为准；部分成品ACK仅推进为`delivering`，绝不误报整组`acknowledged`。Android用Keystore AES-GCM保存设备令牌；日志不写令牌、短码或本机绝对路径。
