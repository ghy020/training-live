/* ==========================================================================
 * assets/qr.js —— 二维码生成的统一入口（对内置第三方库的安全封装）
 *
 * 为什么不自己写编码器：
 *   之前那版自研实现能生成可扫的码（jsQR 反向解码 8/8 通过），但短文本的
 *   版本选择偏保守——37 字符的学员端 URL 选了 v5(37×37)，而成熟库只要
 *   v3(29×29)。码越密，投影上就要站越远才扫得开。这种差异不值得自己养代码，
 *   所以改为内置 MIT 许可的 qrcode-generator（见 assets/qr-vendor.js），
 *   本文件只做三件事：模式与 UTF-8 处理、绘制、以及「绝不抛异常」的兜底。
 *
 * 对外只挂一个全局：window.QR
 *   QR.matrix(text, opts)      → { size, modules:boolean[][] }，失败返回 null
 *   QR.render(canvas, text, o) → 画到 canvas，成功 true / 失败 false
 *   QR.toSvg(text, opts)       → SVG 字符串，失败返回 null
 *
 * opts：ecLevel 'L'|'M'|'Q'|'H'（默认 M）、version 自动、margin 默认 4、
 *       scale 默认 8、dark/light 默认黑白。
 *
 * 两条铁律（对齐 assets/fx.js，这个项目吃过「代码抛错把主流程带崩」的亏）：
 *   1) 三个方法在任何输入下都不抛异常：空串、超长、非法参数、canvas 拿不到
 *      2d 上下文——统统 console.warn + 返回 null/false，让调用方走明文兜底。
 *   2) 扫码兼容性优先：静区默认 4 模块（规范下限）；低对比度或反色配色
 *      很多扫码器不认，此时 render 仍照画但返回 false 并警告，
 *      大屏可以据此提示「请改用默认配色或显示明文链接」。
 * ==========================================================================*/
