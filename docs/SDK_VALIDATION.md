# 官方 SDK RAW 显影验证（T-039）

在“日志与设置”选择“选择 SDK 并验证 RAW”，先选 build-sdk-worker.ps1 生成的运行目录，再选择本地 NEF/NRW。仅接受 T038 已验证的 1.47.0.3000 资源及 worker；原始下载目录没有受管 worker，需先构建。本轮不支持任意新版自动激活，重编 worker 产生不同摘要也须重新审查。

校验七个 SDK 资源、worker 和全部 Profiles 的已知摘要后，独立进程读取 RAW 并输出全尺寸 16bit RGB；最长120秒、同一时刻一个任务。运行前再次校验，校验后至系统加载之间仍存在外部写入竞态，应使用仅受信用户可写的运行目录。SDK原文件及原片均不修改。

结果放在应用数据目录 sdk/validation/随机ID（必须位于E盘），成功后打开资源管理器。image.rgb 是 SDK 原生16bit内部像素，image.json 是尺寸/方向，validation.json 记录输入/输出SHA256、版本、耗时与边界，worker.log 为SDK返回码；失败保留failure.json。此目录是诊断证据，不参与设备2GiB自动缓存淘汰，使用者可在任务完成后手工整理。

localRawReady 仅代表本次应用会话实际通过RAW显影验证；重启重新验证。renderReady 仍为false，因此旧手机接口不能提交官方灵活色彩任务。应用不把内嵌JPEG预览当作SDK显影结果，不把默认机内色彩当作已应用NP3。

尚待：完整NP3字段映射与回读、输出ICC/编码、NX读取NKSC、手机逐件返图/ACK、无NX干净主机及其他机型样片。当前原生RGB内部结果不能作为可分享JPEG/TIFF使用，不保证与NX Studio所有处理一致。无Android改动，无新APK或正式安装包发布。
