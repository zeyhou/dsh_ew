# 项目波形回归配置

项目可以把下列结构保存为工作区里的 JSON，按实际采集文件、区间和验收要求修改。Agent 在用户指明该文件后读取它。示例数值用于说明字段，实际阈值应来自项目验收要求。

```json
{
  "baseline": { "path": "captures/baseline.csv", "unit": "V" },
  "recordings": [
    { "path": "captures/candidate-01.csv", "unit": "V" },
    { "path": "captures/candidate-02.csv", "unit": "V" }
  ],
  "range": { "startSample": 0, "count": 1024 },
  "spectrumSamples": 1024,
  "thresholds": {
    "maxPeakShiftHz": 8,
    "maxBandwidthDeltaHz": 12,
    "maxRmsDelta": 0.05
  }
}
```

这些字段可以直接传给 `waveform_batch`。只比较一个候选时，提取相应的 `recordings` 条目作为 `waveform_compare` 的 `candidate`。路径均相对当前工作区。原始 float32 I/Q 条目还需提供采样率和字节序。省略某个阈值表示该指标不参与验收。

交付时记录使用的配置路径。批量报告中的 `baseline`、`thresholds`、`method` 和逐项 `results` 可用来复核判定。单个候选的比较结果来自 `waveform_compare` 的 `checks` 和整体 `status`。
