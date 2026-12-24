#include <windows.h>
#include <wincodec.h>
#include <objidl.h>
#include <io.h>
#include <fcntl.h>
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <wrl/client.h>
using Microsoft::WRL::ComPtr;
// stdin 为 BGRA8，stdout 为 JPEG；不创建外部临时文件。
int main(int argc,char** argv){
 if(argc!=5)return 2;
 int w=atoi(argv[1]),h=atoi(argv[2]),q=atoi(argv[3]),sub=atoi(argv[4]);
 if(w<1||h<1||static_cast<long long>(w)*h>180000000||q<70||q>100||(sub!=444&&sub!=422&&sub!=420))return 2;
 _setmode(_fileno(stdin),_O_BINARY);_setmode(_fileno(stdout),_O_BINARY);
 std::vector<BYTE> bgra(static_cast<size_t>(w)*h*4),bgr(static_cast<size_t>(w)*h*3);
 if(fread(bgra.data(),1,bgra.size(),stdin)!=bgra.size())return 3;
 for(size_t i=0,j=0;i<bgra.size();i+=4,j+=3){bgr[j]=bgra[i];bgr[j+1]=bgra[i+1];bgr[j+2]=bgra[i+2];}
 if(FAILED(CoInitializeEx(nullptr,COINIT_MULTITHREADED)))return 4;
 HRESULT hr=[&]()->HRESULT{
  ComPtr<IWICImagingFactory> factory;ComPtr<IWICBitmapEncoder> encoder;ComPtr<IWICBitmapFrameEncode> frame;ComPtr<IPropertyBag2> props;ComPtr<IStream> stream;
  HRESULT v=CoCreateInstance(CLSID_WICImagingFactory,nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&factory));if(FAILED(v))return v;
  if(FAILED(v=CreateStreamOnHGlobal(nullptr,TRUE,&stream)))return v;
  if(FAILED(v=factory->CreateEncoder(GUID_ContainerFormatJpeg,nullptr,&encoder)))return v;
  if(FAILED(v=encoder->Initialize(stream.Get(),WICBitmapEncoderNoCache)))return v;
  if(FAILED(v=encoder->CreateNewFrame(&frame,&props)))return v;
  PROPBAG2 names[2]={};names[0].pstrName=const_cast<LPOLESTR>(L"ImageQuality");names[1].pstrName=const_cast<LPOLESTR>(L"JpegYCrCbSubsampling");
  VARIANT values[2]={};values[0].vt=VT_R4;values[0].fltVal=q/100.0f;values[1].vt=VT_UI1;values[1].bVal=sub==444?WICJpegYCrCbSubsampling444:sub==422?WICJpegYCrCbSubsampling422:WICJpegYCrCbSubsampling420;
  if(FAILED(v=props->Write(2,names,values)))return v;
  if(FAILED(v=frame->Initialize(props.Get())))return v;
  if(FAILED(v=frame->SetSize(w,h)))return v;
  WICPixelFormatGUID format=GUID_WICPixelFormat24bppBGR;
  if(FAILED(v=frame->SetPixelFormat(&format))||format!=GUID_WICPixelFormat24bppBGR)return E_FAIL;
  if(FAILED(v=frame->WritePixels(h,w*3,static_cast<UINT>(bgr.size()),bgr.data())))return v;
  if(FAILED(v=frame->Commit())||FAILED(v=encoder->Commit()))return v;
  STATSTG stat={};if(FAILED(v=stream->Stat(&stat,STATFLAG_NONAME)))return v;
  HGLOBAL memory=nullptr;if(FAILED(v=GetHGlobalFromStream(stream.Get(),&memory)))return v;
  void* data=GlobalLock(memory);if(!data)return E_FAIL;
  size_t size=static_cast<size_t>(stat.cbSize.QuadPart),written=fwrite(data,1,size,stdout);GlobalUnlock(memory);return written==size?S_OK:E_FAIL;
 }();
 CoUninitialize();if(FAILED(hr)){fprintf(stderr,"WIC JPEG failed: 0x%08lx\n",static_cast<unsigned long>(hr));return 5;}return 0;
}
