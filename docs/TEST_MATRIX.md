# T036测试回执与明确限制

2026-12-01：Android 5.3.0/597，Windows 5.0.0-preview.1。

| 项目 | 结果 |
| --- | --- |
| Android E盘离线全量单测 | 224 suites / 1283 tests，零失败、零跳过 |
| Android新增桥接测试 | 11/11，含真实Windows Node HTTPS互操作、指纹错误、配对、偏移续传 |
| APK Release/R8 | 构建通过；原官方证书，v2/v3通过 |
| Windows回归 | 11/11，含双设备隔离、真实HTTPS收图、配额、日志、签名清单拒绝篡改 |
| 便携包/原创图标启动器 | 原生启动器编译通过；实际启动后主/悬浮窗DOM结构检查通过 |
| Windows截图 | 源工程此前捕获成功；打包后截图捕获UnknownVizError，软件渲染尝试仍失败；未将无截图DOM检查冒称视觉验收 |
| 官方SDK G0 | BLOCKED；默认GetImageData=4，无像素；两次修正仍失败，已停止试改 |
| 功能包 | 3个纯资源文件；与APK内发布公钥一致的RSA签名及逐文件SHA-256通过 |
| 相机/原生冻结审计 | 90个协议、仓储、MonitorFragment与jniLibs文件前后SHA-256一致 |
| Android反射 | 新增/修改生产文件零反射，全部生产Java零.getField( |

没有完成：手机真机扫码、双手机物理设备并发、NX Studio实际NKSC复读、官方SDK成像、返图、全机型样片、Explorer真实拖放、自动更新发布源和SDK ZIP安全升级。自动HTTPS测试不是手机真机测试。

作者自查已进行；根目录无Git远程，不存在真实PR或独立审核通过结论。当前产物仅用于本地LibRaw伪灵活色彩与配对/上传接口测试，不能标记官方显影最终版。
