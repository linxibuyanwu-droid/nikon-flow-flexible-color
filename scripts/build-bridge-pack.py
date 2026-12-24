"""使用现有发布签名流程；不输出、复制或修改发布私钥。"""
from pathlib import Path
import argparse, importlib.util, json, hashlib, base64, sys, zipfile, re
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--android-project',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--publisher-key',type=Path)
    args=parser.parse_args()
    project=args.android_project.resolve()
    source=Path(__file__).resolve().parents[1]/'resources'/'bridge-pack'
    spec=importlib.util.spec_from_file_location('publisher',project/'tools'/'build_feature_packs.py')
    publisher=importlib.util.module_from_spec(spec);spec.loader.exec_module(publisher)
    def bridge_build(_id,_name,output,key,version='1.0.0'):
        files=sorted(p for p in source.rglob('*') if p.is_file())
        records=[{'path':p.relative_to(source).as_posix(),'size':p.stat().st_size,'sha256':hashlib.sha256(p.read_bytes()).hexdigest()} for p in files]
        assert {r['path'] for r in records}=={'bridge/README.md','bridge/API.md','bridge/capabilities.json'}
        payload=json.dumps({'schemaVersion':1,'packId':'flexible_color_bridge','name':'灵活色彩 Windows 配对功能包','version':'1.0.0','minAppVersionCode':597,'files':records},ensure_ascii=False,sort_keys=True,separators=(',',':')).encode('utf-8')
        signature=key.sign(payload,padding.PKCS1v15(),hashes.SHA256())
        java=(project/'app/src/main/java/com/nikonflow/app/features/FeaturePackManager.java').read_text(encoding='utf-8')
        public=serialization.load_der_public_key(base64.b64decode(re.search(r'PUBLIC_KEY="([A-Za-z0-9+/=]+)"',java)[1]))
        public.verify(signature,payload,padding.PKCS1v15(),hashes.SHA256())
        output.mkdir(parents=True,exist_ok=True);target=output/'NikonFlow-flexible-color-bridge-v1.0.0.nflowpack'
        if target.exists():raise FileExistsError('拒绝覆盖已有交付包')
        envelope={'signatureAlgorithm':'SHA256withRSA','signedPayload':base64.b64encode(payload).decode(),'signature':base64.b64encode(signature).decode()}
        with zipfile.ZipFile(target,'w',zipfile.ZIP_DEFLATED) as archive:
            archive.writestr('manifest.json',json.dumps(envelope,ensure_ascii=False))
            for p,r in zip(files,records):archive.writestr('payload/'+r['path'],p.read_bytes())
        with zipfile.ZipFile(target) as archive:
            assert len(archive.namelist())==4
            for r in records:assert hashlib.sha256(archive.read('payload/'+r['path'])).hexdigest()==r['sha256']
        print(json.dumps({'path':str(target),'sha256':hashlib.sha256(target.read_bytes()).hexdigest(),'publisherSignatureVerified':True,'files':len(files)},ensure_ascii=True))
    # 私钥仅由原有发布脚本在本机签名流程内部使用；不增加或替换签名身份。
    publisher.build=bridge_build
    sys.argv=[str(project/'tools/build_feature_packs.py'),'--pack-id','filters','--output',str(args.output)]
    if args.publisher_key:sys.argv+=['--private-key',str(args.publisher_key)]
    publisher.main()

if __name__=='__main__':main()