(function (global) {
  'use strict';

  const EC_LEVELS = { L: 1, M: 0, Q: 3, H: 2 };   // qrcode-generator 的等级常量
  const DEFAULTS = { ecLevel: 'M', margin: 4, scale: 8, dark: '#000000', light: '#ffffff' };

  /**
   * 解析内置库。浏览器里 <script> 顶层 var 会挂到 window，但不能只指望这一条：
   * 有的打包/加载路径下它只是同作用域的裸变量。两种都试，取不到就明确告警。
   * （typeof 对未声明标识符是安全的，不会抛 ReferenceError）
   */
  function lib() {
    if (typeof global.qrcode === 'function') return global.qrcode;
    if (typeof qrcode === 'function') return qrcode;
    return null;
  }

  /* ---------- UTF-8：内置库的 Byte 模式按 charCodeAt 直写字节，
     中文会被截断成错误码，所以非 ASCII 文本必须自己先转成 UTF-8 字节串 ---------- */
  function utf8Bytes(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        const c2 = str.charCodeAt(++i);                 // 代理对合并成一个码点
        const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
    return out;
  }
  const isAscii = (s) => /^[\x00-\x7F]*$/.test(s);
  /** 把 UTF-8 字节数组还原成「每个 charCode 都是 0~255」的串，喂给库的 Byte 模式 */
  const bytesToLatin1 = (bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  };

  function normOpts(opts) {
    const o = Object.assign({}, DEFAULTS, opts || {});
    if (!(o.ecLevel in EC_LEVELS)) o.ecLevel = 'M';
    o.margin = Math.max(2, Math.min(16, Number(o.margin) || DEFAULTS.margin));
    o.scale = Math.max(1, Math.min(40, Number(o.scale) || DEFAULTS.scale));
    const v = Number(o.version);
    o.version = Number.isFinite(v) && v >= 1 && v <= 40 ? Math.trunc(v) : 0;  // 0 = 自动
    return o;
  }

  /** 核心：生成模块矩阵。失败返回 null，绝不抛 */
  function build(text, opts) {
    const o = normOpts(opts);
    const src = typeof text === 'string' ? text : (text == null ? '' : String(text));
    if (!src.length) { console.warn('[qr] 内容为空，不生成二维码'); return null; }
    const factory = lib();
    if (!factory) { console.warn('[qr] 内置库 qr-vendor.js 未加载或被合并顺序打乱'); return null; }
    try {
      // typeNumber=0 让库自动选最小版本；等级用库常量映射
      const qr = factory(o.version, o.ecLevel);
      if (isAscii(src)) {
        // 纯 ASCII 交给库自己判断 Numeric / Alphanumeric / Byte，能拿到最紧凑的版本
        qr.addData(src);
      } else {
        qr.addData(bytesToLatin1(utf8Bytes(src)), 'Byte');
      }
      qr.make();
      const size = qr.getModuleCount();
      const modules = [];
      for (let y = 0; y < size; y++) {
        const row = new Array(size);
        for (let x = 0; x < size; x++) row[x] = !!qr.isDark(y, x);
        modules.push(row);
      }
      return { size, modules, margin: o.margin, scale: o.scale, dark: o.dark, light: o.light, ecLevel: o.ecLevel };
    } catch (e) {
      // 最常见的是内容超出所选版本容量：明确说明，而不是让人以为代码坏了
      console.warn('[qr] 生成失败（多半是内容过长或版本容量不足）：', e && e.message ? e.message : e);
      return null;
    }
  }

  /* ---------- 对比度检查：低对比度/反色会让很多扫码器失效 ---------- */
  function lum(hex) {
    const m = /^#?([\da-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function contrastIssue(dark, light) {
    const a = lum(dark), b = lum(light);
    if (a == null || b == null) return '颜色格式无法识别（请用 #rrggbb）';
    const hi = Math.max(a, b), lo = Math.min(a, b);
    const ratio = (hi + 0.05) / (lo + 0.05);
    if (a > b) return '疑似反色（前景比背景亮），部分扫码器不识别';
    if (ratio < 4) return `前景/背景对比度不足（${ratio.toFixed(1)}:1，建议 ≥ 4:1）`;
    return null;
  }

  function matrix(text, opts) {
    try {
      const m = build(text, opts);
      return m ? { size: m.size, modules: m.modules } : null;
    } catch (e) { console.warn('[qr] matrix 异常：', e && e.message); return null; }
  }

  /** 画到 canvas：尺寸 = (模块数 + 2×静区) × scale，失败返回 false */
  function render(canvas, text, opts) {
    try {
      if (!canvas || !canvas.getContext) { console.warn('[qr] render 需要一个 <canvas> 元素'); return false; }
      const o = normOpts(opts);
      const m = build(text, o);
      if (!m) return false;
      const total = m.size + m.margin * 2;
      const px = total * m.scale;
      canvas.width = px; canvas.height = px;
      const ctx = canvas.getContext('2d');
      if (!ctx) { console.warn('[qr] 拿不到 canvas 2d 上下文'); return false; }
      ctx.fillStyle = m.light; ctx.fillRect(0, 0, px, px);
      ctx.fillStyle = m.dark;
      for (let y = 0; y < m.size; y++) {
        for (let x = 0; x < m.size; x++) {
          if (!m.modules[y][x]) continue;
          // 逐格 fillRect 而不是拼 Path2D：模块数最多 177，性能完全够，代码更直白
          ctx.fillRect((x + m.margin) * m.scale, (y + m.margin) * m.scale, m.scale, m.scale);
        }
      }
      const issue = contrastIssue(m.dark, m.light);
      if (issue) { console.warn('[qr] ' + issue + '，画面已绘制但可能扫不出来'); return false; }
      return true;
    } catch (e) { console.warn('[qr] render 异常：', e && e.message); return false; }
  }

  /** SVG：适合打印或塞进不能放 canvas 的位置；相同内容合并成一条 path，体积可控 */
  function toSvg(text, opts) {
    try {
      const o = normOpts(opts);
      const m = build(text, o);
      if (!m) return null;
      const total = m.size + m.margin * 2;
      let d = '';
      for (let y = 0; y < m.size; y++) {
        for (let x = 0; x < m.size; x++) {
          if (m.modules[y][x]) d += `M${x + m.margin} ${y + m.margin}h1v1h-1z`;
        }
      }
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" `
        + `width="${total * o.scale}" height="${total * o.scale}">`
        + `<rect width="${total}" height="${total}" fill="${escAttr(m.light)}"/>`
        + `<path fill="${escAttr(m.dark)}" d="${d}"/></svg>`;
    } catch (e) { console.warn('[qr] toSvg 异常：', e && e.message); return null; }
  }
  function escAttr(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  global.QR = { matrix, render, toSvg, utf8Bytes };
})(window);
