param(
  [switch]$SkipCompile,
  [string]$PythonVersion = '3.12.10'
)

$ErrorActionPreference = 'Stop'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$DistDir = Join-Path $Root 'dist'
$CacheDir = Join-Path $DistDir '.cache'
$StageDir = Join-Path $DistDir 'installer-stage'
$AssetsDir = Join-Path $DistDir 'installer-assets'

$VersionJson = Get-Content (Join-Path $Root 'version.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$Version = [string]$VersionJson.version
if (-not $Version) { throw '无法从 version.json 读取版本号' }

Write-Host "=== 轻松日程 v$Version Windows 离线安装包构建 ===" -ForegroundColor Cyan

# 0. 确保 Inno Setup 配置文件带有 UTF-8 BOM（避免中文界面乱码）
$Utf8Bom = New-Object System.Text.UTF8Encoding($true)
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
foreach ($cfg in @('installer\ChineseSimplified.isl', 'installer\qingsong-rili.iss')) {
  $p = Join-Path $Root $cfg
  $txt = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)
  [System.IO.File]::WriteAllText($p, $txt, $Utf8Bom)
}

# 1. 确保 desktop/node_modules 就绪
$ElectronExe = Join-Path $Root 'desktop\node_modules\electron\dist\electron.exe'
if (-not (Test-Path $ElectronExe)) {
  Write-Host '[1/6] 正在安装 desktop 依赖 (Electron)...' -ForegroundColor Yellow
  Push-Location (Join-Path $Root 'desktop')
  try {
    npm ci
    if ($LASTEXITCODE -ne 0) { throw 'desktop npm ci 失败' }
  } finally {
    Pop-Location
  }
}

