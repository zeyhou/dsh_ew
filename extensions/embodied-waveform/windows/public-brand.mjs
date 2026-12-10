/** Apply product wording and static icons to the pinned release dependencies. */
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { applyEdits, rewriteStagedClient, visit } from './staged-client.mjs'

const zh = '具身波形'
const en = 'Embodied Waveform'
const accountCopy = {
  'You are not signed in to DeepSeek Harness': 'You are not signed in to DeepSeek',
  'Sign in to DeepSeek Harness to get your dedicated API Key': 'Sign in to DeepSeek to get your dedicated API Key',
  '当前未登录 DeepSeek Harness 账号': '当前未登录 DeepSeek 账号',
  '登录 DeepSeek Harness 账号获取专属 API Key': '登录 DeepSeek 账号获取专属 API Key',
}
const introductions = {
  'DeepSeek Harness 会以本地文件夹作为工作区，通过调用各种工具，读写本机文件，完成搜索整理资料、制作文档表格、编写代码、排查问题等各种任务。':
    '具身波形在本地工作区分析 I/Q 波形、运行通信仿真，并生成可复核的诊断报告。',
  'DeepSeek Harness works in a local folder and uses tools to read and write files on your computer. It can help you research and organize information, create documents and spreadsheets, write code, troubleshoot issues, and more.':
    'Embodied Waveform analyzes I/Q recordings, simulates communication links, and produces diagnostic reports in your local workspace.',
  'DeepSeek Harness 执行任务时，会根据模型与工具使用的 token 量扣除额度。请提前添加额度，避免任务在执行过程中被迫中断。你的余额只会在 Agent 实际执行任务时消耗。':
    '使用 DeepSeek 账号时，服务商按模型和工具用量扣除额度。请提前确认账号余额。',
  'DeepSeek Harness charges credits based on the tokens used by models and tools. Add credits in advance to keep your tasks running without interruption. Your balance is only used while the agent is working on a task.':
    'When you use a DeepSeek account, DeepSeek charges credits based on model and tool usage. Check your balance before running a task.',
}

function replaceText(value, name) {
  if (Object.hasOwn(accountCopy, value)) return accountCopy[value]
  if (Object.hasOwn(introductions, value)) return introductions[value]
  if (value.startsWith('M8.844 13.742C8.967 12.328')) return 'M2.5 8H4.5L6 4.5l2.3 7 2.2-5.7L11.6 8h1.9'
  const product = /\p{Script=Han}/u.test(value) ? zh : en
  const text = value.replace(/DeepSeek Harness|DSH Local Build/gu, product)
    .replace(/深度求索中/gu, '正在分析').replace(/Deep diving/gu, 'Analyzing')
  if (name === 'ui-shortcuts') return text.replace(/\bHarness\b/gu, product)
  if (/already in use|会话已被占用|running DSH application|embedded browser cannot open|嵌入浏览器中打开|DSH (?:process|进程)/iu.test(text)) {
    return text.replace(/\bDSH\b/gu, product)
  }
  return text
}

function replaceClientAssets(packages, name, assets) {
  const library = join(packages, 'dsh-client-' + name, 'lib')
  const directory = join(library, 'assets')
  const client = join(library, 'client.js')
  const files = readdirSync(directory)
  let bundle = readFileSync(client, 'utf8')
  for (const [file, source] of assets) {
    const dot = file.lastIndexOf('.')
    const prefix = file.slice(0, dot) + '-'
    const suffix = file.slice(dot)
    const matches = files.filter(entry => entry.startsWith(prefix) && entry.endsWith(suffix)
      && /^[a-f0-9]{12}$/u.test(entry.slice(prefix.length, -suffix.length)))
    if (matches.length !== 1) throw new Error('Expected one staged client asset for ' + file)
    const oldDigest = matches[0].slice(prefix.length, -suffix.length)
    if (!bundle.includes(oldDigest)) throw new Error('Missing staged client reference for ' + file)
    const contents = readFileSync(source)
    const digest = createHash('sha256').update(contents).digest('hex').slice(0, 12)
    if (digest === oldDigest) continue
    // Package asset URLs are cached by content revision across upgrades.
    writeFileSync(join(directory, prefix + digest + suffix), contents)
    bundle = bundle.replaceAll(oldDigest, digest)
    rmSync(join(directory, matches[0]))
  }
  writeFileSync(client, bundle)
}

