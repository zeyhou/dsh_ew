---
name: fpga-online-upgrade
description: 从已有工程构建 FPGA Golden 和槽位镜像，执行 JTAG 首装、以太网在线升级和运行镜像验证。也可只读检查升级前置条件、查询板卡身份或诊断失败。
---

# FPGA 在线升级

## 确定本次操作

1. 确认工作区、板卡型号和本次要求的阶段。只读检查仅核对工程配置、已有产物、JTAG 目标或运行身份。准备构建时，只输出到本次指定的目录。请求涉及 JTAG 写 Flash、以太网写镜像或重启切换时，执行该阶段前确认用户已授权对应板卡、槽位、镜像和操作。
2. 在工作区找工程 manifest、RTL、XDC 和板卡资料。AX7103 的参考配置见 [板卡参数](reference/ax7103-profile.json) 和 [板卡说明](reference/ax7103.md)。以实际板卡和工程 XDC 为准，核对 FPGA 型号、Flash、槽位边界、SPI 模式和启动属性。以太网升级需要工作区提供匹配的 `upgrade-cli.exe`，读取运行身份需要可访问目标网卡的主机 Python。
3. 需要运行 Vivado 时，使用当前会话通过「工具管理 → MCP」已启用的 Vivado 工具，例如 `vivado_start`、`vivado_execute` 和 `vivado_stop`，对应名称以当前工具列表为准。没接入时，提示用户添加或启用服务，并告知可以继续完成的文件检查。用户明确选择本机 Vivado 批处理时，可使用 [批处理模板](template/run_flow.tcl)。脚本路径使用本 Skill 安装目录下的绝对路径，工程参数使用实际工作区路径。

## 执行请求的阶段

| 阶段 | 操作与判定 |
| --- | --- |
| 构建 | 用 `script/actions/build.tcl` 从工程 manifest 生成指定槽位的 BIT 和 BIN。检查 `UPG_BUILD_SUMMARY` 中的时序、DRC 和实际启动配置。同次发布的 Golden 和槽位 BIN 使用一致的 `write_cfgmem` 格式、容量参数和接口。 |
| JTAG 首装 | 获得明确授权后，使用 `script/actions/program.tcl` 将 Golden BIN 写入槽 0。先核对实际 JTAG 目标、器件、Flash 配置存储器型号，以及 BIN 长度未覆盖状态记录区。检查 `UPG_PROGRAM_SUMMARY` 和校验结果。 |
| 在线前置检查 | 使用 `script/actions/upgrade.tcl` 的 `info` 或 `versions` 动作核对可达性与版本。使用 `script/actions/image_probe.py` 和显式板卡地址确认当前运行的是从 Flash 启动的 Golden。 |
| 在线写入与切换 | 获得相应授权后，使用 `script/actions/upgrade.tcl` 操作指定的非零、非当前运行槽位。核对 CLI 日志中的写入与校验结果。仅授权写入时设置 `-no-iprog 1`，并保留校验。 |
| 启动验证 | 切换后使用 `script/actions/image_probe.py` 再次读取运行槽号和构建 ID，均匹配才报告切换成功。出现超时或结果不明时，保留日志并先进行只读诊断。 |

运行会话脚本时保持 `-batch 0`，并为每个新动作清空相应的 `::upg::o`、`::upg::p` 或 `::upg::c` 参数数组，在重新设置参数后再 `source`。Vivado 批处理每次运行一个动作。完整参数、门禁和诊断见 [流程与判据](reference/flow.md) 与 [协议参考](reference/protocol.md)。

读取构建和 JTAG 日志的 `UPG_STATUS=OK|FAIL`、以太网 CLI 日志的 `UPG_CLI_STATUS=OK|FAIL`，并单独报告实读启动身份。继续做实板波形验收时，将板卡标识、目标槽位、构建 ID、BIN SHA-256、构建和升级日志及采集记录交给 `fpga-waveform-acceptance`。
