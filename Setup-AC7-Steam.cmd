@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
set "AC7_SETUP_ROOT=%~dp0"
echo Mihaly behind me - Steam setup
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $ErrorActionPreference='Stop'; try { $root=$env:AC7_SETUP_ROOT; $dir=[IO.Path]::Combine($root,'AC7-Campaign16-Steam'); $exe=[IO.Path]::Combine($dir,'AC7-Campaign16.exe'); if(-not [IO.File]::Exists([IO.Path]::Combine($root,'Ace7Game.exe'))){throw '找不到 Ace7Game.exe。请把 ZIP 的全部内容解压到游戏根目录，让 CMD 和 Ace7Game.exe 在同一层。'}; foreach($file in @($exe,[IO.Path]::Combine($dir,'_internal','asset-integrity.json'),[IO.Path]::Combine($dir,'_internal','python312.dll'))){if(-not [IO.File]::Exists($file)){throw 'MOD 文件不完整。请解压整个 ZIP，不要只复制 CMD 或启动器。'}}; if($exe.Contains([char]37)){throw '游戏路径含百分号，无法生成可靠的 Steam 启动选项。请移到不含百分号的 Steam 库后重试。'}; $line=([char]34).ToString()+$exe+[char]34+' --steam '+[char]37+'command'+[char]37; Write-Output 'Steam 库 → 右键游戏 → 属性 → 通用 → 启动选项：'; Write-Output ''; Write-Output $line; Write-Output ''; if($env:AC7_SETUP_PRINT_ONLY -ne '1'){try{Set-Clipboard -Value $line; Write-Output '已复制到剪贴板。粘贴这整行后，回到 Steam 点绿色「开始游戏」。'}catch{Write-Output '剪贴板不可用，请手动复制上面这整行。'}}; exit 0 } catch { Write-Output ('ERROR: '+$_.Exception.Message); exit 2 }"
set "AC7_RESULT=%errorlevel%"
if not "%AC7_SETUP_PRINT_ONLY%"=="1" pause
exit /b %AC7_RESULT%
