const crypto=require('node:crypto');
function verifyManifest(manifest,signature,key,current){if(!key)throw Error('尚未配置更新发布者公钥');const bytes=Buffer.from(manifest);if(bytes.length>256*1024||!crypto.verify('sha256',bytes,key,Buffer.from(signature,'base64')))throw Error('更新清单签名无效');const data=JSON.parse(manifest);const url=new URL(data.url);if(url.protocol!=='https:'||url.username||url.password)throw Error('更新地址必须为HTTPS');if(!/^[a-f0-9]{64}$/.test(data.sha256)||typeof data.version!=='string'||data.version===current)throw Error('更新版本或摘要无效');return data;}
module.exports={verifyManifest};
