# 色彩桥 API 1：本次实际可测试接口

基址 `https://<内网IPv4>:<port>/v1/color-bridge/`，TLS最低1.2，固定配对叶证书SHA-256；拒绝跨主机重定向。独立于相机协议和现有集群v1。

二维码 `nfpair://v2?role=color-bridge&host=...&port=...&fingerprint=...&nonce=...&expires=<epoch-ms>&code=<6digits>`；有效期5分钟。仅识别不自动配对，需手机核对指纹和电脑确认。手动配对须同样填写完整指纹。

| 方法/路径 | 内容与结果 |
| --- | --- |
| POST pair/request | `{code,name}`；202返回`requestId,claim`；电脑确认前无永久令牌 |
| POST pair/claim | `{requestId,claim}`；等待202，确认200返回`deviceId,token`；短时有效、只领取一次 |
| GET capabilities | Bearer鉴权；`apiVersion,sdk,uploadTypes,maxChunk,renderReady`；当前renderReady=false |
| POST files | `{name,bytes,sha256}`，仅NEF/NRW/NP3；201返回`fileId,offset`；配额独立于设备 |
| GET files/{fileId} | 所属设备鉴权；返回`offset,state`；用于断点续传 |
| PUT files/{fileId} | 原始分块、Content-Length和X-Offset；返回下一偏移；服务端最大8MiB，Android每块1MiB；错位409 |
| GET jobs | 仅当前设备任务 |
| POST jobs | 当前409：SDK未通过G0，禁止提交显影任务 |

最终上传核验总大小与SHA-256，成功才返回state=verified；这仅表示原件收到，不表示滤镜处理完成。Android用Keystore AES-GCM保存设备令牌；日志不写令牌/短码。UI离开会停止本页请求，不承诺后台持续上传。

Android接口类：BridgePairUri负责v2校验；BridgeClient负责固定证书HTTPS及分块；BridgeSessionStore负责凭据；BridgeJobStore保存设备/文件摘要到主机文件ID恢复记录；BridgeTransferService为同步流式适配器，在页面工作线程调用，不是Android后台Service。

尚未开放：SDK任务提交、结果下载/ACK、官方NKSC返图、相机下载完成后自动提交和跨入口自动切换。后续必须通过SDK G0再补充，不能仅改能力字段宣称实现。
