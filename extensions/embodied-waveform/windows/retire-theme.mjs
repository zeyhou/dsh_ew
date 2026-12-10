import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const runtime = join(import.meta.dirname, 'runtime/node_modules/@deepseek-ai/dsh-settings/package.json')
const require = createRequire(runtime)
const { isMap, isSeq, parseDocument } = require('yaml')

for (const filename of process.argv.slice(2)) {
  if (!existsSync(filename)) continue
  const source = readFileSync(filename, 'utf8')
  if (!source.includes('dsh-catppuccin')) continue
  const document = parseDocument(source, { keepSourceTokens: true })
  if (document.errors.length) throw new Error(`Cannot migrate ${filename}: ${document.errors[0].message}`)
  if (!isSeq(document.contents)) continue
  const rows = document.contents.items
  const tokens = document.contents.srcToken
  const removed = rows.flatMap((row, index) => isMap(row) && row.get('id') === 'dsh-catppuccin'
    && (row.get('name') === undefined || row.get('name') === '@nonamelego/dsh-catppuccin') ? [index] : [])
  if (!removed.length) continue

  let updated = source
  if (tokens?.type === 'block-seq') {
    for (const index of removed.reverse()) {
      const dash = tokens.items[index].start.find(token => token.type === 'seq-item-ind')
      updated = updated.slice(0, dash.offset) + updated.slice(rows[index].range[2])
    }
  } else {
    document.contents.items = rows.filter((_row, index) => !removed.includes(index))
    updated = String(document)
  }
  if (removed.length === rows.length && tokens?.type === 'block-seq') updated += '[]\n'

  const temporary = `${filename}.${process.pid}.tmp`
  writeFileSync(temporary, updated, { flag: 'wx' })
  try { renameSync(temporary, filename) }
  finally { rmSync(temporary, { force: true }) }
}
