/** Read and update pinned browser artifacts in a fresh Windows runtime. */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

/**
 * Find a unique artifact node or report that the pinned input differs.
 * @param {Array} items - Candidate nodes.
 * @param {Function} matches - Predicate for the expected node.
 * @param {string} purpose - Node role in the diagnostic.
 * @returns {*} The matched node.
 */
export function one(items, matches, purpose) {
  const found = items.filter(matches)
  if (found.length !== 1) throw new Error(`Expected one ${purpose} in the staged DSH client, found ${found.length}.`)
  return found[0]
}

/**
 * Walk syntax nodes in source order without walking primitive fields.
 * @param {*} node - Node or node list.
 * @param {Function} callback - Visitor invoked on each node.
 */
export function visit(node, callback) {
  if (Array.isArray(node)) {
    for (const child of node) visit(child, callback)
    return
  }
  if (node === null || typeof node !== 'object' || typeof node.type !== 'string') return
  callback(node)
  for (const child of Object.values(node)) visit(child, callback)
}

/**
 * Apply disjoint replacements using offsets into the original source.
 * @param {string} source - Original JavaScript.
 * @param {Array<{start: number, end: number, text?: string}>} edits - Replacements or deletions.
 * @returns {string} Updated JavaScript.
 */
export function applyEdits(source, edits) {
  for (const { start, end, text = '' } of edits.sort((left, right) => right.start - left.start)) {
    source = source.slice(0, start) + text + source.slice(end)
  }
  return source
}

/**
 * Rewrite a client factory and discard its out-of-date source map.
 * @param {string} runtime - Fresh Windows runtime.
 * @param {string} name - Client package suffix.
 * @param {Function} transform - Receives source, factory statement list and parser.
 */
export function rewriteStagedClient(runtime, name, transform) {
  const scoped = join(runtime, 'node_modules', '@deepseek-ai')
  // Acorn is pinned by the staged PTC runtime's dependency graph.
  const require = createRequire(join(scoped, 'dsh-ptc-runtime-node', 'package.json'))
  const { parse } = require('acorn')
  const file = join(scoped, 'dsh-client-' + name, 'lib', 'client.js')
  const parseClient = code => parse(code, { ecmaVersion: 'latest' })
  const source = readFileSync(file, 'utf8')
  const registration = one(parseClient(source).body, node => node.expression?.callee?.property?.name === 'load',
    name + ' client wrapper')
  const factory = one(registration.expression.arguments[0].properties, property => property.key?.name === 'factory',
    name + ' client factory').value
  const updated = transform(source, factory.body.body, parseClient)
    .replace(/\n\/\/# sourceMappingURL=[^\r\n]*\s*$/u, '\n')
  parseClient(updated)
  writeFileSync(file, updated)
  rmSync(file + '.map', { force: true })
}
