#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <filesystem>
#include <string>
// 原创图标的便携启动器；所有运行数据跟随用户选择的程序目录。
int WINAPI wWinMain(HINSTANCE,HINSTANCE,PWSTR args,int){
    wchar_t file[32768];DWORD length=GetModuleFileNameW(nullptr,file,32768);if(!length||length>=32768)return 2;
    std::filesystem::path root=std::filesystem::path(file).parent_path(),data=root/L"NikonFlowData",temp=data/L"temp",exe=root/L"runtime"/L"NikonFlowApp.exe";
    if(!std::filesystem::exists(exe))exe=root/L"runtime"/L"electron.exe";
    try{std::filesystem::create_directories(temp);}catch(...){MessageBoxW(nullptr,L"无法创建程序旁的数据目录，请移动到可写文件夹。",L"Nikon Flow-灵活色彩",MB_ICONERROR);return 3;}
    SetEnvironmentVariableW(L"NIKONFLOW_DATA",data.c_str());SetEnvironmentVariableW(L"TEMP",temp.c_str());SetEnvironmentVariableW(L"TMP",temp.c_str());SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE",nullptr);
    std::wstring command=L"\""+exe.wstring()+L"\"";if(args&&std::wstring(args)==L"--ui-check")command+=L" --ui-check";
    STARTUPINFOW startup{};startup.cb=sizeof startup;PROCESS_INFORMATION process{};
    if(!CreateProcessW(exe.c_str(),command.data(),nullptr,nullptr,FALSE,0,nullptr,root.c_str(),&startup,&process)){MessageBoxW(nullptr,L"无法启动，请完整解压便携包并保留runtime文件夹。",L"Nikon Flow-灵活色彩",MB_ICONERROR);return 4;}
    CloseHandle(process.hThread);CloseHandle(process.hProcess);return 0;
}
