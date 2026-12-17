; 轻松日程 Windows 离线一键安装脚本（Inno Setup 6）
; 还原软件「暖灰底 + 纯白卡片 + 品牌蓝」UI 视觉，内置 Electron + 便携 Python，开箱即用。

#ifndef AppVersion
  #define AppVersion "1.4.0"
#endif
#ifndef StageDir
  #define StageDir "..\dist\installer-stage"
#endif
#ifndef OutDir
  #define OutDir "..\dist"
#endif
#ifndef AssetsDir
  #define AssetsDir "..\dist\installer-assets"
#endif

[Setup]
AppId={{9A6B4D21-7C3E-4E12-A8B5-3F21C9E04D88}
AppName=轻松日程
AppVersion={#AppVersion}
AppVerName=轻松日程 v{#AppVersion}
AppPublisher=轻松日程
AppPublisherURL=https://github.com/qwe2017095180-tech/qingsong-rili
AppSupportURL=https://github.com/qwe2017095180-tech/qingsong-rili/releases
AppUpdatesURL=https://github.com/qwe2017095180-tech/qingsong-rili/releases
DefaultDirName={localappdata}\Programs\轻松日程
DefaultGroupName=轻松日程
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
WizardResizable=no
SetupIconFile=..\desktop\build\icon.ico
UninstallDisplayIcon={app}\desktop\build\icon.ico
UninstallDisplayName=轻松日程
WizardImageFile={#AssetsDir}\wizard-sidebar-100.bmp,{#AssetsDir}\wizard-sidebar-150.bmp,{#AssetsDir}\wizard-sidebar-200.bmp
WizardSmallImageFile={#AssetsDir}\wizard-small-100.bmp,{#AssetsDir}\wizard-small-150.bmp,{#AssetsDir}\wizard-small-200.bmp
WizardImageStretch=yes
Compression=lzma2/normal
SolidCompression=yes
OutputDir={#OutDir}
OutputBaseFilename=QingsongRili-Setup-{#AppVersion}
CloseApplications=no
ChangesEnvironment=no

[Languages]
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
; 主程序、依赖与便携 Python（覆盖升级时更新）
Source: "{#StageDir}\*"; DestDir: "{app}"; Excludes: "data\*"; Flags: ignoreversion recursesubdirs createallsubdirs
; 用户本地数据仅在首次安装时释放空白模板，升级绝不覆盖已有配置、卡片与记录
Source: "{#StageDir}\data\*"; DestDir: "{app}\data"; Flags: onlyifdoesntexist uninsneveruninstall

[Icons]
Name: "{autoprograms}\轻松日程"; Filename: "{app}\desktop\node_modules\electron\dist\electron.exe"; Parameters: """{app}\desktop"""; WorkingDir: "{app}"; IconFilename: "{app}\desktop\build\icon.ico"; Comment: "把微信群里刷过去的通知，变成看得懂的卡片和待办"
Name: "{autoprograms}\卸载 轻松日程"; Filename: "{uninstallexe}"; IconFilename: "{app}\desktop\build\icon.ico"
Name: "{autodesktop}\轻松日程"; Filename: "{app}\desktop\node_modules\electron\dist\electron.exe"; Parameters: """{app}\desktop"""; WorkingDir: "{app}"; IconFilename: "{app}\desktop\build\icon.ico"; Tasks: desktopicon; Comment: "轻松日程 · 本地微信通知整理与待办"

[Run]
Filename: "{app}\desktop\node_modules\electron\dist\electron.exe"; Parameters: """{app}\desktop"""; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,轻松日程}"; Flags: nowait postinstall skipifsilent

[Code]
// 关闭当前安装目录内正在运行的旧版轻松日程，避免升级时占用文件失败
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  AppDirEsc: String;
  PsCmd: String;
begin
  Result := '';
  AppDirEsc := ExpandConstant('{app}');
  StringChangeEx(AppDirEsc, '''', '''''', True);
  PsCmd :=
    '-NoProfile -NonInteractive -Command "' +
    '$dir = ''' + AppDirEsc + '''; ' +
    'Get-CimInstance Win32_Process -Filter ''Name=''''electron.exe'''''' -ErrorAction SilentlyContinue | ' +
    'Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [System.StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine -like ''*'' + $dir + ''*'') } | ' +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }' +
    '"';
  Exec('powershell.exe', PsCmd, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

// 还原轻松日程 UI 配色：暖灰底 #f4f1f1 ($F1F1F4)、纯白卡片 #ffffff、品牌蓝 #3b87d6 ($D6873B)
procedure InitializeWizard();
begin
  // 暖灰底色（Inno Setup TColor 采用 BGR 顺序：$BBGGRR）
  WizardForm.Color := $F1F1F4;
  WizardForm.InnerPage.Color := $F1F1F4;
  WizardForm.WelcomePage.Color := clWhite;
  WizardForm.FinishedPage.Color := clWhite;
  WizardForm.MainPanel.Color := clWhite;
  WizardForm.Bevel1.Visible := True;
  WizardForm.Bevel.Visible := True;

  WizardForm.Font.Name := 'Microsoft YaHei UI';
  WizardForm.Font.Color := $222222;

  WizardForm.WelcomeLabel1.Font.Name := 'Microsoft YaHei UI';
  WizardForm.WelcomeLabel1.Font.Color := $222222;
  WizardForm.WelcomeLabel1.Caption := '欢迎使用 轻松日程';

  WizardForm.WelcomeLabel2.Font.Name := 'Microsoft YaHei UI';
  WizardForm.WelcomeLabel2.Font.Color := $64646C;
  WizardForm.WelcomeLabel2.Caption :=
    '即将在你的电脑上安装 轻松日程 v{#AppVersion}。' + #13#10 + #13#10 +
    '• 免装 Node.js 与 Python，开箱即用' + #13#10 +
    '• 整理时会将筛选后的消息发送至所选 AI 渠道' + #13#10 +
    '• 覆盖升级将完整保留你已有的日程与配置';

  WizardForm.PageNameLabel.Font.Name := 'Microsoft YaHei UI';
  WizardForm.PageNameLabel.Font.Color := $222222;
  WizardForm.PageDescriptionLabel.Font.Name := 'Microsoft YaHei UI';
  WizardForm.PageDescriptionLabel.Font.Color := $64646C;
  WizardForm.BeveledLabel.Font.Color := $D6873B;

  WizardForm.FinishedHeadingLabel.Font.Name := 'Microsoft YaHei UI';
  WizardForm.FinishedHeadingLabel.Font.Color := $222222;
  WizardForm.FinishedLabel.Font.Name := 'Microsoft YaHei UI';
  WizardForm.FinishedLabel.Font.Color := $64646C;
end;
