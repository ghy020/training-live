/* ==========================================================================
 * assets/rt.js —— 三端共用的实时通道与工具
 *
 * 连接策略（保证「讲师点了推题，学员端必须出现」）：
 *   1) 先 GET /api/state 拿全量快照 + 事件游标
 *   2) 用 EventSource 连 /api/events?since=游标，服务端会补发游标之后的所有事件
 *   3) SSE 连续失败 → 自动退回 /api/poll 短轮询，游标同样续传，不丢帧
 *   4) 每 35–55s 重新拉一次快照做漂移校正
 * ==========================================================================*/
(function (global) {
  'use strict';

  const qs = new URLSearchParams(global.location.search);

  const api = {
    code: qs.get('code') || '',
    cursor: 0,
    offset: 0,          // 本地与服务器的时钟差
    es: null,
    pollTimer: null,
    refreshTimer: null,
    sseFails: 0,
    mode: 'init',       // sse | poll
    onEvent: null,      // (type, payload, id) => void
    onState: null,      // (state) => void
    onLine: null,       // (mode) => void
    onError: null,      // (type, error) => void，事件处理异常时给页面显示用
    lastError: null,
  };

  async function getJSON(url) {
    const res = await fetch(url, { headers: api.code ? { 'x-access-code': api.code } : {} });
    let json = null;
    try { json = await res.json(); } catch { /* 非 JSON */ }
    return { status: res.status, json };
  }
  async function postJSON(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    let json = null;
    try { json = await res.json(); } catch { json = { error: `服务返回异常（HTTP ${res.status}）` }; }
    return { status: res.status, json };
  }
  api.getJSON = getJSON;
  api.postJSON = postJSON;

  let project = '', polling = false, started = false;
  function resumeQuery() {
    return `since=${api.cursor}&code=${encodeURIComponent(api.code)}&project=${encodeURIComponent(project)}`;
  }

  api.state = async function () {
    const r = await getJSON('/api/state?code=' + encodeURIComponent(api.code));
    if (r.status === 401) throw Object.assign(new Error(r.json && r.json.error || '需要入场码'), { needCode: true });
    if (r.status !== 200) throw Object.assign(new Error((r.json && r.json.error) || `HTTP ${r.status}`));
    const source = String(r.json.brand.project.id);
    if (project && project !== source) { global.location.reload(); return r.json; }
    project = source;
    if (r.json.cursor < api.cursor) return r.json; // 晚到的快照不能覆盖刚收到的推题
    api.offset = r.json.server_ms - Date.now();
    if (!started) api.cursor = r.json.cursor;
    if (api.onState) api.onState(r.json);
    return r.json;
  };

  function applyEvent(e) {
    const id = Number(e.id || 0);
    // 项目切换会更换 SQLite 文件，新项目的事件编号可能更小。
    if (e.type !== 'project_switched' && id && id <= api.cursor) return;
    if (id) api.cursor = id;
    if (api.onEvent) {
      try { api.onEvent(e.type, e.payload || {}, id); }
      catch (err) {
        // 现场出问题时，「只写 console」等于没有报错：既留日志，也回调给页面显示出来
        console.error('事件处理出错', e.type, err);
        api.lastError = { type: e.type, message: err.message };
        if (api.onError) { try { api.onError(e.type, err); } catch { } }
      }
    }
  }

  function startPoll() {
    if (api.pollTimer) return;
    api.mode = 'poll';
    if (api.onLine) api.onLine('poll');
    api.pollTimer = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const r = await getJSON(`/api/poll?${resumeQuery()}`);
        if (api.mode !== 'poll' || r.status !== 200) return;
        if (r.json.reset) { global.location.reload(); return; }
        for (const e of r.json.events) applyEvent(e);
        api.cursor = Math.max(api.cursor, r.json.cursor);
      } catch { /* 网络抖动忽略，下轮再来 */ }
      finally { polling = false; }
    }, 2000);
  }
  function stopPoll() {
    if (api.pollTimer) { clearInterval(api.pollTimer); api.pollTimer = null; }
  }

  function startSSE() {
    if (api.es) { try { api.es.close(); } catch { } api.es = null; }
    if (!global.EventSource) return startPoll();
    const url = `/api/events?${resumeQuery()}`;
    let es;
    try { es = new EventSource(url); } catch { return startPoll(); }
    api.es = es;
    es.onopen = () => {
      api.sseFails = 0;
      api.mode = 'sse';
      stopPoll();
      if (api.onLine) api.onLine('sse');
    };
    es.addEventListener('resync', () => {
      es.close();
      global.location.reload();
    });
    es.addEventListener('msg', (ev) => {
      if (es !== api.es) return;
      let data;
      try { data = JSON.parse(ev.data); } catch { return; }
      applyEvent(data);
    });
    es.onerror = () => {
      api.sseFails++;
      // 浏览器会自动重连 SSE；连续失败 3 次才判定通道不可用并切轮询
      if (api.sseFails >= 3) {
        try { es.close(); } catch { }
        api.es = null;
        startPoll();
        // 30s 后再尝试升级回 SSE
        setTimeout(() => { if (api.mode === 'poll') { api.sseFails = 0; startSSE(); } }, 30000);
      }
    };
  }

  api.start = async function (opts = {}) {
    Object.assign(api, {
      onEvent: opts.onEvent || api.onEvent,
      onState: opts.onState || api.onState,
      onLine: opts.onLine || api.onLine,
    });
    if (opts.code != null) api.code = opts.code;
    await api.state();
    started = true;
    startSSE();
    clearTimeout(api.refreshTimer);
    function schedule() {
      api.refreshTimer = setTimeout(async () => {
        await api.state().catch(() => { });
        if (started) schedule();
      }, 35000 + Math.random() * 20000);
    }
    schedule();
    return api;
  };

  /* 浏览器会把后台标签页的定时器节流到每分钟一次，倒计时/轮询都会卡住。
     标签页重新可见时立刻补一次快照并重连 SSE，画面马上追平，不留旧帧。 */
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !started) return;
    api.sseFails = 0;
    api.state().catch(() => { });
    if (api.es) { try { api.es.close(); } catch { } api.es = null; }
    startSSE();
  });
  api.stop = function () {
    started = false;
    if (api.es) { try { api.es.close(); } catch { } api.es = null; }
    stopPoll();
    if (api.refreshTimer) clearTimeout(api.refreshTimer);
  };

  /* ---------- 工具 ---------- */
  api.now = () => Date.now() + api.offset;
  api.esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  };
  api.dur = function (ms) {
    ms = Math.max(0, Math.round(ms / 1000) * 1000);
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s} 秒`;
    if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60 ? (s % 60) + ' 秒' : ''}`.trim();
    return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
  };
  api.clock = function (ms) {
    const d = new Date(Number(ms));
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  api.day = function (ms) {
    const d = new Date(Number(ms));
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  api.pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  /**
   * 品牌同步：后台改了「软件名称」，四个页面都要跟着变。
   * 约定：页面里所有该显示品牌名的位置打 data-brand，标题走 document.title。
   */
  api.applyBrand = function (st, suffix) {
    const name = (st && st.brand && st.brand.app_name) || '培训现场互动系统';
    document.title = suffix ? `${name} · ${suffix}` : name;
    for (const el of document.querySelectorAll('[data-brand]')) el.textContent = name;
    return name;
  };

  global.RT = api;
})(window);
