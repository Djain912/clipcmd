// clipcmd website: the 3D flight through your scrollback, and everything that
// follows the scroll position. The page reads fine without this file.
(function () {
  'use strict';
  const root = document.documentElement;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const fine = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (!still) root.classList.add('motion');
  const clamp = (v) => Math.max(0, Math.min(1, v));

  // ------------------------------------------------------------------ the log the agent reads
  const story = document.getElementById('agents');
  const plane = document.getElementById('logplane');
  const count = document.getElementById('token-count');
  const TESTS = ['cart > adds an item', 'cart > removes an item', 'users > signs in', 'users > rejects a bad password', 'money > rounds to cents', 'orders > lists by date', 'orders > GET /orders/:id', 'stock > reserves an item', 'mail > queues a receipt', 'tax > totals by region'];
  // A stand-in test log around the failure the video shows
  const LOG = [];
  for (let i = 0; i < 40; i++) LOG.push('✓ ' + TESTS[i % TESTS.length] + ' (' + (3 + ((i * 7) % 29)) + ' ms)');
  LOG.splice(21, 0, 'FAIL tests/orders.test.ts > POST /orders', 'AssertionError: expected 500 to be 201');
  LOG.push('Tests: 1 failed, 40 passed, 41 total');
  const HIT = /FAIL|Error|failed/i;
  const lines = LOG.map(function (text) {
    const span = document.createElement('span');
    span.textContent = text;
    if (HIT.test(text)) span.className = 'hitline';
    plane.appendChild(span);
    return span;
  });
  document.getElementById('hit-lines').textContent = LOG.filter((l) => HIT.test(l)).join('\n');

  const FULL = 7138;
  const FOUND = 338;
  function tell(p) {
    const phase = p < 0.42 ? 0 : p < 0.72 ? 1 : 2;
    story.setAttribute('data-phase', String(phase));
    const scan = clamp(p / 0.36);
    const filter = clamp((p - 0.42) / 0.24);
    lines.forEach(function (line, i) {
      line.classList.toggle('read', i < scan * lines.length);
      // lines fall in a scattered order, not top to bottom
      const turn = ((i * 17) % lines.length) / lines.length;
      line.classList.toggle('gone', !line.classList.contains('hitline') && filter > turn);
    });
    const tokens = phase === 0 ? FULL * scan : FULL - (FULL - FOUND) * filter;
    count.textContent = Math.round(tokens).toLocaleString('en-US');
  }

  // ------------------------------------------------------------------ scroll-linked pieces
  const video = document.querySelector('.video-frame');
  const cards = Array.prototype.slice.call(document.querySelectorAll('.scard'));
  const pipeline = document.getElementById('pipeline');
  const steps = pipeline.querySelectorAll('li');

  function follow() {
    const vh = window.innerHeight;
    root.style.setProperty('--page', String(clamp(window.scrollY / Math.max(1, root.scrollHeight - vh))));
    if (still) return;

    const s = story.getBoundingClientRect();
    tell(clamp((64 - s.top) / Math.max(1, s.height - (vh - 64))));

    video.style.setProperty('--in', String(clamp((vh - video.getBoundingClientRect().top) / (vh * 0.75))));

    // each card sinks back as the next one slides over it
    cards.forEach(function (card, i) {
      const next = cards[i + 1];
      let cover = 0;
      if (next) {
        const own = card.getBoundingClientRect();
        cover = clamp(1 - (next.getBoundingClientRect().top - own.top) / Math.max(1, own.height));
      }
      card.style.setProperty('--cover', String(cover));
    });

    const packet = clamp((vh * 0.9 - pipeline.getBoundingClientRect().top) / (vh * 0.55));
    pipeline.style.setProperty('--p', String(packet));
    steps.forEach(function (step, i) { step.classList.toggle('on', packet > i / steps.length + 0.02); });
  }

  // ------------------------------------------------------------------ the belts
  if (!still) {
    document.querySelectorAll('.belt').forEach(function (belt) {
      const track = belt.querySelector('.track');
      const list = track.querySelector('.chips');
      const items = Array.prototype.slice.call(list.children);
      belt.classList.add('run');
      // repeat until one copy is wider than the screen, then add a second for the loop
      for (let n = 0; n < 8 && list.scrollWidth < window.screen.width; n++) {
        items.forEach(function (item) {
          const again = item.cloneNode(true);
          again.setAttribute('aria-hidden', 'true');
          list.appendChild(again);
        });
      }
      const loop = list.cloneNode(true);
      loop.setAttribute('aria-hidden', 'true');
      track.appendChild(loop);
    });
  }

  // ------------------------------------------------------------------ pointer: the hero rig and the cards
  const rig = document.getElementById('rig');
  if (fine && !still) {
    const hero = document.getElementById('demo');
    hero.addEventListener('pointermove', function (e) {
      // nearly flat over the demo itself, so its buttons are easy to hit
      const calm = rig.contains(e.target) ? 0.25 : 1;
      const x = e.clientX / window.innerWidth - 0.5;
      const y = e.clientY / window.innerHeight - 0.5;
      rig.style.setProperty('--ry', ((-10 + x * 14) * calm).toFixed(2) + 'deg');
      rig.style.setProperty('--rx', ((4 - y * 12) * calm).toFixed(2) + 'deg');
    });
    document.querySelectorAll('.tilt').forEach(function (card) {
      card.addEventListener('pointermove', function (e) {
        const r = card.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width;
        const y = (e.clientY - r.top) / r.height;
        card.style.setProperty('--mx', (x * 100).toFixed(1) + '%');
        card.style.setProperty('--my', (y * 100).toFixed(1) + '%');
        card.style.setProperty('--tx', ((0.5 - y) * 8).toFixed(2) + 'deg');
        card.style.setProperty('--ty', ((x - 0.5) * 8).toFixed(2) + 'deg');
      });
      card.addEventListener('pointerleave', function () {
        ['--mx', '--my', '--tx', '--ty'].forEach(function (name) { card.style.removeProperty(name); });
      });
    });
  }

  // ------------------------------------------------------------------ the flight through the scrollback
  const canvas = document.getElementById('space');
  const ctx = canvas.getContext('2d');
  const WORDS = [
    ['✓ tests passed', '#4ADE80'], ['npm run build', '#F9F1A5'], ['[COPY BOTH]', '#38BDF8'], ['error TS2304', '#F87171'],
    ['git status', '#F9F1A5'], ['[→ AI]', '#A78BFA'], ['$ npm test', '#CBD5E1'], ['at cart.ts:42:17', '#94A3B8'],
    ['✗ exit 2', '#F87171'], ['[COPY CMD]', '#4ADE80'], ['search_output', '#38BDF8'], ['modified: src/cart.ts', '#94A3B8'],
    ['[COPY OUTPUT]', '#38BDF8'], ['[+]', '#F1F5F9'], ['docker compose up', '#F9F1A5'], ['✓ Copied', '#4ADE80'],
  ];
  const FONT = '600 40px "JetBrains Mono", Consolas, monospace';
  let sprites = [];
  function paint() {
    sprites = WORDS.map(function (word) {
      const s = document.createElement('canvas');
      const c = s.getContext('2d');
      c.font = FONT;
      s.width = Math.ceil(c.measureText(word[0]).width) + 24;
      s.height = 64;
      c.font = FONT; // resizing a canvas resets its state
      c.textBaseline = 'middle';
      c.shadowColor = word[1];
      c.shadowBlur = 10;
      c.fillStyle = word[1];
      c.fillText(word[0], 12, 32);
      return s;
    });
  }

  let w = 0;
  let h = 0;
  let flying = [];
  let travel = 0;
  let boost = 0;
  let lastY = window.scrollY;
  let aimX = 0;
  let aimY = 0;
  let eyeX = 0;
  let eyeY = 0;
  function resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const total = w < 700 ? 42 : 120;
    // fixed pseudo-random spots, kept out of the very middle where the text is
    flying = Array.from({ length: total }, function (_, i) {
      const angle = i * 2.39996;
      const reach = 0.45 + ((i * 37) % 100) / 100 * 1.5;
      return { x: Math.cos(angle) * reach * 1.25, y: Math.sin(angle) * reach * 0.75, z: ((i * 61) % total) / total, word: i % WORDS.length };
    });
  }

  function draw() {
    ctx.clearRect(0, 0, w, h);
    eyeX += (aimX - eyeX) * 0.06;
    eyeY += (aimY - eyeY) * 0.06;
    const cx = w * (0.5 + eyeX * 0.12);
    const cy = h * (0.46 + eyeY * 0.1);
    const focal = Math.max(w, h) * 0.42;

    // floor grid running toward you
    const floor = 0.95;
    ctx.lineWidth = 1;
    for (let k = 0; k < 22; k++) {
      const z = 0.35 + ((((k / 22 - travel * 1.6) % 1) + 1) % 1) * 4;
      const y = cy + floor * focal / z;
      if (y > h) continue;
      ctx.strokeStyle = 'rgba(56,189,248,' + (0.2 * (1 - (z - 0.35) / 4)).toFixed(3) + ')';
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(56,189,248,0.09)';
    ctx.beginPath();
    for (let k = -9; k <= 9; k++) {
      ctx.moveTo(cx + k * 0.35 * focal / 4.35, cy + floor * focal / 4.35);
      ctx.lineTo(cx + k * 0.35 * focal / 0.35, cy + floor * focal / 0.35);
    }
    ctx.stroke();

    // the lines of output, far to near
    flying
      .map((f) => ({ f: f, d: (((f.z - travel) % 1) + 1) % 1 }))
      .sort((a, b) => b.d - a.d)
      .forEach(function (item) {
        const f = item.f;
        const z = 0.18 + item.d * 2.6;
        const sprite = sprites[f.word];
        const scale = Math.min(1.5, 0.3 / z) * (w < 700 ? 0.75 : 1);
        const sw = sprite.width * scale;
        const sh = sprite.height * scale;
        const x = cx + f.x * focal * 0.62 / z - sw / 2;
        const y = cy + f.y * focal * 0.62 / z - sh / 2;
        if (x > w || y > h || x + sw < 0 || y + sh < 0) return;
        ctx.globalAlpha = Math.min(1, (1 - item.d) * 2.2) * Math.min(1, item.d * 7) * 0.85;
        ctx.drawImage(sprite, x, y, sw, sh);
        // a streak behind each line while you scroll fast
        if (boost > 0.0015) {
          ctx.globalAlpha *= 0.3;
          const tail = Math.min(0.25, boost * 40);
          ctx.drawImage(sprite, x - (x + sw / 2 - cx) * tail, y - (y + sh / 2 - cy) * tail, sw * (1 - tail), sh * (1 - tail));
        }
      });
    ctx.globalAlpha = 1;
  }

  // Full strength behind the hero and the last call to action, faint in between
  const bright = new Set();
  let frame = 0;
  let before = 0;
  function loop(now) {
    frame = 0;
    const dt = Math.min(0.05, (now - (before || now)) / 1000);
    before = now;
    travel += dt * (bright.size ? 0.035 : 0) + boost;
    boost *= 0.9;
    draw();
    // between those two the picture only moves while you scroll
    if (bright.size || boost > 0.0002) ask();
    else before = 0;
  }
  function ask() {
    if (!frame && sprites.length && !still) frame = requestAnimationFrame(loop);
  }

  function dim() {
    const hero = document.getElementById('demo');
    canvas.style.opacity = bright.has(hero) ? '1' : bright.size ? '0.8' : '0.28';
  }

  let queued = false;
  window.addEventListener('scroll', function () {
    const moved = window.scrollY - lastY;
    lastY = window.scrollY;
    boost = Math.min(0.02, boost + Math.abs(moved) * 0.000025);
    ask();
    if (queued) return;
    queued = true;
    requestAnimationFrame(function () { queued = false; follow(); });
  }, { passive: true });
  window.addEventListener('resize', function () {
    resize();
    follow();
    if (sprites.length) { draw(); ask(); }
  });
  window.addEventListener('pointermove', function (e) {
    aimX = e.clientX / window.innerWidth - 0.5;
    aimY = e.clientY / window.innerHeight - 0.5;
  }, { passive: true });

  resize();
  follow();
  const begin = function () {
    paint();
    draw();
    if ('IntersectionObserver' in window) {
      const seen = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) bright.add(entry.target); else bright.delete(entry.target);
        });
        dim();
        ask();
      }, { threshold: 0.2 });
      seen.observe(document.getElementById('demo'));
      seen.observe(document.querySelector('.cta'));
    }
  };
  if (document.fonts && document.fonts.load) document.fonts.load(FONT).then(begin, begin);
  else begin();
})();
