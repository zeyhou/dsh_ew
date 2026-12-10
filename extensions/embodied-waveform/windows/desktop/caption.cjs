const { ipcRenderer } = require('electron')

if (process.isMainFrame && location.protocol === 'http:' && location.hostname === '127.0.0.1') {
  const markFrame = () => {
    const root = document.documentElement
    root.dataset.windowsTitlebar = ''
    root.style.setProperty('--dsh-windows-titlebar-height', 'env(titlebar-area-height, 40px)')
  }
  if (document.documentElement) markFrame()
  document.addEventListener('DOMContentLoaded', () => {
    markFrame()
    mountCaptionMenu()
  }, { once: true })
}

/** Adds native menu launchers beside the workbench's existing caption controls. */
function mountCaptionMenu() {
  const root = document.documentElement
  const host = document.createElement('div')
  host.dataset.waveformCaptionMenu = ''
  const shadow = host.attachShadow({ mode: 'open' })
  const layoutStyle = document.createElement('style')
  // A rail-entry animation would carry the caption's New Session button across the menus.
  layoutStyle.textContent = `html[data-windows-titlebar] [data-sidebar-collapsed='true']
    [data-slot='sidebar.session.action'] > * { animation: none; }`
  document.head.append(layoutStyle)
  const style = document.createElement('style')
  style.textContent = `
    :host { position: fixed; inset: 0 auto auto var(--dsh-windows-menu-start, 48px); z-index: 1100;
      height: var(--dsh-windows-titlebar-height); display: flex; align-items: center;
      color: var(--dsw-alias-label-primary, CanvasText); font-family: var(--dsw-font-family, system-ui);
      -webkit-app-region: no-drag; }
    [role=menubar] { display: flex; gap: 2px; }
    [hidden] { display: none; }
    button { height: 28px; padding: 0 10px; border: 0; border-radius: var(--dsw-radius-sm, 6px);
      background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 14px; cursor: default; }
    button:hover, button[aria-expanded=true] { background: var(--dsw-alias-interactive-bg-hover); color: inherit; }
    button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
  `
  const bar = document.createElement('div')
  bar.setAttribute('role', 'menubar')
  bar.hidden = true
  let restoreEditor
  let openMenu

  function rememberEditor(event) {
    const editor = event.composedPath()[0]
    if (shadow.contains(editor)) return
    const input = editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement
    if (!input && !(editor instanceof HTMLElement && editor.isContentEditable)) {
      restoreEditor = undefined
      return
    }
    const selection = document.getSelection()
    const ranges = !input && selection
      ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : []
    const start = input ? editor.selectionStart : null
    const end = input ? editor.selectionEnd : null
    const direction = input ? editor.selectionDirection : null
    restoreEditor = () => {
      if (!editor.isConnected) return
      editor.focus({ preventScroll: true })
      if (input && start !== null && end !== null) editor.setSelectionRange(start, end, direction ?? undefined)
      if (selection && ranges.length) {
        selection.removeAllRanges()
        for (const range of ranges) selection.addRange(range)
      }
    }
  }

  const buttons = ['application', 'edit'].map((name, index) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.setAttribute('role', 'menuitem')
    button.setAttribute('aria-haspopup', 'menu')
    button.setAttribute('aria-expanded', 'false')
    button.tabIndex = index === 0 ? 0 : -1
    for (const type of ['pointerdown', 'mousedown']) {
      button.addEventListener(type, event => { event.preventDefault() })
    }
    async function show() {
      if (openMenu) return
      openMenu = button
      const { left, bottom } = button.getBoundingClientRect()
      button.setAttribute('aria-expanded', 'true')
      try {
        if (name === 'edit' && document.activeElement === host) restoreEditor?.()
        await ipcRenderer.invoke('waveform:caption-menu', name, root.lang, left, bottom)
      } catch (error) {
        console.error('Could not open the caption menu', error)
      } finally {
        openMenu = undefined
        button.setAttribute('aria-expanded', 'false')
      }
    }
    button.addEventListener('click', () => void show())
    button.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        void show()
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        button.tabIndex = -1
        buttons[1 - index].tabIndex = 0
        buttons[1 - index].focus()
      }
    })
    return button
  })
  bar.append(...buttons)
  shadow.append(style, bar)

  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })
  let previousInk
  let previousDark
  let requestedLocale
  function updateInk() {
    if (!host.isConnected || !context) return
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = getComputedStyle(host).color
    context.fillRect(0, 0, 1, 1)
    const [red, green, blue] = context.getImageData(0, 0, 1, 1).data
    const ink = '#' + [red, green, blue].map(channel => channel.toString(16).padStart(2, '0')).join('')
    const dark = document.body.hasAttribute('data-ds-dark-theme')
    if (ink !== previousInk || dark !== previousDark) {
      previousInk = ink
      previousDark = dark
      ipcRenderer.send('waveform:caption-ink', ink, dark)
    }
  }
  function updateLabels() {
    const locale = root.lang
    if (!host.isConnected || locale === requestedLocale) return
    requestedLocale = locale
    void ipcRenderer.invoke('waveform:caption-labels', locale).then(labels => {
      if (root.lang !== locale || !host.isConnected) return
      bar.setAttribute('aria-label', labels.menuBar)
      buttons[0].textContent = labels.appMenu
      buttons[1].textContent = labels.editMenu
      bar.hidden = false
    }).catch(error => console.error('Could not load the caption labels', error))
  }

  const mountObserver = new MutationObserver(mount)
  const localeObserver = new MutationObserver(updateLabels)
  const themeObserver = new MutationObserver(updateInk)
  const systemTheme = matchMedia('(prefers-color-scheme: dark)')
  function mount() {
    if (!document.querySelector('[data-shell-overlay]')) return
    mountObserver.disconnect()
    document.body.append(host)
    document.addEventListener('focusout', rememberEditor, true)
    localeObserver.observe(root, { attributes: true, attributeFilter: ['lang'] })
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'style'] })
    themeObserver.observe(document.head, { childList: true, subtree: true, characterData: true })
    document.head.addEventListener('load', updateInk, true)
    systemTheme.addEventListener('change', updateInk)
    updateLabels()
    updateInk()
  }
  mountObserver.observe(document.body, { childList: true, subtree: true })
  mount()
  window.addEventListener('pagehide', () => {
    mountObserver.disconnect()
    localeObserver.disconnect()
    themeObserver.disconnect()
    document.removeEventListener('focusout', rememberEditor, true)
    document.head.removeEventListener('load', updateInk, true)
    systemTheme.removeEventListener('change', updateInk)
    layoutStyle.remove()
    host.remove()
  }, { once: true })
}
