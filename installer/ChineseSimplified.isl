; *** Inno Setup 6 简体中文语言文件（轻松日程定制版） ***

[LangOptions]
LanguageName=简体中文
LanguageID=$0804
LanguageCodePage=936
DialogFontName=Microsoft YaHei UI
DialogFontSize=9
WelcomeFontName=Microsoft YaHei UI
WelcomeFontSize=14

[Messages]

; *** Application titles
SetupAppTitle=安装程序
SetupWindowTitle=%1 安装向导
UninstallAppTitle=卸载
UninstallAppFullTitle=卸载 %1

; *** Misc. common
InformationTitle=提示
ConfirmTitle=确认
ErrorTitle=错误

; *** SetupLdr messages
SetupLdrStartupMessage=即将安装 %1，是否继续？
LdrCannotCreateTemp=无法创建临时文件，安装已中止
LdrCannotExecTemp=无法在临时目录运行安装文件，安装已中止
HelpTextNote=

; *** Startup error messages
LastErrorMessage=%1。%n%n错误 %2：%3
SetupFileMissing=安装目录缺少文件 %1。请排查问题或重新获取安装包。
SetupFileCorrupt=安装包文件已损坏，请重新下载安装包。
SetupFileCorruptOrWrongVer=安装包文件已损坏或与当前安装程序版本不兼容。
InvalidParameter=命令行参数无效：%n%n%1
SetupAlreadyRunning=安装程序已经在运行中。
WindowsVersionNotSupported=当前 Windows 版本不支持本程序。
WindowsServicePackRequired=本程序需要 %1 Service Pack %2 或更高版本。
NotOnThisPlatform=本程序无法在 %1 上运行。
OnlyOnThisPlatform=本程序必须在 %1 上运行。
OnlyOnTheseArchitectures=本程序仅支持以下处理器架构的 Windows：%n%n%1
WinVersionTooLowError=本程序需要 %1 版本 %2 或更高版本。
WinVersionTooHighError=本程序无法安装在 %1 版本 %2 或更高版本。
AdminPrivilegesRequired=安装本程序需要管理员权限。
PowerUserPrivilegesRequired=安装本程序需要管理员或 Power Users 组权限。
SetupAppRunningError=检测到 %1 正在运行。%n%n请先关闭相关窗口后点「确定」继续，或点「取消」退出。
UninstallAppRunningError=检测到 %1 正在运行。%n%n请先关闭相关窗口后点「确定」继续，或点「取消」退出。

; *** Startup questions
PrivilegesRequiredOverrideTitle=选择安装模式
PrivilegesRequiredOverrideInstruction=选择安装模式
PrivilegesRequiredOverrideText1=%1 可为所有用户安装（需要管理员权限），或仅为你自己安装。
PrivilegesRequiredOverrideText2=%1 可仅为你自己安装，或为所有用户安装（需要管理员权限）。
PrivilegesRequiredOverrideAllUsers=为所有用户安装(&A)
PrivilegesRequiredOverrideAllUsersRecommended=为所有用户安装（推荐）(&A)
PrivilegesRequiredOverrideCurrentUser=仅为我安装(&M)
PrivilegesRequiredOverrideCurrentUserRecommended=仅为我安装（推荐）(&M)

; *** Misc. errors
ErrorCreatingDir=无法创建目录“%1”
ErrorTooManyFilesInDir=目录“%1”中文件过多，无法创建新文件

; *** Setup common messages
ExitSetupTitle=退出安装
ExitSetupMessage=安装尚未完成，现在退出将不会安装 %1。%n%n你可以稍后重新运行安装程序。确定要退出吗？
AboutSetupMenuItem=关于安装程序(&A)...
AboutSetupTitle=关于安装程序
AboutSetupMessage=%1 版本 %2%n%3%n%n%1 主页：%n%4
AboutSetupNote=
TranslatorNote=

