/* ==========================================================================
 * assets/fx.js —— 数据大屏专用「零依赖特效库」
 *
 * 面向投屏（16:9、深色底 #0b1020、纯平设计）的仪式感瞬间：抽奖开奖、
 * 抢答冠军、抽签完成。为做到「零依赖、无外部资源」，视觉全部走 Canvas 2D，
 * 音效全部用 Web Audio API 现场合成，不引任何字体/图片/CDN。
 *
 * 两条铁律（这个项目已经吃过「特效代码抛错把主流程带崩」的亏）：
 *   1) 任何方法在任何环境下都绝不抛异常：所有对外接口都用 safe() 包一层
 *      try/catch，内部再各自兜底。canvas 拿不到 2d、元素为 null、参数缺失，
 *      都只是「这个特效没放出来」，绝不影响大屏渲染。
 *   2) Web Audio 懒初始化：AudioContext 只在第一次真正要发声时创建（浏览器
 *      自动播放策略要求）；创建后若处于 suspended 一律尝试 resume()；老浏览
 *      器根本没有 AudioContext 时，audio.failed 置真，所有音频方法静默降级。
 *
 * 对外只挂一个全局：window.FX。函数名固定，别自创。
 * ==========================================================================*/
(function (global) {
  'use strict';

  /* ---------- 兜底包装：把异常吞成 console.warn，绝不外抛 ---------- */
  /* 大屏不能因为一个彩带动画挂掉，所以对外每个方法都套 safe()。
     用 console.warn 而不是静默，是为了现场出问题时能在控制台看到线索。 */
  function safe(fn) {
    return function () {
      try {
        return fn.apply(this, arguments);
      } catch (e) {
        try {
          if (global.console && global.console.warn) global.console.warn('[FX] 已忽略异常', (fn && fn.name) || '', e);
        } catch (_) { /* 连 console 都没有就彻底静默 */ }
        return undefined;
      }
    };
  }

  /* ---------- 环境探测与基础工具（老浏览器缺什么都能跑） ---------- */
  var doc = global.document;

  /* rAF：缺失时用 setTimeout 兜底，保证动画在极老环境也不至于完全不放 */
  var raf = global.requestAnimationFrame || global.webkitRequestAnimationFrame ||
    function (cb) { return global.setTimeout(function () { cb(nowMs()); }, 16); };
  var caf = global.cancelAnimationFrame || global.webkitCancelAnimationFrame ||
    function (id) { return global.clearTimeout(id); };

  /* 高精度时间；没有 performance 就退回 Date.now，统一返回「毫秒」 */
  function nowMs() {
    try {
      if (global.performance && global.performance.now) return global.performance.now();
    } catch (e) { }
    return Date.now();
  }
  function dpr() {
    var d = global.devicePixelRatio || 1;
    return d > 2 ? 2 : d; // 投屏/4K 上限 2，省像素填充
  }
  function view() {
    return { w: global.innerWidth || 1280, h: global.innerHeight || 720 };
  }
  function num(v, def) { var n = Number(v); return isFinite(n) ? n : def; }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function rand(a, b) { return a + Math.random() * (b - a); }

  /* ---------- 颜色：优先读设计变量，读不到回退硬编码 ---------- */
  /* 大屏的配色来自 :root 里的 CSS 变量。这里逐个读，非空且像颜色才用，
     否则回退到与 app.css 一致的默认值，保证脱离那套样式也能看。 */
  var FALLBACK = {
    accent: '#3d7bff', good: '#21c98a', warn: '#ffb020',
    bad: '#ff5c7a', gold: '#ffd166', purple: '#9b6bff',
  };
  var COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\)|[a-zA-Z]+)$/;

  function cssVar(name, fallback) {
    try {
      var root = doc && doc.documentElement;
      if (root && global.getComputedStyle) {
        var v = global.getComputedStyle(root).getPropertyValue(name);
        v = (v || '').trim();
        if (v && COLOR_RE.test(v)) return v;
      }
    } catch (e) { }
    return fallback;
  }

  /* 彩带默认调色板：5 个设计变量色 + 紫色点缀，读不到变量则全回退 */
  function palette() {
    return [
      cssVar('--accent', FALLBACK.accent),
      cssVar('--good', FALLBACK.good),
      cssVar('--warn', FALLBACK.warn),
      cssVar('--bad', FALLBACK.bad),
      cssVar('--gold', FALLBACK.gold),
      FALLBACK.purple,
    ];
  }

  /* 把颜色解析成 {r,g,b}，只认 #hex；解析不了返回 null（正反面就同色） */
  function toRgb(c) {
    if (typeof c !== 'string') return null;
    c = c.trim();
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c);
    if (!m) return null;
    var hex = m[1];
    if (hex.length === 3) hex = hex.split('').map(function (x) { return x + x; }).join('');
    var n = parseInt(hex, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  /* 生成「背面色」：朝白色混合一定比例，模拟纸片翻面时的受光差 */
  function faceBack(c) {
    var rgb = toRgb(c);
    if (!rgb) return c; // 非 hex（如 rgb()/hsl()/命名色）就不变色，同色翻面
    var t = 0.45;
    var r = Math.round(rgb.r + (255 - rgb.r) * t);
    var g = Math.round(rgb.g + (255 - rgb.g) * t);
    var b = Math.round(rgb.b + (255 - rgb.b) * t);
    return 'rgb(' + r + ',' + g + ',' + b + ')';
  }

  /* ---------- 注入样式（pulse / flash 的 keyframes 用，只注入一次） ---------- */
  /* 需求明确要求 pulse 用注入 <style> 的 keyframes。这里集中注入两块动画，
     以及 flash 复用的一次性遮罩层样式。head/body 都拿不到就跳过（降级）。 */
  var styleInjected = false;
  function injectStyle() {
    if (styleInjected) return true;
    try {
      if (!doc || !doc.createElement) return false;
      var s = doc.createElement('style');
      s.setAttribute('type', 'text/css');
      s.setAttribute('data-fx', '1');
      s.textContent = [
        /* 整屏光晕遮罩：屏幕混合让深色底上的高光更亮，不遮挡内容 */
        '.fx-flash{position:fixed;inset:0;pointer-events:none;z-index:65;opacity:0;mix-blend-mode:screen;}',
        '@keyframes fx-flash{0%{opacity:0}18%{opacity:1}100%{opacity:0}}',
        /* 高潮脉冲：缩放 + 金色发光（drop-shadow），时长用变量传入 */
        '.fx-pulse{animation:fx-pulse var(--fx-pulse-dur,600ms) cubic-bezier(.2,.8,.2,1) 1;}',
        '@keyframes fx-pulse{',
        '  0%{transform:scale(1);filter:drop-shadow(0 0 0 rgba(255,209,102,0)) brightness(1)}',
        '  35%{transform:scale(1.08);filter:drop-shadow(0 0 20px rgba(255,209,102,.9)) brightness(1.28)}',
        '  100%{transform:scale(1);filter:drop-shadow(0 0 0 rgba(255,209,102,0)) brightness(1)}',
        '}',
      ].join('\n');
      (doc.head || doc.body || doc.documentElement).appendChild(s);
      styleInjected = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  /* ==========================================================================
   * 音频引擎 —— Web Audio 合成，全部懒初始化
   * ==========================================================================*/
  var audio = {
    ctx: null,        // AudioContext：第一次发声才 new
    master: null,     // 总音量节点（静音/音量都调它）
    failed: false,    // AudioContext 不可用 → 永久静默降级
    unlocked: false,  // 是否已挂「用户手势解锁」监听
  };
  var aState = { muted: false, volume: 0.8 }; // 静音状态只存内存（环境不支持 localStorage）

  /* 确保有可用的 ctx：首次创建、之后每次调用都尝试从 suspended 唤醒。
     返回 null 表示本环境发不了声，调用方必须自己判空后静默返回。 */
  function ensureCtx() {
    if (audio.failed) return null;
    if (audio.ctx) {
      resumeCtx();
      return audio.ctx;
    }
    var AC = global.AudioContext || global.webkitAudioContext;
    if (!AC) { audio.failed = true; return null; } // 老浏览器：彻底没有 Web Audio
    try {
      audio.ctx = new AC();
      audio.master = audio.ctx.createGain();
      audio.master.gain.value = aState.muted ? 0 : aState.volume;
      audio.master.connect(audio.ctx.destination);
    } catch (e) {
      audio.failed = true;
      audio.ctx = null;
      audio.master = null;
      return null;
    }
    resumeCtx();
    return audio.ctx;
  }

  /* 自动播放策略：新建的 ctx 常是 suspended，必须在发声前 resume */
  function resumeCtx() {
    try {
      if (audio.ctx && audio.ctx.state === 'suspended' && audio.ctx.resume) {
        var p = audio.ctx.resume();
        if (p && p.catch) p.catch(function () { }); // resume 需要手势、可能被拒，忽略即可
      }
    } catch (e) { }
  }

  /* 挂一次「用户手势解锁」：只 resume 已存在的 ctx，绝不提前创建它
     （需求：AudioContext 只能在第一次真正发声时创建）。 */
  function bindUnlock() {
    if (audio.unlocked || !global.addEventListener) return;
    audio.unlocked = true;
    var unlock = function () { resumeCtx(); };
    ['pointerdown', 'touchstart', 'keydown', 'click'].forEach(function (ev) {
      try { global.addEventListener(ev, unlock, { passive: true }); } catch (e) { }
    });
  }

  /* 单个振荡器音：给包络（快起 + 指数衰减到接近 0），可选频率滑动 glide */
  function playTone(o) {
    var c = ensureCtx();
    if (!c) return;
    try {
      var t = num(o.when, c.currentTime);
      var dur = Math.max(0.01, num(o.dur, 0.2));
      var peak = clamp(num(o.gain, 0.28), 0.0001, 1);
      var atk = clamp(num(o.attack, 0.005), 0.001, dur);
      var osc = c.createOscillator();
      var g = c.createGain();
      osc.type = o.type || 'sine';
      var f0 = Math.max(20, num(o.freq, 440));
      osc.frequency.setValueAtTime(f0, t);
      if (o.glide != null) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, num(o.glide, f0)), t + dur);
      }
      // exponentialRamp 到不了 0，用 0.0001 兜住，收尾听感自然
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peak, t + atk);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g);
      g.connect(audio.master);
      osc.start(t);
      osc.stop(t + dur + 0.03);
    } catch (e) { }
  }

  /* 白噪声：经带通/高通滤波 + 可选频率扫频，做「嗒」「呼」「闪光尾」等 */
  function playNoise(o) {
    var c = ensureCtx();
    if (!c) return;
    try {
      var t = num(o.when, c.currentTime);
      var dur = Math.max(0.01, num(o.dur, 0.2));
      var peak = clamp(num(o.gain, 0.16), 0.0001, 1);
      var atk = clamp(num(o.attack, 0.02), 0.001, dur);
      var len = Math.max(1, Math.ceil(c.sampleRate * dur));
      var buf = c.createBuffer(1, len, c.sampleRate);
      var data = buf.getChannelData(0);
      for (var i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      var src = c.createBufferSource();
      src.buffer = buf;
      var f = c.createBiquadFilter();
      f.type = o.filter || 'bandpass';
      f.Q.value = clamp(num(o.q, 1), 0.0001, 20);
      var baseF = clamp(num(o.freq, 1000), 40, 20000);
      f.frequency.setValueAtTime(baseF, t);
      if (o.sweep) f.frequency.exponentialRampToValueAtTime(clamp(num(o.sweep, baseF), 40, 20000), t + dur);
      var g = c.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peak, t + atk);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(f); f.connect(g); g.connect(audio.master);
      src.start(t); src.stop(t + dur + 0.03);
    } catch (e) { }
  }

  /* ---------- 具体音效 ---------- */

  /* tick：抽奖滚名时的「嗒」单音——短促、清脆、不刺耳。
     用三角波（比方波柔）+ 一点点高通噪声做敲击头音，50ms 内收干净。 */
  function _tick() {
    bindUnlock();
    var c = ensureCtx();
    if (!c) return;
    var t = c.currentTime;
    playTone({ when: t, dur: 0.05, freq: 1500, type: 'triangle', gain: 0.16, attack: 0.002 });
    playNoise({ when: t, dur: 0.04, freq: 2200, filter: 'highpass', q: 0.7, gain: 0.07, attack: 0.001 });
  }

  /* drum：开奖前 3-2-1 的连续鼓点。默认 3 声，最后一声音高更高、更长，
     形成「要开了」的落点提示。kick 用正弦下滑 + 低频噪声。 */
  function _drum(times, intervalMs) {
    bindUnlock();
    var c = ensureCtx();
    if (!c) return;
    var n = clamp(Math.round(num(times, 3)), 1, 12);
    var gap = clamp(num(intervalMs, 700), 80, 3000) / 1000;
    var base = c.currentTime + 0.01;
    for (var i = 0; i < n; i++) {
      var isLast = (i === n - 1);
      var t = base + i * gap;
      var f = isLast ? 200 : 120;                 // 最后一声音高抬高
      playTone({ when: t, dur: isLast ? 0.3 : 0.2, freq: f, glide: f * 0.5, type: 'sine', gain: 0.5, attack: 0.002 });
      playNoise({ when: t, dur: 0.05, freq: isLast ? 1000 : 520, filter: 'bandpass', q: 1, gain: 0.12, attack: 0.001 });
    }
  }

  /* win：中奖和弦——C 大调琶音到八度，明亮有解决感，约 1.2 秒。
     多音叠进 + 长衰减，营造「中了」的高潮。 */
  function _win() {
    bindUnlock();
    var c = ensureCtx();
    if (!c) return;
    var t0 = c.currentTime + 0.01;
    var notes = [523.25, 659.25, 783.99, 1046.5];  // C5 E5 G5 C6
    playNoise({ when: t0, dur: 0.12, freq: 3000, filter: 'highpass', q: 0.5, gain: 0.06, attack: 0.01 }); // 起始闪粉
    for (var i = 0; i < notes.length; i++) {
      var t = t0 + i * 0.07;
      playTone({ when: t, dur: 1.2, freq: notes[i], type: 'triangle', gain: 0.2, attack: 0.012 });
      playTone({ when: t, dur: 1.0, freq: notes[i] * 2, type: 'sine', gain: 0.08, attack: 0.02 }); // 八度泛音增亮
    }
  }

  /* whoosh：翻页/切换课件的轻扫音——噪声带通由低扫到高，0.4 秒。 */
  function _whoosh() {
    bindUnlock();
    var c = ensureCtx();
    if (!c) return;
    playNoise({ when: c.currentTime, dur: 0.4, freq: 260, sweep: 3200, filter: 'bandpass', q: 0.8, gain: 0.16, attack: 0.12 });
  }

  /* chime：抢答冠军/抽签完成的清亮提示音——两记上升的铃（E6→B6），
     正弦长衰减 + 二次泛音，短促干净，和 win 的和弦区分开。 */
  function _chime() {
    bindUnlock();
    var c = ensureCtx();
    if (!c) return;
    var t0 = c.currentTime + 0.01;
    var bells = [1318.5, 1975.5]; // E6, B6
    for (var i = 0; i < bells.length; i++) {
      var t = t0 + i * 0.14;
      playTone({ when: t, dur: 0.8, freq: bells[i], type: 'sine', gain: 0.16, attack: 0.005 });
      playTone({ when: t, dur: 0.5, freq: bells[i] * 2.76, type: 'sine', gain: 0.05, attack: 0.005 }); // 铃的金属泛音
    }
  }

  /* ==========================================================================
   * 彩带引擎 —— 全屏 canvas + 粒子系统
   * ==========================================================================*/
  var cCanvas = null;   // 复用同一个全屏 canvas
  var cCtx = null;
  var parts = [];       // 活跃粒子
  var emitter = null;   // 进行中的持续喷发（confetti 用），null 表示只靠现有粒子收尾
  var loopId = 0;       // rAF handle
  var running = false;
  var lastTs = 0;
  var hardStop = 0;     // 兜底超时，防粒子因故滞留导致循环空转
  var sizeBound = false;
  var MAX_PARTS = 600;  // 粒子数上限：超出直接丢弃新的喷发请求，保护帧率

  /* 创建/复用全屏 canvas。注意 z-index 取 70：高于大屏内容(≤60)、低于弹层/入场门(80)，
     且 pointer-events:none —— 特效层永不拦截按钮点击。 */
  function ensureCanvas() {
    if (!doc || !doc.createElement) return null;
    if (cCanvas && cCtx) return cCtx;
    try {
      cCanvas = doc.createElement('canvas');
      cCanvas.className = 'fx-confetti-layer';
      cCanvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:70;display:none;';
      var b = doc.body || doc.documentElement;
      if (!b || !b.appendChild) { cCanvas = null; return null; }
      b.appendChild(cCanvas);
      cCtx = cCanvas.getContext('2d');
    } catch (e) {
      cCanvas = null; cCtx = null;
      return null;
    }
    if (!cCtx) return null; // 2d 拿不到（极端环境）→ 静默放弃彩带
    if (!sizeBound && global.addEventListener) {
      sizeBound = true;
      global.addEventListener('resize', function () { try { sizeCanvas(); } catch (e) { } });
    }
    sizeCanvas();
    return cCtx;
  }

  /* 按视口 + DPR 设像素尺寸，并把变换缩放到「CSS 像素」坐标系，
     这样所有物理数值都用人眼理解的 px，不用管设备像素比。 */
  function sizeCanvas() {
    if (!cCanvas || !cCtx) return;
    var v = view();
    var d = dpr();
    cCanvas.width = Math.round(v.w * d);
    cCanvas.height = Math.round(v.h * d);
    try { cCtx.setTransform(d, 0, 0, d, 0, 0); } catch (e) { }
  }

  /* 造一个彩带粒子：矩形小片 + 旋转 + 3D 翻面 + 空气阻力 + 落地淡出所需的字段 */
  function makeParticle(x, y, o) {
    var cols = o.colors;
    var c0 = cols[(Math.random() * cols.length) | 0];
    var p = {
      x: x, y: y,
      vx: 0, vy: 0,
      w: rand(6, 13), h: 0,
      angle: rand(0, Math.PI * 2), va: rand(-9, 9),        // 面内旋转
      tilt: rand(0, Math.PI * 2), tiltVa: rand(-8, 8),     // 绕横轴的翻面相位
      c0: c0, c1: faceBack(c0),                            // 正/反面颜色
      drag: rand(0.6, 1.5),                                // 空气阻力系数（每秒）
      flut: rand(5, 11), flutAmp: rand(20, 60), phase: rand(0, 6.28), // 左右飘动
      age: 0, maxAge: rand(2.6, 4.4),                     // 存活上限（秒），到点淡出
    };
    p.h = p.w * rand(0.35, 0.6);
    // 速度：按喷发方向 ± spread 锥形，power 给初速大小（px/s）
    var ang = o.dir + rand(-0.5, 0.5) * o.spread;
    var sp = o.power * rand(0.55, 1.1);
    p.vx = Math.cos(ang) * sp;
    p.vy = Math.sin(ang) * sp;
    return p;
  }

  /* 喷发 n 个粒子（受 MAX_PARTS 上限保护，超出丢弃） */
  function emit(x, y, n, o) {
    if (!(n > 0)) return;
    var room = MAX_PARTS - parts.length;
    if (room <= 0) return; // 已达上限：丢弃新请求，不做排队
    var take = Math.min(Math.round(n), room);
    for (var i = 0; i < take; i++) parts.push(makeParticle(x, y, o));
  }

  /* 每帧物理更新：重力 + 空气阻力 + 位移 + 旋转/翻面 + 飘动，并回收该消失的粒子 */
  function step(dt) {
    var v = view();
    for (var i = parts.length - 1; i >= 0; i--) {
      var p = parts[i];
      p.age += dt;
      p.vy += emitter ? emitter.gravity : 900;        // 重力（px/s^2）
      var k = 1 - p.drag * dt;                         // 空气阻力：速度按比例衰减
      k = k < 0 ? 0 : k;
      p.vx *= k; p.vy *= k;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.x += Math.sin(p.age * p.flut + p.phase) * p.flutAmp * dt; // 纸片左右打飘
      p.angle += p.va * dt;
      p.tilt += p.tiltVa * dt;
      // 出屏底部 / 超存活时间 → 回收
      if (p.y > v.h + 90 || p.age > p.maxAge) parts.splice(i, 1);
    }
  }

  /* 逐粒子绘制：矩形 + 面内旋转 + 用 cos(tilt) 压缩高度伪造翻面，
     cos 变号即切换到背面色 —— 这就是「正反面颜色变化」的来源。 */
  function draw() {
    var v = view();
    cCtx.clearRect(0, 0, v.w, v.h);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      // 三段淡入淡出：出场淡入、临近存活上限淡出、接近底部再淡出
      var fadeIn = Math.min(1, p.age / 0.06);
      var lifeOut = clamp((p.maxAge - p.age) / 0.5, 0, 1);
      var edgeOut = clamp((v.h + 30 - p.y) / 120, 0, 1);
      var alpha = fadeIn * lifeOut * edgeOut;
      if (alpha <= 0.01) continue;
      var cs = Math.cos(p.tilt);
      cCtx.save();
      cCtx.globalAlpha = alpha;
      cCtx.translate(p.x, p.y);
      cCtx.rotate(p.angle);
      cCtx.scale(1, cs >= 0 ? Math.max(cs, 0.05) : Math.min(cs, -0.05)); // 翻到背面仍保留厚度
      cCtx.fillStyle = cs >= 0 ? p.c0 : p.c1;                              // 正面 or 反面
      cCtx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      cCtx.restore();
    }
  }

  /* 主循环：dt 钳到 50ms 防切标签页回来时「穿模」；document.hidden 时停循环省电，
     靠 visibilitychange 在重新可见时接着跑。 */
  function frame(ts) {
    if (!running) return;
    if (doc && doc.hidden) { running = false; loopId = 0; return; } // 不可见：直接收摊，不再 rAF
    var dt = (ts - lastTs) / 1000;
    lastTs = ts;
    if (!(dt > 0)) dt = 0.016;
    if (dt > 0.05) dt = 0.05;
    try {
      // 持续喷发（confetti）：在 duration 内按帧补发，发完清空 emitter
      if (emitter) {
        emitter.elapsed += dt * 1000;
        if (emitter.remaining > 0 && emitter.elapsed <= emitter.duration) {
          var q = Math.min(emitter.perFrame, emitter.remaining);
          emit(emitter.x, emitter.y, q, emitter.opts);
          emitter.remaining -= q;
        }
        if (emitter.remaining <= 0 && emitter.elapsed > emitter.duration) emitter = null;
      }
      step(dt);
      draw();
    } catch (e) {
      // 循环里任何意外都终止动画而非冒泡——大屏绝不为特效崩
      try { stopAll(); } catch (_) { }
      return;
    }
    if (!emitter && parts.length === 0) { finish(); return; } // 全部落地 → 收尾
    loopId = raf(frame);
  }

  function startLoop() {
    if (running) return;
    running = true;
    lastTs = nowMs();
    loopId = raf(frame);
  }

  /* 正常收尾：清粒子、藏 canvas、停循环 */
  function finish() {
    parts.length = 0;
    emitter = null;
    running = false;
    loopId = 0;
    if (hardStop) { clearTimeout(hardStop); hardStop = 0; }
    if (cCanvas) cCanvas.style.display = 'none';
  }

  /* 强制中止（stopConfetti / 出错时）：不淡出，直接清空并隐藏 */
  function stopAll() {
    running = false;
    if (loopId) { try { caf(loopId); } catch (e) { } loopId = 0; }
    parts.length = 0;
    emitter = null;
    if (hardStop) { clearTimeout(hardStop); hardStop = 0; }
    if (cCanvas) {
      try { cCtx && cCtx.clearRect(0, 0, view().w, view().h); } catch (e) { }
      cCanvas.style.display = 'none';
    }
  }

  /* 用户手势/标签页恢复：重新可见且还有活儿没干完，就接着跑 */
  if (global.addEventListener) {
    try {
      global.addEventListener('visibilitychange', function () {
        try {
          if (doc && doc.hidden) return;
          if (!running && (parts.length > 0 || emitter)) startLoop();
        } catch (e) { }
      });
    } catch (e) { }
  }

  /* confetti 的喷发参数归一：把用户给的 spread/power/gravity 等整理成内部量 */
  function buildEmitOpts(o) {
    o = o || {};
    var cols = Array.isArray(o.colors) && o.colors.length ? o.colors : palette();
    var spreadDeg = num(o.spread, 360);
    return {
      colors: cols,
      spread: clamp(spreadDeg, 5, 360) * Math.PI / 180,
      power: clamp(num(o.power, 620), 60, 3000),      // 初速 px/s
      gravity: clamp(num(o.gravity, 900), 0, 4000),   // 重力 px/s^2
    };
  }

  /* ---------- 对外：撒彩带 ---------- */
  /* 默认从画面中心向四周「爆开」再受重力下坠，最贴抽奖开奖的仪式感。
     origin 可指定喷发点 {x,y}（CSS px）。动画放完自动清粒子并隐藏 canvas。 */
  function _confetti(opts) {
    opts = opts || {};
    var ctx = ensureCanvas();
    if (!ctx) return; // canvas/2d 不可用 → 静默返回
    if (cCanvas.style.display === 'none') cCanvas.style.display = 'block';
    var v = view();
    var org = opts.origin || {};
    var ox = num(org.x, v.w / 2);
    var oy = num(org.y, v.h * 0.42);
    var eo = buildEmitOpts(opts);
    var count = clamp(Math.round(num(opts.count, 180)), 1, MAX_PARTS);
    var duration = clamp(num(opts.duration, 1300), 120, 8000);
    var perFrame = Math.max(2, Math.ceil(count / Math.max(1, (duration / 1000) * 60)));
    emitter = {
      x: ox, y: oy, opts: eo, gravity: eo.gravity,
      remaining: count, perFrame: perFrame, duration: duration, elapsed: -1, // elapsed=-1 → 首帧必发一批
    };
    // 兜底：万一有粒子卡在循环里，最迟 (duration+8s) 强制停，不空转耗电
    if (hardStop) clearTimeout(hardStop);
    hardStop = setTimeout(function () { try { stopAll(); } catch (e) { } }, duration + 8000);
    startLoop();
  }

  /* ---------- 对外：从坐标炸一小簇（单个中奖卡片出现时用） ---------- */
  function _burst(x, y, opts) {
    opts = opts || {};
    var ctx = ensureCanvas();
    if (!ctx) return;
    if (cCanvas.style.display === 'none') cCanvas.style.display = 'block';
    var v = view();
    var ox = num(x, v.w / 2);
    var oy = num(y, v.h / 2);
    var eo = buildEmitOpts(Object.assign({}, opts, {
      // 小簇：更散的锥形、更快衰减，默认给个偏低的重力和短喷发
      spread: num(opts.spread, 360),
      power: num(opts.power, 460),
    }));
    var count = clamp(Math.round(num(opts.count, 20)), 1, 80);
    emit(ox, oy, count, eo);
    if (hardStop) clearTimeout(hardStop);
    hardStop = setTimeout(function () { try { stopAll(); } catch (e) { } }, 8000);
    startLoop();
  }

  /* ---------- 对外：立刻停彩带（切视图时调） ---------- */
  function _stopConfetti() {
    try { stopAll(); } catch (e) { }
  }

  /* ---------- 对外：整屏一次极短光晕脉冲（暗场聚焦） ---------- */
  function _flash(ms, color) {
    var dur = clamp(num(ms, 240), 60, 2000);
    if (!injectStyle() || !doc || !doc.createElement) return;
    var col = (typeof color === 'string' && color) ? color : 'rgba(255,209,102,.85)';
    var el = _flash.el;
    if (!el) {
      el = doc.createElement('div');
      el.className = 'fx-flash';
      var b = doc.body || doc.documentElement;
      if (!b || !b.appendChild) return;
      b.appendChild(el);
      _flash.el = el;
    }
    // 径向渐变做中心光晕，screen 混合让深色底更透亮（pointer-events:none 不拦截）
    el.style.background = 'radial-gradient(circle at 50% 45%, ' + col + ' 0%, rgba(0,0,0,0) 62%)';
    el.style.animation = 'none';
    void el.offsetWidth; // 强制重排以重启动画
    el.style.animation = 'fx-flash ' + dur + 'ms ease-out 1';
    setTimeout(function () { try { el.style.animation = 'none'; el.style.background = ''; } catch (e) { } }, dur + 60);
  }
  _flash.el = null;

  /* ---------- 对外：给 DOM 元素来一次「缩放 + 发光」高潮 ---------- */
  /* 用注入的 keyframes + 临时 class 实现；动画结束（animationend）移除 class，
     再加一层 setTimeout 兜底，防止某些环境不触发 animationend 导致 class 常驻。 */
  function _pulse(el, ms) {
    if (!el || !el.classList) return; // 元素缺失/非 DOM → 静默
    if (!injectStyle()) return;
    var dur = clamp(num(ms, 620), 100, 4000);
    try { el.style.setProperty('--fx-pulse-dur', dur + 'ms'); } catch (e) { }
    el.classList.remove('fx-pulse');
    void el.offsetWidth; // 重启动画
    el.classList.add('fx-pulse');
    var done = function () {
      try { el.classList.remove('fx-pulse'); el.removeEventListener('animationend', done); } catch (e) { }
    };
    try { el.addEventListener('animationend', done); } catch (e) { }
    setTimeout(done, dur + 120);
  }

  /* ---------- 对外：在指定 canvas 上画倒计时圆环进度 ---------- */
  /* 一次性绘制（外部按帧反复传不同 progress 调用即可）。opts:
     {progress:0~1, color, lineWidth, label}。canvas 或 2d 拿不到就静默返回。 */
  function _ring(canvasEl, opts) {
    if (!canvasEl || typeof canvasEl.getContext !== 'function') return;
    opts = opts || {};
    var ctx;
    try { ctx = canvasEl.getContext('2d'); } catch (e) { return; }
    if (!ctx) return;
    var d = dpr();
    var W = canvasEl.clientWidth || canvasEl.width || 120;
    var H = canvasEl.clientHeight || canvasEl.height || W;
    // 尺寸变化才回写像素尺寸（写 canvas.width 会重置状态并清空）
    if (canvasEl.width !== Math.round(W * d) || canvasEl.height !== Math.round(H * d)) {
      try { canvasEl.width = Math.round(W * d); canvasEl.height = Math.round(H * d); } catch (e) { return; }
    }
    var progress = clamp(num(opts.progress, 0), 0, 1);
    var color = (typeof opts.color === 'string' && opts.color) ? opts.color : cssVar('--accent', FALLBACK.accent);
    var track = cssVar('--line', '#26325a');
    try {
      ctx.setTransform(d, 0, 0, d, 0, 0);
      ctx.clearRect(0, 0, W, H);
      var lw = clamp(num(opts.lineWidth, Math.min(W, H) * 0.09), 2, Math.min(W, H) / 2);
      var cx = W / 2, cy = H / 2;
      var r = Math.max(1, Math.min(W, H) / 2 - lw / 2 - 2);
      ctx.lineCap = 'round';
      // 轨道底环
      ctx.lineWidth = lw;
      ctx.strokeStyle = track;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
      // 进度弧：从 12 点方向顺时针
      if (progress > 0.0005) {
        ctx.strokeStyle = color;
        ctx.beginPath();
        ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress);
        ctx.stroke();
      }
      // 中心文字：默认显示百分比
      var label = opts.label != null ? String(opts.label) : Math.round(progress * 100) + '%';
      var fs = Math.max(10, r * 0.7);
      ctx.fillStyle = color;
      ctx.font = '700 ' + Math.round(fs) + 'px ' + (cssVar('--font', 'sans-serif') || 'sans-serif');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, cx, cy);
    } catch (e) { }
  }

  /* ---------- 对外：音量与静音（状态只存内存） ---------- */
  function applyGain() {
    try {
      if (audio.master && audio.ctx) {
        var val = aState.muted ? 0 : aState.volume;
        // 平滑一下，避免突变爆音；拿不到 ramp 就直接赋值
        var t = audio.ctx.currentTime;
        audio.master.gain.cancelScheduledValues && audio.master.gain.cancelScheduledValues(t);
        audio.master.gain.setValueAtTime(audio.master.gain.value, t);
        audio.master.gain.linearRampToValueAtTime(val, t + 0.05);
      }
    } catch (e) {
      try { if (audio.master) audio.master.gain.value = aState.muted ? 0 : aState.volume; } catch (_) { }
    }
  }
  function _setMuted(b) {
    aState.muted = !!b;
    applyGain();
    return aState.muted;
  }
  function _isMuted() {
    return !!aState.muted;
  }
  function _toggleMuted() {
    return _setMuted(!aState.muted);
  }
  function _setVolume(v) {
    aState.volume = clamp(num(v, aState.volume), 0, 1);
    applyGain();
    return aState.volume;
  }

  /* ==========================================================================
   * 组装对外接口：全部套 safe()，保证大屏永不被特效带崩
   * ==========================================================================*/
  var FX = {
    confetti: safe(_confetti),
    stopConfetti: safe(_stopConfetti),
    burst: safe(_burst),
    flash: safe(_flash),
    pulse: safe(_pulse),
    ring: safe(_ring),
    // 音效
    tick: safe(_tick),
    drum: safe(_drum),
    win: safe(_win),
    whoosh: safe(_whoosh),
    chime: safe(_chime),
    // 音量/静音
    setMuted: safe(_setMuted),
    isMuted: safe(_isMuted),
    toggleMuted: safe(_toggleMuted),
    setVolume: safe(_setVolume),
  };

  // 页面一加载就尝试挂手势解锁监听（不创建 ctx，只负责日后唤醒）
  try { bindUnlock(); } catch (e) { }

  window.FX = FX;
})(typeof window !== 'undefined' ? window : this);
