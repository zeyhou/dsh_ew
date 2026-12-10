# 具身波形使用指南

本指南覆盖 Windows 公共版的启动、调试、打包、分发和升级。Web 调试使用 `56378` 和独立数据目录，正式 Web 实例使用 `56377`。桌面版从 Windows 开始菜单打开，使用独立的数据目录并自动分配本机端口。

- [启动正式公共版](#启动已有的具身波形-profile)
- [免安装调试公共版](#调试公共版)
- [修改源码后重打包 Bundle](#打包和安装具身波形-bundle)
- [构建、验收和发布 Windows 安装包](#打包和发布-windows-公共版)
- [升级 56377 上的公共版](#升级-56377-上的公共版)

| 组件 | 当前版本和用途 |
| --- | --- |
| 公共版 Profile | `embodied-waveform-public`，加载公共版 Bundle 与 DSH 的基础和 Web Bundle |
| 公共版 Bundle | `@local/embodied-waveform-public@0.8.14`，提供公共版界面和扩展组合 |
| 功能 Bundle | `@local/embodied-waveform@0.6.10`，包含本地工具、Python Worker 和 12 个内置 Skill |
| Windows 桌面安装包 | `embodied-waveform-desktop-0.8.14-win-x64-unsigned.exe`，位于 `.cache/embodied-waveform/windows-release/0.8.14-desktop-win-x64/` |

## 启动已有的具身波形 Profile

正式安装后，可以从 Windows 开始菜单打开「具身波形」，也可以在 PowerShell 7 中按注册的版本启动。已有 `56377` 实例时，直接访问该实例。首次访问需使用启动终端输出的完整认证地址。

```powershell
$installKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\com.embodiedwaveform.agent'
$installed = Get-ItemProperty -LiteralPath $installKey
$installedManage = Join-Path $installed.InstallLocation "releases\$($installed.DisplayVersion)\manage.ps1"
$installedData = Join-Path $env:LOCALAPPDATA 'EmbodiedWaveform\Data'

pwsh -NoProfile -File $installedManage Launch -DataRoot $installedData -Port 56377
```

原实例使用自定义数据目录时，把 `$installedData` 设为原路径。首次创建的默认工作区在 `<Documents>/embodied-waveform/default-workspace`，已有工作区沿用 Profile 中保存的路径。

桌面版通过窗口菜单「应用 → 检查更新」获取新版本，通过「应用 → 关于具身波形」查看当前安装的版本和 Bundle。更新源的打包和发布步骤见 [桌面版在线更新](windows/README.md#桌面版在线更新)。

## 调试公共版

使用 Windows x64，从当前项目顶层打开 PowerShell 7。源码归档目录可通过对应版本的 Git 检出启动发布流程。项目顶层本身是有效 Git 检出时，将 `$src` 设为 `$repoRoot`。

```powershell
$repoRoot = (Get-Location).Path
$waveformCache = Join-Path $repoRoot '.cache\embodied-waveform'
$src = Join-Path $waveformCache 'windows-product-0.8.14'
$product = Join-Path $src 'extensions\embodied-waveform'
$debugRoot = Join-Path $waveformCache 'debug-public'
$debugData = Join-Path $debugRoot 'Data'

node --version
git -C $src rev-parse --verify HEAD
git -C $src status --short
```

### 从打包目录免安装启动

先选定与当前公共版对应的发布产物。`build-*\payload` 包含公共版 Profile、两个 Bundle 及其运行依赖。下方按当前 Windows 运行时版本读取桌面版构建载荷。自行构建 Web 安装包时，把 `$baseReleaseDir` 和 `$baseReceiptPath` 分别设为[构建过程](#打包和发布-windows-公共版)输出的目录和安装包 JSON。

```powershell
$baseVersion = (Get-Content -LiteralPath (Join-Path $product 'windows\package.json') -Raw | ConvertFrom-Json).version
$baseReleaseDir = Join-Path $waveformCache "windows-release\$baseVersion-build"
$baseReceiptPath = Join-Path $waveformCache "windows-release\$baseVersion-desktop-win-x64\embodied-waveform-desktop-$baseVersion-win-x64-unsigned.exe.json"
$baseReceipt = Get-Content -LiteralPath $baseReceiptPath -Raw | ConvertFrom-Json
$baseBuild = Get-ChildItem -LiteralPath $baseReleaseDir -Directory -Filter 'build-*' |
    Where-Object {
        $metadata = Join-Path $_.FullName 'payload\release.json'
        if (Test-Path -LiteralPath $metadata) {
            $release = Get-Content -LiteralPath $metadata -Raw | ConvertFrom-Json
            $release.version -eq $baseReceipt.version -and $release.commit -eq $baseReceipt.commit -and
                $release.bundleSha256 -eq $baseReceipt.bundleSha256 -and
                $release.extensionsSha256 -eq $baseReceipt.extensionsSha256
        }
    } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (!$baseBuild) { throw '没有找到与发布记录对应的调试运行目录' }

$basePayload = Join-Path $baseBuild.FullName 'payload'
$manage = Join-Path $basePayload 'manage.ps1'
pwsh -NoProfile -File $manage Probe -DataRoot $debugData
if ($LASTEXITCODE -ne 0) { throw '公共版 Profile 加载失败' }
pwsh -NoProfile -File $manage Launch -DataRoot $debugData -Port 56378
```

启动成功时，终端输出带认证参数的地址。首次进入后，在「设置 → 模型」配置调试实例的模型，并选 `$debugData\workspace` 作为工作区。已有调试会话会从同一个 `-DataRoot` 恢复。按 `Ctrl+C` 结束调试进程。

### 用 WSL2 的 fm4com 调试 Python Worker

在启动调试实例的同一 PowerShell 窗口探测 Conda 解释器。本机使用 Ubuntu 和 `fm4com`，其他主机填写各自的发行版和环境名。环境变量由当前启动进程继承。

```powershell
$distro = 'Ubuntu'
$python = & wsl.exe -d $distro --exec bash -lic "conda run -n fm4com python -B -c 'import sys; print(sys.executable)'" |
    Where-Object { $_ -match '^/' } | Select-Object -Last 1
if ($LASTEXITCODE -ne 0 -or !$python) { throw '未找到 WSL 中的 fm4com Python' }

$env:WAVEFORM_OFDM_WSL_DISTRO = $distro
$env:WAVEFORM_OFDM_PYTHON = $python.Trim()
$env:WAVEFORM_OFDM_ENGINE = 'numpy'
$env:WAVEFORM_SC_ENGINE = 'numpy'

wsl.exe -d $distro --exec $env:WAVEFORM_OFDM_PYTHON -B -c 'import sys, numpy, scipy; print(sys.version.split()[0], numpy.__version__, scipy.__version__)'
if ($LASTEXITCODE -ne 0) { throw 'Python 依赖检查失败' }
```

重新执行前一节的 `Launch` 命令即可使用该环境。使用 Windows 本机解释器时，清除 `WAVEFORM_OFDM_WSL_DISTRO` 并将 `WAVEFORM_OFDM_PYTHON` 设为对应命令或绝对路径。`/waveform-visualization` 由 Node.js 执行，单独调试绘图时可以跳过 Python 设置。

## 运行 OFDM 仿真实验

具身波形预设提供 OFDM 原生工具和三个斜杠 Skill。启动具身波形后即可在独立工作区运行，计算由本地 Python Worker 完成。Python 环境需具备 NumPy 和 SciPy。选用 GNU Radio、Sionna CPU 或 Sionna GPU 时，还需安装相应后端。

在启动具身波形的 PowerShell 中设置运行环境。直接运行本机 Python 时，省略 `WAVEFORM_OFDM_WSL_DISTRO`，将 `WAVEFORM_OFDM_PYTHON` 设为解释器命令或绝对路径。省略后端时使用 `numpy`。使用 WSL 时，解释器路径填写该发行版内的路径，具身波形安装位置和数据目录需能从该发行版访问。

```powershell
$env:WAVEFORM_OFDM_WSL_DISTRO = '<本机的 WSL 发行版>'
$env:WAVEFORM_OFDM_PYTHON = '<该发行版中的 Python 绝对路径>'
$env:WAVEFORM_OFDM_ENGINE = 'gnuradio'
```

| Skill | 用户输入示例 |
| --- | --- |
| `/ofdm-efficiency` | 在 BER 小于 0.01% 的约束下，寻找最高频谱效率。 |
| `/ofdm-min-ber` | 在发射功率不高于相对 P0 的 0 dB 时，寻找最低 BER。 |
| `/ofdm-min-power` | 在 BER 小于 0.01% 的约束下，寻找最低相对发射功率。 |

进度可在后台作业中查看。停止作业时会请求在批次边界保存进度，可在同一工作区用原实验 ID 恢复。实验完成后可请求导出已核验报告。报告和证据写入工作区的 `ofdm-reports`，实验状态存放在 DSH 数据目录中。请选择一个不会包含私有 OFDM 状态目录的工作区。实验功率使用相对 P0 的 dB。

### 导出和分析 I/Q

在可写工作区请求「把这个 OFDM 实验确认的配置导出为 SigMF，随后分析导出的波形」，或者指定完整配置。例如「用 QPSK、码率 1/2、相对功率 −6 dB、导频 symbol_2_11、循环前缀 16 点、360 个信息位和种子 101 生成发端 I/Q 并分析」。

`ofdm_export_iq` 使用参考 PHY 重新生成发端复基带，以同名 `.sigmf-meta` 和 `.sigmf-data` 文件交付，采样率为 1 MS/s，I/Q 为小端交织 float32。保持两个文件同目录并使用相同基名。向 `waveform_inspect` 和 `waveform_analyze` 传入元数据文件路径即可读取采样率、点数、RMS 和带宽。上面的 360 位示例生成 1,120 个复采样点，归一化 RMS 约为 0.5012。

## 运行单载波实验

在可写工作区调用 `/single-carrier-lab`，例如「用 QPSK、4,096 位、Es/N0 为 14 dB、种子 1 跑单载波仿真，给出 BER、EVM、星座图和频谱」。工具将两个 SVG 和 `diagnostics.json` 写入工作区的 `single-carrier-results`。频谱来自恢复后的符号，横轴为 cycles/symbol。运行仿真期间无需接入 MCP。

默认后端 `numpy` 运行符号级 AWGN 参考链路。涉及 RRC 成形、匹配滤波、定时恢复、Costas 环或 AGC 的流图时，在具身波形启动前将 `WAVEFORM_SC_ENGINE` 设为 `gnuradio`，并让主机选定的 Python 能导入 GNU Radio 3.10。两种后端都使用上文的 `WAVEFORM_OFDM_PYTHON` 和 `WAVEFORM_OFDM_WSL_DISTRO`；导入、导出还需要 PyYAML。

```powershell
$env:WAVEFORM_SC_ENGINE = 'gnuradio'
```

可以先请求「列出单载波 DSP 模块，导出一个带成形和定时同步的 QPSK 流图」。在 GNU Radio Companion 3.10 中打开生成的 `flowgraph.grc`，修改采样点数、RRC 滚降系数或定时环带宽时，同步更新相关模块参数。保存到当前工作区后，请求「导入这个 `.grc` 并按导入的参数仿真」。内置导入支持由目录所列模块组成的单路软件 AWGN 图，仿真使用请求中的位数、Es/N0 和种子生成试验负载。GRC 文件的演示负载、噪声幅度和种子适用于 Companion 演示。

## 生成波形图像

把输入文件放进具身波形工作区，在会话中输入 `/waveform-visualization`。随运行交付的 `visualization.json` 记录数据哈希、单位、图表参考和实际覆盖范围。绘图在本机用 Node.js 完成。

| 输入 | 输入示例 | 图像 |
| --- | --- | --- |
| 原始录波 | `/waveform-visualization 用 capture.sigmf-meta 的前 16384 点出图` | 复基带 I/Q 散点、相对 PSD 和多窗口瀑布图 |
| 单载波诊断 | `/waveform-visualization 从 single-carrier-results/<运行 ID>/diagnostics.json 重绘` | 恢复符号星座图，及 cycles/symbol 为横轴的频谱 |
| Dashboard 回放 | `/waveform-visualization 从复制到工作区的 recording.json 生成 Dashboard 图` | 最新帧的星座图和频谱，及最近一段频率网格和中心一致的试验瀑布图 |

示波器导出的实数 CSV 也可生成频谱和瀑布图。原始录波 PSD 使用去加权均值的 Hann 窗。Dashboard 单帧只提供该帧中的图。回放瀑布图使用试验编号，每行采用该帧自己的相对参考。SVG 与 `visualization.json` 位于 `waveform-results/<运行 ID>/`，可直接从会话下载。

## 从源码构建 DSH

修改 `packages/` 或 `apps/web/` 的 DSH 宿主代码时，使用 Node.js 24.9 或更新版本，以及根 `package.json` 指定的 pnpm `11.28.5`。在仓库根目录的 PowerShell 中检查工具版本。修改具身波形扩展时，按[重打包 Bundle 的步骤](#修改源码后更新调试实例)调试。[构建依赖声明](../../package.json)

```powershell
node --version
pnpm --version
```

### 确定源码提交

从 Git 检出的目录运行 `git rev-parse --verify HEAD`。命令输出提交号后，继续执行下方的构建步骤。

从 ZIP 等源码归档解压的目录可能没有 Git 元数据。此时 `build:artifacts` 如果报 `Command failed: git rev-parse HEAD`，可以在当前 PowerShell 中通过 `DSH_CLIENT_COMMIT_HASH` 指定源码对应的真实基线提交。下面的命令适用于确认以官方 `dsh-v0.2.2-rc.5` 为基线的源码归档。其他版本或分支应使用其实际基线提交。[提交号读取逻辑](../../scripts/client-build-environment.ts#L53)

```powershell
$dshSourceTag = 'refs/tags/dsh-v0.2.2-rc.5'
$dshSourceRef = git ls-remote --exit-code https://github.com/deepseek-ai/deepseek-harness.git $dshSourceTag
if ($LASTEXITCODE -ne 0) { throw "无法查询上游标签 $dshSourceTag" }
$env:DSH_CLIENT_COMMIT_HASH = ($dshSourceRef -split '\s+')[0]
```

该变量为客户端产物提供提交号。打包桌面安装器时，使用有有效 `HEAD` 的 Git 检出目录，桌面打包脚本会另外从 Git 读取发布信息。[桌面构建提交信息](../../apps/desktop/scripts/desktop-build-commit.mjs#L26)

### 安装依赖并构建

在同一个终端依次执行下面的命令，每一步成功后再执行下一步。

```powershell
pnpm install --frozen-lockfile
pnpm run build:artifacts
pnpm run build:check
```

`build:artifacts` 生成运行用的 JavaScript、类型声明和 Web 前端，`build:check` 检查与这些产物对应的仓库代码。也可以用 `pnpm run build` 执行完整构建。构建成功后，运行 `pnpm dsh web` 启动源码版 Web 宿主。详见 [DSH 开发指南](../../docs/development.zh.md)。

具身波形 Windows 安装器从 Windows 运行时锁文件安装宿主依赖，再应用产品打包脚本中的 Web 改动。发布宿主改动时，同步更新安装器实际使用的运行时。[Windows 构建脚本](windows/build.mjs)

## 打包和安装具身波形 Bundle

### 修改源码后更新调试实例

修改 Skill、工具、Worker、Cordis 配置或公共版客户端插件后，在调试终端按 `Ctrl+C`。沿用[公共版调试](#调试公共版)中定义的变量，在新的运行目录重新打包两个 Bundle。调试数据继续使用 `$debugData`。

```powershell
$run = Join-Path $debugRoot ('run-' + [guid]::NewGuid().ToString('N'))
$payload = Join-Path $run 'payload'
$publicStage = Join-Path $run 'public-package'
New-Item -ItemType Directory -Path $run -Force | Out-Null

Copy-Item -LiteralPath (Join-Path $product 'public') -Destination $publicStage -Recurse
Copy-Item -LiteralPath (Join-Path $product 'icon.svg') -Destination $publicStage
Copy-Item -LiteralPath (Join-Path $product 'cordis.patch.yml') -Destination (Join-Path $publicStage 'extensions.patch.yml')

node --test (Join-Path $product 'tests\analysis.test.js')
if ($LASTEXITCODE -ne 0) { throw '波形测试失败' }

$core = Get-Content (Join-Path $product 'package.json') -Raw | ConvertFrom-Json
$public = Get-Content (Join-Path $publicStage 'package.json') -Raw | ConvertFrom-Json
if ($public.dependencies.'@local/embodied-waveform' -ne $core.version) {
    throw '公共版 Bundle 依赖的功能 Bundle 版本不一致'
}
npm.cmd pack $product --ignore-scripts --pack-destination $run --silent
if ($LASTEXITCODE -ne 0) { throw '功能 Bundle 打包失败' }
npm.cmd pack $publicStage --ignore-scripts --pack-destination $run --silent
if ($LASTEXITCODE -ne 0) { throw '公共版 Bundle 打包失败' }

robocopy.exe $basePayload $payload /E /XJ /R:1 /W:1 /XD (Join-Path $basePayload 'runtime\node_modules\@local') /NFL /NDL /NJH /NJS /NP
if ($LASTEXITCODE -ge 8) { throw '复制调试运行时失败' }

foreach ($package in @($core, $public)) {
    $name = $package.name.Replace('@', '').Replace('/', '-')
    $archive = Join-Path $run "$name-$($package.version).tgz"
    $target = Join-Path $payload ('runtime\node_modules\' + $package.name)
    New-Item -ItemType Directory -Path $target -Force | Out-Null
    tar.exe -xzf $archive --strip-components 1 -C $target
    if ($LASTEXITCODE -ne 0) { throw "Bundle 解包失败 $archive" }
}

Copy-Item -Path (Join-Path $product 'windows\profile\*') -Destination (Join-Path $payload 'profile') -Force
$cliManifest = Join-Path $payload 'runtime\node_modules\@deepseek-ai\dsh\package.json'
$cli = Get-Content -LiteralPath $cliManifest -Raw | ConvertFrom-Json
$cli.dependencies.'@local/embodied-waveform-public' = $public.version
$cli | ConvertTo-Json -Depth 60 | Set-Content -LiteralPath $cliManifest -Encoding utf8NoBOM

$manage = Join-Path $payload 'manage.ps1'
pwsh -NoProfile -File $manage Probe -DataRoot $debugData
if ($LASTEXITCODE -ne 0) { throw '公共版 Profile 加载失败' }
pwsh -NoProfile -File $manage Launch -DataRoot $debugData -Port 56378
```

归档名称分别由功能 Bundle 和公共版 Bundle 的版本决定。仅核对归档清单时，可单独运行 `npm.cmd pack` 并加 `--dry-run --json`。改动第三方依赖后，先[更新运行时锁并构建](#打包和发布-windows-公共版)，再使用新构建的 `payload` 调试。修改 `windows/profile` 初始化模板时，选择新的 `-DataRoot` 查看首次启动结果。

在调试会话输入 `/waveform-visualization` 可确认新技能已加载。「工具管理 → 技能」从登记目录读取来源，可把本轮 `$payload\runtime\node_modules\@local\embodied-waveform\skills` 添加为「具身波形内置」。调试运行目录更新时重选该来源。

## 打包和发布 Windows 公共版

### 同步版本和锁文件

构建需要 Windows x64、Node.js 24.9 或更新版本、Git、`curl.exe`、`tar.exe` 和 PowerShell 7。沿用[调试公共版](#调试公共版)开头的路径变量。使用包含上游 `dsh-v0.2.2-rc.5` 标签且从该标签派生的 Git 检出。构建脚本会下载并校验固定版本的 Node、pnpm 和 NSIS。手动更新锁文件时使用 `pnpm 11.28.5`。

发布时按下表同步版本。安装器按版本保存程序，发布新内容时递增安装包版本号。

| 清单 | 字段 |
| --- | --- |
| [功能 Bundle](package.json) | `version` |
| [公共版 Bundle](public/package.json) | `version` 以及 `dependencies["@local/embodied-waveform"]` |
| [Windows 运行时](windows/package.json) | `version` 与公共版 Bundle 一致 |

变更第三方插件版本时，同步功能 Bundle 与 Windows 运行时清单中的依赖，再更新 Windows 运行时锁文件。

```powershell
Push-Location (Join-Path $product 'windows')
try {
    pnpm.cmd install --lockfile-only --ignore-scripts --store-dir (Join-Path $waveformCache 'pnpm-store')
    if ($LASTEXITCODE -ne 0) { throw '更新 Windows 运行时锁文件失败' }
} finally {
    Pop-Location
}
```

### 构建并校验安装包

先在 Git 检出中审核并提交本轮源码和锁文件。构建时 `extensions/embodied-waveform` 目录需要没有未提交改动。复现已有版本时，从其对应提交直接运行构建。

```powershell
Set-Location -LiteralPath $src
git status --short
git diff --check
if ($LASTEXITCODE -ne 0) { throw '请先修正源码差异中的格式错误' }

# 有本次产品改动时审核并提交。复现已提交版本时跳过这两行。
git add -- extensions/embodied-waveform
git commit -m 'Prepare Embodied Waveform release'

$releaseVersion = (Get-Content (Join-Path $product 'windows\package.json') -Raw | ConvertFrom-Json).version
$out = Join-Path $waveformCache "windows-release\$releaseVersion"
$filename = "embodied-waveform-$releaseVersion-win-x64-unsigned.exe"
if (Test-Path -LiteralPath (Join-Path $out $filename)) {
    $out = Join-Path $waveformCache "windows-release\$releaseVersion-rebuild-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
}
node (Join-Path $product 'windows\build.mjs') --output $out --cache $waveformCache
if ($LASTEXITCODE -ne 0) { throw 'Windows 安装包构建失败' }

$exe = Join-Path $out $filename
$receipt = Get-Content -LiteralPath ($exe + '.json') -Raw | ConvertFrom-Json
if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ine $receipt.sha256) {
    throw '安装包 SHA-256 校验失败'
}
$build = Get-ChildItem -LiteralPath $out -Directory -Filter 'build-*' |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1

Get-Item -LiteralPath $exe, ($exe + '.json')
Get-ChildItem -LiteralPath $build.FullName -Filter '*.tgz'
```

`build-*\payload` 可直接用于[免安装调试](#从打包目录免安装启动)。DSH 宿主自身的 Windows 和 macOS 打包命令见 [DSH Desktop 打包指南](../../apps/desktop/packaging/README.zh.md)。

### 隔离验收

升级检查使用单独的应用 ID，验证安装、升级、启动、备份、恢复和卸载。将 `$previousPayload` 指向一个早于本次发布的版本。下面以从 `0.8.10` 升到 `0.8.11` 为例。

```powershell
$previousPayload = Join-Path $waveformCache 'windows-release\0.8.10\build-yQMb9X\payload'
node (Join-Path $product 'windows\verify-upgrade.mjs') `
    --previous $previousPayload `
    --payload (Join-Path $build.FullName 'payload') `
    --nsis (Join-Path $build.FullName 'tools\nsis')
if ($LASTEXITCODE -ne 0) { throw '隔离升级验收失败' }
```

配置好 Python 后，可在执行 `verify-upgrade.mjs` 时加 `--verify-iq` 验证 SigMF 导出。

#### 验证本地绘图

先结束 `56378` 上的调试实例，在构建所用的 PowerShell 7 窗口执行下列命令。按提示选择已有的 Dashboard 回放 JSON。临时 Overlay 停用公共版的 MCP 入口。验收实例使用独立数据目录，首次进入时需配置模型。

```powershell
$releasePayload = Join-Path $build.FullName 'payload'
$recording = (Resolve-Path -LiteralPath (Read-Host '输入 Dashboard 回放 JSON 的完整路径')).Path
$qaData = Join-Path $debugRoot ('offline-qa-' + [guid]::NewGuid().ToString('N'))
$qaWorkspace = Join-Path $qaData 'workspace'
$overlay = Join-Path $qaData 'no-mcp.overlay.yml'
New-Item -ItemType Directory -Path $qaWorkspace -Force | Out-Null
Copy-Item -LiteralPath $recording -Destination (Join-Path $qaWorkspace 'recording.json')
@'
- id: mcp-dsh-computer-use-win
  disabled: true
- id: mcp-manager
  disabled: true
- id: mcp-resources
  disabled: true
'@ | Set-Content -LiteralPath $overlay -Encoding utf8NoBOM

$manage = Join-Path $releasePayload 'manage.ps1'
pwsh -NoProfile -File $manage Probe -DataRoot $qaData
if ($LASTEXITCODE -ne 0) { throw '验收 Profile 加载失败' }
$env:DSH_HOME = Join-Path $qaData 'home'
$env:DSH_AGENTS_HOME = Join-Path $qaData 'agents'
$env:DSH_TELEMETRY_MODE = 'DISABLED'
$runtime = Join-Path $releasePayload 'runtime'
$cli = Join-Path $runtime 'node_modules\@deepseek-ai\dsh\lib\bin.js'
Push-Location -LiteralPath $qaWorkspace
try {
    & (Join-Path $runtime 'node.exe') $cli --profile embodied-waveform-public --patch $overlay --host 127.0.0.1 --port 56378
} finally {
    Pop-Location
}
```

用终端输出的认证地址打开浏览器，配置模型并打开 `$qaWorkspace`。输入 `/waveform-visualization 用 recording.json 生成星座图、频谱和瀑布图`。对包含多帧且频率网格一致的回放，检查三个 SVG 和 `visualization.json`。结束后关闭验收窗口。[输入要求和输出位置](#生成波形图像)

### 整理分发文件和签名

验收通过后，将安装器、校验记录和许可声明整理到同一目录。发布未签名包时上传 `$publishDir` 中的文件。

```powershell
$publishDir = Join-Path $out 'publish-unsigned'
$releasePayload = Join-Path $build.FullName 'payload'
New-Item -ItemType Directory -Path $publishDir -Force | Out-Null
Copy-Item -LiteralPath $exe, ($exe + '.json'), `
    (Join-Path $releasePayload 'LICENSE-DSH.txt'), `
    (Join-Path $releasePayload 'THIRD_PARTY_NOTICES.md') -Destination $publishDir
Get-ChildItem -LiteralPath $publishDir
```

有代码签名证书时，在签名机执行下面的命令。最终下载地址使用 HTTPS，文件名与 `$signedName` 一致。签名输出目录由脚本创建。

```powershell
$signTool = Read-Host '输入已安装的 SignTool.exe 完整路径'
$thumbprint = Read-Host '输入代码签名证书指纹'
$timestampUrl = Read-Host '输入 HTTPS 时间戳地址'
$downloadBase = (Read-Host '输入发布文件所在的 HTTPS 目录地址').TrimEnd('/')
$signedName = "embodied-waveform-$releaseVersion-win-x64.exe"
$signedOut = Join-Path $out 'publish-signed'

pwsh -NoProfile -File (Join-Path $product 'windows\sign-release.ps1') `
    -UnsignedInstaller $exe -SignTool $signTool -Thumbprint $thumbprint `
    -TimestampUrl $timestampUrl -InstallerUrl "$downloadBase/$signedName" -OutputDirectory $signedOut
if ($LASTEXITCODE -ne 0) { throw '签名或验证失败' }

Copy-Item -LiteralPath (Join-Path $releasePayload 'LICENSE-DSH.txt'), `
    (Join-Path $releasePayload 'THIRD_PARTY_NOTICES.md') -Destination $signedOut
Get-ChildItem -LiteralPath $signedOut
```

签名后上传 EXE 和对应的 `release.json`。使用内置「检查更新」时，再发布同源的 `latest.json` 并在目标机配置发布者。[签名、分发与更新源](windows/README.md#企业签名与内网更新)

目标机首次安装时双击下载的 EXE，或在 PowerShell 运行 `Start-Process -FilePath $installer -ArgumentList '/S' -Wait`，其中 `$installer` 是已下载 EXE 的完整路径。安装完成后按[启动正式公共版](#启动已有的具身波形-profile)操作。

## 升级 56377 上的公共版

完成正在执行的任务，在正式服务的启动终端按 `Ctrl+C`。下面的命令检查端口、备份原数据、运行安装器并启动新版。备份使用 PowerShell 7 处理长路径。沿用原数据目录和 Python 启动环境，已有 Profile、会话、知识库和插件配置将继续从同一数据目录加载。原实例的工作区若在数据目录外，可在升级前单独备份。

使用自定义数据目录的实例，先把下方 `$data` 改成原路径。已有 `0.8.11` 的机器再次启动同版本时，使用[启动正式公共版](#启动已有的具身波形-profile)即可。

```powershell
$installer = (Resolve-Path -LiteralPath (Read-Host '输入新版安装包的完整路径')).Path
$metadataPath = $installer + '.json'
if (!(Test-Path -LiteralPath $metadataPath)) {
    $metadataPath = Join-Path (Split-Path -Parent $installer) 'release.json'
}
$release = Get-Content -LiteralPath $metadataPath -Raw | ConvertFrom-Json
if ($release.schema -ne 1 -or $release.appId -ne 'com.embodiedwaveform.agent' -or
    $release.platform -ne 'win-x64' -or $release.version -notmatch '^\d+\.\d+\.\d+$' -or
    $release.artifact -ne (Split-Path -Leaf $installer) -or
    (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ine $release.sha256) {
    throw '安装包与发布记录不一致'
}

$installKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\com.embodiedwaveform.agent'
$installed = Get-ItemProperty -LiteralPath $installKey
$install = $installed.InstallLocation
$data = Join-Path $env:LOCALAPPDATA 'EmbodiedWaveform\Data'
$oldManage = Join-Path $install "releases\$($installed.DisplayVersion)\manage.ps1"
$backupDir = Join-Path $env:LOCALAPPDATA 'EmbodiedWaveform\Maintenance'
$backup = Join-Path $backupDir "data-before-$($release.version)-$(Get-Date -Format 'yyyyMMdd-HHmmss').zip"

if ([version]$release.version -le [version]$installed.DisplayVersion) {
    throw '升级需要使用更高的版本号'
}
if (Get-NetTCPConnection -LocalPort 56377 -State Listen -ErrorAction SilentlyContinue) {
    throw '请先停止 56377 上的服务'
}
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
pwsh -NoProfile -File $oldManage Backup -DataRoot $data -File $backup
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $backup -PathType Leaf)) {
    throw '备份失败，请暂停升级'
}
Get-FileHash -LiteralPath $backup -Algorithm SHA256

$setup = Start-Process -FilePath $installer -ArgumentList ("/S /D=$install") -WindowStyle Hidden -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw "安装失败，退出码 $($setup.ExitCode)" }
if ((Get-ItemProperty -LiteralPath $installKey).DisplayVersion -ne $release.version) {
    throw '注册的安装版本与发布记录不一致'
}

$newManage = Join-Path $install "releases\$($release.version)\manage.ps1"
pwsh -NoProfile -File $newManage Probe -DataRoot $data
if ($LASTEXITCODE -ne 0) { throw '新版未能加载原公共版 Profile' }
pwsh -NoProfile -File $newManage Launch -DataRoot $data -Port 56377
```

在另一个 PowerShell 窗口核对监听进程位置。

```powershell
$listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 56377 -State Listen
Get-Process -Id $listener.OwningProcess | Select-Object Id, Path
```

监听进程应位于 `releases\<新版本>\runtime\node.exe`。在浏览器检查原会话、模型和 Python 配置，并用 `/` 检查内置 Skill。若「具身波形内置」来源登记的是旧版安装目录，在「工具管理 → 技能」将其换成新版的 `runtime\node_modules\@local\embodied-waveform\skills`。最后按[生成波形图像](#生成波形图像)运行一次绘图。

## 打包 DSH 桌面安装包

若要打包 DSH 桌面宿主，在对应操作系统的 Git 检出中安装锁定的依赖。选定下表的命令后，先在末尾加 `--check` 验证配置和工具链，通过后移除 `--check` 执行打包。[配置与工具链](../../apps/desktop/packaging/README.zh.md) · [Windows 签名](../../apps/desktop/windows-signing/README.zh.md)

| 目标 | 本地测试安装包 | 签名发布包 |
| --- | --- | --- |
| Windows x64 | `pnpm run package:desktop:win:x64:unsigned` | `pnpm run package:desktop:win:x64` |
| macOS arm64 | `pnpm run package:desktop:mac:arm64:unsigned` | `pnpm run package:desktop:mac:arm64` |
| macOS x64 | `pnpm run package:desktop:mac:x64:unsigned` | `pnpm run package:desktop:mac:x64` |

产物位于 `apps/desktop/.desktop-build/targets/<target>/` 内的 `unsigned-artifacts/` 或 `artifacts/`。在 DSH Desktop 中测试具身波形时，首次运行 Desktop 以初始化 `desktop` Profile，退出后用 Desktop 自带的 CLI 执行 `dsh plugin --profile desktop add <功能 Bundle 的绝对路径>`，然后重新打开。若 Desktop 使用自定义 `DSH_HOME`，安装时沿用该数据目录。[Desktop 内置命令运行时](../../apps/desktop/README.zh.md#bundled-command-runtime) · [Desktop 发布指南](../../apps/desktop/publishing/README.zh.md)

## 使用波形工具

把采集文件放在已打开的会话工作区里，使用相对路径。默认每个数据文件最多 1 GiB，每个批任务最多 32 个候选文件。分析区间以从 0 开始的样本编号和样本数指定，省略区间时分析整份记录。

| 数据格式 | 需要提供的信息 |
| --- | --- |
| `time_s,value` 或 `time_s,I,Q` CSV | 时间列以秒为单位，频谱分析区间需均匀采样 |
| `I,Q` CSV | 采样率（Hz） |
| 交织 float32 I/Q | 排列为 I0、Q0、I1、Q1，需指定采样率（Hz）和小端或大端 |
| SigMF | 放入配对的 `.sigmf-meta` 和数据文件。支持单通道 Core 数据类型，元数据需含采样率。分析区间内的采集段须使用同一中心频率 |

| Tool | 在会话中可以这样说 |
| --- | --- |
| `waveform_inspect` | 检查 `capture.sigmf-meta` 的采样率、样本数和数据格式。 |
| `waveform_analyze` | 分析 `capture.bin`，它是小端交织 float32 I/Q，采样率 1024 Hz。取从样本 128 开始的 256 点，报告谱峰和占用带宽。 |
| `waveform_report` | 为 `capture.sigmf-meta` 生成波形、频谱、功率谱密度和时频图，交付报告。 |
| `waveform_compare` | 比较 `baseline.csv` 和 `candidate.csv`，两份数据的幅值单位都是 V，允许谱峰偏移 8 Hz、RMS 绝对差 0.05 V。 |
| `waveform_batch` | 把 `a.csv`、`b.csv` 分别与 `baseline.csv` 比对，允许谱峰偏移 8 Hz。任务结束后交付批量结果。 |

单份报告包含 `report.md`、`plots.svg` 和 `results.json`。JSON 记录文件 SHA-256、采样信息、分析区间、频谱参数和工具版本。I/Q 的谱峰频率是相对中心频率的基带偏移，时域统计使用复数幅值。频谱和功率谱密度使用区间开头的 Hann 窗，时频图使用分布在整个区间内的短时窗口。

基线阈值是各指标允许的最大绝对差。两份数据的信号类型、采样率和分析长度必须可比。RMS 阈值比较要求同一显式幅值单位。批量任务返回作业 ID，可通过作业列表或 `job_output` 查看状态，通过 `job_kill` 取消。任务生成 `batch.csv` 和 `batch.json`，分别记录逐文件结果和复核所需的参数。

## 使用内置 Skill

在具身波形公共版会话中输入下表中的斜杠命令，并附上本次任务的实际文件路径和要求。

下表对应桌面版 `0.8.14` 和功能 Bundle `0.6.10`，使用较早的安装包时请先升级。

| 命令 | 操作示例 |
| --- | --- |
| `/waveform-analysis` | 检查 `scope.csv` 的时间列和通道，再为指定区间生成波形报告。也可以提供 `capture.sigmf-meta` 来分析 SDR I/Q。 |
| `/waveform-visualization` | 生成独立的星座图、频谱或瀑布图。[输入和示例](#生成波形图像) |
| `/waveform-regression` | 使用 `regression-plan.json` 的基线、候选清单和阈值完成回归，交付批量结果。 [配置示例](skills/waveform-regression/references/regression-plan.md) |
| `/xilinx-suite` | 检查当前 Vivado 工程的时钟、约束和未约束路径，并汇报时序报告中的 WNS 和 WHS。[AMD/Xilinx 工作流](skills/xilinx-suite/SKILL.md) |
| `/readable-verilog-generator` | 设计一个 Verilog-2001 AXI-Stream 包计数器，先列出握手与复位行为，再生成 RTL 和自检 testbench。[可读 Verilog 工作流](skills/readable-verilog-generator/SKILL.md) |
| `/gf` | 为现有 SystemVerilog FIFO 核对复位、空满和并发读写，运行工程已有的仿真，用日志说明结果。[SystemVerilog 验证工作流](skills/gf/SKILL.md) |
| `/fpga-online-upgrade` | 对 AX7103 做在线升级前置条件检查，或按指定阶段构建、首装及验证升级。[FPGA 在线升级步骤](#使用-fpga-在线升级-skill) |
| `/fpga-waveform-acceptance` | 核对已有构建、部署和启动记录，用实板采集文件和项目基线完成波形验收。[验收证据参考](skills/fpga-waveform-acceptance/references/acceptance-evidence.md) |
| `/ofdm-efficiency`、`/ofdm-min-ber`、`/ofdm-min-power` | 分别运行最高频谱效率、最低 BER、最低发射功率实验。[OFDM 示例](#运行-ofdm-仿真实验) |
| `/single-carrier-lab` | 运行软件仿真、导入或导出流图并生成诊断图。[单载波示例](#运行单载波实验) |

FPGA 波形验收时，准备构建和发布记录、部署日志、实读启动身份、采集文件及关联记录。采集记录需要能说明这份波形来自哪块板、哪个运行构建和哪个槽位。使用仿真文件时，结论标注为仿真。

三个 EDA Skill 都使用主机已有工具。Vivado 通过当前会话接入的 MCP 使用，Icarus Verilog、Verilator、SymbiYosys 等按任务和本机配置调用。`/readable-verilog-generator` 随包提供 Apache-2.0 的接口参考。`/xilinx-suite` 和 `/gf` 是具身波形实现的工作流，来源可从各 Skill 入口查阅。

## 使用知识库

1. 从 Web 左侧底部打开「知识库」，新建一个库并上传项目的 Markdown 手册或添加文本笔记。
2. 等待文档处理完成，在「召回测试」中输入文档里的关键词，检查返回段落和来源。
3. 在面板启用该库，然后在具身波形会话中提问，例如“搜索项目手册中的采样率约定并给出引用”。

关键词检索无需下载向量模型。使用本地向量模型、重排或扫描件 OCR 时，在安装前配置 `$DSH_HOME/profiles/embodied-waveform/pnpm-workspace.yaml`，将下列条目合并到已有的 `allowBuilds`，再去掉 Bundle 安装命令里的 `--ignore-scripts`。安装后在知识库的「本地模型」中选择所需模型。[上游安装说明](https://github.com/Soren-ABT/dsh-knowledge#安装并试用)

```yaml
allowBuilds:
  esbuild: true
  onnxruntime-node: true
  protobufjs: true
  sharp: true
  tesseract.js: false
```

## 使用 FPGA 在线升级 Skill

在具身波形的工作区会话输入 `/fpga-online-upgrade`。Skill 提供构建、JTAG 首装、以太网升级及运行身份验证脚本。准备工作区中的工程 manifest、RTL、XDC 和板卡资料。以太网升级需要工作区提供与板卡固件协议匹配的 `upgrade-cli.exe`，身份查询使用能访问板卡网卡的主机 Python。[板卡参考](skills/fpga-online-upgrade/reference/ax7103.md)

1. 从「工具管理 → MCP」使用 `stdio` 添加本机 Vivado MCP 的启动命令及参数，启用服务并刷新。确认当前会话能看到对应的 Vivado 启动、Tcl 执行和停止工具。会话缺少 Vivado 工具时，可先完成工程文件检查。
2. 先发送「`/fpga-online-upgrade` 检查当前工作区的 AX7103 工程和已连接的 JTAG 目标，列出缺项，只读检查」。收到结果后核对板卡、工程、XDC、Flash 型号和已有产物。
3. 按本次任务指定构建、首装或在线升级阶段。涉及写入或切换时，给出板卡、目标槽位、镜像和对应授权。升级后通过实读的运行槽号和构建 ID 核对结果。[流程与判据](skills/fpga-online-upgrade/reference/flow.md)

## AgentTeams 团队模板

团队模板保存成员的角色、模型和提示词。本节使用 `waveform-review` 模板演示采样检查和频谱复核。

### 保存模板

打开当前 Profile 的 `$DSH_HOME/profiles/embodied-waveform/cordis.patch.yml`。如果已有 `- id: agent-teams` 条目，把模板加入该条目的 `config.profiles`，并保留原有配置字段和其他模板。如果尚未有该条目，将下面整段加入文件的顶层列表。

```yaml
- id: agent-teams
  config:
    stateDir: .agent-teams
    memberProvider: spawn
    profiles:
      waveform-review:
        description: 先检查采样，再复核频谱的波形分析团队
        taskPlanning: captain
        members:
          - name: sampling-inspector
            role: 采样检查员
            provider: deepseek-official
            model: deepseek-flash
            executionPrompt: |-
              使用 waveform_inspect 检查指定的波形 CSV。报告样本数、采样率和采样均匀性，记录数据异常，并把结果交给频谱复核员。
          - name: spectrum-reviewer
            role: 频谱复核员
            provider: deepseek-official
            model: deepseek-v4-pro
            executionPrompt: |-
              在采样检查通过后使用 waveform_analyze 复核主频。报告谱峰频率、分析窗口和频点间隔，并说明结果的估计精度。
```

`role` 是成员的职责名称，`executionPrompt` 是交给该成员的执行指令。`provider` 和 `model` 应对应当前 DSH 模型目录中的可用组合。`taskPlanning: captain` 让队长沿用模板的成员配置，并根据每次输入的目标生成任务和依赖。

### 调用模板

1. 把 [合成样例 `sine-64hz.csv`](samples/sine-64hz.csv) 复制到准备使用的工作区。
2. 在该工作区新建一个“具身波形”会话。
3. 发送下面这条命令。`--profile` 后面填写 `config.profiles` 中的模板名。

```text
/agent-teams --profile waveform-review 复核 sine-64hz.csv，先检查采样，再复核主频。
```

### 审阅计划并启动

1. 在待确认的计划中展开两张成员卡。确认采样检查员使用 `deepseek-flash`，频谱复核员使用 `deepseek-v4-pro`，并核对各自的角色提示词。
2. 在「任务与依赖」中检查执行顺序。本次演示生成了两项任务，频谱复核依赖采样检查。
3. 审阅完成后点击「确认并启动团队」。从会话的「查看团队」跟踪任务，也可以在侧栏的「团队」查看跨会话的团队列表。

如果应用提示找不到模板，检查名称拼写和当前运行的 Profile。确认文件保存后，新建一个会话重试。如果 Web 配置尚未重载，按 [启动说明](README.md#启动) 重启当前 Profile。
