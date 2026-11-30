/*
 * Whip mode: a pixel whip that trails your cursor (a little rope simulation), drawn on a
 * click-through overlay covering the screen your cursor is on. First wind it up: swinging fast
 * fills a charge ring around your hand (slowing down drains it). Fully charged, swing it at your
 * pet fast enough while it's within reach and the lash throws a loop: it curls into a U, the U rolls out along
 * the lash, and it snaps out straight onto the pet. Just hovering near the pet does nothing; you
 * have to put some speed into it. When it lands, it cracks and the pet flinches into Hustle mode.
 * Fast swings get a whiplash smear and speed lines. Nothing makes a sound unless it hits the pet.
 */
(function () {
  'use strict';

  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d');
  const N = 22;          // rope points
  const SEG = 9;         // px between points
  const HANDLE = { dx: 16, dy: 18 };
  const CRACK_SPEED = 1500; // px/s at the tip
  const STRIKE_SPEED = 950; // px/s your hand has to be moving for the lash to throw at the pet
  // Charge: the whip has to be wound up before it can hit. Swinging fast fills the charge (the
  // faster, the quicker: about half a second of hard swinging); slowing down drains it. Only a
  // fully charged whip throws at the pet, and every throw spends the whole charge.
  const CHARGE_MIN = 450;   // px/s: slower than this and the charge drains
  const CHARGE_RATE = 650;  // charge per second = speed / CHARGE_RATE
  const CHARGE_DRAIN = 0.9; // per second once you slow down
  const CHARGE_GRACE = 250; // ms you can slow down for before it starts draining
  const SPEED_WINDOW = 80;  // ms of hand movement averaged into that speed
  const ARMED_MS = 180;     // a fast swing still counts this long after it (its momentum carries)
  const STRIKE_MS = 420;    // curl (about a third), then roll out and snap straight
  const ROPE = (N - 1) * SEG;
  const sparks = [];
  let hand = null;
  let pet = null;
  let pts = [];
  let lastTip = null;
  let lastT = performance.now();
  let lastCrack = 0;
  let lastStrike = 0;
  let armedUntil = 0;
  let charge = 0;           // 0..1
  let chargeKeptUntil = 0;
  let fullAt = 0;           // when it last became fully charged (for the flash)
  let peakSpeed = 0;      // set while your swing is fast enough to throw the lash
  let strike = null; // { t0, to, start, speed } while the lash is throwing at the pet
  const handTrack = []; // recent { x, y, t } of the hand, for its speed
  const trail = [];  // recent lash shapes, for the whiplash motion blur
  const shocks = []; // crack shockwaves and snap streaks
  let vel = { x: 0, y: 0 }; // tip velocity (px/s)
  let sound = true;
  let audio = null;

  function fit() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(innerWidth * dpr);
    canvas.height = Math.round(innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  addEventListener('resize', fit);
  fit();

  function reset(x, y) {
    pts = Array.from({ length: N }, (_, i) => ({ x: x + HANDLE.dx, y: y + HANDLE.dy + i * SEG, px: x + HANDLE.dx, py: y + HANDLE.dy + i * SEG }));
    lastTip = null;
  }

  /** Only ever played when the lash lands on the pet. */
  function crackSound(power) {
    if (!sound) return;
    try {
      audio = audio || new AudioContext();
      const len = Math.floor(audio.sampleRate * 0.12);
      const buf = audio.createBuffer(1, len, audio.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 6);
      const src = audio.createBufferSource();
      src.buffer = buf;
      const hp = audio.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 1800;
      const g = audio.createGain();
      g.gain.value = Math.min(0.5, 0.18 + power * 0.1);
      src.connect(hp).connect(g).connect(audio.destination);
      src.start();
    } catch {}
  }

  function burst(x, y, hit) {
    shocks.push({ x, y, t0: performance.now(), hit, dx: vel.x, dy: vel.y });
    for (let i = 0; i < (hit ? 18 : 8); i++) {
      const a = Math.random() * Math.PI * 2;
      const v = (hit ? 3 : 2) + Math.random() * 3;
      sparks.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1, c: hit ? (i % 3 ? '#ffd23b' : '#ffffff') : '#f3e2b8' });
    }
  }

  /** How fast your hand is moving (px/s), over the last SPEED_WINDOW ms of cursor samples. */
  function speedOfHand() {
    const now = performance.now();
    while (handTrack.length > 2 && now - handTrack[0].t > SPEED_WINDOW) handTrack.shift();
    if (handTrack.length < 2) return 0;
    const a = handTrack[0], b = handTrack[handTrack.length - 1];
    if (now - b.t > 60) return 0; // the cursor has stopped
    const dt = (b.t - a.t) / 1000;
    return dt > 0.008 ? Math.hypot(b.x - a.x, b.y - a.y) / dt : 0;
  }

  const ease = (x) => x * x * (3 - 2 * x);

  /**
   * Where each rope point is during a throw, k = 0..1.
   *
   * The lash is laid out in "rope space": a distance along the line from your hand to the pet,
   * and a height off that line. The first `a` of it runs straight out; the rest wraps a circle of
   * radius r (a U) and trails back above itself. Rolling a forward from a0 to the full length
   * moves the U along the lash, the top leg shortening as it goes (that's how a real whip throws
   * its loop), until it's one straight line with the tip on the pet.
   *   0.00 – 0.35  the lash curls from where it hung into the U
   *   0.35 – 1.00  the U rolls out, faster and faster, and snaps straight
   */
  function strikeShape(H, T, k, from) {
    const dx = T.x - H.x, dy = T.y - H.y;
    const D = Math.min(ROPE, Math.hypot(dx, dy) || 1);
    const u = { x: dx / (Math.hypot(dx, dy) || 1), y: dy / (Math.hypot(dx, dy) || 1) };
    let n = { x: u.y, y: -u.x };                       // perpendicular, pointing up the screen
    if (n.y > 0 || (n.y === 0 && n.x * (H.x - innerWidth / 2) < 0)) n = { x: -n.x, y: -n.y };
    const r = ROPE * 0.15;
    const a0 = (ROPE - Math.PI * r) / 2;               // the U's legs start out the same length
    const curl = Math.min(1, k / 0.35);
    const roll = k <= 0.35 ? 0 : Math.pow((k - 0.35) / 0.65, 1.6);
    const a = a0 + (ROPE - a0) * roll;
    const along = D / ROPE;                            // squeeze to the pet's distance
    const tall = 0.55 + 0.45 * along;
    const out = [];
    for (let i = 0; i < N; i++) {
      const l = i * SEG;
      let x, y;
      if (l <= a) { x = l; y = 0; }
      else {
        const th = (l - a) / r;
        if (th <= Math.PI) { x = a + r * Math.sin(th); y = r * (1 - Math.cos(th)); }
        else { x = a - (l - a - Math.PI * r); y = 2 * r; }
      }
      const p = { x: H.x + u.x * x * along + n.x * y * tall, y: H.y + u.y * x * along + n.y * y * tall };
      if (curl < 1 && from[i]) {
        const w = ease(curl);
        p.x = from[i].x + (p.x - from[i].x) * w;
        p.y = from[i].y + (p.y - from[i].y) * w;
      }
      out.push(p);
    }
    return out;
  }

  function step(t) {
    requestAnimationFrame(step);
    const dt = Math.min(0.05, (t - lastT) / 1000);
    lastT = t;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    if (!hand) return;
    if (!pts.length) reset(hand.x, hand.y);

    // Strike: only when the pet is within the lash's reach AND you're swinging, not just
    // hovering near it. The hand's speed comes from timestamped cursor samples, smoothed.
    const handleTip = { x: hand.x + HANDLE.dx, y: hand.y + HANDLE.dy };
    const target = pet ? { x: pet.x + pet.w / 2, y: pet.y + pet.h * 0.62 } : null;
    const reach = ROPE * 0.9;
    const dToPet = target ? Math.hypot(target.x - handleTip.x, target.y - handleTip.y) : Infinity;
    const inRange = dToPet < reach;
    const handSpeed = speedOfHand();
    if (!strike) {
      const was = charge;
      if (handSpeed >= CHARGE_MIN) {
        charge = Math.min(1, charge + dt * (handSpeed / CHARGE_RATE));
        chargeKeptUntil = t + CHARGE_GRACE;
      } else if (t > chargeKeptUntil) {
        charge = Math.max(0, charge - dt * CHARGE_DRAIN);
      }
      if (was < 1 && charge >= 1) fullAt = t;
    }
    const charged = charge >= 1;
    if (handSpeed >= STRIKE_SPEED) { armedUntil = t + ARMED_MS; peakSpeed = Math.max(peakSpeed, handSpeed); }
    else if (t > armedUntil) peakSpeed = 0;
    if (target && !strike && charged && inRange && t <= armedUntil && t - lastStrike > 650) {
      strike = { t0: t, to: target, start: pts.map((p) => ({ x: p.x, y: p.y })), speed: peakSpeed };
      armedUntil = 0;
      charge = 0;
    }
    let shape = null;
    if (strike) shape = strikeShape(handleTip, strike.to, Math.min(1, (t - strike.t0) / STRIKE_MS), strike.start);

    // Verlet rope: the first point is the end of the handle, the rest swing under gravity.
    const p0 = pts[0];
    p0.px = p0.x; p0.py = p0.y;
    p0.x = handleTip.x; p0.y = handleTip.y;
    for (let i = 1; i < N; i++) {
      const p = pts[i];
      const vx = (p.x - p.px) * 0.985, vy = (p.y - p.py) * 0.985 + 0.55;
      p.px = p.x; p.py = p.y;
      p.x += vx; p.y += vy;
    }
    for (let k = 0; k < 8; k++) {
      for (let i = 1; i < N; i++) {
        const a = pts[i - 1], b = pts[i];
        const dx = b.x - a.x, dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 0.001;
        const diff = (dist - SEG) / dist;
        if (i === 1) { b.x -= dx * diff; b.y -= dy * diff; }
        else { a.x += dx * diff * 0.5; a.y += dy * diff * 0.5; b.x -= dx * diff * 0.5; b.y -= dy * diff * 0.5; }
      }
      pts[0].x = handleTip.x; pts[0].y = handleTip.y;
    }
    if (shape) {
      // The throw is choreographed: every point follows the curl / roll-out shape. Keep the
      // previous positions with it so the rope doesn't fling itself when the throw ends.
      for (let i = 1; i < N; i++) {
        pts[i].px = pts[i].x; pts[i].py = pts[i].y;
        pts[i].x = shape[i].x; pts[i].y = shape[i].y;
      }
    }

    const tip = pts[N - 1];
    const tipSpeed = lastTip && dt > 0 ? Math.hypot(tip.x - lastTip.x, tip.y - lastTip.y) / dt : 0;
    if (lastTip && dt > 0) vel = { x: (tip.x - lastTip.x) / dt, y: (tip.y - lastTip.y) / dt };
    const land = (speed) => {
      burst(tip.x, tip.y, true);
      crackSound(1.4);
      window.pet.whipHit({ speed: Math.round(speed) });
      lastStrike = t;
    };
    if (strike && t - strike.t0 >= STRIKE_MS) {
      // The lash snapped out straight onto the pet.
      land(Math.max(CRACK_SPEED, strike.speed * 2));
      for (let i = 1; i < N; i++) { pts[i].px = pts[i].x; pts[i].py = pts[i].y; }
      tip.px = tip.x + (tip.x - handleTip.x) * 0.12; // a little recoil
      tip.py = tip.y + 6;
      strike = null;
    } else if (!strike && lastTip && dt > 0) {
      // A fast snap of your own: counts only if the tip is on the pet; elsewhere it's a silent puff.
      const speed = tipSpeed;
      if (speed > CRACK_SPEED && t - lastCrack > 280) {
        lastCrack = t;
        const onPet = pet && tip.x > pet.x - 8 && tip.x < pet.x + pet.w + 8 && tip.y > pet.y - 8 && tip.y < pet.y + pet.h + 8;
        if (onPet && charged && t - lastStrike > 300) { charge = 0; land(speed); }
        else burst(tip.x, tip.y, false);
      }
    }
    lastTip = { x: tip.x, y: tip.y };

    // Whiplash: ghost copies of the lash trail behind a fast swing.
    const fast = tipSpeed > 450 || !!strike;
    trail.push(pts.filter((_, i) => i % 2 === 0 || i === N - 1).map((p) => ({ x: p.x, y: p.y })));
    if (trail.length > 7) trail.shift();
    if (!fast && trail.length) trail.splice(0, 2);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    trail.forEach((shape, k) => {
      const a = (0.05 + 0.2 * (k / trail.length)) * Math.min(1, tipSpeed / 1500 + (strike ? 0.6 : 0));
      if (a < 0.02) return;
      ctx.strokeStyle = `rgba(255, 236, 200, ${a})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      shape.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
    });

    // Draw: handle, then the lash tapering to a light cracker at the tip.
    ctx.strokeStyle = '#3d2412';
    ctx.lineWidth = 7;
    ctx.beginPath(); ctx.moveTo(hand.x + 3, hand.y + 4); ctx.lineTo(p0.x, p0.y); ctx.stroke();
    ctx.strokeStyle = '#7a4a26';
    ctx.lineWidth = 5;
    ctx.beginPath(); ctx.moveTo(hand.x + 3, hand.y + 4); ctx.lineTo(p0.x, p0.y); ctx.stroke();
    ctx.strokeStyle = '#d9a35c';
    ctx.lineWidth = 2;
    for (let s = 0.25; s < 0.9; s += 0.22) {
      const x = hand.x + 3 + (p0.x - hand.x - 3) * s, y = hand.y + 4 + (p0.y - hand.y - 4) * s;
      ctx.beginPath(); ctx.moveTo(x - 2, y + 2); ctx.lineTo(x + 2, y - 2); ctx.stroke();
    }
    for (let i = 1; i < N; i++) {
      const a = pts[i - 1], b = pts[i];
      ctx.strokeStyle = i > N - 3 ? '#e9cf98' : '#8a5a2b';
      ctx.lineWidth = Math.max(1.2, 3.6 - (i / N) * 2.6);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }

    // Speed lines streaming off the tip while it flies.
    if (tipSpeed > 900) {
      const len = Math.hypot(vel.x, vel.y) || 1;
      const ux = -vel.x / len, uy = -vel.y / len; // pointing back along the swing
      const k = Math.min(1, (tipSpeed - 900) / 1600);
      ctx.strokeStyle = `rgba(255, 255, 255, ${0.25 + 0.45 * k})`;
      ctx.lineWidth = 1.5;
      for (const off of [-6, 0, 6]) {
        const ox = -uy * off, oy = ux * off;
        const l = 14 + 26 * k - Math.abs(off);
        ctx.beginPath();
        ctx.moveTo(tip.x + ox + ux * 6, tip.y + oy + uy * 6);
        ctx.lineTo(tip.x + ox + ux * (6 + l), tip.y + oy + uy * (6 + l));
        ctx.stroke();
      }
    }

    // Cracks: a shockwave ring, and on a hit a bright jagged snap streak.
    for (let i = shocks.length - 1; i >= 0; i--) {
      const sh = shocks[i];
      const age = (t - sh.t0) / (sh.hit ? 380 : 260);
      if (age >= 1) { shocks.splice(i, 1); continue; }
      ctx.strokeStyle = `rgba(255, 250, 230, ${(1 - age) * (sh.hit ? 0.9 : 0.35)})`;
      ctx.lineWidth = sh.hit ? 2.5 : 1.5;
      ctx.beginPath();
      ctx.arc(sh.x, sh.y, (sh.hit ? 6 : 3) + age * (sh.hit ? 46 : 18), 0, Math.PI * 2);
      ctx.stroke();
      if (sh.hit && age < 0.45) {
        const len = Math.hypot(sh.dx, sh.dy) || 1;
        const ux = sh.dx / len || 1, uy = sh.dy / len;
        ctx.strokeStyle = `rgba(255, 246, 200, ${1 - age / 0.45})`;
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(sh.x, sh.y);
        for (let j = 1; j <= 5; j++) {
          const jit = (j % 2 ? 1 : -1) * 5;
          ctx.lineTo(sh.x + ux * j * 9 - uy * jit, sh.y + uy * j * 9 + ux * jit);
        }
        ctx.stroke();
      }
    }

    // The charge: a ring around your hand that fills as you wind up, then glows and pulses
    // (and the lash crackles) once it's full and ready to throw.
    if (charge > 0.01 || strike) {
      const cx = hand.x + 3, cy = hand.y + 4, R = 15;
      const full = charge >= 1;
      const pulse = full ? 0.5 + 0.5 * Math.sin(t / 70) : 0;
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
      ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = full ? `rgba(255, 236, 90, ${0.75 + 0.25 * pulse})` : `hsl(${30 + 25 * charge}, 95%, ${55 + 10 * charge}%)`;
      ctx.lineWidth = full ? 3 + pulse * 1.5 : 3;
      ctx.beginPath(); ctx.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, charge)); ctx.stroke();
      if (full) {
        const flash = Math.max(0, 1 - (t - fullAt) / 300);
        if (flash > 0) {
          ctx.strokeStyle = `rgba(255, 250, 220, ${flash})`;
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(cx, cy, R + (1 - flash) * 14, 0, Math.PI * 2); ctx.stroke();
        }
        if (Math.random() < 0.35) {
          const p = pts[2 + Math.floor(Math.random() * (N - 2))];
          sparks.push({ x: p.x, y: p.y, vx: (Math.random() - 0.5) * 1.5, vy: -Math.random() * 1.5, life: 0.6, c: Math.random() < 0.5 ? '#ffe45a' : '#ffffff' });
        }
      }
    }

    // Sparks from a crack.
    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i];
      s.x += s.vx; s.y += s.vy; s.vy += 0.15; s.life -= 0.045;
      if (s.life <= 0) { sparks.splice(i, 1); continue; }
      ctx.globalAlpha = s.life;
      ctx.fillStyle = s.c;
      ctx.fillRect(Math.round(s.x), Math.round(s.y), 3, 3);
      ctx.globalAlpha = 1;
    }
  }
  requestAnimationFrame(step);

  window.pet.on('whip:frame', (f) => {
    if (!hand) reset(f.x, f.y);
    hand = { x: f.x, y: f.y };
    handTrack.push({ x: f.x, y: f.y, t: performance.now() });
    if (handTrack.length > 64) handTrack.shift();
    pet = f.pet;
    sound = f.sound !== false;
  });
  window.pet.on('whip:reset', () => { hand = null; pts = []; strike = null; trail.length = 0; shocks.length = 0; handTrack.length = 0; armedUntil = 0; charge = 0; });
})();
