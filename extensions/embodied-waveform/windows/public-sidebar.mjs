import { applyEdits, one, rewriteStagedClient, visit } from './staged-client.mjs'

function nodes(root, matches) {
  const result = []
  visit(root, node => { if (matches(node)) result.push(node) })
  return result
}

const key = node => node.key?.name ?? node.key?.value
const literal = node => node?.value ?? node?.quasis?.[0]?.value.cooked
const nameOf = node => node?.name ?? node?.property?.name
const declaration = (body, name) => one(body, node => node.type === 'VariableDeclaration'
  && node.declarations.some(item => item.id.name === name), name)
const component = (body, name) => one(body, node => node.type === 'FunctionDeclaration' && node.id.name === name, name)
const argument = (node, name) => nameOf(node.arguments?.[0]) === name
const property = (node, name) => one(node.properties, item => key(item) === name, name)

function editor(source) {
  const edits = []
  const chunk = node => source.slice(node.start, node.end)
  const replace = (node, text = '') => edits.push({ start: node.start, end: node.end, text })
  const removeProperties = (node, names) => {
    const properties = node.properties.filter(item => !names.includes(key(item)))
    replace(node, '{' + properties.map(chunk).join(',') + '}')
  }
  return { chunk, replace, removeProperties, finish: () => applyEdits(source, edits) }
}

function trimPanelNavigation(source, body) {
  const edit = editor(source)
  const shell = component(body, 'SidebarRoot')
  const row = component(body, 'PanelRow')
  const apply = component(body, 'apply')
  edit.replace(component(body, 'PanelMoreMenu'))
  edit.replace(component(body, 'createPanelPins'))
  for (const variable of ['unpinned', 'activePanelId', 'hasEntryActions']) {
    edit.replace(declaration(shell.body.body, variable))
  }
  for (const variable of ['panelPins', 'entryActions']) {
    edit.replace(declaration(apply.body.body, variable))
  }
  edit.removeProperties(shell.params[0], ['setPinned', 'useEntryPins', 'useEntryActions'])
  const pinProps = ['unpinLabel', 'unpinTooltip', 'canUnpin', 'setPinned']
  edit.removeProperties(row.params[0], pinProps)

  const unpin = one(nodes(row, node => node.type === 'ArrayExpression'), node => node.elements.some(element =>
    element?.left?.right?.name === 'canUnpin'), 'unpin control')
  edit.replace(unpin, '[' + edit.chunk(unpin.elements[0]) + ']')
  const navigation = one(nodes(shell, node => node.type === 'ArrayExpression'), node => node.elements.some(element =>
    element?.left?.name === 'hasEntryActions' && argument(element.right, 'PanelMoreMenu')), 'overflow launcher')
  const panelMap = navigation.elements[0]
  const visiblePanels = panelMap.callee.object
  const rowProps = one(nodes(panelMap, node => node.type === 'CallExpression'), node => argument(node, 'PanelRow'),
    'panel row').arguments[1]
  edit.replace(navigation, '[' + applyEdits(edit.chunk(panelMap), [
    { start: visiblePanels.start - panelMap.start, end: visiblePanels.end - panelMap.start, text: 'panels' },
    { start: rowProps.start - panelMap.start, end: rowProps.end - panelMap.start,
      text: '{' + rowProps.properties.filter(item => !pinProps.includes(key(item))).map(edit.chunk).join(',') + '}' },
  ]) + ']')

  const injection = declaration(apply.body.body, 'injectProps').declarations[0].init.body
  const replacementProps = injection.properties.filter(item => !['setPinned', 'hooks'].includes(key(item)))
  const hooks = property(injection, 'hooks').value
  const keptHooks = hooks.properties.filter(item => !['entryPins', 'entryActions'].includes(key(item)))
  edit.replace(injection, '{' + [...replacementProps.map(edit.chunk),
    'hooks:{' + keptHooks.map(edit.chunk).join(',') + '}'].join(',') + '}')

  const slots = one(nodes(apply, node => node.type === 'ObjectExpression'), node =>
    node.properties.some(item => key(item) === 'sidebar.panellist.actions'), 'overflow slot')
  edit.removeProperties(slots, ['sidebar.panellist.actions'])
  for (const dictionary of nodes(body, node => node.type === 'ObjectExpression'
    && node.properties.some(item => key(item) === 'panels.more'))) {
    edit.removeProperties(dictionary, ['panels.more', 'panels.unpin', 'panels.unpinTooltip'])
  }
  return edit.finish()
}

