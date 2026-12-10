const { ipcRenderer } = require('electron')

ipcRenderer.once('waveform:dialog-content', (_event, model) => {
  const dialog = document.querySelector('dialog')
  const close = dialog.querySelector('.close')
  const details = dialog.querySelector('dl')
  const footer = dialog.querySelector('footer')
  document.documentElement.lang = model.language
  document.documentElement.dataset.theme = model.dark ? 'dark' : 'light'
  dialog.querySelector('h1').textContent = model.title
  dialog.querySelector('p').textContent = model.message
  for (const [name, value] of model.details ?? []) {
    const term = document.createElement('dt')
    const description = document.createElement('dd')
    term.textContent = name
    description.textContent = value
    details.append(term, description)
  }
  details.hidden = !details.childElementCount

  function respond(event, index) {
    if (event.isTrusted) ipcRenderer.send('waveform:dialog-response', index)
  }

  close.setAttribute('aria-label', model.closeLabel)
  close.addEventListener('click', event => respond(event, model.cancelId))
  dialog.addEventListener('cancel', event => {
    event.preventDefault()
    respond(event, model.cancelId)
  })

  // The primary action is rightmost while the safe choice gets initial focus.
  for (const [index, label] of Array.from(model.buttons.entries()).reverse()) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    if (index === 0) button.className = 'primary'
    if (index === model.cancelId) button.autofocus = true
    button.addEventListener('click', event => respond(event, index))
    footer.append(button)
  }
  dialog.showModal()
})
