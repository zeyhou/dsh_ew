---
kind: upgrade-guide
description: "具身波形用 FPGA 在线升级 Skill 替换内置 FPGA Golden Build Skill。"
---

# 切换到 FPGA 在线升级 Skill

[English](guide.md) | 中文

## 变更

具身波形使用 `/fpga-online-upgrade` 构建、部署 FPGA 镜像及查询身份。原有的 `/fpga-golden-build` 命令、`fpga_golden_build` 工具和 `@local/embodied-waveform/fpga-golden` 插件入口已移除。新流程使用工作区提供的板卡工程和以太网升级程序。Vivado 操作使用会话中已启用的 MCP 工具。

## 迁移

1. 如用户叠加配置挂载了 `@local/embodied-waveform/fpga-golden`，移除该条目。沿用已有的 Vivado MCP 配置。首次配置时，在「工具管理 → MCP」使用本机服务的启动命令和参数添加 `stdio` 服务。
2. 在板卡工作区的会话中选择 `/fpga-online-upgrade`，请求只读预检。确认它能识别工程输入，并在当前会话的工具列表中看到 Vivado 工具。部署见 [FPGA 在线升级步骤](../../../../extensions/embodied-waveform/USAGE.md#使用-fpga-在线升级-skill)。
