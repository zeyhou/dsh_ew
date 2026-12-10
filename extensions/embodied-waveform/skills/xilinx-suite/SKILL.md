---
name: xilinx-suite
description: 为 AMD/Xilinx FPGA 和 Zynq 工程编写或执行 Vivado 设计、XDC 约束、综合、实现和时序复核，并规划 Vitis HLS、嵌入式软件和 PetaLinux 交接。
---

# AMD/Xilinx 工程工作流

1. 从工程文件确认板卡或完整器件型号、工具版本、顶层、源码和约束文件。针对现有工程先检查 `.xpr`、工程 Tcl、`.xci`、`.bd` 或已有报告。只询问会改变设计或命令的缺项。
2. 先确认本次交付是静态审查、生成工程脚本，还是运行工具。审查 XDC 时，对照顶层端口、板卡引脚表、I/O Bank 电压、时钟和跨时钟域关系。按当前 Vivado 版本核对 Tcl 属性和 IP 版本。
3. 运行 Vivado 时使用当前会话已启用的 Vivado MCP。先报告已读到的工具版本和工程，按阶段取得日志和输出。如果会话缺少 Vivado 工具，提示启用服务或按用户指定的本机工具路径输出运行命令。
4. 实现检查至少汇报时钟与未约束路径、WNS、WHS、利用率、DRC，以及用户关心的 CDC 结果。将综合通过、实现通过、比特流生成及真板验证分别记录。需要为已有固件执行首装或在线写入时，交给 `fpga-online-upgrade`。

| 任务 | 输入和交付 |
| --- | --- |
| RTL 或 Block Design | 核对顶层端口、IP 版本、地址段、时钟和复位。交付工程 Tcl 或改动清单、验证日志及生成产物路径。 |
| Vitis HLS | 核对接口类型、时钟、延迟和吞吐目标。交付 C 仿真、综合估算，按需要补充 RTL 协同仿真和 IP 产物。 |
| Vitis 软件 | 基于指定 XSA 核对处理器、Platform、Domain 与软件运行环境，记录构建日志和 ELF 路径。 |
| PetaLinux | 使用指定 Linux 主机或 WSL 环境与匹配版本的 BSP/XSA，核对内核、设备树和启动依赖，记录构建日志及镜像路径。 |

上游流程参考见 [xilinx-skill](https://github.com/QingquanYao/xilinx-skill/tree/ccffd3704c0cd133a763a805eee893bd9c6fcf56)。