; *** Buttons
ButtonBack=< 上一步(&B)
ButtonNext=下一步(&N) >
ButtonInstall=立即安装(&I)
ButtonOK=确定
ButtonCancel=取消
ButtonYes=是(&Y)
ButtonYesToAll=全部是(&A)
ButtonNo=否(&N)
ButtonNoToAll=全部否(&O)
ButtonFinish=完成(&F)
ButtonBrowse=浏览(&B)...
ButtonWizardBrowse=浏览(&R)...
ButtonNewFolder=新建文件夹(&M)

; *** "Select Language" dialog messages
SelectLanguageTitle=选择安装语言
SelectLanguageLabel=请选择安装过程中使用的语言：

; *** Common wizard text
ClickNext=点击「下一步」继续，或点击「取消」退出安装。
BeveledLabel=轻松日程 · 本地微信通知整理与待办
BrowseDialogTitle=浏览文件夹
BrowseDialogLabel=请在下方列表中选择文件夹，然后点击「确定」。
NewFolderName=新建文件夹

; *** "Welcome" wizard page
WelcomeLabel1=欢迎安装 [name]
WelcomeLabel2=即将在你的电脑上安装 [name/ver]。%n%n建议先关闭正在运行的旧版程序后再继续。

; *** "Password" wizard page
WizardPassword=密码
PasswordLabel1=此安装受密码保护。
PasswordLabel3=请输入密码后点击「下一步」继续（区分大小写）。
PasswordEditLabel=密码(&P)：
IncorrectPassword=输入的密码不正确，请重试。

; *** "License Agreement" wizard page
WizardLicense=许可协议
LicenseLabel=在继续之前，请阅读以下重要信息。
LicenseLabel3=请阅读以下许可协议，必须接受协议条款才能继续安装。
LicenseAccepted=我接受协议(&A)
LicenseNotAccepted=我不接受协议(&D)

; *** "Information" wizard pages
WizardInfoBefore=使用说明
InfoBeforeLabel=在继续安装之前，请阅读以下重要信息。
InfoBeforeClickLabel=准备好继续安装后，请点击「下一步」。
WizardInfoAfter=说明信息
InfoAfterLabel=请阅读以下重要信息。
InfoAfterClickLabel=准备好继续安装后，请点击「下一步」。

; *** "User Information" wizard page
WizardUserInfo=用户信息
UserInfoDesc=请输入你的信息。
UserInfoName=用户名(&U)：
UserInfoOrg=组织(&O)：
UserInfoSerial=序列号(&S)：
UserInfoNameRequired=必须输入用户名。

; *** "Select Destination Location" wizard page
WizardSelectDir=选择安装位置
SelectDirDesc=要把 [name] 安装到哪里？
SelectDirLabel3=将把 [name] 安装到以下文件夹中（已内置运行环境，无需另装 Node 或 Python）：
SelectDirBrowseLabel=点击「下一步」继续；如需更改位置，请点击「浏览」。
DiskSpaceGBLabel=至少需要 [gb] GB 可用磁盘空间。
DiskSpaceMBLabel=至少需要 [mb] MB 可用磁盘空间。
CannotInstallToNetworkDrive=无法安装到网络驱动器。
CannotInstallToUNCPath=无法安装到 UNC 网络路径。
InvalidPath=必须输入带盘符的完整路径（例如 C:\Apps）或有效的 UNC 路径。
InvalidDrive=所选驱动器或路径不存在或不可访问，请重新选择。
DiskSpaceWarningTitle=磁盘空间不足
DiskSpaceWarning=安装至少需要 %1 KB 可用空间，但当前所选磁盘仅剩 %2 KB。%n%n仍要继续吗？
DirNameTooLong=文件夹名称或路径过长。
InvalidDirName=文件夹名称无效。
BadDirName32=文件夹名称不能包含以下字符：%n%n%1
DirExistsTitle=目录已存在
DirExists=目录“%1”已存在，覆盖安装会保留你原有的配置与日程数据。%n%n是否安装到该目录？
DirDoesntExistTitle=目录不存在
DirDoesntExist=目录“%1”尚不存在，是否自动创建？

