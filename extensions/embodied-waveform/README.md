# 具身波形

此目录是具身波形公共版使用的功能 Bundle，提供本地波形工具、实验 Worker 和内置 Skill。可分析工作区中的实数和 I/Q 录波，生成频谱、时频图和报告，执行基线比对和后台批量分析。仿真部分覆盖 OFDM 和单载波实验，并支持导出 OFDM 发端 I/Q。见[使用指南](USAGE.md)。

## 启动

安装桌面版后，从 Windows 开始菜单的「具身波形桌面版」打开程序。Web 启动和源码调试都使用 `embodied-waveform-public` Profile，公共版 Bundle 会纳入本目录的功能 Bundle。见[桌面安装和打包](windows/README.md#windows-x64-桌面版)和[公共版调试](USAGE.md#调试公共版)。

## 工具管理

从公共版侧栏打开「工具管理」。此面板可管理场景、MCP、技能、子智能体、提示词、记忆和归档会话，设置作用于当前 Profile。桌面版将随包安装的 Skill 登记为「工具管理 → 技能」中的「具身波形内置」只读来源。[dsh-plugin-tool-management `0.22.8`](https://github.com/ouli-1242/dsh-plugin-tool-management/blob/88f38daf4e93969279756d956a3b2e01f9f737d9/package.json)

## 输入与电脑操控

Bundle 安装后在当前 Profile 中加载以下扩展。

| 扩展 | 用法 |
| --- | --- |
| [提示词历史 `1.13.4`](https://github.com/xiaofei-fei/dsh-prompt-history) | 在会话输入框按 ↑ / ↓ 召回历史，或用 Ctrl+R 搜索。自动预测与 AI 续写会调用当前会话模型，可在「设置 → 终端式输入」关闭。 |
| [Windows 电脑操控 `0.6.7`](https://github.com/Yu-tao-Li/dsh-computer-use-win) | 从 Windows 电脑操控设置查看工作模式。默认按需加载，可在对话中通过 `windows_computer_use_tools` 查看工具清单。 |

## AgentTeams 团队协作

Bundle 内置 [AgentTeams `0.1.32`](https://github.com/NanmiCoder/dsh-agent-teams#install-and-choose-versions)。在具身波形会话中输入 `/agent-teams` 加任务目标，从团队协作页查看队长生成的成员分工和任务依赖。确认计划后点击「确认并启动团队」启动成员。团队状态保存在所选工作区的 `.agent-teams/` 中。

## 知识库

Bundle 内置采用 AGPL-3.0 许可的 dsh-knowledge `0.5.4`。打开 Web 左侧底部的「知识库」，新建库并导入项目资料。默认可用关键词检索，启用对应知识库后，Agent 可调用 `knowledge_search` 检索资料并引用命中段落。[插件版本](https://www.npmjs.com/package/dsh-knowledge/v/0.5.4)

## 内置 Skill

Bundle 内置 12 个 Skill，覆盖波形分析、绘图、回归、OFDM 和单载波实验，以及 FPGA 工具链、RTL 生成、SystemVerilog 验证、在线升级和波形验收。[调用示例](USAGE.md#使用内置-skill)

`waveform_visualize` 从本地录波、单载波诊断 JSON 或 Dashboard 遥测快照及回放生成独立 SVG。输入与图的参考、单位、覆盖范围记录在 `visualization.json`。[绘图步骤和示例](USAGE.md#生成波形图像)

## 分析样例

把 [samples](samples) 目录中的 `sine-64hz.csv` 复制到选定工作区。新建“具身波形”会话并发送“分析 `sine-64hz.csv`，生成报告、图表和 JSON”。报告应显示 128 个样本、1,024 Hz 采样率和约 64 Hz 主频。三个文件保存在同一个 `waveform-results/<运行 ID>/` 目录中。

输入要求 UTF-8、表头 `time_s,value` 和至少四行有限十进制数。时间使用秒且严格递增。非均匀采样可以检查，频谱计算需要均匀时间步长。幅值使用输入本身的数值单位。时域统计覆盖全文件。频域计算使用前 4,096 个可用样本，执行去均值、Hann 窗和单边 FFT。主频取谱峰所在频点。

报告功能遵循会话文件写入策略，每次使用新的运行目录。写入中断时，已写入的文件可能留在该目录。完整的单文件报告以 `report.md` 标记，完整的批量报告以 `batch.json` 标记。

## 验证

```powershell
node --test extensions/embodied-waveform/tests/analysis.test.js
```
