# PinTask

**把截图变成待办，让参考图留在手边。** PinTask 是 Windows 上的本地任务工作台和桌面贴图工具。看到需要跟进的界面、报错或设计反馈时，可以直接收录截图，之后再补充行动、项目和提醒。不需要账号，也不上传任务或图片。

[GitHub Releases](https://github.com/386004882/PinTask/releases) · [项目介绍](https://386004882.github.io/PinTask/) · [问题反馈](https://github.com/386004882/PinTask/issues)

## 能做什么

| 场景 | 用 PinTask |
| --- | --- |
| 截了图，回头却忘了要做什么 | 捕获剪贴板图片并保存为任务，也能新建纯文字任务，或为同一个任务添加多张原图。 |
| 在应用之间反复找参考图 | 把图片浮在桌面，滚轮缩放、切局部缩略图、贴边收起，再用鼠标悬停展开。多图任务可切换图片或复制原图。 |
| 重启后要重新摆放参考图 | 恢复仍打开的贴图及其布局；手动隐藏的继续隐藏，已关闭的不重开。用全局快捷键切换当前要看的一组项目贴图。 |
| 待办很多，不知道先跟进哪件 | 按项目归类和拖放，展开或折叠子任务；用「今日关注」查收到期、计划和跟进事项。 |
| 完成后找不到当时的记录 | 在仪表盘查看完成热力图、趋势和耗时，按关键词、项目、日期或任务类型搜索历史。 |
| 希望自己掌握数据 | 任务及图片保存在本地 SQLite；支持回收站、手动备份和同格式备份恢复。 |

## 快速上手

1. Windows x64 用户可先查看 [Releases](https://github.com/386004882/PinTask/releases)。如果已有便携包，解压整个目录并运行 `PinTask.exe`；如果还没有可下载的构建，按下方步骤从源码运行。
2. 用你习惯的工具把截图复制到剪贴板，然后按 `Ctrl+Alt+Shift+P` 收录；也可以点工作台右下角的「新建任务」录入文字、粘贴图片或选择本地文件。
3. 从任务列表或详情打开贴图，拖到合适的位置。通过贴图右键菜单或全局快捷键切换项目范围。关闭单张贴图不会删除任务。

| 默认快捷键 | 操作 |
| --- | --- |
| `Ctrl+Alt+Shift+P` | 收录剪贴板图片 |
| `Ctrl+Alt+Shift+M` | 显示／隐藏工作台 |
| `Ctrl+Alt+Shift+O` | 显示／隐藏已打开的贴图 |
| `Ctrl+Alt+Shift+G` | 预选下一组项目贴图，全部松键后应用 |
| `Ctrl+Alt+Shift+U` | 重开最后关闭的贴图 |
| `Ctrl+Alt+Shift+R` | 活动贴图切换全图／缩略图 |
| `←` / `→`、`F2` | 活动全图切换附件；编辑贴图标题 |
| `Ctrl+N` | 工作台内新建任务 |

已配置的旧绑定优先。全局快捷键和活动贴图快捷键分别在设置中修改。关闭主窗口可能只收至托盘；要结束程序，请用托盘菜单的「退出」。

## 数据与隐私

设置页会显示实际数据目录。v0.1 默认使用 `%APPDATA%\PinTask-v03-R6`，沿用此前 R6 的设置与数据库，不自动迁移更早版本。贴图布局是本机状态，不随任务备份或跨设备同步。更换电脑或恢复之前，请先从「设置 → 数据与回收」导出备份。应用不持续读取剪贴板；只有主动收录或粘贴图片时才读取。

## 从源码运行

需要 Windows x64、Node.js 24+ 和 npm。仓库使用 Electron、React、TypeScript 和 SQLite。

```powershell
npm ci
npm start
npm test
npm run package:win
```

`npm run package:win` 构建本地便携目录 `release\PinTask-v0.1-win32-x64`。打包前请退出对应构建。要在不使用日常任务库的情况下体验本地构建，可运行：

```powershell
.\release\PinTask-v0.1-win32-x64\PinTask.exe "--user-data-dir=$env:TEMP\PinTask-Playground"
```

贡献前可查看 [架构](docs/ARCHITECTURE.md)、[产品规格](docs/PRD.md) 和 [开发记录](docs/PLAN.md)。提交问题时请注明 Windows 版本，并勿附上真实任务库、截图或剪贴板数据。仓库目前没有项目许可证文件；源代码公开不等于授予再分发许可。

## GitHub Pages

项目页入口是仓库根目录的 [`index.html`](index.html)，无需前端构建。GitHub 的 **Settings → Pages** 选择 **Deploy from a branch**，使用 `main` 分支的 `/(root)`。

截图请用合成任务，移除桌面通知和个人信息，放到 `site/screenshots/`，文件名如下：

| 文件名 | 画面 |
| --- | --- |
| `workbench.webp` | 宽窗工作台：项目侧栏、父子任务、任务详情和图片附件 |
| `desktop-pins.webp` | Windows 桌面：全图贴图、有标题的缩略图和贴边收起状态 |
| `dashboard.webp` | 仪表盘：完成热力图和趋势图 |

建议用 16:10、宽度约 1440 px 的 WebP。缺图时页面保留说明卡；添加同名截图后会自动替换该卡，无需编辑 HTML。