; *** "Select Components" wizard page
WizardSelectComponents=选择组件
SelectComponentsDesc=选择要安装的组件
SelectComponentsLabel2=勾选要安装的组件后点击「下一步」。
FullInstallation=完整安装
CompactInstallation=精简安装
CustomInstallation=自定义安装
NoUninstallWarningTitle=组件已存在
NoUninstallWarning=检测到以下组件已安装：%n%n%1%n%n取消勾选不会将其卸载，仍要继续吗？
ComponentSize1=%1 KB
ComponentSize2=%1 MB
ComponentsDiskSpaceGBLabel=当前选择至少需要 [gb] GB 可用空间。
ComponentsDiskSpaceMBLabel=当前选择至少需要 [mb] MB 可用空间。

; *** "Select Additional Tasks" wizard page
WizardSelectTasks=快捷方式与附加选项
SelectTasksDesc=还要顺便完成哪些设置？
SelectTasksLabel2=勾选需要在安装 [name] 时一并创建的快捷方式：

; *** "Select Start Menu Folder" wizard page
WizardSelectProgramGroup=选择开始菜单文件夹
SelectStartMenuFolderDesc=要在哪里放置程序快捷方式？
SelectStartMenuFolderLabel3=将在以下开始菜单文件夹中创建快捷方式：
SelectStartMenuFolderBrowseLabel=点击「下一步」继续；如需修改请点「浏览」。
MustEnterGroupName=必须输入文件夹名称。
GroupNameTooLong=文件夹名称或路径过长。
InvalidGroupName=文件夹名称无效。
BadGroupName=文件夹名称不能包含以下字符：%n%n%1
NoProgramGroupCheck2=不创建开始菜单文件夹(&D)

; *** "Ready to Install" wizard page
WizardReady=准备就绪
ReadyLabel1=一切准备就绪，可以开始安装 [name]。
ReadyLabel2a=点击「立即安装」开始部署；如需调整设置可点击「上一步」。
ReadyLabel2b=点击「立即安装」开始安装。
ReadyMemoUserInfo=用户信息：
ReadyMemoDir=安装位置：
ReadyMemoType=安装类型：
ReadyMemoComponents=已选组件：
ReadyMemoGroup=开始菜单文件夹：
ReadyMemoTasks=附加选项：

; *** Download / Extract
DownloadingLabel2=正在下载文件...
ButtonStopDownload=停止下载(&S)
StopDownload=确定要停止下载吗？
ErrorDownloadAborted=下载已中止
ErrorDownloadFailed=下载失败：%1 %2
ErrorDownloadSizeFailed=获取大小失败：%1 %2
ErrorProgress=无效进度：%1 / %2
ErrorFileSize=文件大小不匹配：预期 %1，实际 %2
ExtractingLabel=正在释放文件...
ButtonStopExtraction=停止解压(&S)
StopExtraction=确定要停止解压吗？
ErrorExtractionAborted=解压已中止
ErrorExtractionFailed=解压失败：%1
ArchiveIncorrectPassword=密码错误
ArchiveIsCorrupted=压缩包已损坏
ArchiveUnsupportedFormat=不支持的压缩格式

; *** "Preparing to Install" wizard page
WizardPreparing=准备安装
PreparingDesc=正在准备把 [name] 安装到你的电脑。
PreviousInstallNotCompleted=上一次安装或卸载尚未完成，请重启电脑后再运行安装程序。
CannotContinue=无法继续安装，请点击「取消」退出。
ApplicationsFound=检测到以下程序正在占用需要更新的文件，建议允许自动关闭：
ApplicationsFound2=检测到以下程序正在占用需要更新的文件，建议允许自动关闭并在安装后重启：
CloseApplications=自动关闭这些程序(&A)
DontCloseApplications=不关闭(&D)
ErrorCloseApplications=未能自动关闭所有占用程序，请手动关闭后重试。
PrepareToInstallNeedsRestart=需要重启电脑以完成安装，是否立即重启？

; *** "Installing" wizard page
WizardInstalling=正在安装
InstallingLabel=正在部署 [name] 及其离线运行环境，请稍候…

