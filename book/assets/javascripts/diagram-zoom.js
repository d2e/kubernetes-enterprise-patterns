/* Click any Mermaid diagram to open it fullscreen.
   Wheel = zoom, drag = pan, +/-/0 = zoom in/out/reset, Esc or click HUD = close.
   No dependencies; works offline. */
(function () {
  var overlay, stage, label, scale = 1, tx = 0, ty = 0;
  var dragging = false, sx = 0, sy = 0;

  function build() {
    overlay = document.createElement('div');
    overlay.id = 'diagram-overlay';
    overlay.innerHTML =
      '<div class="hud">' +
        '<span class="zoomlabel">100%</span>' +
        '<button data-act="out" title="Zoom out">&minus;</button>' +
        '<button data-act="in"  title="Zoom in">+</button>' +
        '<button data-act="reset" title="Fit">Fit</button>' +
        '<button data-act="close" title="Close (Esc)">Close &times;</button>' +
      '</div><div class="stage"></div>';
    document.body.appendChild(overlay);
    stage = overlay.querySelector('.stage');
    label = overlay.querySelector('.zoomlabel');

    overlay.querySelector('.hud').addEventListener('click', function (e) {
      var act = e.target.getAttribute('data-act');
      if (!act) return;
      if (act === 'close') close();
      else if (act === 'in') zoom(1.25);
      else if (act === 'out') zoom(1 / 1.25);
      else reset();
    });

    stage.addEventListener('wheel', function (e) {
      e.preventDefault();
      zoom(e.deltaY < 0 ? 1.12 : 1 / 1.12);
    }, { passive: false });

    stage.addEventListener('mousedown', function (e) {
      dragging = true; sx = e.clientX - tx; sy = e.clientY - ty;
      stage.classList.add('dragging'); e.preventDefault();
    });
    window.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      tx = e.clientX - sx; ty = e.clientY - sy; apply();
    });
    window.addEventListener('mouseup', function () {
      dragging = false; stage.classList.remove('dragging');
    });

    document.addEventListener('keydown', function (e) {
      if (!overlay.classList.contains('open')) return;
      if (e.key === 'Escape') close();
      else if (e.key === '+' || e.key === '=') zoom(1.25);
      else if (e.key === '-') zoom(1 / 1.25);
      else if (e.key === '0') reset();
    });
  }

  function apply() {
    var svg = stage.querySelector('svg');
    if (svg) svg.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
    if (label) label.textContent = Math.round(scale * 100) + '%';
  }
  function zoom(f) { scale = Math.min(12, Math.max(0.2, scale * f)); apply(); }
  function reset() { scale = 1; tx = 0; ty = 0; apply(); }

  function open(svg) {
    if (!overlay) build();
    stage.innerHTML = '';
    var clone = svg.cloneNode(true);
    clone.removeAttribute('style');
    // Scale to fill most of the viewport, preserving aspect ratio.
    var vb = clone.getAttribute('viewBox');
    if (vb) {
      var p = vb.split(/[\s,]+/).map(Number);
      var w = p[2], h = p[3];
      var fit = Math.min((window.innerWidth * 0.94) / w, (window.innerHeight * 0.92) / h);
      clone.setAttribute('width', w * fit);
      clone.setAttribute('height', h * fit);
    }
    stage.appendChild(clone);
    overlay.classList.add('open');
    document.body.style.overflow = 'hidden';
    reset();
  }

  function close() {
    overlay.classList.remove('open');
    document.body.style.overflow = '';
    stage.innerHTML = '';
  }

  // Delegated: works no matter when Mermaid finishes rendering.
  document.addEventListener('click', function (e) {
    if (overlay && overlay.contains(e.target)) return;
    var svg = e.target.closest ? e.target.closest('.mermaid svg, pre.mermaid svg') : null;
    if (svg) { e.preventDefault(); open(svg); }
  });
})();
