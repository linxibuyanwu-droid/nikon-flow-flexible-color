#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <filesystem>
#include <iostream>
#include <fstream>
#include <vector>
#include <string>
#include <stdexcept>
#include <cmath>
#include <iomanip>
#include "Nkfl_Interface.h"
namespace fs=std::filesystem;
std::string u8(const std::wstring& s){
 if(s.empty())return {};
 int n=WideCharToMultiByte(CP_UTF8,0,s.data(),(int)s.size(),nullptr,0,nullptr,nullptr);
 std::string out(n,0);WideCharToMultiByte(CP_UTF8,0,s.data(),(int)s.size(),out.data(),n,nullptr,nullptr);return out;
}
std::vector<double> readParameters(const fs::path& file){
 std::ifstream input(file);std::string header;std::getline(input,header);
 if(header!="NIKONFLOW_FLEXIBLE_44_V1")throw std::runtime_error("invalid preset contract");
 std::vector<double> values(44);
 for(int i=0;i<44;i++){
  double low=-100,high=100,step=1;
  if(i==0){low=-3;high=9;step=4;}
  else if(i<3){low=-5;high=5;step=4;}
  else if(i>=33&&i<42){if(i%3==0){low=0;high=359;}else if(i%3==1){low=0;high=100;}}
  else if(i==42){low=0;high=100;}
  if(!(input>>values[i])||!std::isfinite(values[i])||values[i]<low||values[i]>high||std::floor(values[i]*step)!=values[i]*step)
   throw std::runtime_error("invalid preset value "+std::to_string(i));
 }
 std::string extra;if(input>>extra)throw std::runtime_error("extra preset values");
 return values;
}
std::vector<double> parameters(const NkflRawDevelopment_PictureControl& pc){
 std::vector<double> v={pc.dbSharpness,pc.dbMiddleRangeSharp,pc.dbClarity};
 const auto& f=pc.flc_dbParams;
 for(double x:{f.dbContrast,f.dbHighlight,f.dbShadow,f.dbWhiteLevel,f.dbBlackLevel,f.dbSaturation})v.push_back(x);
 for(const auto& band:f.dbColorBlender)for(double x:band)v.push_back(x);
 for(const auto& wheel:f.dbColorGrading)for(double x:wheel)v.push_back(x);
 v.push_back(f.dbBlending);v.push_back(f.dbBalance);return v;
}
bool flagsDisabled(const NkflRawDevelopment_PictureControl& pc){
 return !pc.bApplyQuickAdjust&&!pc.bQuickSharpAuto&&!pc.bSharpessAuto&&
  !pc.bClarityAuto&&!pc.bContrastAuto&&!pc.bSaturationAuto&&!pc.bUserDefinedCurve;
}
int wmain(int argc,wchar_t**argv){
 if(argc!=5){std::cerr<<"sdk-win-root raw output-prefix default-or-managed-params\n";return 2;}
 fs::path root=fs::absolute(argv[1]),raw=fs::absolute(argv[2]),out=fs::absolute(argv[3]);
 const bool preset=std::wstring(argv[4])!=L"default";std::vector<double> requested;
 try{if(preset)requested=readParameters(fs::path(argv[4]));}catch(const std::exception& e){std::cerr<<e.what()<<"\n";return 2;}
 // 已验证的布局：prm.bin必须随worker共处受管SDK目录。
 wchar_t workerPath[32768]{};DWORD workerLength=GetModuleFileNameW(nullptr,workerPath,32768);
 if(!workerLength||workerLength>=32768){std::cerr<<"Cannot resolve SDK worker path\n";return 3;}
 auto bin=root/L"Bin"/L"x64"/L"Release";std::error_code layoutError;
 if(!fs::equivalent(fs::path(workerPath).parent_path(),bin,layoutError)||layoutError){std::cerr<<"SDK runtime layout invalid: use build-sdk-worker.ps1\n";return 3;}
 for(const auto* required:{L"NkImgSDK.dll",L"Elm.dll",L"Elm.nlf",L"tbb.dll",L"tbbmalloc.dll",L"RCSigProc.dll",L"prm.bin"}){
  std::error_code error;if(!fs::is_regular_file(bin/required,error)||error){std::cerr<<"SDK resource missing: "<<u8(required)<<"\n";return 3;}
 }
 SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS|LOAD_LIBRARY_SEARCH_USER_DIRS);
 auto cookie=AddDllDirectory(bin.c_str());auto mod=LoadLibraryExW((bin/L"NkImgSDK.dll").c_str(),nullptr,LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR|LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
 if(!mod){std::cerr<<"LoadLibrary "<<GetLastError()<<"\n";if(cookie)RemoveDllDirectory(cookie);return 3;}
 auto entry=(Nkfl_EntryProcPtr)GetProcAddress(mod,"Nkfl_Entry");
 if(!entry){FreeLibrary(mod);if(cookie)RemoveDllDirectory(cookie);return 4;}
 bool libOpen=false,sessionOpen=false;NkflSessionParam session{};
 auto call=[&](unsigned long cmd,void*data,const char*label){auto rc=entry(cmd,data);std::cout<<label<<" rc="<<rc<<std::endl;if(rc)throw std::runtime_error(std::string(label) + " rc=" + std::to_string(rc));};
 auto dev=[&](unsigned long kind,void*data,bool get){
  NkflRawDevelopmentParam p{};p.ulSize=sizeof p;p.ulSessionID=session.ulSessionID;p.ulRawDevelopment=kind;p.pData=data;
  call(get?kNkfl_Cmd_GetRawDevelopmentParam:kNkfl_Cmd_RawDevelopment,&p,get?"GetDevelop":"SetDevelop");
 };
 try{
  fs::create_directories(out.parent_path());NkflLibraryParam lib{};lib.ulSize=sizeof lib;lib.ulVersion=0x01000000;lib.ulVMMemorySize=1024;
  strcpy_s((char*)lib.VMFileInfo,MAX_PATH,u8(out.wstring()+L".swap").c_str());
  const auto profilePath=preset?root/L"Profiles":out.parent_path();
  strcpy_s((char*)lib.DefProfPath,MAX_PATH,u8(profilePath.wstring()+L"\\").c_str());
  call(kNkfl_Cmd_OpenLibrary,&lib,"OpenLibrary");libOpen=true;
  NkflDevelopColorMode mode{};mode.ulSize=sizeof mode;mode.lDevelopColorMode=kNkfl_DevelopColorMode_AppliedInCamera;
  call(kNkfl_Cmd_SetDevelopColorMode,&mode,"SetDevelopColorMode");
  NkflDevelopColorMode check{};check.ulSize=sizeof check;call(kNkfl_Cmd_GetDevelopColorMode,&check,"GetDevelopColorMode");
  if(check.lDevelopColorMode!=mode.lDevelopColorMode)throw std::runtime_error("develop mode not retained");
  auto name=u8(raw.wstring());session.ulSize=sizeof session;session.ulType=kNkfl_Source_FileName_UTF8;session.pFileInfo=name.data();
  call(kNkfl_Cmd_OpenSession,&session,"OpenSession");sessionOpen=true;
  std::vector<double> actual;unsigned long quality=0;double maxDifference=0;
  if(preset){
   NkflColorProcess cp{};cp.ulSize=sizeof cp;cp.ulSessionID=session.ulSessionID;cp.ulColorProcess=kNkfl_ColorProcess_Latest;
   call(kNkfl_Cmd_SetColorProcess,&cp,"SetLatest");
   NkflRawDevelopment_RawQuality q{};q.ulSize=sizeof q;q.ulQuality=kNkfl_RawQuality_High;
   dev(kNkfl_RawDevelopment_RawQuality,&q,false);dev(kNkfl_RawDevelopment_RawQuality,&q,true);
   quality=q.ulQuality;if(quality!=kNkfl_RawQuality_High)throw std::runtime_error("high raw quality not retained");
   NkflRawDevelopment_PictureControl pc{};pc.ulSize=sizeof pc;dev(kNkfl_RawDevelopment_PictureControl,&pc,true);
   pc.ulPictureControl=kNkfl_PictureControl_FlexibleColor;
   pc.bApplyQuickAdjust=false;pc.bApplyQuickSharp=false;pc.bQuickSharpAuto=false;
   pc.bSharpessAuto=false;pc.bClarityAuto=false;pc.bContrastAuto=false;pc.bSaturationAuto=false;pc.bUserDefinedCurve=false;
   pc.dbSharpness=requested[0];pc.dbMiddleRangeSharp=requested[1];pc.dbClarity=requested[2];
   auto& f=pc.flc_dbParams;f.dbContrast=requested[3];f.dbHighlight=requested[4];f.dbShadow=requested[5];
   f.dbWhiteLevel=requested[6];f.dbBlackLevel=requested[7];f.dbSaturation=requested[8];int i=9;
   for(auto& band:f.dbColorBlender)for(auto& x:band)x=requested[i++];
   for(auto& wheel:f.dbColorGrading)for(auto& x:wheel)x=requested[i++];
   f.dbBlending=requested[i++];f.dbBalance=requested[i++];
   dev(kNkfl_RawDevelopment_PictureControl,&pc,false);
   NkflRawDevelopment_PictureControl back{};back.ulSize=sizeof back;dev(kNkfl_RawDevelopment_PictureControl,&back,true);
   if(back.ulPictureControl!=kNkfl_PictureControl_FlexibleColor||!flagsDisabled(back))throw std::runtime_error("picture control flags not retained");
   actual=parameters(back);
   for(int j=0;j<44;j++){
    if(!std::isfinite(actual[j]))throw std::runtime_error("nonfinite preset readback");
    maxDifference=(std::max)(maxDifference,std::abs(actual[j]-requested[j]));
   }
   if(maxDifference>0.00001)throw std::runtime_error("44 preset readback differs");
   std::cout<<"FlexibleReadbackCount=44 maxDifference="<<maxDifference<<"\n";
   NkflOutputProfileParam prof{};prof.ulSize=sizeof prof;prof.ulSessionID=session.ulSessionID;prof.ulRenderingIntent=0;
   strcpy_s((char*)prof.OutputProfile,MAX_PATH,u8((root/L"Profiles"/L"NKsRGB.icm").wstring()).c_str());
   call(kNkfl_Cmd_SetOutputProfile_UTF8,&prof,"OutputSRGB");
   NkflOutputDeviceProfile device{};device.ulSize=sizeof device;device.ulSessionID=session.ulSessionID;
   memcpy(device.OutputDeviceProfile,prof.OutputProfile,MAX_PATH);call(kNkfl_Cmd_SetOutputDeviceProfile,&device,"OutputDeviceSRGB");
  }
  NkflImageInfoParam info{};info.ulSize=sizeof info;info.ulSessionID=session.ulSessionID;call(kNkfl_Cmd_GetImageInfo,&info,"ImageInfo");
  if(preset){info.ulByteDepth=2;call(kNkfl_Cmd_SetImageInfo,&info,"SetRGB16");call(kNkfl_Cmd_GetImageInfo,&info,"FinalImageInfo");}
  size_t bytes=(size_t)info.ulWidth*info.ulHeight*info.ulByteDepth*3;
  if(!bytes||bytes>1024ULL*1024*1024||(preset&&info.ulByteDepth!=2))throw std::runtime_error("image buffer invalid");
  std::vector<unsigned char>pixels(bytes);NkflImageParam image{};image.ulSize=sizeof image;image.ulSessionID=session.ulSessionID;
  image.rectArea={0,0,(LONG)info.ulWidth,(LONG)info.ulHeight};image.ulDataSize=(unsigned long)bytes;image.pData=pixels.data();
  call(kNkfl_Cmd_GetImageData,&image,"GetImageData");
  if(image.ulDataSize!=bytes)throw std::runtime_error("unexpected pixel length");
  std::ofstream rgb(out.wstring()+L".rgb",std::ios::binary);rgb.write((char*)pixels.data(),image.ulDataSize);
  rgb.close();if(!rgb)throw std::runtime_error("output write failed");
  std::ofstream meta(out.wstring()+L".json");meta<<std::setprecision(17);
  meta<<"{\"width\":"<<info.ulWidth<<",\"height\":"<<info.ulHeight<<",\"bytes_per_component\":"<<info.ulByteDepth
   <<",\"bytes_returned\":"<<image.ulDataSize<<",\"orientation\":"<<info.ulOrientation;
  if(preset){
   meta<<",\"picture_control\":32,\"raw_quality\":"<<quality<<",\"parameter_count\":44,\"flags_verified\":true,\"max_difference\":"<<maxDifference<<",\"parameters\":[";
   for(size_t i=0;i<actual.size();i++){if(i)meta<<",";meta<<actual[i];}meta<<"]";
  }
  meta<<"}\n";meta.close();if(!meta)throw std::runtime_error("metadata write failed");
  entry(kNkfl_Cmd_CloseSession,&session);sessionOpen=false;entry(kNkfl_Cmd_CloseLibrary,nullptr);libOpen=false;
  FreeLibrary(mod);if(cookie)RemoveDllDirectory(cookie);
  std::cout<<(preset?"NP3_OUTPUT_SUCCESS":"DEFAULT_OUTPUT_SUCCESS")<<"\n";return 0;
 }catch(const std::exception&e){
  std::cerr<<"ERROR "<<e.what()<<"\n";if(sessionOpen)entry(kNkfl_Cmd_CloseSession,&session);
  if(libOpen)entry(kNkfl_Cmd_CloseLibrary,nullptr);FreeLibrary(mod);if(cookie)RemoveDllDirectory(cookie);return 5;
 }
}

