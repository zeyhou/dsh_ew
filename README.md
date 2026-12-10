# Embodied Waveform

Embodied Waveform是用于本机波形录波分析、通信链路仿真和诊断报告生成的 Agent，主要以 Windows x64 桌面程序交付。它使用 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) 作为智能体框架，通过 [Cordis](https://github.com/cordiverse/cordis) 组合插件。[使用指南](extensions/embodied-waveform/USAGE.md)包含部署步骤和实验示例。

## 安装与启动

[Windows 安装包下载](https://pan.quark.cn/s/e62c5414339c)

`0.8.14` Windows x64 离线安装包名为 `embodied-waveform-desktop-0.8.14-win-x64-unsigned.exe`。本地构建的安装包和 `SHA256SUMS.txt` 位于 `.cache/embodied-waveform/windows-release/0.8.14-desktop-win-x64/`。

1. 运行安装包。升级时先退出桌面程序，并沿用原安装目录。
2. 从 Windows 开始菜单的「Embodied Waveform桌面版」打开程序，在「设置 → 模型」配置模型服务商。
3. 在「应用 → 关于Embodied Waveform」查看桌面版、Profile 和 Bundle 信息。「应用 → 检查更新」使用桌面更新策略中配置的 HTTPS 发布源和代码签名发布者。见 [Windows 打包指南](extensions/embodied-waveform/windows/README.md#桌面版在线更新)。

桌面版的 Profile 和会话数据存放在 `%LOCALAPPDATA%\EmbodiedWaveformDesktop\Data`。Windows Web 安装版使用独立的数据目录，默认端口为 `56377`，通过启动程序输出的完整认证地址访问。见[启动和调试指南](extensions/embodied-waveform/USAGE.md#启动已有的Embodied Waveform-profile)。

| 组件 | 版本或名称 |
| --- | --- |
| Windows x64 桌面版 | `0.8.14` |
| 公共版 Profile | `embodied-waveform-public` |
| 公共版 Bundle | `@local/embodied-waveform-public@0.8.14` |
| 功能 Bundle | `@local/embodied-waveform@0.6.10` |

## 功能

- 分析实数和 I/Q 录波，生成星座图、频谱和瀑布图，并与基线对比。[波形工具](extensions/embodied-waveform/USAGE.md#使用波形工具)
- 运行最高频谱效率、最低 BER 或最低发射功率的 OFDM 实验，并将发端 I/Q 导出为 SigMF。[OFDM 实验](extensions/embodied-waveform/USAGE.md#运行-ofdm-仿真实验)
- 运行单载波软件仿真、查询 DSP 模块目录，以及导入或导出受支持的 GNU Radio Companion 流图。仿真 Worker 使用主机配置的 Python 环境。[单载波实验](extensions/embodied-waveform/USAGE.md#运行单载波实验)
- 在「工具管理 → 技能」查看 12 个内置 Skill，并在会话中用斜杠命令调用。FPGA 工作流覆盖 `/xilinx-suite` 的 Vivado 工程、`/readable-verilog-generator` 的 RTL 设计、`/gf` 的 SystemVerilog 验证，以及 `/fpga-online-upgrade` 的镜像构建、部署和运行身份验证。[Skill 调用示例](extensions/embodied-waveform/USAGE.md#使用内置-skill)

## 源码、调试与打包

| 位置 | 用途 |
| --- | --- |
| [功能 Bundle](extensions/embodied-waveform/package.json) | 波形工具、Worker 集成、Skill 和第三方扩展 |
| [公共版 Bundle](extensions/embodied-waveform/public/package.json) | 公共版工作台及其功能 Bundle 依赖 |
| [Windows Profile 模板](extensions/embodied-waveform/windows/profile/package.json) | `embodied-waveform-public` 的运行时 Bundle 组合 |
| [Windows 打包](extensions/embodied-waveform/windows/README.md) | 运行时构建、Electron 桌面安装包和签名更新 |

调试和发布见[公共版 Profile 调试指南](extensions/embodied-waveform/USAGE.md#调试公共版)与[桌面安装包构建步骤](extensions/embodied-waveform/windows/README.md#windows-x64-桌面版)。框架开发见[开发指南](docs/development.zh.md)、[架构文档](docs/architecture.zh.md)和[仓库开发约定](AGENTS.md)。

## 运行上游 DSH

DeepSeek Harness 是处于开发者预览阶段的上游项目。运行前请阅读[安全说明](SAFETY.zh.md)。以下命令启动上游 Web UI。

<a id="run"></a>

### 通过 npm 运行

```sh
npx @deepseek-ai/dsh web
```

工作区和模型设置见[上游 Web UI 指南](docs/user/guide/index.zh.md)。

<a id="run-from-source"></a>

### 从源码运行

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` 会准备 `pnpm dsh web` 使用的构建产物。`pnpm run dev:web` 会在启动时构建，并随源码变更重建客户端 Bundle。

## 引用与许可

[DeepSeek AI](https://deepseek.com) 开发了 DeepSeek Harness。Cordis 的可组合架构见论文 [A Programming Paradigm for Spatiotemporal Composability](https://arxiv.org/abs/2608.25512)。项目许可和依赖声明见[许可证](LICENSE)与[第三方声明](THIRD_PARTY_NOTICES.md)。

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```
