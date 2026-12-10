/** Brand the public Web profile and draw its empty-conversation background. */
window.__ModuleLoader__.load({
  id: '@local/embodied-waveform-public',
  factory(require) {
    const { createElement, useEffect, useRef } = require('react')
    const namespace = 'embodiedWaveform'
    const productName = '具身波形'
    const brandPriority = -10
    const controls = 'button, a, input, textarea, select, label, [contenteditable], [role="button"], [role="dialog"], [role="menu"], [role="listbox"], [data-composer-card]'
    const duration = 3800
    const sweepEnd = 0.76
    const scopeStyle = {
      position: 'absolute', left: '50%', top: '44%', transform: 'translate(-50%, -50%)',
      width: 'min(100%, 1180px)', height: 'min(68%, 460px)',
      zIndex: -1, opacity: 0, overflow: 'hidden', pointerEvents: 'none',
      color: 'var(--dsw-alias-label-primary)',
    }
    const canvasStyle = { display: 'block', width: '100%', height: '100%' }
    const cursorStyle = {
      position: 'absolute', left: 0, top: '12%', height: '76%', width: 2,
    }

    function blankClick(event) {
      const { button, target, currentTarget } = event
      const selection = document.getSelection()
      return button === 0 && target instanceof Element && currentTarget.contains(target)
        && target.closest(controls) === null
        && !(selection && !selection.isCollapsed && currentTarget.contains(selection.anchorNode))
    }

    function taperedStroke(context, width, color) {
      const gradient = context.createLinearGradient(0, 0, width, 0)
      gradient.addColorStop(0.025, 'transparent')
      gradient.addColorStop(0.16, color)
      gradient.addColorStop(0.84, color)
      gradient.addColorStop(0.975, 'transparent')
      return gradient
    }

    function drawScope(canvas, context, width, height, ink, signal, reference) {
      const scale = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      context.setTransform(scale, 0, 0, scale, 0, 0)
      context.lineWidth = 1
      const center = height / 2
      const amplitude = height * 0.29
      const left = width * 0.04
      const span = width * 0.92

      const columns = width < 500 ? 12 : 24
      context.strokeStyle = taperedStroke(context, width, ink)
      context.globalAlpha = 0.08
      context.beginPath()
      for (let column = 0; column <= columns; column++) {
        const x = left + span * column / columns
        context.moveTo(x, height * 0.13)
        context.lineTo(x, height * 0.87)
      }
      for (let row = -3; row <= 3; row++) {
        const y = center + height * 0.116 * row
        context.moveTo(left, y)
        context.lineTo(left + span, y)
      }
      context.stroke()

      context.globalAlpha = 0.17
      context.beginPath()
      context.moveTo(left, center)
      context.lineTo(left + span, center)
      context.stroke()

      const segments = Math.min(360, Math.max(126, Math.ceil(width / 3)))
      const points = Array.from({ length: segments + 1 }, (_, index) => {
        const t = index / segments
        const envelope = 0.065 + 0.86 * Math.exp(-((t - 0.54) ** 2) / 0.027)
        const phase = 2 * Math.PI * t * (4.8 + 4.4 * t)
        return {
          x: left + t * span,
          primary: center - amplitude * envelope * Math.sin(phase),
          secondary: center - amplitude * envelope * 0.66 * Math.cos(phase),
        }
      })
      context.lineCap = 'round'
      context.lineJoin = 'round'
      for (const [channel, color, lineWidth, opacity] of [
        ['secondary', reference, 1.35, 0.52], ['primary', signal, 2.1, 0.78],
      ]) {
        context.strokeStyle = taperedStroke(context, width, color)
        context.lineWidth = lineWidth
        context.globalAlpha = opacity
        context.beginPath()
        context.moveTo(points[0].x, points[0][channel])
        for (const point of points.slice(1)) context.lineTo(point.x, point[channel])
        context.stroke()
      }
      context.globalAlpha = 1
    }

    /** Draw once per playback and leave the sweep and fades to the browser. */
    function attachSweep(surface, canvas, cursor) {
      const context = canvas.getContext('2d')
      if (!context || typeof surface.animate !== 'function') return undefined
      const motion = window.matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)')
      let animations = []
      let width = 0
      let height = 0

      function stop() {
        for (const animation of animations) animation.cancel()
        animations = []
        context.clearRect(0, 0, width, height)
      }

      function play() {
        if (animations.length || motion.matches || document.hidden) return
        width = surface.clientWidth
        height = surface.clientHeight
        if (!width || !height) return
        const dark = document.body.hasAttribute('data-ds-dark-theme')
        const signal = dark ? '#79d0cd' : '#3e8a94'
        const reference = dark ? '#94b6e6' : '#6d88b3'
        drawScope(canvas, context, width, height, getComputedStyle(surface).color, signal, reference)
        cursor.style.background = 'linear-gradient(180deg, transparent, ' + signal + ' 48%, transparent)'
        const revealed = 'inset(0 0% 0 0)'
        animations = [
          surface.animate([
            { opacity: 0 }, { opacity: 0.74, offset: 0.12 },
            { opacity: 0.74, offset: sweepEnd }, { opacity: 0 },
          ], duration),
          canvas.animate([
            { clipPath: 'inset(0 100% 0 0)' }, { clipPath: revealed, offset: sweepEnd }, { clipPath: revealed },
          ], duration),
          cursor.animate([
            { transform: 'translateX(0)', opacity: 0 }, { transform: 'translateX(' + width * 0.10 + 'px)', opacity: 0.72, offset: sweepEnd * 0.10 },
            { transform: 'translateX(' + width + 'px)', opacity: 0, offset: sweepEnd },
            { transform: 'translateX(' + width + 'px)', opacity: 0 },
          ], duration),
        ]
        animations[0].onfinish = stop
      }

      const resize = new ResizeObserver(() => {
        if (animations.length && (width !== surface.clientWidth || height !== surface.clientHeight)) stop()
      })
      resize.observe(surface)
      motion.addEventListener('change', stop)
      document.addEventListener('visibilitychange', stop)
      return {
        play,
        dispose() {
          resize.disconnect()
          motion.removeEventListener('change', stop)
          document.removeEventListener('visibilitychange', stop)
          stop()
        },
      }
    }

    function WaveformFrame({ hero, children }) {
      const surface = useRef(null)
      const canvas = useRef(null)
      const cursor = useRef(null)
      const controller = useRef(undefined)
      useEffect(() => {
        if (!hero) return
        controller.current = attachSweep(surface.current, canvas.current, cursor.current)
        return () => {
          controller.current?.dispose()
          controller.current = undefined
        }
      }, [hero])
      return createElement('div', {
        style: { display: 'contents' },
        onClick: event => { if (blankClick(event)) controller.current?.play() },
      }, hero && createElement('div', {
        ref: surface, style: scopeStyle, 'data-embodied-waveform-motion': '', 'aria-hidden': true,
      }, createElement('canvas', { ref: canvas, style: canvasStyle }),
      createElement('span', { ref: cursor, style: cursorStyle })), children)
    }

    function BrandMark({ size, height = size }) {
      return createElement('img', {
        src: '/embodied-waveform/icon.svg',
        width: size,
        height,
        style: { objectFit: 'cover' },
        alt: '',
      })
    }

    function HeroMark({ size }) {
      return createElement(BrandMark, { size, height: 25 })
    }

    function BrandName({ t }) {
      return createElement('span', null, t('brand'))
    }

    function brandDocumentTitle() {
      // The pinned DSH AppFrame writes its title again when the active Session changes.
      const element = document.querySelector('title')
      let original
      let branded
      const refresh = () => {
        const current = document.title
        const next = current.replace(/(^| — )(?:DeepSeek Harness|DSH Local Build|Embodied Waveform)$/u, '$1' + productName)
        if (current === next) return
        original = current
        branded = next
        document.title = next
      }
      const observer = new MutationObserver(refresh)
      observer.observe(element, { childList: true, characterData: true, subtree: true })
      refresh()
      return () => {
        observer.disconnect()
        if (document.title === branded) document.title = original
      }
    }

    return {
      inject: ['locale', 'slots'],
      apply(ctx) {
        ctx.effect(brandDocumentTitle)
        ctx.effect(() => ctx.locale.register(namespace, {
          zh: { brand: productName },
          en: { brand: 'Embodied Waveform' },
        }))
        ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
          name: 'conversation.hero.frame', id: 'embodied-waveform-sweep',
        }, WaveformFrame))
        ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({
          name: 'conversation.hero.brand.mark', priority: brandPriority,
        }, HeroMark))
        ctx.slots.inject('sidebar.brand.mark', () =>
          ctx.slots.inject('sidebar.brand.name', function* () {
            yield ctx.slots.register({ name: 'sidebar.brand.mark', priority: brandPriority }, BrandMark)
            yield ctx.slots.register({
              name: 'sidebar.brand.name', locale: namespace, priority: brandPriority,
            }, BrandName)
          }))
      },
    }
  },
})