; *** "Setup Completed" wizard page
FinishedHeadingLabel=[name] 安装完成
FinishedLabelNoIcons=已完成 [name] 的安装。
FinishedLabel=[name] 已安装到你的电脑！%n%n首次打开将自动弹出「4 步配置向导」，引导你完成本地微信读取与 AI 接入。
ClickFinish=点击「完成」即可启动或退出向导。
FinishedRestartLabel=需要重启电脑以完成 [name] 的安装，是否立即重启？
FinishedRestartMessage=需要重启电脑以完成 [name] 的安装，是否立即重启？
ShowReadmeCheck=查看说明文档
YesRadio=是，立即重启电脑(&Y)
NoRadio=否，稍后手动重启(&N)
RunEntryExec=立即启动 %1
RunEntryShellExec=查看 %1

; *** "Setup Needs the Next Disk" stuff
ChangeDiskTitle=需要下一张磁盘
SelectDiskLabel2=请插入磁盘 %1 并点「确定」。
PathLabel=路径(&P)：
FileNotInDir2=在“%2”中找不到文件“%1”。
SelectDirectoryLabel=请指定位置。

; *** Installation phase messages
SetupAborted=安装未完成。%n%n请排查问题后重新运行安装程序。
AbortRetryIgnoreSelectAction=选择操作
AbortRetryIgnoreRetry=重试(&T)
AbortRetryIgnoreIgnore=忽略错误并继续(&I)
AbortRetryIgnoreCancel=取消安装
RetryCancelSelectAction=选择操作
RetryCancelRetry=重试(&T)
RetryCancelCancel=取消

; *** Installation status messages
StatusClosingApplications=正在关闭旧版程序…
StatusCreateDirs=正在创建目录…
StatusExtractFiles=正在释放程序与运行环境…
StatusDownloadFiles=正在下载文件…
StatusCreateIcons=正在创建快捷方式…
StatusCreateIniEntries=正在写入配置…
StatusCreateRegistryEntries=正在写入注册表…
StatusRegisterFiles=正在注册文件…
StatusSavingUninstall=正在写入卸载信息…
StatusRunProgram=正在收尾…
StatusRestartingApplications=正在重启程序…
StatusRollback=正在回滚更改…

; *** Misc. errors
ErrorInternal2=内部错误：%1
ErrorFunctionFailedNoCode=%1 失败
ErrorFunctionFailed=%1 失败（代码 %2）
ErrorFunctionFailedWithMessage=%1 失败（代码 %2）：%n%3
ErrorExecutingProgram=无法执行程序：%n%1

; *** Registry errors
ErrorRegOpenKey=打开注册表项失败：%n%1\%2
ErrorRegCreateKey=创建注册表项失败：%n%1\%2
ErrorRegWriteKey=写入注册表项失败：%n%1\%2

; *** INI errors
ErrorIniEntry=写入 INI 文件“%1”失败。

