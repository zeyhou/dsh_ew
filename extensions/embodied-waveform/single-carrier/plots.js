/** Render portable plots from measured symbol coordinates and normalized FFT bins. */

function frame(content, title, xLabel, yLabel) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 460" width="640" height="460" role="img" aria-label="${title}">
  <rect width="640" height="460" fill="#ffffff"/>
  <g fill="#16242c" font-family="sans-serif">
    <text x="320" y="34" text-anchor="middle" font-size="20">${title}</text>
    <text x="320" y="439" text-anchor="middle" font-size="14">${xLabel}</text>
    <text x="17" y="225" text-anchor="middle" transform="rotate(-90 17 225)" font-size="14">${yLabel}</text>
    ${content}
  </g>
</svg>\n`
}

function grid(xTicks, yTicks, x, y, format) {
  const left = x(xTicks[0])
  const right = x(xTicks.at(-1))
  const top = y(yTicks.at(-1))
  const bottom = y(yTicks[0])
  const vertical = xTicks.map(value => `<path d="M${x(value)} ${top}V${bottom}" stroke="#e0e7eb"/>
    <text x="${x(value)}" y="408" text-anchor="middle" font-size="12">${format(value)}</text>`)
  const horizontal = yTicks.map(value => `<path d="M${left} ${y(value)}H${right}" stroke="#e0e7eb"/>
    <text x="${left - 7}" y="${y(value) + 4}" text-anchor="end" font-size="12">${format(value)}</text>`)
  return [...vertical, ...horizontal, `<rect x="${left}" y="${top}" width="${right - left}" height="${bottom - top}" fill="none" stroke="#a8bac4"/>`].join('\n    ')
}

function escapeXml(value) {
  return value.replace(/[<>&]/gu, character => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[character])
}

function density(points, extent, x, y) {
  const size = 32
  const bins = new Uint32Array(size ** 2)
  const step = 2 * extent / size
  const bin = value => Math.min(size - 1, Math.floor((value + extent) / step))
  for (const [i, q] of points) bins[bin(q) * size + bin(i)]++
  const maximum = Math.max(...bins)
  const side = 324 / size
  return [...bins.entries()].filter(([, count]) => count > 1).map(([index, count]) => {
    const left = -extent + (index % size) * step
    const top = -extent + (Math.floor(index / size) + 1) * step
    return `<rect x="${x(left).toFixed(2)}" y="${y(top).toFixed(2)}" width="${side}" height="${side}" opacity="${(0.5 * Math.sqrt(count / maximum)).toFixed(3)}"/>`
  }).join('')
}

/**
 * Render a received constellation or a raw I/Q scatter with equal axis scales and density shading.
 * @param {number[][]} points - Finite I/Q coordinates.
 * @param {object} [display] - Axis units and whether the coordinates are unrecovered samples.
 * @returns {string} An SVG document.
 */
export function constellationPlot(points, { samples = false, unit } = {}) {
  const maximum = points.reduce((limit, [i, q]) => Math.max(limit, Math.abs(i), Math.abs(q)), 0)
  const extent = samples && maximum ? Math.max(1e-300, maximum * 1.05) : Math.max(1, Math.ceil(maximum * 2) / 2)
  const x = value => 342 + (value / extent) * 162
  const y = value => 225.5 - (value / extent) * 162
  const ticks = [-extent, -extent / 2, 0, extent / 2, extent]
  const signals = points.map(([i, q]) => `<circle cx="${x(i).toFixed(2)}" cy="${y(q).toFixed(2)}" r="1.8"/>`).join('')
  const axes = unit ? ' · ' + escapeXml(unit) : ''
  return frame(grid(ticks, ticks, x, y, value => Number(value.toPrecision(3)).toString())
    + '\n    <g fill="#62c5b4" data-layer="density">' + density(points, extent, x, y) + '</g>'
    + '\n    <g fill="#1e7785" opacity="0.68">' + signals + '</g>',
    samples ? 'Raw I/Q sample scatter' : 'Recovered constellation', 'In-phase (I)' + axes, 'Quadrature (Q)' + axes)
}

/**
 * Render a relative spectrum with a labeled peak when supplied.
 * @param {number[][]} curve - Frequency and dB bin pairs in ascending frequency order.
 * @param {object} [axis] - Frequency bounds, label and optional strongest bin.
 * @returns {string} An SVG document.
 */
export function spectrumPlot(curve, {
  low = -0.5, high = 0.5, label = 'Normalized frequency (cycles/symbol)',
  title = 'Recovered-symbol spectrum', floor, peak,
} = {}) {
  const levels = curve.map(([, db]) => db)
  const bottom = floor ?? Math.floor(Math.min(...levels) / 10) * 10
  const top = floor === undefined ? Math.max(bottom + 10, Math.ceil(Math.max(...levels) / 10) * 10) : 0
  const x = value => 76 + (value - low) / (high - low) * 532
  const y = value => 388 - (value - bottom) / (top - bottom) * 325
  const ticks = Array.from({ length: 5 }, (_, index) => bottom + index * (top - bottom) / 4)
  const line = curve.map(([frequency, level]) => x(frequency).toFixed(2) + ',' + y(level).toFixed(2)).join(' ')
  const frequencyTicks = Array.from({ length: 5 }, (_, index) => low + index * (high - low) / 4)
  const cursor = peak ? `<path d="M${x(peak[0])} 63V388" stroke="#a6581a" stroke-dasharray="4 3"/>
    <circle cx="${x(peak[0])}" cy="${y(peak[1])}" r="3" fill="#a6581a"/>
    <text x="608" y="56" text-anchor="end" font-size="12">Peak bin: ${format(peak[0])}</text>` : ''
  return frame(grid(frequencyTicks, ticks, x, y, format)
    + `\n    <polyline points="${line}" fill="none" stroke="#1e7785" stroke-width="1.35"/>` + cursor,
  title, label, 'Relative density (dB)')
}

function format(value) {
  return Number(value.toPrecision(5)).toString()
}

/**
 * Draw relative spectra on a shared frequency grid, with the latest row at the top.
 * @param {number[][]} rows - Spectral rows in dB, oldest first.
 * @param {object} axis - Frequency locations, row labels and reference text.
 * @returns {string} An SVG document with a common −70 to 0 dB scale.
 */
export function waterfallPlot(rows, { low, high, frequencies, time, frequencyLabel, timeLabel, title, referenceLabel }) {
  const width = 532
  const height = 325
  const bins = frequencies.length
  const columns = Math.min(bins, 128)
  const rowHeight = height / rows.length
  const x = frequency => 76 + (Math.max(low, Math.min(high, frequency)) - low) * width / (high - low)
  const edge = index => index === 0 ? low : index === bins ? high : (frequencies[index - 1] + frequencies[index]) / 2
  const cells = rows.map((row, index) => {
    const y = 63 + (rows.length - index - 1) * rowHeight
    return Array.from({ length: columns }, (_, column) => {
      const start = Math.floor(column * bins / columns)
      const end = Math.floor((column + 1) * bins / columns)
      const db = Math.max(...row.slice(start, end))
      const level = Math.max(0, Math.min(1, 1 + db / 70))
      const color = `hsl(${Math.round(225 - 174 * level)} 77% ${Math.round(17 + 52 * level)}%)`
      const left = x(edge(start))
      const right = x(edge(end))
      return `<rect x="${left.toFixed(3)}" y="${y.toFixed(3)}" width="${(right - left + 0.003).toFixed(3)}" height="${rowHeight.toFixed(3)}" fill="${color}"/>`
    }).join('')
  }).join('')
  const frequencyLabels = Array.from({ length: 5 }, (_, index) => {
    const hz = low + index * (high - low) / 4
    return `<text x="${x(hz)}" y="408" text-anchor="middle" font-size="12">${format(hz)}</text>`
  }).join('')
  const timeLabels = [...new Set([0, Math.floor((time.length - 1) / 2), time.length - 1])].map(index => {
    const y = 63 + (time.length - index - 0.5) * rowHeight
    return `<text x="69" y="${y + 4}" text-anchor="end" font-size="12">${format(time[index])}</text>`
  }).join('')
  const scale = `<text x="608" y="54" text-anchor="end" font-size="12">${referenceLabel}</text>`
  return frame(cells + frequencyLabels + timeLabels + scale, title, frequencyLabel, timeLabel)
}
