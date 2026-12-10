---
name: waveform-visualization
description: 从工作区的 CSV、原始 I/Q、SigMF、单载波诊断或 Dashboard 记录导出 I/Q 散点、星座图、相对功率谱和可用的瀑布图。
---

# 波形图像交付

1. 确认工作区相对路径和输入来源。要求生成新单载波仿真时，先用 `single-carrier-lab` 取得 `diagnostics.json`。
2. 调用 `waveform_visualize`。录波使用 `kind: recording`，可用 `range` 指定样本区间。无时间列的 I/Q 用 `sampleRateHz` 指定实际采样率，交织 float32 文件需提供 `byteOrder`。单载波诊断使用 `single-carrier`，Dashboard 单帧或回放 JSON 使用 `dashboard`。
3. 用 `present` 交付所需 SVG 和 `visualization.json`。报告图对应的输入、样本区间和频率单位。录波散点使用原始幅值，星座图使用诊断或快照提供的恢复符号。单帧只交付其中有数据的图。
4. 频谱标注相对峰值的 dB。录波瀑布图使用短时窗口共用的参考，时间从选定区间起点计算。Dashboard 回放瀑布图按试验编号排列，每行沿用该帧自己的参考。只有参考、同步与标定证据齐备时，才把图形用于判断 EVM、调制方式或绝对射频功率。
