---
kind: upgrade-guide
description: "Embodied Waveform replaces the bundled FPGA Golden Build Skill with the FPGA Online Upgrade Skill."
---

# Switch to the FPGA Online Upgrade Skill

English | [中文](guide.zh.md)

## Change

Embodied Waveform uses `/fpga-online-upgrade` for FPGA image builds, deployment, and identity checks. The former `/fpga-golden-build` command, `fpga_golden_build` tool, and `@local/embodied-waveform/fpga-golden` plugin entry are removed. The new workflow takes the board project and Ethernet upgrade utility from the workspace. Vivado operations use the MCP tools enabled in the session.

## Migration

1. Remove any user overlay entry that mounts `@local/embodied-waveform/fpga-golden`. Keep the existing Vivado MCP configuration. If configuring it for the first time, add a `stdio` service in **Tool Management → MCP** using the local server command and its startup arguments.
2. Open a session in the board workspace. Select `/fpga-online-upgrade` and ask for read-only preflight. Confirm that it identifies the project inputs and that the session lists the Vivado tools. Follow the [FPGA online upgrade instructions](../../../../extensions/embodied-waveform/USAGE.md#使用-fpga-在线升级-skill) for deployment.
