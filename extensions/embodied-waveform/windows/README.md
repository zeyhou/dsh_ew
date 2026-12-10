# 具身波形 Windows 交付

具身波形提供 Windows x64 桌面离线安装包和 Windows Web 安装包。两种安装包都携带 Node、DSH、公共版 Profile `embodied-waveform-public` 和它使用的两个 Bundle。桌面版在 Electron 窗口内打开工作台，Web 版通过系统浏览器访问。打开工作台后，在「设置 → 模型」配置模型服务商。

在「设置 → 通用」可选择简体中文或英文。旧设定中的其他语言会按浏览器语言回退，无法匹配时使用英文。

面板直接列在侧栏上方。通过侧栏底部的账号菜单可打开设置，或登录、退出账户。

当前源码的功能 Bundle 提供波形工具、12 个内置 Skill，以及团队、工具管理、提示词历史、知识库和 Windows 电脑操作扩展。外观可在「设置 → 通用」切换浅色、深色或跟随系统。Windows 电脑操作按需启动，知识库默认使用关键词检索。各扩展的用法和设备要求见 [具身波形使用指南](../USAGE.md)。

空白会话首页使用波形标识，标题随界面语言显示「智能生成波形」或「Generate waveforms」。点击输入卡片两侧的空白区域，可以播放一次示波器扫描。系统启用减少动态效果或强制颜色模式时，首页保持静止。