/**
 * Brand the static Web entry and the copy owned by its installed client features.
 * @param {string} runtime - Fresh Windows runtime containing the pinned dependency tree.
 * @param {string} root - Source checkout containing the branded Web and client assets.
 */
export function brandPublicRuntime(runtime, root) {
  for (const name of ['locale', 'ui-layout', 'ui-settings-account', 'ui-settings-models', 'ui-plugin-manager',
    'ui-sidebar-documentpreview', 'ui-chat', 'ui-conversation', 'ui-model-selection', 'ui-shortcuts', 'ui-sidebar-browser']) {
    rewriteStagedClient(runtime, name, (source, factory) => {
      const edits = new Map()
      visit(factory, node => {
        const value = node.type === 'Literal' ? node.value
          : node.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined
        if (typeof value !== 'string') return
        const branded = replaceText(value, name)
        if (value !== branded && !edits.has(node.start)) {
          edits.set(node.start, { start: node.start, end: node.end, text: JSON.stringify(branded) })
        }
      })
      visit(factory, node => {
        if (node.type !== 'ObjectExpression') return
        const locale = node.properties.find(property => (property.key?.name ?? property.key?.value) === 'onboardingArtworkLocale')?.value
        if (locale?.value !== 'zh' && locale?.quasis?.[0]?.value.cooked !== 'zh') return
        const brand = node.properties.find(property => (property.key?.name ?? property.key?.value) === 'onboardingBrand')?.value
        if (!brand) return
        edits.set(brand.start, { start: brand.start, end: brand.end, text: JSON.stringify(zh) })
      })
      return applyEdits(source, [...edits.values()])
    })
  }
  const packages = join(runtime, 'node_modules', '@deepseek-ai')
  const onboarding = join(root, 'packages/client/ui-settings-account/src/client/assets')
  replaceClientAssets(packages, 'ui-settings-account', readdirSync(onboarding)
    .filter(file => /^onboarding-(?:welcome|recharge).*\.webp$/u.test(file))
    .map(file => [file, join(onboarding, file)]))
  const running = 'running-whale@2x.png'
  replaceClientAssets(packages, 'ui-chat', [[running, join(root, 'packages/client/ui-chat/src/client/assets', running)]])

  const frontend = join(packages, 'dsh-web-frontend', 'dist')
  for (const name of ['favicon.svg', 'favicon-dark.svg', 'manifest.webmanifest', 'apple-touch-icon.png',
    'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) {
    copyFileSync(join(root, 'apps/web/public', name), join(frontend, name))
  }
  const index = join(frontend, 'index.html')
  writeFileSync(index, readFileSync(index, 'utf8')
    .replace(/<title>[^<]*<\/title>/iu, '<title>' + zh + '</title>')
    .replace(/(<meta name="apple-mobile-web-app-title" content=")[^"]*(")/iu, '$1' + zh + '$2'))

  // The directory's leaf name is the default Workspace identity.
  const workspace = join(packages, 'dsh-api-workspace-controller', 'lib', 'index.js')
  const controller = readFileSync(workspace, 'utf8')
  const oldDirectory = '"deepseek-harness", DEFAULT_WORKSPACE_DIRECTORY'
  if (!controller.includes(oldDirectory)) throw new Error('The staged default Workspace path could not be branded.')
  writeFileSync(workspace, controller.replace(oldDirectory, '"embodied-waveform", DEFAULT_WORKSPACE_DIRECTORY'))
}