# 2. 清理并填充干净的暂存目录（不含任何个人数据或密钥）
Write-Host '[2/6] 准备离线安装暂存目录...' -ForegroundColor Yellow
if (Test-Path $StageDir) { Remove-Item $StageDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

foreach ($sub in @(
  'lib', 'public', 'data', 'tools',
  'desktop\build', 'desktop\node_modules',
  'vendor\wechat-decrypt\scripts\common',
  'vendor\wechat-decrypt\scripts\windows'
)) {
  New-Item -ItemType Directory -Force -Path (Join-Path $StageDir $sub) | Out-Null
}

foreach ($f in @('server.mjs', 'mcp-server.mjs', 'wb-bridge.mjs', 'version.json', 'start.bat', 'start.ps1', 'INSTALL_FOR_AI.md', 'LICENSE', 'README.md')) {
  $src = Join-Path $Root $f
  if (Test-Path $src) { Copy-Item $src (Join-Path $StageDir $f) -Force }
}
New-Item -ItemType Directory -Force (Join-Path $StageDir 'relay') | Out-Null
Copy-Item (Join-Path $Root 'relay\server.mjs') (Join-Path $StageDir 'relay') -Force
Copy-Item (Join-Path $Root 'lib\*.mjs') (Join-Path $StageDir 'lib') -Force
Copy-Item (Join-Path $Root 'public\*') (Join-Path $StageDir 'public') -Recurse -Force
Copy-Item (Join-Path $Root 'tools\list_sessions.py') (Join-Path $StageDir 'tools\list_sessions.py') -Force

foreach ($f in @('main.js', 'auto-launch.cjs', 'package.json', 'package-lock.json', 'README.md')) {
  $src = Join-Path $Root "desktop\$f"
  if (Test-Path $src) { Copy-Item $src (Join-Path $StageDir "desktop\$f") -Force }
}
foreach ($f in @('icon.ico', 'icon.png', 'make-shortcuts.js')) {
  $src = Join-Path $Root "desktop\build\$f"
  if (Test-Path $src) { Copy-Item $src (Join-Path $StageDir "desktop\build\$f") -Force }
}

Write-Host '  复制 Electron 桌面运行时...' -ForegroundColor Gray
$RobocopyArgs = @(
  (Join-Path $Root 'desktop\node_modules'),
  (Join-Path $StageDir 'desktop\node_modules'),
  '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NC', '/NS', '/NP'
)
& robocopy @RobocopyArgs | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy desktop\node_modules 失败（exit=$LASTEXITCODE）" }

# 微信解密脚本（仅源码与依赖声明，绝不复制密钥与聊天库）
$SkillSrc = Join-Path $Root 'vendor\wechat-decrypt'
Get-ChildItem $SkillSrc -File | Where-Object {
  $_.Extension -eq '.py' -or $_.Name -in @('requirements-windows.txt', 'setup.ps1', 'SKILL.md', 'LICENSE')
} | Copy-Item -Destination (Join-Path $StageDir 'vendor\wechat-decrypt') -Force
Copy-Item (Join-Path $SkillSrc 'scripts\common\*.py') (Join-Path $StageDir 'vendor\wechat-decrypt\scripts\common') -Force
Copy-Item (Join-Path $SkillSrc 'scripts\windows\*.py') (Join-Path $StageDir 'vendor\wechat-decrypt\scripts\windows') -Force

# 3. 写入空白初始数据（确保首次安装自动走 4 步强制引导且默认开启镜像）
$DefaultSettings = @{
  times = @('20:00')
  days = 'daily'
  groups = @()
  funGroups = @()
  lookbackHours = 24
  limitPerGroup = 400
  aiEnabled = $false
  ocrImages = $false
  termStart = $null
  lastRunAt = $null
  lastRunDate = $null
  lastRunSlots = @()
  organizeBackend = 'deepseek'
  aiProvider = 'deepseek'
  providerProfiles = @{}
  onboardingDone = $false
  apiBaseUrl = 'https://api.deepseek.com'
  apiKey = ''
  apiModel = 'deepseek-chat'
  bridgeEnabled = $false
  bridgeToken = ''
  updateMirror = 'https://gh-proxy.com/'
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText((Join-Path $StageDir 'data\settings.json'), $DefaultSettings, $Utf8NoBom)
foreach ($emptyJson in @('notices.json', 'fun.json', 'runs.json', 'dismissed.json', 'organize_queue.json')) {
  [System.IO.File]::WriteAllText((Join-Path $StageDir "data\$emptyJson"), '[]', $Utf8NoBom)
}

# 4. 构建离线便携嵌入式 Python（含 pycryptodome / frida / zstandard）
Write-Host "[3/6] 准备便携嵌入式 Python $PythonVersion..." -ForegroundColor Yellow
New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
$EmbedZipName = "python-$PythonVersion-embed-amd64.zip"
$EmbedZip = Join-Path $CacheDir $EmbedZipName
if (-not (Test-Path $EmbedZip)) {
  $Urls = @(
    "https://registry.npmmirror.com/-/binary/python/$PythonVersion/$EmbedZipName",
    "https://www.python.org/ftp/python/$PythonVersion/$EmbedZipName"
  )
  $downloaded = $false
  foreach ($u in $Urls) {
    try {
      Write-Host "  下载 $u ..." -ForegroundColor Gray
      Invoke-WebRequest -Uri $u -OutFile "$EmbedZip.tmp" -UseBasicParsing -TimeoutSec 120
      Move-Item "$EmbedZip.tmp" $EmbedZip -Force
      $downloaded = $true
      break
    } catch {
      Remove-Item "$EmbedZip.tmp" -ErrorAction SilentlyContinue
      Write-Warning "下载失败（$u）：$($_.Exception.Message)"
    }
  }
  if (-not $downloaded) { throw "无法下载 $EmbedZipName" }
}

$PyEmbedDir = Join-Path $StageDir 'vendor\wechat-decrypt\python-embed'
Expand-Archive -Path $EmbedZip -DestinationPath $PyEmbedDir -Force

$PyMm = ($PythonVersion.Split('.')[0..1] -join '')
$PthFile = Join-Path $PyEmbedDir "python$PyMm._pth"
if (-not (Test-Path $PthFile)) { throw "未找到 $PthFile" }
$PthText = "python$PyMm.zip`r`n.`r`nLib\site-packages`r`n`r`nimport site`r`n"
[System.IO.File]::WriteAllText($PthFile, $PthText, [System.Text.Encoding]::ASCII)

$SitePkgs = Join-Path $PyEmbedDir 'Lib\site-packages'
New-Item -ItemType Directory -Force -Path $SitePkgs | Out-Null

$HostPy = (Get-Command python -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
if (-not $HostPy) { $HostPy = Join-Path $Root 'vendor\wechat-decrypt\.venv\Scripts\python.exe' }
if (-not (Test-Path $HostPy)) { throw '找不到宿主机 Python 以安装便携依赖包' }

$PipArgsBase = @(
  '-m', 'pip', 'install', '--upgrade',
  '--target', $SitePkgs,
  '--only-binary=:all:',
  '--python-version', ($PythonVersion.Split('.')[0..1] -join '.'),
  '--platform', 'win_amd64',
  '--implementation', 'cp',
  '--abi', "cp$PyMm",
  'pycryptodome', 'frida>=17,<18', 'zstandard'
)
$pipOk = $false
foreach ($idx in @('https://pypi.tuna.tsinghua.edu.cn/simple', 'https://pypi.org/simple')) {
  Write-Host "  安装微信读取依赖到 python-embed ($idx)..." -ForegroundColor Gray
  & $HostPy @PipArgsBase -i $idx
  if ($LASTEXITCODE -eq 0) { $pipOk = $true; break }
}
if (-not $pipOk) { throw '安装 pycryptodome / frida / zstandard 到便携 Python 失败' }

# 精简多余的测试/缓存目录减小安装包体积
Get-ChildItem $SitePkgs -Recurse -Directory -Filter '__pycache__' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

$EmbedPyExe = Join-Path $PyEmbedDir 'python.exe'
$CheckOut = & $EmbedPyExe -c "import sqlite3, Crypto.Cipher.AES, frida, zstandard; print('EMBED_PY_OK')" 2>&1
if ($LASTEXITCODE -ne 0 -or ($CheckOut -notmatch 'EMBED_PY_OK')) {
  throw "便携 Python 自检失败：$CheckOut"
}
Write-Host "  便携 Python 自检通过：$CheckOut" -ForegroundColor Green

# 5. 安全脱敏校验：绝不允许任何密钥或个人聊天数据进入安装包
Write-Host '[4/6] 执行敏感文件脱敏检查...' -ForegroundColor Yellow
foreach ($bad in @(
  'vendor\wechat-decrypt\key.txt',
  'vendor\wechat-decrypt\key_windows.txt',
  'vendor\wechat-decrypt\per_db_keys.json',
  'vendor\wechat-decrypt\all_keys.json',
  'vendor\wechat-decrypt\decrypted',
  'vendor\wechat-decrypt\.venv'
)) {
  if (Test-Path (Join-Path $StageDir $bad)) {
    throw "拒绝打包：暂存目录包含敏感路径 $bad"
  }
}
$StagedSettings = Get-Content (Join-Path $StageDir 'data\settings.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($StagedSettings.apiKey -or $StagedSettings.onboardingDone -ne $false -or $StagedSettings.groups.Count -gt 0) {
  throw '拒绝打包：暂存 data\settings.json 未处于干净初始状态'
}

# 6. 用 Electron 渲染轻松日程 UI 风格的多 DPI 位图素材
Write-Host '[5/6] 渲染轻松日程 UI 风格安装向导素材...' -ForegroundColor Yellow
if (Test-Path $AssetsDir) { Remove-Item $AssetsDir -Recurse -Force }
$SavedRunAsNode = $env:ELECTRON_RUN_AS_NODE
$SavedNoAttach = $env:ELECTRON_NO_ATTACH_CONSOLE
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:ELECTRON_NO_ATTACH_CONSOLE -ErrorAction SilentlyContinue
try {
  $RenderScript = Join-Path $Root 'installer\render-assets.mjs'
  # Electron 是 Windows GUI 子系统程序，PowerShell 直接 & 调用不会等待其退出，需使用 Start-Process -Wait
  $proc = Start-Process -WindowStyle Hidden -FilePath $ElectronExe -ArgumentList ('"{0}" "{1}"' -f $RenderScript, $AssetsDir) -Wait -PassThru
  if ($proc.ExitCode -ne 0) { throw "渲染安装器素材失败（exit=$($proc.ExitCode)）" }
  if (-not (Test-Path (Join-Path $AssetsDir 'wizard-sidebar-100.bmp'))) {
    throw '渲染安装器素材未生成 wizard-sidebar-100.bmp'
  }
} finally {
  if ($null -ne $SavedRunAsNode) { $env:ELECTRON_RUN_AS_NODE = $SavedRunAsNode }
  if ($null -ne $SavedNoAttach) { $env:ELECTRON_NO_ATTACH_CONSOLE = $SavedNoAttach }
}

if ($SkipCompile) {
  Write-Host '已跳过 ISCC 编译（-SkipCompile）。' -ForegroundColor Yellow
  exit 0
}

# 7. 调用 Inno Setup 6 编译 .exe 一键安装包
Write-Host '[6/6] 编译 Inno Setup 安装包 (.exe)...' -ForegroundColor Yellow
$IsccCandidates = @(
  (Get-Command ISCC.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1),
  "${env:LOCALAPPDATA}\Programs\Inno Setup 6\ISCC.exe",
  "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
  "${env:ProgramFiles}\Inno Setup 6\ISCC.exe"
) | Where-Object { $_ -and (Test-Path $_) }
$Iscc = $IsccCandidates | Select-Object -First 1
if (-not $Iscc) {
  throw '未找到 Inno Setup 6 (ISCC.exe)。请先执行 winget install JRSoftware.InnoSetup'
}

$IssPath = Join-Path $Root 'installer\qingsong-rili.iss'
& $Iscc "/DAppVersion=$Version" "/DStageDir=$StageDir" "/DOutDir=$DistDir" "/DAssetsDir=$AssetsDir" $IssPath
if ($LASTEXITCODE -ne 0) { throw "ISCC 编译失败（exit=$LASTEXITCODE）" }

$OutExe = Join-Path $DistDir "QingsongRili-Setup-$Version.exe"
if (-not (Test-Path $OutExe)) { throw "未找到输出安装包：$OutExe" }
$Info = Get-Item $OutExe
$Hash = (Get-FileHash $OutExe -Algorithm SHA256).Hash
Write-Host ''
Write-Host "✓ 安装包构建成功：$($Info.FullName)" -ForegroundColor Green
Write-Host ("  大小：{0:N2} MB ({1} 字节)" -f ($Info.Length / 1MB), $Info.Length)
Write-Host "  SHA256：$Hash"
