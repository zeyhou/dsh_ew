---
name: ofdm-efficiency
description: 在用户给定 BER 上限内，运行 OFDM 仿真并选出经独立确认的最高频谱效率配置。
---

# OFDM 最高频谱效率

调用 `ofdm_capabilities` 检查本机仿真后端。若用户未给 BER 上限，请补齐该约束。调用 `ofdm_start`，将原始请求原样传给 `goal`，将 `objective.kind` 设为 `max_efficiency`，将上限换算为 BER 比值后传给 `ber_limit`。只有用户明确要求缩小范围时才传 `space`。

保留返回的实验 ID 和作业 ID。用 `ofdm_status` 或后台作业工具查看进度，暂停或中断后用原实验 ID 调用 `ofdm_resume`。完成后调用 `ofdm_report`，用 `present` 交付报告和证据文件。根据报告说明确认结果和覆盖范围。

若用户要求 I/Q 文件，调用 `ofdm_export_iq` 导出确认配置的参考发端波形。把元数据路径传给 `waveform_inspect` 验证，再用 `present` 交付同名的 SigMF 元数据和数据文件。