function trimSidebarMenuProvider(source, body) {
  const edit = editor(source)
  const apply = component(body, 'apply')
  const menu = component(body, 'EntryMenuContent')
  const contribution = one(apply.body.body, node => node.type === 'ExpressionStatement'
    && literal(node.expression.arguments?.[0]) === 'sidebar.panellist.actions', 'sidebar menu contribution')
  edit.replace(contribution)
  const sidebar = test => test?.type === 'BinaryExpression' && test.left.name === 'region'
    && literal(test.right) === 'sidebar'
  for (const node of nodes(menu, node => node.type === 'ConditionalExpression' && sidebar(node.test)
    || node.type === 'LogicalExpression' && sidebar(node.left))) {
    edit.replace(node, node.type === 'ConditionalExpression' ? edit.chunk(node.alternate) : 'null')
  }
  edit.removeProperties(menu.params[0], ['onPinnedChange', 'renderFactorySlot'])
  for (const dictionary of nodes(body, node => node.type === 'ObjectExpression'
    && node.properties.some(item => key(item) === 'createPrompt.sidebar'))) {
    edit.removeProperties(dictionary, ['createPrompt.sidebar', 'pin', 'pinTooltip'])
  }
  return edit.finish()
}

function trimAccountMenuFeedback(source, body) {
  const edit = editor(source)
  const account = component(body, 'AccountMenu')
  const menu = one(nodes(account, node => node.type === 'CallExpression'), node => argument(node, 'Menu'), 'account menu')
  const items = property(menu.arguments[1], 'items').value
  const feedback = one(items.elements, node => node.type === 'ObjectExpression'
    && node.properties.some(item => key(item) === 'id' && literal(item.value) === 'contact'), 'feedback menu row')
  edit.replace(items, '[' + items.elements.filter(item => item !== feedback).map(edit.chunk).join(',') + ']')
  const branch = one(nodes(menu, node => node.type === 'IfStatement'), node => literal(node.test.right) === 'contact',
    'feedback menu action')
  edit.replace(branch, edit.chunk(branch.alternate))
  edit.removeProperties(account.params[0], ['contactUs'])

  const apply = component(body, 'apply')
  edit.removeProperties(declaration(apply.body.body, 'operations').declarations[0].init, ['contactUs'])
  edit.replace(declaration(apply.body.body, 'config'))
  edit.replace(component(body, 'contactUrl'))
  for (const name of ['ContactConfigFields', 'ContactConfig', 'CONTACT_CONFIG_GLOBAL']) {
    edit.replace(declaration(body, name))
  }
  for (const dictionary of nodes(body, node => node.type === 'ObjectExpression'
    && node.properties.some(item => key(item) === 'contactUs' && item.value.type !== 'FunctionExpression'))) {
    edit.removeProperties(dictionary, ['contactUs'])
  }
  return edit.finish()
}

/**
 * Remove the panel overflow menu and account feedback entry from the staged client.
 * @param {string} runtime - Fresh production runtime copied out of its dependency cache.
 */
export function simplifyPublicSidebar(runtime) {
  for (const [name, transform] of [
    ['ui-sidebar', trimPanelNavigation],
    ['ui-entry-customization', trimSidebarMenuProvider],
    ['ui-settings-account', trimAccountMenuFeedback],
  ]) {
    rewriteStagedClient(runtime, name, transform)
  }
}
