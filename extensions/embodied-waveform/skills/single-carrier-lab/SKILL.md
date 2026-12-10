---
name: single-carrier-lab
description: 运行单载波软件仿真，查询 DSP 模块，导入或导出 GNU Radio Companion 流图，并交付星座图和频谱。
---

# 单载波软件实验

1. 用 `single_carrier_catalog` 查询可用调制和 DSP 模块。指定模块名可查看端口和参数。目录同时列出框架提供的 AWGN 信道。
2. 用 `single_carrier_simulate` 运行实验。用户未指定条件时，使用 QPSK、4,096 信息位、14 dB Es/N0 和种子 1。NumPy 后端运行符号级 AWGN 参考链路。用户要求 RRC、定时恢复或自定义接收链时，请求使用主机配置的 GNU Radio 后端。
3. 导出时用 `single_carrier_export_grc` 生成 GNU Radio Companion 文件。导入时用 `single_carrier_import_grc` 核对结构和参数，再把同一个工作区相对路径作为 `grcPath` 传给仿真。导入支持单路、内置模块组成的软件 AWGN 图。位数、噪声和试验种子由仿真参数决定。
4. 回报实际评分位数、误码数、BER、EVM 和估计 SNR。用 `present` 将星座图、频谱、诊断 JSON 和用户要求的 `.grc` 交付给用户。频谱为恢复符号的归一化频谱，频率单位为 cycles/symbol。
