/* global OpenSeadragon */
(function () {
  'use strict';

  const vscode = window.vscode;
  const app = document.getElementById('app');
  const config = JSON.parse(app.dataset.config);

  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return node;
  };

  const fmtInt = (n) => Math.round(n).toLocaleString('en-US');
  const fmtLen = (um) => (um >= 1000 ? `${+(um / 1000).toFixed(2)} mm` : `${+um.toFixed(um < 10 ? 2 : 1)} µm`);

  app.append(el('div', { class: 'status' }, el('div', { class: 'spinner' }), el('h2', {}, 'Loading slide…')));

  fetch(`${config.base}/info`)
    .then((r) => {
      if (!r.ok) throw new Error(`Server answered ${r.status}`);
      return r.json();
    })
    .then(build)
    .catch((err) => {
      app.replaceChildren(el('div', { class: 'status error' },
        el('h2', {}, 'Could not load the slide'),
        el('p', { class: 'message' }, String(err.message || err)),
        el('div', { class: 'buttons' }, el('button', { onclick: () => vscode.postMessage({ type: 'retry' }) }, 'Retry'))));
    });

  function build(info) {
    const mpp = info.mppX && info.mppY ? (info.mppX + info.mppY) / 2 : info.mppX || info.mppY || null;
    const objective = info.objectivePower || null;

    // ---------- layout ----------
    const osdEl = el('div', { class: 'osd' });
    const toolbar = el('div', { class: 'toolbar' });
    const scaleBar = el('div', { class: 'scalebar' }, el('div', { class: 'bar' }), el('span', { class: 'label' }));
    const readout = el('div', { class: 'readout' });
    const magEl = el('span', { class: 'mag' });
    const posEl = el('span', { class: 'pos' });
    readout.append(magEl, posEl);
    const banner = el('div', { class: 'banner hidden' });
    const stage = el('div', { class: 'stage' }, osdEl, toolbar, scaleBar, readout, banner);
    const sidebar = el('aside', { class: 'sidebar hidden' });
    app.replaceChildren(stage, sidebar);

    // ---------- viewer ----------
    const viewer = OpenSeadragon({
      element: osdEl,
      tileSources: {
        width: info.width,
        height: info.height,
        tileSize: info.tileSize,
        tileOverlap: info.overlap,
        minLevel: 0,
        maxLevel: info.dzLevels - 1,
        getTileUrl: (level, x, y) => `${config.base}/tile/${level}/${x}_${y}.jpeg`,
      },
      crossOriginPolicy: 'Anonymous',
      showNavigationControl: false,
      showNavigator: true,
      navigatorPosition: 'TOP_RIGHT',
      navigatorAutoFade: false,
      navigatorSizeRatio: 0.18,
      maxZoomPixelRatio: 4,
      minZoomImageRatio: 0.6,
      visibilityRatio: 0.3,
      imageLoaderLimit: 8,
      timeout: 120000,
      animationTime: 0.5,
      zoomPerScroll: 1.25,
      gestureSettingsMouse: { clickToZoom: false, dblClickToZoom: true },
      preserveImageSizeOnResize: true,
    });

    const imageZoom = () => viewer.viewport.viewportToImageZoom(viewer.viewport.getZoom(true));

    function zoomToImageZoom(z) {
      viewer.viewport.zoomTo(viewer.viewport.imageToViewportZoom(z));
    }

    // ---------- toolbar ----------
    const button = (label, title, onclick, cls = '') => el('button', { title, onclick, class: cls }, label);
    toolbar.append(
      button('+', 'Zoom in (+)', () => viewer.viewport.zoomBy(1.6)),
      button('−', 'Zoom out (−)', () => viewer.viewport.zoomBy(1 / 1.6)),
      button('⌂', 'Fit slide (0)', () => viewer.viewport.goHome()),
      button('⟳', 'Rotate 90°', () => viewer.viewport.setRotation((viewer.viewport.getRotation() + 90) % 360)),
      el('span', { class: 'sep' }),
    );
    const presets = objective
      ? [1, 2, 5, 10, 20, 40, 60, 80].filter((m) => m <= objective * 1.01)
      : [];
    for (const m of presets) {
      toolbar.append(button(`${m}×`, `Zoom to ${m}× (objective ${objective}×)`, () => zoomToImageZoom(m / objective), 'preset'));
    }
    if (!objective) toolbar.append(button('1:1', 'One image pixel per screen pixel', () => zoomToImageZoom(1), 'preset'));
    toolbar.append(
      el('span', { class: 'sep' }),
      button('Copy view', 'Copy the visible region as x, y, width, height in level-0 pixels', copyView, 'text'),
      button('Info', 'Show slide properties and label/macro images (i)', toggleSidebar, 'text'),
    );

    function copyView() {
      const b = viewer.viewport.viewportToImageRectangle(viewer.viewport.getBounds(true));
      const x = Math.max(0, Math.round(b.x)) + info.boundsX;
      const y = Math.max(0, Math.round(b.y)) + info.boundsY;
      const w = Math.round(Math.min(b.width, info.width));
      const h = Math.round(Math.min(b.height, info.height));
      const text = `# ${config.fileName}: visible region, level-0 pixels\n` +
        `slide.read_region((${x}, ${y}), 0, (${w}, ${h}))`;
      vscode.postMessage({ type: 'copy', text });
    }

    // ---------- scale bar & magnification ----------
    function updateOverlay() {
      const z = imageZoom();
      if (objective) magEl.textContent = `${(objective * z).toFixed(objective * z < 10 ? 2 : 1)}×`;
      else magEl.textContent = `${(z * 100).toFixed(z < 0.1 ? 2 : 0)}%`;
      if (!mpp) {
        scaleBar.classList.add('hidden');
        return;
      }
      const umPerPx = mpp / z;
      const target = 120 * umPerPx;
      const pow = Math.pow(10, Math.floor(Math.log10(target)));
      const nice = [5, 2, 1].map((f) => f * pow).find((v) => v <= target) || pow;
      scaleBar.querySelector('.bar').style.width = `${nice / umPerPx}px`;
      scaleBar.querySelector('.label').textContent = fmtLen(nice);
    }
    viewer.addHandler('animation', updateOverlay);
    viewer.addHandler('open', updateOverlay);
    viewer.addHandler('resize', updateOverlay);

    // ---------- cursor position ----------
    new OpenSeadragon.MouseTracker({
      element: viewer.container,
      moveHandler: (e) => {
        const p = viewer.viewport.viewportToImageCoordinates(viewer.viewport.pointFromPixel(e.position));
        if (p.x < 0 || p.y < 0 || p.x > info.width || p.y > info.height) {
          posEl.textContent = '';
          return;
        }
        const x = p.x + info.boundsX;
        const y = p.y + info.boundsY;
        posEl.textContent = `x ${fmtInt(x)}  y ${fmtInt(y)}` + (mpp ? `  (${fmtLen(x * mpp)}, ${fmtLen(y * mpp)})` : '');
      },
      leaveHandler: () => { posEl.textContent = ''; },
    });

    // ---------- tile errors ----------
    let failures = 0;
    viewer.addHandler('tile-load-failed', (e) => {
      failures += 1;
      banner.textContent = `${failures} tile${failures > 1 ? 's' : ''} failed to load (${e.message || 'unknown error'}).`;
      banner.classList.remove('hidden');
    });

    // ---------- sidebar ----------
    let sidebarBuilt = false;
    function toggleSidebar() {
      if (!sidebarBuilt) buildSidebar();
      sidebar.classList.toggle('hidden');
    }

    function buildSidebar() {
      sidebarBuilt = true;
      const rows = [
        ['File', config.fileName],
        ['Vendor', info.vendor],
        ['Size', `${fmtInt(info.slideWidth)} × ${fmtInt(info.slideHeight)} px`],
        ['Microns / pixel', mpp ? `${info.mppX} × ${info.mppY}` : 'not recorded'],
        ['Objective', objective ? `${objective}×` : 'not recorded'],
        ['Physical size', mpp ? `${fmtLen(info.slideWidth * mpp)} × ${fmtLen(info.slideHeight * mpp)}` : '—'],
        ['OpenSlide', info.openslideVersion],
      ];
      if (info.boundsX || info.boundsY) {
        rows.splice(3, 0, ['Shown region', `${fmtInt(info.width)} × ${fmtInt(info.height)} px at (${fmtInt(info.boundsX)}, ${fmtInt(info.boundsY)})`]);
      }
      sidebar.append(el('h3', {}, 'Slide'), table(rows));

      sidebar.append(el('h3', {}, 'Pyramid levels'), table(
        info.levelDimensions.map((d, i) => [`Level ${i}`, `${fmtInt(d[0])} × ${fmtInt(d[1])}  ·  ↓${+info.levelDownsamples[i].toFixed(2)}`])
      ));

      if (info.associated.length) {
        const grid = el('div', { class: 'associated' });
        for (const name of info.associated) {
          const src = `${config.base}/associated/${encodeURIComponent(name)}.jpeg`;
          const img = el('img', { src, alt: name, title: `Open ${name} larger`, crossorigin: 'anonymous' });
          img.addEventListener('click', () => showLightbox(src, name));
          grid.append(el('figure', {}, img, el('figcaption', {}, name)));
        }
        sidebar.append(el('h3', {}, 'Associated images'), grid);
      }

      const entries = Object.entries(info.properties).sort(([a], [b]) => a.localeCompare(b));
      const filter = el('input', { type: 'search', placeholder: `Filter ${entries.length} properties…` });
      const propTable = table(entries);
      filter.addEventListener('input', () => {
        const q = filter.value.toLowerCase();
        for (const tr of propTable.rows) tr.hidden = q && !tr.textContent.toLowerCase().includes(q);
      });
      sidebar.append(el('h3', {}, 'Properties'), filter, propTable);
    }

    function table(rows) {
      const t = el('table');
      for (const [k, v] of rows) t.append(el('tr', {}, el('th', {}, k), el('td', {}, v)));
      return t;
    }

    function showLightbox(src, name) {
      const box = el('div', { class: 'lightbox', title: 'Click to close' },
        el('img', { src, alt: name, crossorigin: 'anonymous' }), el('div', { class: 'caption' }, name));
      box.addEventListener('click', () => box.remove());
      document.body.append(box);
    }

    document.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement) return;
      if (e.key === 'i' && !e.metaKey && !e.ctrlKey) toggleSidebar();
      if (e.key === 'Escape') document.querySelectorAll('.lightbox').forEach((n) => n.remove());
    });

    window.wsiViewer = viewer; // handy for debugging in the webview devtools
  }
})();
