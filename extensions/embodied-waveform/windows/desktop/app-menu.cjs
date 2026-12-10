const { app, ipcMain, Menu, nativeTheme } = require('electron')
const { spawn } = require('node:child_process')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { openDesktopDialog } = require('./dialog.cjs')
const messages = require('./desktop-copy.json')

function startUpdater(action, args = []) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const child = spawn(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', join(__dirname, 'update.ps1'), '-Action', action, ...args,
  ], { windowsHide: true, detached: action === 'Install', stdio: ['pipe', 'pipe', 'ignore'] })
  const output = createInterface({ input: child.stdout })
  child.on('error', () => output.close())
  child.stdin.on('error', () => output.close())
  return { child, output }
}

async function checkForUpdate() {
  const { child, output } = startUpdater('Check')
  child.stdin.end()
  for await (const line of output) return JSON.parse(line)
  throw new Error('The update checker did not respond.')
}

const desktopLanguage = locale => /^zh(?:-|$)/i.test(typeof locale === 'string' ? locale : app.getLocale()) ? 'zh' : 'en'

/** Attaches native caption popups for the main workbench document. */
function installAppMenu(window, getBackendPid, getOrigin, captionHeight) {
  window.removeMenu()
  const contents = window.webContents
  let updatePhase = 'check'
  let activeDialog
  let dark = nativeTheme.shouldUseDarkColors

  function isWorkbench(event) {
    const origin = getOrigin()
    return origin && event.sender === contents && event.senderFrame === contents.mainFrame
      && new URL(event.senderFrame.url).origin === origin
  }

  ipcMain.handle('waveform:caption-labels', (event, locale) => {
    if (!isWorkbench(event)) throw new Error('Caption labels require the workbench document.')
    const { appMenu, editMenu, menuBar } = messages[desktopLanguage(locale)]
    return { appMenu, editMenu, menuBar }
  })

  ipcMain.handle('waveform:caption-menu', (event, name, locale, left, bottom) => {
    if (!isWorkbench(event) || (name !== 'application' && name !== 'edit') ||
      !Number.isFinite(left) || !Number.isFinite(bottom)) throw new Error('Invalid caption menu request.')
    if (activeDialog) { activeDialog.focus(); return }
    const zoom = contents.getZoomFactor()
    const [width, height] = window.getContentSize()
    const x = Math.round(left * zoom)
    const y = Math.round(bottom * zoom)
    if (x < 0 || x >= width || y < 0 || y >= height) {
      throw new Error('The caption menu anchor is outside the workbench.')
    }
    const language = desktopLanguage(locale)
    const copy = messages[language]
    const items = name === 'application' ? [
      { label: copy.about, click: () => void showAbout(copy, language) },
      { type: 'separator' },
      { label: copy[updatePhase], enabled: updatePhase === 'check', click: () => void update(copy, language) },
      { type: 'separator' },
      { label: copy.quit, click: () => app.quit() },
    ] : editingItems(copy)
    return new Promise(resolve => {
      Menu.buildFromTemplate(items).popup({ window, x, y, callback: resolve })
    })
  })

  function setCaptionInk(event, color, workbenchDark) {
    if (isWorkbench(event) && typeof workbenchDark === 'boolean' && typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) {
      dark = workbenchDark
      window.setTitleBarOverlay({ symbolColor: color })
    }
  }
  ipcMain.on('waveform:caption-ink', setCaptionInk)
  window.once('closed', () => {
    ipcMain.removeHandler('waveform:caption-labels')
    ipcMain.removeHandler('waveform:caption-menu')
    ipcMain.removeListener('waveform:caption-ink', setCaptionInk)
  })

  function editingItems(copy) {
    const item = (label, keyCode, control = true) => ({
      label,
      ...(control ? { accelerator: `Ctrl+${keyCode}` } : {}),
      click: () => {
        const modifiers = control ? ['control'] : []
        contents.focus()
        contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
        contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
      },
    })
    return [
      item(copy.undo, 'Z'), item(copy.redo, 'Y'), { type: 'separator' },
      item(copy.cut, 'X'), item(copy.copy, 'C'), item(copy.paste, 'V'), item(copy.delete, 'Delete', false),
      { type: 'separator' }, item(copy.selectAll, 'A'),
    ]
  }

  async function prompt(copy, language, { title, message, details, buttons = [copy.acknowledge], cancelId = 0 }) {
    while (activeDialog) await activeDialog.result
    if (window.isDestroyed() || !getOrigin()) return cancelId
    activeDialog = openDesktopDialog(window, captionHeight, {
      title, message, details, buttons, cancelId, language, dark, closeLabel: copy.closeDialog,
    })
    try { return await activeDialog.result } finally { activeDialog = undefined }
  }

  function showAbout(copy, language) {
    const { profile, publicBundle, featureBundle } = require('./package.json')
    return prompt(copy, language, {
      title: copy.productName,
      message: copy.desktopVersion.replace('{version}', app.getVersion()),
      details: [[copy.profile, profile], [copy.publicBundle, publicBundle], [copy.featureBundle, featureBundle]],
    })
  }

  async function confirm(copy, language, title, message, action) {
    return (await prompt(copy, language, { title, message, buttons: [action, copy.later], cancelId: 1 })) === 0
  }

  async function downloadAndInstall(copy, language, version) {
    const args = ['-Version', version, '-DesktopPid', String(process.pid), '-Language', language]
    const backendPid = getBackendPid()
    if (backendPid) args.push('-BackendPid', String(backendPid))
    const { child, output } = startUpdater('Install', args)
    let approved = false
    try {
      for await (const line of output) {
        const status = JSON.parse(line).status
        if (status === 'release-changed') return await prompt(copy, language, {
          title: copy.checkTitle, message: copy.releaseChanged,
        })
        if (status === 'ready' && !approved) {
          approved = await confirm(copy, language, copy.ready.replace('{version}', version), copy.closeBeforeInstall, copy.install)
          if (!approved) return
          child.stdin.end('install\n')
          continue
        }
        if (status === 'installing' && approved) {
          app.quit()
          return
        }
        break
      }
    } finally {
      if (!child.stdin.writableEnded) child.stdin.end()
    }
    throw new Error('The update was not ready to install.')
  }

  async function update(copy, language) {
    if (updatePhase !== 'check') return
    updatePhase = 'checking'
    try {
      const result = await checkForUpdate()
      if (result.status === 'unconfigured') return await prompt(copy, language, { title: copy.unconfiguredTitle, message: copy.unconfigured })
      if (result.status === 'current') return await prompt(copy, language, {
        title: copy.currentTitle, message: copy.current.replace('{version}', app.getVersion()),
      })
      if (result.status !== 'available' || !/^\d+\.\d+\.\d+$/.test(result.version)) throw new Error('Invalid update status.')
      if (await confirm(copy, language, copy.availableTitle, copy.available.replace('{version}', result.version), copy.download)) {
        updatePhase = 'downloading'
        await downloadAndInstall(copy, language, result.version)
      }
    } catch (_error) {
      await prompt(copy, language, { title: copy.failedTitle, message: copy.failed })
    } finally {
      updatePhase = 'check'
    }
  }
}

module.exports = { installAppMenu }
