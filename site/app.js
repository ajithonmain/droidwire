'use strict'
;(function () {
  var reduce = matchMedia('(prefers-reduced-motion: reduce)')
  var $ = function (s, r) { return (r || document).querySelector(s) }
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)) }

  var now = new Date(), clock = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  $('#clock3').textContent = clock
  $$('.clk').forEach(function (e) { e.textContent = clock })
  $$('.day').forEach(function (e) { e.textContent = now.toLocaleDateString('en', { weekday: 'long', month: 'long', day: 'numeric' }) })

  /* Copy buttons. If the clipboard is refused, the text is selected instead. */
  $$('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var el = document.getElementById(btn.getAttribute('data-copy'))
      var done = function (t) { btn.textContent = t; setTimeout(function () { btn.textContent = 'Copy' }, 2000) }
      var select = function () {
        var r = document.createRange(); r.selectNodeContents(el)
        var s = getSelection(); s.removeAllRanges(); s.addRange(r); done('Selected')
      }
      if (!navigator.clipboard) { select(); return }
      navigator.clipboard.writeText(el.textContent).then(function () { done('Copied') }, select)
    })
  })

  /* These texts used to be on this page; old links to them still work */
  if (/^#(status|privacy|terms|licenses)$/.test(location.hash)) location.replace('legal.html' + location.hash)

  /* The wire between the phone and the window */
  ;(function () {
    var stage = $('#stage'), phone = $('.handset'), win = $('.laptop'), wire = $('#wire')
    var core = $('.w-core', wire), lines = $$('.cable > path', wire), packet = $('.packet', wire), waves = $('.waves', wire)
    var a = $('.p-a', wire), b = $('.p-b', wire)
    var screens = $$('.scr'), shots = $$('.shot'), frame = 0, stacked = false, current = 'desktop'

    function lay() {
      var s = stage.getBoundingClientRect(), p = phone.getBoundingClientRect(), w = win.getBoundingClientRect(), d
      var x1 = p.left - s.left + p.width / 2, y1 = p.bottom - s.top
      /* On small screens the phone stands in front of the laptop, without a cable */
      stacked = getComputedStyle(wire).display === 'none'
      if (stacked) return
      /* Hangs from the phone and runs into the port on the laptop's left side */
      var x2 = w.left - s.left, yb = w.bottom - s.top - w.height * 0.028, dx = x2 - x1
      d = 'M' + x1 + ' ' + (y1 + 20) + 'C' + x1 + ' ' + (yb + (yb - y1) * 0.55) + ' ' + (x2 - dx * 0.62) + ' ' + yb + ' ' + (x2 - 20) + ' ' + yb
      a.setAttribute('transform', 'translate(' + x1 + ' ' + y1 + ')')
      b.setAttribute('transform', 'translate(' + x2 + ' ' + yb + ') rotate(90)')
      waves.setAttribute('transform', 'translate(' + (p.right - s.left + 6) + ' ' + (p.top - s.top + p.height * 0.45) + ')')
      lines.forEach(function (l) { l.setAttribute('d', d) })
    }

    function reveal(name) {
      shots.forEach(function (i) {
        i.classList.toggle('was', i.classList.contains('on') && i.getAttribute('data-shot') !== name)
        i.classList.remove('on')
        i.setAttribute('aria-hidden', 'true'); i.inert = true
      })
      var next = shots.filter(function (i) { return i.getAttribute('data-shot') === name })[0]
      void next.offsetWidth
      next.classList.add('on'); next.removeAttribute('aria-hidden'); next.inert = false
    }

    function send(name) {
      if (name === current) return
      current = name
      screens.forEach(function (s) { s.classList.toggle('on', s.getAttribute('data-scr') === name) })
      cancelAnimationFrame(frame); packet.classList.remove('go')
      if (reduce.matches || stacked || !core.getAttribute('d') || wire.classList.contains('air')) { reveal(name); return }
      var from = 0, len = core.getTotalLength(), ms = 260 + len * 1.3
      packet.classList.add('go')
      frame = requestAnimationFrame(function step(now) {
        from = from || now
        var t = Math.min(1, (now - from) / ms), e = t < 0.5 ? 2 * t * t : 1 - Math.pow(2 - 2 * t, 2) / 2
        var at = core.getPointAtLength(len * e)
        packet.setAttribute('transform', 'translate(' + at.x + ' ' + at.y + ')')
        if (t < 1) { frame = requestAnimationFrame(step); return }
        packet.classList.remove('go'); reveal(name)
      })
    }

    /* The laptop shows the page of the chapter that is being read */
    var steps = $$('[data-step]'), small = matchMedia('(max-width: 1120px)'), watch = null
    document.documentElement.classList.add('js')
    function follow() {
      if (watch) watch.disconnect()
      watch = new IntersectionObserver(function (es) {
        es.forEach(function (e) {
          if (!e.isIntersecting) return
          steps.forEach(function (s) { s.classList.toggle('now', s === e.target) })
          send(e.target.getAttribute('data-step'))
        })
      }, { rootMargin: small.matches ? '-72% 0px -27% 0px' : '-54% 0px -45% 0px' })
      steps.forEach(function (s) { watch.observe(s) })
    }
    small.addEventListener('change', follow)
    follow()
    shots.forEach(function (i) { i.loading = 'eager' })
    $$('[data-link]').forEach(function (l, i, all) {
      l.addEventListener('click', function () {
        all.forEach(function (o) { o.setAttribute('aria-pressed', String(o === l)) })
        wire.classList.toggle('air', l.getAttribute('data-link') === 'wifi')
      })
    })
    new ResizeObserver(lay).observe(stage)
    lay()
  })()

  /* Saved layouts of app windows */
  $$('.sets button').forEach(function (b, i, all) {
    b.addEventListener('click', function () {
      all.forEach(function (o) { o.setAttribute('aria-pressed', String(o === b)) })
      $('#mac').setAttribute('data-set', b.getAttribute('data-set'))
    })
  })

  /* USB or Wi-Fi */
  ;(function () {
    var tabs = $$('[role=tab]')
    function pick(t) {
      tabs.forEach(function (o) {
        var on = o === t
        o.setAttribute('aria-selected', String(on)); o.tabIndex = on ? 0 : -1
        document.getElementById(o.getAttribute('aria-controls')).hidden = !on
      })
    }
    tabs.forEach(function (t, i) {
      t.addEventListener('click', function () { pick(t) })
      t.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        var o = tabs[1 - i]; pick(o); o.focus()
      })
    })
  })()

  /* The desktop: the same windows, taskbar and launcher as in the app */
  ;(function () {
    var desk = $('#desk'), launch = $('#launch'), all = $('#all'), find = $('input', launch), wins = $$('.pw', desk), top = 3, busy = false
    function em(n) { return n * parseFloat(getComputedStyle(desk).fontSize) }
    function of(app) { return wins.filter(function (w) { return w.getAttribute('data-app') === app })[0] }
    function shown(w) { return !w.classList.contains('off') && !w.classList.contains('min') }
    function place(w, x, y) {
      w.style.left = Math.max(em(5) - w.offsetWidth, Math.min(desk.clientWidth - em(5), x)) + 'px'
      w.style.top = Math.max(0, Math.min(desk.clientHeight - em(5.4), y)) + 'px'
    }
    /* The window that is in front gets the shadow; the taskbar shows which are open */
    function sync() {
      var front = wins.filter(shown).sort(function (a, b) { return b.style.zIndex - a.style.zIndex })[0]
      wins.forEach(function (w) { w.classList.toggle('front', w === front) })
      $$('[data-task]', desk).forEach(function (t) {
        var w = of(t.getAttribute('data-task'))
        t.classList.toggle('run', !w.classList.contains('off'))
        t.classList.toggle('on', w === front)
      })
      return front
    }
    function show(w) { w.classList.remove('off', 'min'); w.style.zIndex = String(++top); sync() }
    function menu(open) {
      launch.hidden = !open; all.setAttribute('aria-expanded', String(open))
      if (open) { find.value = ''; filter() }
    }
    function filter() {
      var q = find.value.trim().toLowerCase()
      $$('[data-open]', launch).forEach(function (b) { b.hidden = b.textContent.toLowerCase().indexOf(q) < 0 })
    }
    wins.forEach(function (w, i) {
      var bar = $('.tb', w), hold = null
      w.style.zIndex = String(i < 3 ? [1, 3, 2][i] : 0)
      w.addEventListener('pointerdown', function () { busy = true; menu(false); show(w) })
      bar.addEventListener('pointerdown', function (e) {
        if ((e.pointerType === 'mouse' && e.button) || e.target.closest('button') || w.classList.contains('max')) return
        hold = { x: e.clientX - w.offsetLeft, y: e.clientY - w.offsetTop }; bar.setPointerCapture(e.pointerId)
      })
      bar.addEventListener('pointermove', function (e) { if (hold) place(w, e.clientX - hold.x, e.clientY - hold.y) })
      ;['pointerup', 'pointercancel'].forEach(function (n) { bar.addEventListener(n, function () { hold = null }) })
      bar.addEventListener('dblclick', function (e) { if (!e.target.closest('button')) w.classList.toggle('max') })
      bar.addEventListener('keydown', function (e) {
        var by = { ArrowLeft: [-24, 0], ArrowRight: [24, 0], ArrowUp: [0, -24], ArrowDown: [0, 24] }[e.key]
        if (by && e.target === bar) { e.preventDefault(); show(w); place(w, w.offsetLeft + by[0], w.offsetTop + by[1]) }
      })
      $$('[data-do]', w).forEach(function (b) {
        b.addEventListener('click', function () {
          var what = b.getAttribute('data-do')
          if (what === 'max') { w.classList.toggle('max'); return }
          w.classList.add(what === 'min' ? 'min' : 'off'); w.classList.remove('max'); sync()
        })
      })
    })
    $$('[data-task]', desk).forEach(function (t) {
      t.addEventListener('click', function () {
        var w = of(t.getAttribute('data-task'))
        menu(false)
        if (w.classList.contains('front')) { w.classList.add('min'); sync() } else show(w)
      })
    })
    all.addEventListener('click', function () { var open = launch.hidden; menu(open); if (open) find.focus({ preventScroll: true }) })
    find.addEventListener('input', filter)
    find.addEventListener('keydown', function (e) { var hit = e.key === 'Enter' && $('[data-open]:not([hidden])', launch); if (hit) hit.click() })
    $$('[data-open]', launch).forEach(function (b) { b.addEventListener('click', function () { menu(false); show(of(b.getAttribute('data-open'))) }) })
    $('#dhome').addEventListener('click', function () { menu(false); wins.filter(shown).forEach(function (w) { w.classList.add('min') }); sync() })
    $('#dback').addEventListener('click', function () { menu(false); var f = sync(); if (f) { f.classList.add('min'); sync() } })
    desk.addEventListener('keydown', function (e) { busy = true; if (e.key === 'Escape' && !launch.hidden) { menu(false); all.focus({ preventScroll: true }) } })
    desk.addEventListener('pointerdown', function (e) { busy = true; if (!e.target.closest('#launch, #all')) menu(false) })
    if (desk.clientWidth < em(40)) of('music').classList.add('min')
    sync()
    /* Opens one app by itself, so that it is clear what this is */
    if (!reduce.matches) {
      setTimeout(function () { if (!busy) menu(true) }, 2000)
      setTimeout(function () { if (!busy) { menu(false); show(of('calendar')) } }, 3400)
    }
  })()
})()
