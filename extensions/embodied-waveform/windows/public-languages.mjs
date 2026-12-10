import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { applyEdits, one, rewriteStagedClient, visit } from './staged-client.mjs'

const supportedLocales = ['zh', 'en']
const removedLocales = new Set(['de', 'es', 'fr', 'ja', 'pt', 'ru'])

function trimLocaleClient(source, module, parseClient) {
  const locale = one(module.flatMap(node => node.declarations ?? []),
    node => node.id.name === 'LocaleRuntime' && node.init?.type === 'ClassExpression', 'locale runtime').init
  const apply = one(module, node => node.type === 'FunctionDeclaration' && node.id.name === 'apply', 'locale activation')
  const extraLanguages = one(apply.body.body, node => node.type === 'ForOfStatement'
    && source.slice(node.body.start, node.body.end).includes('locale.addLanguage('), 'shipped language registration')
  const method = name => one(locale.body.body, node => node.type === 'MethodDefinition' && node.key.name === name, name)
  const pairs = method('register').value.body.body[0]?.declarations?.[0]
  if (pairs?.id.name !== 'pairs') throw new Error('Unexpected DSH locale bundle: dictionary pairs.')

  const grammar = JSON.stringify(supportedLocales)
  const registerLanguage = method('addLanguage').value.body.start + 1
  const edits = [
    extraLanguages,
    { start: registerLanguage, end: registerLanguage,
      text: `if (!${grammar}.includes(localeKey(input.id))) return () => {};` },
    { start: pairs.init.start, end: pairs.init.end,
      text: `(${source.slice(pairs.init.start, pairs.init.end)}).filter(([id]) => ${grammar}.includes(localeKey(id)))` },
  ]
  const extraBindings = new Set()
  const catalogs = []
  visit(apply, node => {
    if (node.type === 'CallExpression' && node.callee.object?.name === 'locale'
        && node.callee.property?.name === 'register' && node.arguments[1]?.type === 'ObjectExpression') {
      catalogs.push(node.arguments[1])
    }
  })
  if (catalogs.length !== 2) throw new Error('Unexpected DSH locale bundle: built-in dictionary catalogs.')
  for (const catalog of catalogs) {
    const properties = catalog.properties.filter(property => supportedLocales.includes(property.key?.name))
    if (properties.length !== supportedLocales.length) throw new Error('Unexpected DSH locale bundle: baseline dictionaries.')
    for (const property of catalog.properties) {
      if (removedLocales.has(property.key?.name)) extraBindings.add(property.value.name)
    }
    edits.push({ start: catalog.start, end: catalog.end,
      text: '{' + properties.map(property => source.slice(property.start, property.end)).join(',') + '}' })
  }

  source = applyEdits(source, edits)
  const trimmed = parseClient(source)
  const counts = new Map([...extraBindings].map(name => [name, 0]))
  const declarations = new Map()
  visit(trimmed, node => {
    if (node.type === 'Identifier' && counts.has(node.name)) counts.set(node.name, counts.get(node.name) + 1)
    if (node.type !== 'VariableDeclaration' || node.declarations.length !== 1) return
    const declaration = node.declarations[0]
    if (counts.has(declaration.id.name) && declaration.init?.type === 'ObjectExpression') {
      declarations.set(declaration.id.name, node)
    }
  })
  if ([...counts].some(([name, count]) => count !== 1 || !declarations.has(name))) {
    throw new Error('Unexpected DSH locale bundle: removed dictionaries are still referenced.')
  }
  return applyEdits(source, [...declarations.values()])
}

/**
 * Limit the public Windows catalog while keeping the upstream locale service and settings row.
 * @param {string} runtime - Freshly staged production runtime copied out of the package cache.
 */
export function restrictPublicLanguages(runtime) {
  const scoped = join(runtime, 'node_modules', '@deepseek-ai')
  rewriteStagedClient(runtime, 'locale', trimLocaleClient)
  for (const packageDir of readdirSync(scoped, { withFileTypes: true })) {
    if (!packageDir.isDirectory()) continue
    for (const id of removedLocales) {
      rmSync(join(scoped, packageDir.name, 'locale', id + '.json'), { force: true })
    }
  }
}