; *** File copying errors
FileAbortRetryIgnoreSkipNotRecommended=跳过此文件（不推荐）(&S)
FileAbortRetryIgnoreIgnoreNotRecommended=忽略错误并继续（不推荐）(&I)
SourceIsCorrupted=源文件已损坏
SourceDoesntExist=源文件“%1”不存在
SourceVerificationFailed=源文件校验失败：%1
VerificationSignatureDoesntExist=签名文件“%1”不存在
VerificationSignatureInvalid=签名文件“%1”无效
VerificationKeyNotFound=签名文件“%1”使用了未知密钥
VerificationFileNameIncorrect=文件名不匹配
VerificationFileTagIncorrect=文件标记不匹配
VerificationFileSizeIncorrect=文件大小不匹配
VerificationFileHashIncorrect=文件校验和不匹配
ExistingFileReadOnly2=目标文件为只读，无法覆盖。
ExistingFileReadOnlyRetry=移除只读属性并重试(&R)
ExistingFileReadOnlyKeepExisting=保留现有文件(&K)
ErrorReadingExistingDest=读取现有文件时出错：
FileExistsSelectAction=选择操作
FileExists2=文件已存在。
FileExistsOverwriteExisting=覆盖现有文件(&O)
FileExistsKeepExisting=保留现有文件(&K)
FileExistsOverwriteOrKeepAll=对后续冲突执行相同操作(&D)
ExistingFileNewerSelectAction=选择操作
ExistingFileNewer2=现有文件比安装包中的更新。
ExistingFileNewerOverwriteExisting=覆盖现有文件(&O)
ExistingFileNewerKeepExisting=保留现有文件（推荐）(&K)
ExistingFileNewerOverwriteOrKeepAll=对后续冲突执行相同操作(&D)
ErrorChangingAttr=修改现有文件属性时出错：
ErrorCreatingTemp=在目标目录创建临时文件失败：
ErrorReadingSource=读取源文件失败：
ErrorCopying=复制文件失败：
ErrorDownloading=下载文件失败：
ErrorExtracting=解压文件失败：
ErrorReplacingExistingFile=替换文件失败：
ErrorRestartReplace=RestartReplace 失败：
ErrorRenamingTemp=重命名临时文件失败：
ErrorRegisterServer=无法注册 DLL/OCX：%1
ErrorRegSvr32Failed=RegSvr32 失败，退出码 %1
ErrorRegisterTypeLib=无法注册类型库：%1

; *** Uninstall display name markings
UninstallDisplayNameMark=%1 (%2)
UninstallDisplayNameMarks=%1 (%2, %3)
UninstallDisplayNameMark32Bit=32 位
UninstallDisplayNameMark64Bit=64 位
UninstallDisplayNameMarkAllUsers=所有用户
UninstallDisplayNameMarkCurrentUser=当前用户

; *** Post-installation errors
ErrorOpeningReadme=无法打开说明文档。
ErrorRestartingComputer=无法自动重启电脑，请手动重启。

; *** Uninstaller messages
UninstallNotFound=文件“%1”不存在，无法卸载。
UninstallOpenError=无法打开“%1”，无法卸载
UninstallUnsupportedVer=无法识别的卸载日志格式“%1”。
UninstallUnknownEntry=卸载日志中遇到未知条目（%1）
ConfirmUninstall=确定要从电脑上卸载 %1 吗？（你的个人数据目录默认保留）
UninstallOnlyOnWin64=此卸载程序只能在 64 位 Windows 上运行。
OnlyAdminCanUninstall=仅管理员可卸载此安装。
UninstallStatusLabel=正在从电脑中移除 %1，请稍候…
UninstalledAll=已成功移除 %1。
UninstalledMost=已完成 %1 卸载，部分个人数据文件已保留，如有需要可手动删除。
UninstalledAndNeedsRestart=需要重启电脑以完成 %1 的卸载，是否立即重启？
UninstallDataCorrupted=“%1”文件已损坏，无法卸载

; *** Uninstallation phase messages
ConfirmDeleteSharedFileTitle=移除共享文件？
ConfirmDeleteSharedFile2=系统提示以下共享文件已不再被其他程序使用，是否一并移除？%n%n如不确定，建议选择「否」。
SharedFileNameLabel=文件名：
SharedFileLocationLabel=位置：
WizardUninstalling=正在卸载
StatusUninstalling=正在卸载 %1…

; *** Shutdown block reasons
ShutdownBlockReasonInstallingApp=正在安装 %1。
ShutdownBlockReasonUninstallingApp=正在卸载 %1。

[CustomMessages]

NameAndVersion=%1 %2
AdditionalIcons=快捷方式：
CreateDesktopIcon=创建桌面快捷方式(&D)
CreateQuickLaunchIcon=创建快速启动快捷方式(&Q)
ProgramOnTheWeb=%1 主页
UninstallProgram=卸载 %1
LaunchProgram=立即打开 %1
AssocFileExtension=将 %2 文件关联到 %1(&A)
AssocingFileExtension=正在关联文件…
AutoStartProgramGroupDescription=开机自启：
AutoStartProgram=开机自动启动 %1
AddonHostProgramNotFound=在所选目录中未找到 %1，是否仍要继续？
