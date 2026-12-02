# Mihaly behind me

[English](./README_EN.md) | **简体中文**

米迦伊不可能只有 8 个零件槽，所以我把 Trigger 的真实机体改回来了。

战役机库现在有三页，一共 24 个零件位，每页 8 格。F7 翻页。当前页塞满了、另一页还有空位，它会自己跳过去。机体、武器、杂项还是各 90 点，三页共用，不是每页各算 90。

## 安装

1. [下载 Windows 版 ZIP](https://github.com/knight9zandikroess-lgtm/ac7-campaign-16slots/releases/download/v0.4.0/Mihaly-behind-me-v0.4.0-Windows-x64.zip)。先退游戏。Steam 库里右键《皇牌空战 7》→ 管理 → 浏览本地文件，把压缩包整个解到这个目录。解压完，`Setup-AC7-Steam.cmd` 要和 `Ace7Game.exe` 放在同一层。
2. 双击 `Setup-AC7-Steam.cmd`。它会按你的安装路径生成一行启动参数，然后试着复制到剪贴板。打开 Steam 游戏属性 → 通用 → 启动选项，整行粘进去，引号和末尾的 `%command%` 别删。
3. 从 Steam 直接启动就行，不用装 Python。进战役机库打开「选择零件」，看到 `/24` 就是生效了。
