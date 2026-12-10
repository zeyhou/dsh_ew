const { app, BrowserWindow, dialog, shell } = require('electron')
const { spawn, spawnSync } = require('node:child_process')
const { copyFileSync, mkdirSync, writeFileSync, constants } = require('node:fs')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { installAppMenu } = require('./app-menu.cjs')

const product = '具身波形'
const captionHeight = 40
const payload = join(process.resourcesPath, 'waveform')
const root = join(process.env.LOCALAPPDATA || app.getPath('appData'), 'EmbodiedWaveformDesktop')
const desktopState = join(root, 'Shell')
mkdirSync(desktopState, { recursive: true })
app.setName(product)
app.setPath('userData', desktopState)
app.setAppUserModelId('com.embodiedwaveform.desktop')

let window
let backend
let origin
let quitting = false

function launchHost() {
  const release = require(join(payload, 'release.json'))
  const data = join(root, 'Data')
  const home = join(data, 'home')
  const profile = join(home, 'profiles', release.profile)
  const workspace = join(data, 'workspace')
  mkdirSync(profile, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  for (const file of ['package.json', 'cordis.patch.yml']) {
    try {
      copyFileSync(join(payload, 'profile', file), join(profile, file), constants.COPYFILE_EXCL)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  const patch = join(data, 'desktop.patch.yml')
  const documents = join(data, 'Documents')
  mkdirSync(documents, { recursive: true })
  writeFileSync(patch, JSON.stringify([{ id: 'workspace-controller', config: { documentsDirectory: documents } }]))

  const runtime = join(payload, 'runtime')
  const node = join(runtime, 'node.exe')
  const cli = join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const env = { ...process.env, DSH_HOME: home, DSH_AGENTS_HOME: join(data, 'agents'), DSH_TELEMETRY_MODE: 'DISABLED' }
  // Set up the catalogue before Tool Management opens the profile state.
  const registration = spawnSync(node, [join(__dirname, 'skill-source.mjs'), runtime],
    { cwd: workspace, env, windowsHide: true, timeout: 10000, encoding: 'utf8' })
  if (registration.status !== 0) {
    console.warn('Could not register the bundled skills in Tool Management:',
      registration.error?.message || registration.stderr?.trim() || registration.status)
  }
  const child = spawn(node,
    [cli, '--profile', release.profile, '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], {
      cwd: workspace,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  backend = child
  let diagnostics = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk).slice(-1400) })
  const output = createInterface({ input: child.stdout })
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('The local service did not become ready in two minutes.')), 120_000)
    child.once('error', (error) => {
      clearTimeout(deadline)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(deadline)
      const details = diagnostics.replace(/https?:\/\/\S+|(?:sk-|Bearer\s+)[\w-]+/giu, '[redacted]').trim()
      const failure = new Error('The local service exited (' + code + ').' + (details ? '\n' + details : ''))
      if (origin && !quitting) showFailure(failure)
      reject(failure)
    })
    output.on('line', (line) => {
      const address = /^dsh web:\s+(http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+)$/u.exec(line)?.[1]
      if (!address) return
      clearTimeout(deadline)
      resolve(new URL(address))
    })
  })
}

function stopHost() {
  if (backend?.pid && backend.exitCode === null && backend.signalCode === null) {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    // The profile can own plugin subprocesses. Stop the process tree started by this window.
    const result = spawnSync(taskkill, ['/PID', String(backend.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'ignore', timeout: 7000 })
    if (result.status !== 0) backend.kill()
  }
}

function showFailure(error) {
  if (quitting) return
  origin = undefined
  const message = error instanceof Error ? error.message : String(error)
  if (window && !window.isDestroyed()) {
    window.show()
    void window.loadFile(join(__dirname, 'loading.html'), { query: { error: message } })
      .catch(() => dialog.showErrorBox(product, message))
  } else {
    dialog.showErrorBox(product, message)
  }
}

async function openWindow() {
  window = new BrowserWindow({
    title: product, icon: join(__dirname, 'app.ico'), width: 1260, height: 820,
    minWidth: 800, minHeight: 560, backgroundColor: '#f4f7f8', show: false,
    titleBarStyle: 'hidden', titleBarOverlay: { height: captionHeight, color: '#00000000' },
    webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      preload: join(__dirname, 'caption.cjs'),
    },
  })
  installAppMenu(window, () => backend?.exitCode === null ? backend.pid : undefined, () => origin, captionHeight)
  window.webContents.on('will-navigate', (event, url) => {
    if (!origin || new URL(url).origin !== origin) event.preventDefault()
  })
  window.webContents.on('will-redirect', (event, url) => {
    if (!origin || new URL(url).origin !== origin) event.preventDefault()
  })
  window.webContents.setWindowOpenHandler(({ url }) => {
    const target = new URL(url)
    if (target.origin === origin) return { action: 'allow' }
    if (['https:', 'http:'].includes(target.protocol) && !target.username && !target.password) {
      void shell.openExternal(target.href).catch((error) => dialog.showErrorBox(product, error.message))
    }
    return { action: 'deny' }
  })
  window.webContents.session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(permission === 'clipboard-sanitized-write' && Boolean(origin) && details.requestingUrl?.startsWith(origin + '/') === true)
  })
  await window.loadFile(join(__dirname, 'loading.html'))
  window.show()
  try {
    const address = await launchHost()
    if (quitting || window.isDestroyed()) return
    origin = address.origin
    await window.loadURL(address.href)
  } catch (error) {
    if (!quitting) {
      stopHost()
      showFailure(error)
    }
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', () => {
    quitting = true
    stopHost()
  })
  void app.whenReady().then(openWindow).catch(showFailure)
}
