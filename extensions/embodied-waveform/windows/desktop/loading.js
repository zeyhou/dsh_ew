const error = new URLSearchParams(location.search).get('error')
const chinese = navigator.language.startsWith('zh')
const progress = document.querySelector('progress')
const status = document.querySelector('#status')
if (!chinese) {
  document.documentElement.lang = 'en'
  document.querySelector('h1').textContent = 'Embodied Waveform'
  progress.setAttribute('aria-label', 'Startup progress')
  status.textContent = 'Starting your local workbench. The first launch may take a moment.'
}
if (error) {
  status.textContent = chinese ? '本地工作台启动失败，请关闭窗口后重新打开' : 'The workbench could not start. Close this window and reopen the app.'
  progress.hidden = true
  const details = document.querySelector('#details')
  details.textContent = error
  details.hidden = false
}