公共版预设内置最高频谱效率、最低 BER 和最低发射功率三种 OFDM 仿真实验，并支持导出发端 I/Q 为 SigMF。安装包携带 Worker 源码，计算使用主机配置的本机 Python 或 WSL Python。设置和用法见[运行 OFDM 仿真实验](../USAGE.md#运行-ofdm-仿真实验)。

单载波实验使用同一个解释器设置，包含 DSP 模块查询、受支持的 GNU Radio Companion 流图导入导出、星座图和频谱诊断。两种软件后端和示例见[运行单载波实验](../USAGE.md#运行单载波实验)。

## Windows x64 桌面版

桌面版从开始菜单的「具身波形桌面版」打开，在自带的 Electron 窗口中加载公共版工作台。首次启动时显示进度，后台服务就绪后直接进入工作台。桌面版绑定本机并使用系统分配的端口。配置、会话和工作区存放在 `%LOCALAPPDATA%\EmbodiedWaveformDesktop\Data`。首次使用时在「设置 → 模型」配置模型。OFDM 和单载波仿真使用本机配置的 Python 环境。

桌面启动器会将当前安装所含的 Skill 目录登记为「工具管理 → 技能」中的「具身波形内置」只读来源。升级时沿用原有启停和首选设置。

窗口左上角的侧栏按钮可以展开或收起侧栏。收起时，「新会话」移到该按钮右边。「应用 → 关于具身波形」在应用内显示桌面版版本、公共版 Profile 和两个 Bundle 的版本，按 `Esc` 或点「确定」可关闭。「编辑」提供撤销、重做、剪切、复制、粘贴、删除和全选。

在 Windows x64 上先按下节构建公共版运行时，再把构建留下的 `build-*\payload` 和 `build-*\tools\nsis` 传给桌面打包脚本。以下命令从仓库根目录执行。将 `$stage` 改为本次构建输出的 `build-*` 目录。

```powershell
$stage = 'D:\Releases\EmbodiedWaveform\build-example'
node extensions/embodied-waveform/windows/desktop/build.mjs `
    --payload (Join-Path $stage 'payload') `
    --nsis (Join-Path $stage 'tools\nsis') `
    --cache .cache/embodied-waveform `
    --output .cache/embodied-waveform/windows-desktop-release
```

构建脚本校验固定版本的 Electron 归档，生成 Windows x64 离线安装 EXE 和 `SHA256SUMS.txt`。安装器支持简体中文和英文。卸载可从 Windows「已安装的应用」发起，桌面版数据目录会保留。

打包前先用当前源码构建公共版运行载荷。桌面打包会检查 FPGA Skill、脚本和参考资料是否已随功能 Bundle 进入载荷。

### 桌面版在线更新

在桌面窗口打开「应用 → 检查更新」，结果会显示在应用内弹窗。已是最新版时，可直接核对当前版本。有新版时选择「下载」，校验通过后选择「关闭并安装」。先保存工作并等待当前任务结束。安装器打开后沿用原安装目录，完成时可直接打开新版。现有 `embodied-waveform-public` Profile 和 `%LOCALAPPDATA%\EmbodiedWaveformDesktop\Data` 继续使用。

打包时在上面的命令加 `--update-policy <文件路径>`，将桌面版 HTTPS 更新源和允许的发布者随桌面程序分发。文件格式与 [Web 安装版的更新策略](#企业签名与内网更新)相同。`feed` 指向桌面版的 `latest.json`。`publisherThumbprint` 填实际用于签名的证书指纹。省略打包选项时，检查更新会提示缺少更新源。

在签名机为该桌面安装包运行下方的签名命令，添加 `-Product Desktop`。`-InstallerUrl` 使用与清单同源的 HTTPS 地址，文件名为 `embodied-waveform-desktop-<版本>-win-x64.exe`。先上传签名 EXE，再发布输出目录中的 `latest.json`。桌面更新清单的应用 ID 为 `com.embodiedwaveform.desktop`，应使用独立的发布路径。

已安装且带更新器的版本每次检查时都会读取 `<InstallLocation>\desktop-releases\<版本>\resources\app\update-policy.json`。发布者可将可信策略部署到该位置，或分发包含策略的新版安装包。用两个不同版本验证发布源，确认两个下载地址都能通过同源 HTTPS 直接返回文件、更新器能打开已校验的签名安装包，以及新版能沿用会话和配置。

## 构建离线安装包

在 Windows x64 上使用包含本扩展的 Git 检出，基线为上游标签 `dsh-v0.2.2-rc.5`。构建机需要 Git、符合仓库版本要求的 Node、curl、tar 和 Windows PowerShell。提交扩展的源码和运行时锁文件后，从仓库根目录构建。

```powershell
node extensions/embodied-waveform/windows/build.mjs
```

产物在 `.cache/embodied-waveform/windows-release/`，包括未签名的 EXE 和记录 SHA-256、源码提交、Node、DSH 与依赖锁的 JSON。构建下载由校验和固定的工具和运行时，目标机安装时使用 EXE 内的文件。成功封装后会删除临时压缩包，保留调试和升级验收使用的 `payload`。Windows 运行时与公共版 Bundle 使用同一个稳定三段版本号。npm 插件依赖变动时，在本目录用 `pnpm install --lockfile-only --ignore-scripts --store-dir .cache/pnpm-store` 更新锁。

## 安装和启动

Web 版可双击 EXE 或使用 `/S` 静默安装。应用 ID 是 `com.embodiedwaveform.agent`，默认程序目录是 `%LOCALAPPDATA%\Programs\EmbodiedWaveform`，数据目录是 `%LOCALAPPDATA%\EmbodiedWaveform\Data`。安装后从开始菜单打开「具身波形」。首次访问使用启动终端输出的完整认证地址。默认端口为 `56377`。

工站需提供 Windows 系统自带的 `tar.exe`，以及允许已批准的本机维护脚本运行的 Windows PowerShell 执行策略。端口冲突时，可从安装目录中的版本目录运行 `powershell.exe -NoProfile -File .\manage.ps1 Launch -Port 56378`。

升级时关闭工作台后运行新版安装器，选择现有安装位置。应用按版本放在程序目录的 `releases` 中，开始菜单切换到新版。升级和卸载保留应用的数据目录。0.7.0 及以上版本使用公共版 Profile，已有公共版 Profile 会沿用同一配置。

Web 版首次创建的默认工作区使用 `<Documents>/embodied-waveform/default-workspace`。已有工作区继续使用原路径。

## 备份与恢复

关闭工作台后，在已安装版本的 `releases/<版本>` 目录运行以下命令。备份包含应用目录中的会话、配置、知识库和工作区。备份文件需按项目资料的权限保管。外接工作区由其所有者另外备份，凭据需在目标机单独配置。

```powershell
powershell.exe -NoProfile -File .\manage.ps1 Backup -File D:\Backups\waveform.zip
powershell.exe -NoProfile -File .\manage.ps1 Restore -File D:\Backups\waveform.zip
```

恢复支持本版本及较旧版本的备份。成功恢复后，恢复前的数据仍在同级的 `Data.before-restore-*` 目录。

在专用 Windows 验收机上，可从仓库根目录用 `verify-upgrade.mjs` 重跑安装、升级、启动、恢复和卸载检查。将本版的 `build-*/payload`、旧版的 `build-*/payload` 和本版的 `build-*/tools/nsis` 分别传给 `--payload`、`--previous` 和 `--nsis`。验收使用单独的应用 ID、开始菜单项和测试数据目录。

配置验收机的 OFDM Python 环境后，添加 `--verify-iq` 可从新版已安装的运行时生成 SigMF 文件并调用波形检查、分析和报告工具。

## 企业签名与内网更新

在受管 Windows 签名机上使用企业代码签名证书和 Windows SDK SignTool。签名脚本接收未签名安装器、证书指纹、HTTPS 时间戳和安装器发布地址，生成独立的签名安装器与 `latest.json`。

```powershell
.\extensions\embodied-waveform\windows\sign-release.ps1 -UnsignedInstaller $installer -SignTool $signTool -Thumbprint $publisherThumbprint -TimestampUrl $timestampUrl -InstallerUrl $installerUrl -OutputDirectory $releaseDirectory
```

将签名 EXE 存放在 `-InstallerUrl` 指定的企业 HTTPS 地址，再发布同源的 `latest.json`。管理员在目标机的 `%ProgramData%\EmbodiedWaveform\update.json` 设置更新源和允许的发布者。

```json
{
  "feed": "https://updates.example.com/embodied-waveform/latest.json",
  "publisherThumbprint": "<企业代码签名证书的 40 位十六进制指纹>"
}
```

用户通过开始菜单的「检查更新」发起更新。更新工具校验产品 ID、版本、同源 HTTPS 下载地址、SHA-256 和企业签名，再打开新版安装器。正式分发前按最终包中的第三方组件和许可准备声明及相应源码获取方式，包括随包的 `dsh-knowledge` 组件。
