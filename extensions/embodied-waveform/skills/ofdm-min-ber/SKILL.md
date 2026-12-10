---
name: ofdm-min-ber
description: 在用户给定的相对发射功率上限内，运行 OFDM 仿真并选出经独立确认的最低 BER 配置。
---

# OFDM 最低 BER

调用 `ofdm_capabilities` 检查本机仿真后端。若用户未给相对 P0 的功率上限，或只给了绝对 dBm，请补齐相对功率约束。调用 `ofdm_start`，将原始请求原样传给 `goal`，将 `objective.kind` 设为 `min_ber`，用 `power_cap_db` 传入相对功率上限。只有用户明确要求缩小范围时才传 `space`。

保留返回的实验 ID 和作业 ID。用 `ofdm_status` 或后台作业工具查看进度，暂停或中断后用原实验 ID 调用 `ofdm_resume`。完成后调用 `ofdm_report`，用 `present` 交付报告和证据文件。报告中的零误码只对应本次确认使用的位数。

若用户要求 I/Q 文件，调用 `ofdm_export_iq` 导出确认配置的参考发端波形。把元数据路径传给 `waveform_inspect` 验证，再用 `present` 交付同名的 SigMF 元数据和数据文件。
