/** Standalone reports for one completed analysis. */
const left = 82
const plotWidth = 680
const plotHeight = 124

function label(value) {
  return value === null ? '无' : Number(value.toPrecision(5)).toString()
}

function xml(value) {
  return String(value).replace(/[<>&"']/gu, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char])
}

function panel({ title, axis, top, low, high, start, end, content }) {
  const bottom = top + plotHeight
  const right = left + plotWidth
  return '<text x="' + left + '" y="' + (top - 15) + '" class="heading">' + xml(title) + '</text>'
    + '<rect x="' + left + '" y="' + top + '" width="' + plotWidth + '" height="' + plotHeight
    + '" fill="#f6f9fb" stroke="#c5d2db"/>' + content
    + '<text x="' + (left - 8) + '" y="' + (top + 5) + '" text-anchor="end">' + label(high) + '</text>'
    + '<text x="' + (left - 8) + '" y="' + bottom + '" text-anchor="end">' + label(low) + '</text>'
    + '<text x="' + left + '" y="' + (bottom + 18) + '">' + label(start) + '</text>'
    + '<text x="' + right + '" y="' + (bottom + 18) + '" text-anchor="end">' + label(end) + '</text>'
    + '<text x="' + (left + plotWidth / 2) + '" y="' + (bottom + 20) + '" text-anchor="middle">' + xml(axis) + '</text>'
}

function linePlot(values, low, high, top, color) {
  const points = []
  const count = Math.min(values.length, 1024)
  for (let index = 0; index < count; index++) {
    const fraction = index / (count - 1)
    const value = values[Math.round(fraction * (values.length - 1))]
    const scaled = low === high ? 0.5 : (value - low) / (high - low)
    points.push((left + fraction * plotWidth).toFixed(2) + ',' + (top + (1 - scaled) * plotHeight).toFixed(2))
  }
  return '<polyline fill="none" stroke="' + color + '" stroke-width="1.6" points="' + points.join(' ') + '"/>'
}

function heatmap(plots, top) {
  const rows = Math.min(plots.psd[0].length, 128)
  const columns = plots.psd.length
  const cells = plots.psd.map(frame => Array.from({ length: rows }, (_, row) => {
    const start = Math.floor(row * frame.length / rows)
    const end = Math.floor((row + 1) * frame.length / rows)
    return Math.max(...frame.slice(start, end))
  }))
  const max = Math.max(...cells.flat())
  const dx = plotWidth / columns
  const dy = plotHeight / rows
  return cells.map((frame, column) => frame.map((power, row) => {
    const level = power === 0 ? 0 : Math.max(0, 1 + 10 * Math.log10(power / max) / 70)
    const color = 'hsl(' + Math.round(250 - level * 205) + ' 84% ' + Math.round(14 + level * 56) + '%)'
    return '<rect x="' + (left + column * dx).toFixed(3) + '" y="' + (top + (rows - row - 1) * dy).toFixed(3)
      + '" width="' + (dx + 0.01).toFixed(3) + '" height="' + (dy + 0.01).toFixed(3) + '" fill="' + color + '"/>'
  }).join('')).join('')
}

/**
 * Render time, amplitude, power density and short-time power without external assets.
 * @param {object} analysis - Waveform summary and FFT data.
 * @param {object} plots - Bounded overview and spectrogram values.
 * @returns {string} A standalone SVG document.
 */
export function renderPlot({ summary, frame }, plots) {
  const { startHz, binSpacingHz, amplitude, psd } = frame
  const endHz = startHz + (amplitude.length - 1) * binSpacingHz
  const unit = summary.source.unit || 'input units'
  const type = summary.source.complex ? 'Two-sided' : 'One-sided'
  const time = { start: summary.startSeconds, end: summary.endSeconds }
  const frequency = { start: startHz, end: endHz }
  const psdMax = psd.reduce((max, power) => Math.max(max, power), 0)
  return '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="782" viewBox="0 0 800 782" role="img"'
    + ' aria-label="Waveform, amplitude spectrum, power spectral density and spectrogram">'
    + '<style>text { font: 12px sans-serif; fill: #263b4b; } .heading { font-size: 15px; font-weight: bold; }</style>'
    + '<rect width="800" height="782" rx="10" fill="#fff"/>'
    + panel({ title: (summary.source.complex ? 'I/Q magnitude' : 'Waveform') + ' (' + unit + ')', axis: 'Time (s)',
      top: 42, low: summary.stats.min, high: summary.stats.max, ...time,
      content: linePlot(plots.values, summary.stats.min, summary.stats.max, 42, '#146d73') })
    + panel({ title: type + ' amplitude spectrum (' + unit + ')', axis: 'Frequency offset (Hz)',
      top: 230, low: 0, high: summary.peakAmplitude ?? 0, ...frequency,
      content: linePlot(amplitude, 0, summary.peakAmplitude ?? 0, 230, '#7b4c92') })
    + panel({ title: type + ' power spectral density (' + unit + '²/Hz)', axis: 'Frequency offset (Hz)',
      top: 418, low: 0, high: psdMax, ...frequency, content: linePlot(psd, 0, psdMax, 418, '#314d97') })
    + panel({ title: 'Spectrogram (Hz, color −70 to 0 dB relative to maximum PSD)', axis: 'Time (s)',
      top: 606, low: plots.startHz, high: plots.startHz + (plots.psd[0].length - 1) * plots.binSpacingHz,
      ...time, content: heatmap(plots, 606) })
    + '</svg>\n'
}

/**
 * Render the reproducible analysis summary with links relative to its run directory.
 * @param {object} summary - Analysis result including input fingerprints.
 * @param {object} method - Tool version and parameters used.
 * @returns {string} Markdown report.
 */
export function renderReport(summary, method) {
  const unit = summary.source.unit || '输入数值单位'
  const rows = [
    ['输入格式', summary.source.format + ' / ' + summary.source.datatype],
    ['数据 SHA-256', summary.source.data.sha256],
    ...(summary.source.metadata ? [['元数据 SHA-256', summary.source.metadata.sha256]] : []),
    ['工具版本', method.toolVersion],
    ['样本区间', summary.range.startSample + ' 起，共 ' + summary.samples + ' 点'],
    ['时间范围', label(summary.startSeconds) + ' 至 ' + label(summary.endSeconds) + ' s'],
    ['采样率', label(summary.sampleRateHz) + ' Hz'],
    ['幅值单位', unit],
    ['最小值', label(summary.stats.min)],
    ['最大值', label(summary.stats.max)],
    ['峰峰值', label(summary.stats.peakToPeak)],
    ['均值', label(summary.stats.mean)],
    ['RMS', label(summary.stats.rms)],
    ['谱峰频率或基带偏移', summary.peakHz === null ? '无可检测谱峰' : label(summary.peakHz) + ' Hz'],
    ['SigMF 中心频率（Hz）', label(summary.centerFrequencyHz)],
    ['谱峰幅值', label(summary.peakAmplitude)],
    ['99% 占用带宽', summary.occupiedBandwidthHz === null ? '无' : label(summary.occupiedBandwidthHz) + ' Hz'],
    ['频谱窗口', '所选区间的前 ' + summary.windowSamples + ' 个样本'],
    ['FFT 频点间隔', label(summary.binSpacingHz) + ' Hz'],
  ]
  const body = rows.map(([name, value]) => '| ' + name + ' | '
    + xml(value).replace(/[|\[\]_`*~]/gu, char => '&#' + char.charCodeAt(0) + ';') + ' |').join('\n')
  return '# 具身波形分析报告\n\n| 指标 | 数值 |\n| --- | --- |\n' + body
    + '\n\n时域统计覆盖所选区间，I/Q 的时域统计使用复数幅值。频谱和功率谱密度使用去加权均值的 Hann 窗。占用带宽取累计频谱功率的 0.5% 至 99.5% 区间。时频图使用分布在所选区间的短时窗口。\n'
    + '\n- [波形、频谱、功率谱密度和时频图](plots.svg)\n- [完整数值结果与复算参数](results.json)\n'
}
