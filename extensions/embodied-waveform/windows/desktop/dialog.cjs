const { ipcMain, WebContentsView } = require('electron')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

const page = join(__dirname, 'dialog.html')
const pageUrl = pathToFileURL(page).href

/** Shows an in-window dialog whose controls belong to a separate, packaged document. */
function openDesktopDialog(owner, captionHeight, model) {
  const view = new WebContentsView({ webPreferences: {
    preload: join(__dirname, 'dialog-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false,
  } })
  const contents = view.webContents
  const workbench = owner.webContents
  const { promise: result, resolve } = Promise.withResolvers()
  let finished = false

  function resize() {
    const [width, height] = owner.getContentSize()
    view.setBounds({ x: 0, y: captionHeight, width, height: Math.max(0, height - captionHeight) })
  }

  function focus() {
    if (!finished && owner.isFocused()) contents.focus()
  }

  function blockWorkbenchInput(event) {
    event.preventDefault()
    focus()
  }

  function finish(index) {
    if (finished) return
    finished = true
    owner.off('resize', resize)
    owner.off('focus', focus)
    owner.off('closed', cancel)
    workbench.off('before-input-event', blockWorkbenchInput)
    workbench.off('did-start-loading', cancel)
    ipcMain.off('waveform:dialog-response', respond)
    if (!owner.isDestroyed()) owner.contentView.removeChildView(view)
    if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false })
    if (!owner.isDestroyed() && owner.isFocused()) workbench.focus()
    resolve(index)
  }

  function cancel() { finish(model.cancelId) }

  function respond(event, index) {
    if (event.sender !== contents || event.senderFrame !== contents.mainFrame || event.senderFrame.url !== pageUrl) return
    if (Number.isInteger(index) && index >= 0 && index < model.buttons.length) finish(index)
  }

  view.setBackgroundColor('#00000000')
  owner.contentView.addChildView(view)
  resize()
  owner.on('resize', resize)
  owner.on('focus', focus)
  owner.once('closed', cancel)
  workbench.on('before-input-event', blockWorkbenchInput)
  workbench.once('did-start-loading', cancel)
  ipcMain.on('waveform:dialog-response', respond)
  contents.once('destroyed', cancel)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('will-redirect', event => event.preventDefault())
  void contents.loadFile(page).then(() => {
    if (finished) return
    contents.send('waveform:dialog-content', model)
    focus()
  }).catch(error => {
    if (!finished) console.error('Could not display the desktop dialog', error)
    cancel()
  })
  return { result, focus }
}

module.exports = { openDesktopDialog }
