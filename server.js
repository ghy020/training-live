'use strict';
/* ============================================================================
 * training-live —— 培训现场互动系统（零依赖 Node + 内置 SQLite）
 *
 * 三端：
 *   /student  学员端（手机扫码答题）
 *   /coach    导师端（后台：推题、抽奖、加分、结算）
 *   /board    前台大屏（实时数据看板）
 *
 * 实时机制：SSE 为主 + 轮询兜底，游标式补事件，保证不漏帧。
 * 泄题防护：对外事件与 /api/state 永不含正确答案与解析，只在收题后揭晓。
 * ==========================================================================*/

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const { Store, newToken, defaultGroupNames } = require('./lib/db');
const { gradeAndSave, auditBalance, normalizePicked } = require('./lib/scoring');
const { Registry } = require('./lib/registry');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const WEB_DIR = path.join(__dirname, 'web');
const PUBLIC_BASE = process.env.PUBLIC_BASE || '';   // 反代后可填 https://host
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 30);

/** 项目行统一整形：archived/legacy 一律出布尔值；当前项目用实时计数，别的项目用切走时缓存的计数 */
function projectRow(p) {
  const base = projectRow0(p);
  if (project && p.id === project.id) {
    try {
      base.questions = Number(store.get('SELECT COUNT(*) c FROM questions').c);
      base.students = Number(store.get('SELECT COUNT(*) c FROM students').c);
      base.rounds = Number(store.get('SELECT COUNT(*) c FROM rounds').c);
    } catch { /* 库正在切换，用缓存值 */ }
  }
  return base;
}
function projectRow0(p) {
  return {
    id: p.id, name: p.name, note: p.note || '', created_ms: p.created_ms,
    last_used_ms: p.last_used_ms || 0, archived: !!p.archived, legacy: !!p.legacy,
    ...registry.stat(p.id),
  };
}
function projectShort(p) {
  return p ? { id: p.id, name: p.name, note: p.note || '' } : null;
}

/* ============================ 项目隔离 ============================ */
/**
 * 一个培训项目 = 一个独立 SQLite 文件 + 一个独立资料目录。
 * 切换项目就是换掉 store 这个变量：所有查询天然隔离，不可能串数据。
 * 旧项目的文件留在磁盘上（归档也不删），随时切回去还在。
 */
const registry = new Registry(DATA_DIR);
let store = null;
let project = null;

function openProject(id, { activate = true } = {}) {
  const p = activate ? registry.activate(id) : registry.get(id);
  if (!p) throw new Error('项目不存在');
  // 先把上一个项目的配置（含口令散列与盐）和真实计数取出来，再关库
  const prev = store;
  const prevProject = project;
  const carry = prev ? (() => {
    try {
      return prev.all('SELECT key, value FROM settings')
        .filter((r) => r.key !== 'title' && r.key !== 'bootstrapped');
    } catch { return null; }
  })() : null;
  if (prev) {
    // 切走之前把真实计数回写注册表，项目列表才不用每次都去开别人的库
    try {
      if (prevProject) registry.saveStats(prevProject.id, {
        questions: Number(prev.get('SELECT COUNT(*) c FROM questions').c),
        students: Number(prev.get('SELECT COUNT(*) c FROM students').c),
        rounds: Number(prev.get('SELECT COUNT(*) c FROM rounds').c),
      });
    } catch (e) { console.error('[registry] 回写项目统计失败：', e.message); }
    try { prev.close(); } catch { /* 已经关了 */ }
  }
  stopProgressTicker();
  invalidateBoardCache();
  store = new Store(p.db_file);
  project = p;
  // 全新项目：继承上一项目的入场码/导师口令/分组/计分参数，
  // 否则公网机器上每建一个项目就退回默认弱口令，等于自己开洞。
  const fresh = !store.get("SELECT value FROM settings WHERE key = 'bootstrapped'");
  if (fresh && carry && carry.length) {
    store.transaction(() => {
      for (const r of carry) {
        store.run(`INSERT INTO settings(key, value) VALUES(?, ?)
                   ON CONFLICT(key) DO UPDATE SET value = excluded.value`, r.key, r.value);
      }
    });
    store.set('title', registry.appName());
    // 配置是从已配置的项目继承来的，不需要再走环境变量固化，也不能让环境变量把口令顶回去
    store.set('bootstrapped', new Date().toISOString());
  }
  // 史上第一个项目：故意不打 bootstrapped 标记，留给启动时的 bootstrapFromEnv 写入口令与入场码
  // 示例题只在「建项目时勾选了带示例题」且题库确实为空时装一次
  if (p.seed_demo && Number(store.get('SELECT COUNT(*) c FROM questions').c) === 0) {
    seedQuestionsIfEmpty();
    registry.patch(p.id, { seed_demo: false });
    p.seed_demo = false;
  }
  return p;
}

function currentProjectOrInit() {
  adoptLegacyDb();
  const active = registry.active();
  if (active) { openProject(active.id, { activate: false }); registry.touch(active.id); return active; }
  const first = registry.list().find((p) => !p.archived);
  if (first) { openProject(first.id); return first; }
  // 全新部署：建一个默认项目并带上示例题，保证开箱能用
  const p = registry.create('默认项目', { seedDemo: true, note: '首次启动自动创建' });
  openProject(p.id);
  return p;
}

/**
 * 从旧版「单文件数据库」升级：把 data/app.db 收编成一个项目。
 * 只复制、不删除、不改名原文件——万一迁移有问题，原始数据还在原地。
 * 复制前先 checkpoint，避免 WAL 里最近的写入没落进主文件。
 */
function adoptLegacyDb() {
  const legacy = path.join(DATA_DIR, 'app.db');
  if (!fs.existsSync(legacy)) return null;
  if (registry.list().some((p) => p.legacy)) return null;
  try {
    const tmp = new Store(legacy);
    try { tmp.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* 已经干净 */ }
    tmp.close();
  } catch (e) {
    console.error('[migrate] 旧库 checkpoint 失败，按原样复制：', e.message);
  }
  const p = registry.create('历史项目（自动迁移）', {
    seedDemo: false, note: '由旧版单文件数据库 data/app.db 迁移而来，原文件保留未动',
  });
  registry.patch(p.id, { legacy: true });
  fs.copyFileSync(legacy, p.db_file);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(legacy + suffix)) fs.copyFileSync(legacy + suffix, p.db_file + suffix);
  }
  console.log(`[migrate] 已把旧的单文件数据库收编为项目「${p.name}」，原 data/app.db 保留不动`);
  return p;
}

/* ============================ 实时中枢 ============================ */
const clients = new Set();          // SSE 连接
let progressTimer = null;

function broadcast(event) {
  const frame = `id: ${event.id}\nevent: msg\ndata: ${JSON.stringify({ id: event.id, type: event.type, payload: event.payload, ms: event.ms })}\n\n`;
  for (const res of clients) {
    try { res.write(frame); } catch { /* 断开由 close 事件清理 */ }
  }
}
function emit(type, payload) {
  const event = store.emit(type, payload);
  broadcast(event);
  return event;
}

/* ============================ 工具 ============================ */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
};

function sendJson(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}
/** 原始字节上传（不用 multipart，浏览器直接 fetch(file) 即可），超限立刻断开而不是截断 */
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(new Error(`文件超过 ${Math.round(limit / 1024 / 1024)}MB 上限，请压缩后再传`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!done) reject(e); });
  });
}
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}
function parseCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function cookie(name, value, maxAgeDays = 365) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeDays * 86400}`;
}
function currentUser(req) {
  const c = parseCookies(req);
  return store.studentByToken(c.tl_st || '');
}
const coachSessions = new Set();
function isCoach(req) {
  const c = parseCookies(req);
  return !!c.tl_co && coachSessions.has(c.tl_co);
}
function requireCoach(req, res) {
  if (isCoach(req)) return true;
  sendJson(res, 401, { error: '导师未登录' });
  return false;
}
/**
 * 对外读接口的门槛：已登录学员，或带上正确入场码（?code= 或 x-access-code 头）。
 * 入场码为空时视为开放（内网/本地演示）。公网部署时这是防路人乱入的第一道闸。
 */
function apiAuthorized(req, url) {
  if (currentUser(req)) return true;
  if (isCoach(req)) return true;
  const code = url.searchParams.get('code') || String(req.headers['x-access-code'] || '');
  return store.checkAccessCode(code);
}
function requireCode(req, res, url) {
  if (apiAuthorized(req, url)) return true;
  sendJson(res, 401, { error: '需要入场码', need_code: true });
  return false;
}
function roundOf(id) { return store.get('SELECT * FROM rounds WHERE id = ?', Number(id)); }
function secAgo(ms) { return Math.max(0, Math.round((Date.now() - Number(ms)) / 1000)); }
/** 数据库里存的是 JSON 数组字符串，取出来统一变成数组 */
function arrOf(v) {
  if (Array.isArray(v)) return v;
  try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
}
/** 对外只暴露下载所需的最小字段；链接类型直接给外部地址，绝不拼本站入场码 */
function fileRowPublic(f) {
  const kind = f.kind === 'link' ? 'link' : 'file';
  return {
    id: Number(f.id), kind, name: f.name, size: Number(f.size), mime: f.mime,
    note: f.note || '', pushed_ms: f.pushed_ms ? Number(f.pushed_ms) : null,
    // file → 本站路径（前端需自行附加身份/入场码）；link → 外部地址（原样，不附加任何参数）
    url: kind === 'link' ? f.url : `/files/${f.id}`,
  };
}
/** 只放行 http/https，挡掉 javascript: / data: / file: 等伪协议 */
function safeExternalUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: false, error: '链接地址不能为空' };
  if (s.length > 500) return { ok: false, error: '链接地址过长（上限 500 字符）' };
  let u;
  try { u = new URL(s); } catch { return { ok: false, error: '链接地址格式不正确，需以 http:// 或 https:// 开头' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `不支持的协议 ${u.protocol}，只允许 http / https` };
  }
  if (!u.hostname) return { ok: false, error: '链接缺少主机名' };
  return { ok: true, value: u.toString().slice(0, 500) };
}
const EXT_MIME = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8', json: 'application/json; charset=utf-8',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime',
  zip: 'application/zip', key: 'application/octet-stream', pages: 'application/octet-stream',
};
/** 上传文件名消毒：只保留安全字符，扩展名走白名单，存储名用随机串 */
function sanitizeName(raw) {
  const name = String(raw || 'file').replace(/[\\/\u0000-\u001f]/g, '_').trim().slice(0, 120) || 'file';
  const dot = name.lastIndexOf('.');
  const base = (dot > 0 ? name.slice(0, dot) : name).slice(0, 100);
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) : '';
  return { base: base || 'file', ext, display: ext ? `${base}.${ext}` : base };
}
function mimeOf(ext, fallback) {
  return EXT_MIME[ext] || fallback || 'application/octet-stream';
}

/* ============================ 快照构造 ============================ */
/** 排行榜计算是「从明细派生」的重活，这里做 600ms 合流缓存，前端感知不到延迟 */
let _boardCache = { ms: 0, full: null, groups: null, view: null };
function snapshot(force = false) {
  const now = Date.now();
  if (!force && _boardCache.view && now - _boardCache.ms < 600) return _boardCache;
  const full = store.leaderboard({ with_tail: false });   // 对外一律不带手机尾号
  const groups = store.groupBoard();
  _boardCache = {
    ms: now, full, groups,
    view: { individuals: full.slice(0, 20), groups },
  };
  return _boardCache;
}
function boardView(force) { return snapshot(force).view; }
function invalidateBoardCache() { _boardCache = { ms: 0, full: null, groups: null, view: null }; }

/**
 * 大屏/学员端可见的榜单，按后台「排名公布范围」在服务端就裁掉。
 * 关键点：不是前端 display:none —— 那样 F12 照样能看到。
 *   always  实时公布总榜
 *   reveal  不公布总榜，只在每题揭晓后显示本题拿分的人
 *   hidden  总榜与每题拿分都不公布（结课结算视图不受影响，那是颁奖时刻）
 */
function rankMode() {
  const m = String(store.settings().board_rank || 'always');
  return ['always', 'reveal', 'hidden'].includes(m) ? m : 'always';
}
function publicBoard(force = false) {
  const mode = rankMode();
  const view = boardView(force);
  if (mode === 'always') return { mode, individuals: view.individuals, groups: view.groups };
  return { mode, individuals: [], groups: [] };
}
/** 每题拿分的人（reveal 模式允许，hidden 模式也收掉） */
function roundTopForPublic(rows) {
  return rankMode() === 'hidden' ? [] : (rows || []);
}

function publicState(student, req) {
  const s = store.settings();
  const live = store.liveRound();
  let livePayload = null, progress = null;
  if (live) {
    livePayload = {
      round_id: Number(live.id), question_id: Number(live.question_id), seq: Number(live.seq),
      mode: live.mode || 'quiz', phase: live.phase || 'answer',
      winner_id: live.winner_id == null ? null : Number(live.winner_id),
      type: live.type, stem: live.stem, options: JSON.parse(live.options), tag: live.tag,
      open_ms: Number(live.open_ms), pushed_ms: Number(live.pushed_ms),
      deadline_ms: Number(live.pushed_ms) + Number(live.open_ms),
      base_score: Number(live.base_score), speed_bonus: Number(live.speed_bonus),
    };
    if (livePayload.mode === 'buzz') {
      const ranking = store.buzzRanking(live.id);
      livePayload.buzz_bonus = Number(s.buzz_bonus);
      livePayload.buzz = {
        bonus: Number(s.buzz_bonus), min_ms: Number(s.buzz_min_ms),
        entrants: ranking.filter((r) => r.valid).length,
        leading: ranking.find((r) => r.valid) || null,
        my_reaction: student ? (ranking.find((r) => r.student_id === Number(student.id)) || null) : null,
      };
    } else {
      progress = store.progress(live.id);
    }
  }
  const online = store.onlineStudentIds();
  const snap = snapshot();
  const lb = snap.full;
  const groups = snap.groups;
  let my = null, myRank = null;
  if (student) {
    myRank = lb.find((r) => Number(r.id) === Number(student.id)) || null;
    const gAll = lb.filter((r) => (r.group_name || '未分组') === (student.group_name || '未分组'));
    const gSorted = gAll.slice().sort((a, b) => b.total - a.total);
    const answeredByMe = store.get(
      'SELECT COUNT(*) c FROM answers WHERE student_id = ?', student.id);
    const last = store.get(`
      SELECT a.*, r.close_ms FROM answers a JOIN rounds r ON r.id = a.round_id
      WHERE a.student_id = ? ORDER BY a.id DESC LIMIT 1`, student.id);
    my = {
      id: Number(student.id), name: student.name, phone_tail: student.phone_tail,
      group_name: student.group_name || '未分组',
      total: myRank ? myRank.total : 0,
      answered: Number(answeredByMe.c),
      rank: myRank ? myRank.rank : null,
      group_rank: rankMode() === 'always' && myRank && String(student.group_name || '') !== ''
        ? gSorted.findIndex((r) => r.id === myRank.id) + 1 : null,
      engagement: myRank ? myRank.engagement : 0,
      last_result: last ? {
        round_id: Number(last.round_id), score: Number(last.score),
        is_correct: Number(last.is_correct) === 1, base_score: Number(last.base_score),
        bonus_score: Number(last.bonus_score || 0),
        speed_score: Number(last.speed_score), speed_pct: Math.round(Number(last.speed_ratio) * 100),
        picked: arrOf(last.picked),
        streak: Number(last.streak), multiplier: Number(last.multiplier),
        closed: !!last.close_ms,
      } : null,
    };
  }
  const openLottery = store.get("SELECT * FROM lottery_rounds WHERE status = 'drawing' ORDER BY id DESC LIMIT 1");
  const activeDeck = store.activeDeck();
  const openDraw = store.openDrawSession();
  return {
    server_ms: Date.now(),
    cursor: store.cursor(),
    brand: { app_name: registry.appName(), project: { id: project.id, name: project.name } },
    session: {
      ...store.roundCount(),
      online: online.length,
      // 人数用实时 COUNT，不能用可能滞后 600ms 的缓存列表长度，
      // 否则同一份响应里会出现「在线 6 / 学员 1」这种自相矛盾
      students: Number(store.get('SELECT COUNT(*) c FROM students').c),
    },
    live_round: livePayload,
    progress,
    board: publicBoard(),
    my,
    courseware: (() => {
      if (!activeDeck) return null;
      const pages = store.deckPages(activeDeck.id);
      const idx = Math.max(0, Math.min(Number(activeDeck.page_idx), pages.length - 1));
      const page = pages[idx];
      const src = coursewareSrc(page);
      if (!page || !src) return null;
      return {
        deck_id: Number(activeDeck.id), deck_name: activeDeck.name,
        page_id: Number(page.id), index: idx, total: pages.length,
        kind: page.kind, title: page.title || activeDeck.name,
        src, note: page.note || '', may_be_blocked: page.kind === 'url',
        // 大屏靠这几个时间戳仲裁「当前该显示哪一个视图」，最近一次讲师动作赢
        pushed_ms: Number(activeDeck.updated_ms),
      };
    })(),
    qr: studentUrl(req),
    draw: openDraw ? {
      session_id: Number(openDraw.id), group_count: Number(openDraw.group_count),
      created_ms: Number(openDraw.created_ms),
      state: store.drawState(openDraw.id),
    } : null,
    lottery: {
      drawing: openLottery ? {
        id: Number(openLottery.id), prize: openLottery.prize,
        draw_count: Number(openLottery.draw_count), pool: openLottery.pool,
      } : null,
      winners: store.recentWinners(20),
      exclude_winners: Number(s.lottery_exclude_winners) === 1,
      // 抽奖池花名册只在大屏滚动期间下发，避免每次快照都拖一坨名单
      pool_names: openLottery ? lotteryPool(openLottery.pool).map((p) => p.name) : [],
    },
    files: store.listFiles({ pushedOnly: true, limit: 30 }).map(fileRowPublic),
    announcements: store.all('SELECT id, text, ms FROM announcements ORDER BY id DESC LIMIT 8'),
    public_settings: {
      title: s.title, groups: s.groups, base_score: Number(s.base_score),
      speed_bonus: Number(s.speed_bonus), streak_step: Number(s.streak_step),
      streak_cap: Number(s.streak_cap), open_ms: Number(s.open_ms),
      multi_mode: s.multi_mode, online_window_ms: Number(s.online_window_ms),
      lottery_points: Number(s.lottery_points),
      access_code_required: !!String(s.access_code || ''),
      buzz_bonus: Number(s.buzz_bonus), buzz_open_ms: Number(s.buzz_open_ms),
      draw_group_count: Number(s.draw_group_count),
      rank_mode: rankMode(),
    },
  };
}

function lotteryPool(mode) {
  const s = store.settings();
  let rows = store.all('SELECT id, name, phone_tail, group_name FROM students');
  if (String(mode).startsWith('group:')) {
    const g = String(mode).slice(6);
    rows = rows.filter((r) => (r.group_name || '未分组') === g);
  } else if (mode === 'online') {
    const ids = new Set(store.onlineStudentIds());
    rows = rows.filter((r) => ids.has(Number(r.id)));
  }
  if (Number(s.lottery_exclude_winners) === 1) {
    const won = new Set(store.winnerStudentIds());
    rows = rows.filter((r) => !won.has(Number(r.id)));
  }
  return rows.map((r) => ({ id: Number(r.id), name: r.name, phone_tail: r.phone_tail, group_name: r.group_name }));
}

/* ============================ 轮次控制 ============================ */
function closeRound(roundId, { auto = false } = {}) {
  const round = roundOf(roundId);
  if (!round || round.status !== 'open') return null;
  // 抢答题如果还停在抢答阶段就被收掉（讲师直接结束本题），先补齐「选定」这一步，
  // 否则 winner_id 为空，大屏与学员端会显示成「没人抢到」，与实际不符。
  if ((round.mode || 'quiz') === 'buzz' && round.phase === 'buzz') finishBuzz(roundId);
  const now = Date.now();
  store.run("UPDATE rounds SET status = 'closed', close_ms = ? WHERE id = ? AND status = 'open'", now, roundId);
  stopProgressTicker();

  const q = store.roundWithQuestion(roundId);
  const prog = store.progress(roundId);
  const participants = Number(store.get(
    'SELECT COUNT(DISTINCT student_id) c FROM answers WHERE round_id = ?', roundId).c);
  const top = store.all(`
    SELECT a.student_id, s.name, s.group_name, a.score, a.latency_ms
    FROM answers a JOIN students s ON s.id = a.student_id
    WHERE a.round_id = ? AND a.score > 0 ORDER BY a.score DESC, a.latency_ms ASC LIMIT 5`, roundId);

  emit('round_closed', {
    round_id: Number(roundId), question_id: Number(q.question_id), seq: Number(q.seq),
    mode: q.mode || 'quiz', auto, closed_ms: now,
    answers: JSON.parse(q.answers), analysis: q.analysis, type: q.type, stem: q.stem,
    options: JSON.parse(q.options),
    progress: prog, participants,
    round_top: roundTopForPublic(top.map((t) => ({
      student_id: Number(t.student_id), name: t.name, group_name: t.group_name,
      score: Number(t.score), latency_ms: Number(t.latency_ms),
    }))),
    buzz: (q.mode === 'buzz') ? buzzSummary(q) : null,
    board: publicBoard(true),
  });
  return round;
}

/** 抢答战报：谁抢到、反应多快、其他人的排名（用于大屏定格与审计） */
function buzzSummary(round) {
  const ranking = store.buzzRanking(round.id);
  const valid = ranking.filter((r) => r.valid);
  const winner = round.winner_id ? valid.find((r) => r.student_id === Number(round.winner_id)) : null;
  return {
    bonus: Number(store.settings().buzz_bonus),
    entrants: valid.length,
    attempted: ranking.length,
    winner: winner || null,
    ranking: roundTopForPublic(ranking.slice(0, 12)),
    all_ranking: ranking.slice(0, 30),          // 导师端审计用（含被判无效的记录）
  };
}

/**
 * 抢答窗口结束 → 选定获胜者，进入「只有他能答」的阶段。
 * pushed_ms 在这里被重置：获胜者的答题用时从「他拿到作答权」那一刻算起，
 * 而不是从推送抢答那一刻算，否则前面排队抢答的时间会被算进他的速度分。
 */
function finishBuzz(roundId) {
  const round = store.roundWithQuestion(roundId);
  if (!round || (round.mode || 'quiz') !== 'buzz') return null;
  if (round.phase !== 'buzz') return round;
  const s = store.settings();
  const ranking = store.buzzRanking(round.id).filter((r) => r.valid);
  const winner = ranking[0] || null;
  const now = Date.now();
  store.run("UPDATE rounds SET phase = 'answer', winner_id = ?, pushed_ms = ?, open_ms = ? WHERE id = ?",
    winner ? winner.student_id : null, now, Number(s.open_ms), round.id);
  emit('buzz_done', {
    round_id: Number(round.id), seq: Number(round.seq),
    winner: winner || null,
    entrants: ranking.length,
    attempted: store.buzzRanking(round.id).length,
    rejected: store.buzzRanking(round.id).filter((r) => !r.valid)
      .map((r) => ({ student_id: r.student_id, name: r.name, reaction_ms: r.reaction_ms, reason: r.reason })),
    answer_deadline_ms: now + Number(s.open_ms),
    answer_open_ms: Number(s.open_ms),
    bonus: Number(s.buzz_bonus), // 选人不改变成绩，收题再发榜单
  });
  // 抢答阶段没有答题分布，计时器改盯新的答题窗口
  startProgressTicker();
  return store.roundWithQuestion(round.id);
}

function startProgressTicker() {
  stopProgressTicker();
  const live = store.liveRound();
  if (!live) return;
  const deadline = Number(live.pushed_ms) + Number(live.open_ms);
  const isBuzz = (live.mode || 'quiz') === 'buzz' && live.phase === 'buzz';
  progressTimer = setInterval(() => {
    const r = roundOf(live.id);
    if (!r || r.status !== 'open') return stopProgressTicker();
    if ((r.mode || 'quiz') === 'buzz' && r.phase === 'buzz') {
      const ranking = store.buzzRanking(r.id);
      const lead = ranking.find((x) => x.valid);
      emit('buzz_progress', {
        round_id: Number(r.id), entrants: ranking.filter((x) => x.valid).length,
        attempted: ranking.length,
        leaders: ranking.filter((x) => x.valid).slice(0, 3)
          .map(({ name, reaction_ms, place }) => ({ name, reaction_ms, place })),
        leading: lead ? { student_id: lead.student_id, name: lead.name, reaction_ms: lead.reaction_ms } : null,
        online: store.onlineStudentIds().length, server_ms: Date.now(),
      });
      if (Date.now() >= deadline) finishBuzz(r.id);      // 到点自动选定，讲师不点也不会卡住
      return;
    }
    const prog = store.progress(r.id);
    emit('progress', {
      round_id: Number(r.id), answered: prog.answered,
      distribution: prog.distribution, online: store.onlineStudentIds().length,
      server_ms: Date.now(),
    });
    if (Date.now() >= deadline) closeRound(r.id, { auto: true });
  }, 1200);
  progressTimer.unref?.();
}
function stopProgressTicker() {
  if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
}

function pushRound(questionId, openMsOverride, mode = 'quiz') {
  const q = store.get('SELECT * FROM questions WHERE id = ?', Number(questionId));
  if (!q) throw new Error('题目不存在');
  const live = store.liveRound();
  if (live) closeRound(live.id, { auto: false });   // 单轮串行：推新题自动收旧题
  const s = store.settings();
  const buzz = mode === 'buzz';
  const openMs = Number(openMsOverride || (buzz ? s.buzz_open_ms : q.open_ms || s.open_ms));
  const base = Number(q.base_score ?? s.base_score);
  const speed = Number(q.speed_bonus ?? s.speed_bonus);
  const seq = Number(store.get('SELECT IFNULL(MAX(seq),0) m FROM rounds').m) + 1;
  const now = Date.now();
  const r = store.run(
    `INSERT INTO rounds(question_id, seq, mode, phase, status, open_ms, base_score, speed_bonus, pushed_ms)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    q.id, seq, buzz ? 'buzz' : 'quiz', buzz ? 'buzz' : 'answer', 'open', openMs, base, speed, now
  );
  emit('round_open', {
    round_id: r.lastInsertRowid, question_id: Number(q.id), seq,
    mode: buzz ? 'buzz' : 'quiz', phase: buzz ? 'buzz' : 'answer',
    type: q.type, stem: q.stem, options: JSON.parse(q.options), tag: q.tag,
    open_ms: openMs, pushed_ms: now, deadline_ms: now + openMs,
    base_score: base, speed_bonus: speed,
    buzz_bonus: buzz ? Number(s.buzz_bonus) : null,
    buzz_min_ms: buzz ? Number(s.buzz_min_ms) : null,
    online: store.onlineStudentIds().length,
  });
  startProgressTicker();
  return r.lastInsertRowid;
}

/* ============================ 课件同步 ============================ */
/** 三种来源统一算出前端 iframe 能直接用的 src */
function coursewareSrc(page) {
  if (!page) return null;
  if (page.kind === 'html') return `/courseware/${page.id}`;
  if (page.kind === 'file') {
    const f = store.getFile(page.file_id);
    return f ? `/files/${f.id}/view` : null;
  }
  return page.url || null;
}
/**
 * 把某一页推给所有端。
 *   html → /courseware/:id（本站输出，带 CSP sandbox，脚本能跑但碰不到本站 cookie/同源）
 *   file → /files/:id/view（上传的 HTML 文件）
 *   url  → 原网址（外部站点可能用 X-Frame-Options 拒绝内嵌，前端要准备降级入口）
 */
async function showCoursewarePage(deck, idx) {
  const pages = store.deckPages(deck.id);
  const page = pages[Math.max(0, Math.min(pages.length - 1, Number(idx)))];
  const src = coursewareSrc(page);
  if (!page || !src) return null;
  const payload = {
    deck_id: Number(deck.id), deck_name: deck.name,
    page_id: Number(page.id), index: Number(page.idx), total: pages.length,
    kind: page.kind, title: page.title || `${deck.name} ${Number(page.idx) + 1}`,
    src, note: page.note || '', pushed_ms: Date.now(),
    // 外部网址不一定能内嵌，前端据此显示「新窗口打开」兜底
    may_be_blocked: page.kind === 'url',
  };
  emit('courseware_page', payload);
  return payload;
}

/** 输出粘贴型课件页的 HTML。内容来自后台，仍按不可信处理：sandbox + 无同源能力 */
function serveCoursewarePage(req, res, url) {
  const page = store.get('SELECT * FROM deck_pages WHERE id = ?', Number(url.pathname.split('/')[2]));
  if (!page || page.kind !== 'html') return send404(res);
  const html = String(page.content || '');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "sandbox allow-scripts allow-popups allow-forms; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

/* ============================ 题目导入解析 ============================ */
/**
 * 支持粘贴文本导入，空行分块：
 *   题干（可带 1. / 无编号）
 *   A. 选项
 *   B. 选项
 *   答案：AB
 *   解析：……
 *   标签：xxx
 */
function parseQuestionBlock(block) {
  const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const opts = [], extras = {};
  const stemLines = [];
  for (const line of lines) {
    const m = line.match(/^([A-Z])\s*[\.、\):：]\s*(.*)$/);
    const a = line.match(/^(?:答案|正确答案|参考)\s*[:：]?\s*(.*)$/i);
    const x = line.match(/^(?:解析|说明|备注)\s*[:：]\s*(.*)$/);
    const t = line.match(/^(?:标签|分类)\s*[:：]\s*(.*)$/);
    if (m) opts.push({ key: m[1], text: m[2] });
    else if (a) extras.answersRaw = a[1];
    else if (x) extras.analysis = x[1];
    else if (t) extras.tag = t[1];
    else stemLines.push(line);
  }
  const letters = normalizePicked((extras.answersRaw || '').replace(/[^A-Za-z]/g, '').split(''));
  if (!opts.length || !letters.length) return null;
  const stem = stemLines.join(' ').replace(/^\d+[\.、\)]\s*/, '').trim();
  if (!stem) return null;
  const type = letters.length > 1 ? 'multi'
    : (opts.length === 2 && /^(对|错|正确|错误|是|否)$/.test(opts.map((o) => o.text.trim()).join('|'))) ? 'bool'
      : 'single';
  return { type, stem, options: opts, answers: letters, analysis: extras.analysis || '', tag: extras.tag || '' };
}

function saveQuestion(q) {
  const now = Date.now();
  const r = store.run(
    `INSERT INTO questions(type, stem, options, answers, analysis, tag, base_score, speed_bonus, open_ms, created_ms)
     VALUES(?,?,?,?,?,?,?,NULL,?,?)`,
    q.type, q.stem, JSON.stringify(q.options), JSON.stringify(q.answers),
    q.analysis || '', q.tag || '', numOrNull(q.base_score), numOrNull(q.open_ms), now
  );
  return r.lastInsertRowid;
}
function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : null;
}

function seedQuestionsIfEmpty() {
  const n = Number(store.get('SELECT COUNT(*) c FROM questions').c);
  if (n > 0) return 0;
  const bank = [
    { type: 'single', tag: '认知', stem: '这次培训最想解决的第一件事是什么？', options: [{ key: 'A', text: '把 AI 当成聊天玩具' }, { key: 'B', text: '把 AI 接进真实业务流程' }, { key: 'C', text: '先买工具再想场景' }, { key: 'D', text: '等别人做出成果再跟' }], answers: ['B'], analysis: '工具永远排在场景后面；先锁定一个能验证的业务场景，才谈得上接进流程。' },
    { type: 'single', tag: '场景', stem: '下面哪个需求最适合做第一个 AI 落地场景？', options: [{ key: 'A', text: '让 AI 判断项目该不该立项' }, { key: 'B', text: '把 3 小时的周报整理变成 10 分钟' }, { key: 'C', text: '用 AI 替代项目经理' }, { key: 'D', text: '一次性打通全部历史档案' }], answers: ['B'], analysis: '高频、耗时明确、结果可比对、错了也能人工兜住——这才是最小可验证场景。' },
    { type: 'multi', tag: '价值', stem: '评估一个 AI 场景值不值得做，必须算清哪几本账？', options: [{ key: 'A', text: '节省的人力工时账' }, { key: 'B', text: '质量与差错率账' }, { key: 'C', text: '投入的 token / 订阅成本账' }, { key: 'D', text: '领导喜不喜欢账' }], answers: ['A', 'B', 'C'], analysis: '三本账分开算：省下的工时、减少的差错、真实发生的成本，混在一起就得出假 ROI。' },
    { type: 'multi', tag: '数据', stem: '现场采集需求时，哪些信息属于「必采」？', options: [{ key: 'A', text: '现在这件事一次要花多久' }, { key: 'B', text: '多少人、多久做一次' }, { key: 'C', text: '出错后谁承担后果' }, { key: 'D', text: '对方的手机型号' }], answers: ['A', 'B', 'C'], analysis: '时长 × 频次 × 人数 = 可量化的收益基数；后果归属决定它是不是刚需。' },
    { type: 'bool', tag: '边界', stem: 'AI 可以直接修改库存余额、台账数字，不需要生成正式单据。', options: [{ key: 'A', text: '对' }, { key: 'B', text: '错' }], answers: ['B'], analysis: '任何修改都必须落成正式单据走状态机，AI 可以有建单/过账权，但永远不给审核权（四眼原则）。' },
    { type: 'single', tag: '实操', stem: '把一份 Excel 需求征集表变成可协作的受理工作台，最靠谱的做法是？', options: [{ key: 'A', text: '让 AI 一次性生成最终方案书' }, { key: 'B', text: '先登记→归并去重→完整度初评→再分阶段推进' }, { key: 'C', text: '人工逐条抄进新表' }, { key: 'D', text: '直接在原表上覆盖修改' }], answers: ['B'], analysis: '受理是个流程不是一次输出；原表永远不动，改动落在新版本上。' },
    { type: 'single', tag: '实操', stem: 'AI 生成的结论和你掌握的事实不一致，正确的处理是？', options: [{ key: 'A', text: '相信 AI，它见过的数据多' }, { key: 'B', text: '要求 AI 给出可核验的来源，再用原始数据复核' }, { key: 'C', text: '两边都别信，作废这个场景' }, { key: 'D', text: '换个模型再问一遍就行' }], answers: ['B'], analysis: '可核验性是底线。换模型只是换一种猜测，复核来源才是消除不确定性。' },
    { type: 'multi', tag: '交付', stem: '一份能给领导看的材料，通常要满足哪些要求？', options: [{ key: 'A', text: '结论在前，依据可查' }, { key: 'B', text: '保留原有章节架构，不自作主张重排' }, { key: 'C', text: '有可以直接点开的演示链接' }, { key: 'D', text: '篇幅越长越显专业' }], answers: ['A', 'B', 'C'], analysis: '改稿的第一原则是尊重原作者的结构意图；能演示比能吹更有说服力。' },
    { type: 'bool', tag: '安全', stem: '把系统登录口令写进对话记录里交给 AI 处理，是可以接受的做法。', options: [{ key: 'A', text: '对' }, { key: 'B', text: '错' }], answers: ['B'], analysis: '凭证不进对话、不进提示词、不进记忆。要用受保护的凭证机制或环境变量传递。' },
    { type: 'single', tag: '收尾', stem: '培训结束时，判断这场培训有没有效果的最硬证据是？', options: [{ key: 'A', text: '现场气氛热烈、拍照好看' }, { key: 'B', text: '两周内有人真的把一件事按新方法做完了' }, { key: 'C', text: '满意度打分 4.8' }, { key: 'D', text: '领导到场讲话了' }], answers: ['B'], analysis: '行为改变是唯一硬指标，气氛和打分都只是过程指标。' },
  ];
  let made = 0;
  for (const q of bank) { saveQuestion(q); made++; }
  return made;
}

/* ============================ 认证 ============================ */
function handleLogin(req, res, body) {
  const name = String(body.name || '').trim().slice(0, 24);
  const tail = String(body.tail || body.phone_tail || '').replace(/\D/g, '').slice(-4);
  const s = store.settings();
  // 小组非必填：后期常靠抽签分组，登录时不选就留空（显示为「未分组」）
  const rawGroup = body.group == null ? '' : String(body.group).trim();
  const group = rawGroup === '' ? '' : (s.groups.includes(rawGroup) ? rawGroup : rawGroup.slice(0, 16));
  if (!store.checkAccessCode(body.code)) {
    return sendJson(res, 401, { error: '入场码不正确，请向讲师确认本场次入场码' });
  }
  if (!name) return sendJson(res, 400, { error: '请填写姓名' });
  if (!/^\d{4}$/.test(tail)) return sendJson(res, 400, { error: '手机尾号需为 4 位数字' });

  const { student, created, token } = store.upsertStudent({ name, phone_tail: tail, group_name: group });
  invalidateBoardCache();          // 新人入场要立刻出现在榜上，不能等缓存过期
  scheduleAttendance();
  sendJson(res, 200, { ok: true, created, my: publicState(student, req).my },
    { 'Set-Cookie': cookie('tl_st', token) });
}

// 入场只发人数，连续扫码时每两秒最多一次，明细由导师快照提供。
let attendanceTimer;
function scheduleAttendance() {
  if (attendanceTimer) return;
  attendanceTimer = setTimeout(() => {
    attendanceTimer = null;
    emit('attendance', {
      students: Number(store.get('SELECT COUNT(*) c FROM students').c),
      online: store.onlineStudentIds().length,
    });
  }, 2000);
}

function handleCoachLogin(req, res, body) {
  const pass = String(body.pass || '');
  if (!store.checkCoachPassword(pass)) return sendJson(res, 401, { error: '导师口令不正确' });
  const token = newToken();
  coachSessions.add(token);
  sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie('tl_co', token, 1) });
}

/* ============================ 路由 ============================ */
const { gzipSync } = require('node:zlib');
const staticCache = new Map();
function serveStatic(req, res, urlPath) {
  const map = {
    '/': 'index.html', '/student': 'student.html', '/coach': 'coach.html',
    '/board': 'board.html', '/remote': 'remote.html',
  };
  let file = map[urlPath];
  if (!file && urlPath.startsWith('/assets/')) file = 'assets/' + urlPath.slice('/assets/'.length);
  if (!file) return send404(res);
  const full = path.join(WEB_DIR, file);
  if (!full.startsWith(WEB_DIR) || !fs.existsSync(full) || !fs.statSync(full).isFile()) return send404(res);
  const ext = path.extname(full).toLowerCase();
  const stat = fs.statSync(full);
  const tag = `W/"${stat.size}-${stat.mtimeMs}"`;
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
    'Vary': 'Accept-Encoding', ETag: tag,
  };
  if (req.headers['if-none-match'] === tag) {
    res.writeHead(304, headers);
    return res.end();
  }
  // 仅缓存固定 web 目录的文本资源，SSE 和上传文件保持流式传输。
  const gzip = (req.headers['accept-encoding'] || '').split(',').some((v) => {
    const [encoding, quality] = v.trim().toLowerCase().split(/\s*;\s*q\s*=\s*/);
    return encoding === 'gzip' && (quality === undefined || Number(quality) > 0);
  });
  if (gzip && ['.html', '.js', '.css'].includes(ext)) {
    let entry = staticCache.get(full);
    if (entry?.tag !== tag) {
      entry = { tag, body: gzipSync(fs.readFileSync(full)) };
      staticCache.set(full, entry);
    }
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': entry.body.length });
    return res.end(entry.body);
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  fs.createReadStream(full).pipe(res);
}
/**
 * 项目资料下载。三种口径分开：
 *   /files/:id          下载原文件（学员/大屏都走这条，需要身份或入场码）
 *   /files/:id/view     给课件 iframe 用：HTML 直接内联渲染，其余等同下载
 * 存储名是随机串 + 白名单扩展名，用户传来的文件名只用于显示，绝不参与路径拼接。
 */
function serveFile(req, res, url, mode) {
  const id = Number(url.pathname.split('/')[2]);
  const f = store.getFile(id);
  if (!f) return send404(res);
  if (f.kind === 'link') {
    return sendJson(res, 400, { error: '这是一条外部链接，不是本站文件，请直接使用链接地址' });
  }
  const full = path.join(registry.filesDir(project.id), f.stored);
  if (!full.startsWith(registry.filesDir(project.id)) || !fs.existsSync(full)) {
    return sendJson(res, 410, { error: '文件已不在磁盘上，请重新上传' });
  }
  const inline = mode === 'view' && (f.mime || '').startsWith('text/html');
  const headers = {
    'Content-Type': f.mime || 'application/octet-stream',
    'Content-Length': fs.statSync(full).size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(f.name)}"`,
  };
  // 只有内联渲染 HTML 时才需要沙箱头。注意不能传 undefined 给 writeHead，
  // Node 会直接抛 ERR_HTTP_INVALID_HEADER_VALUE 让整个请求失败。
  if (inline) {
    headers['Content-Security-Policy'] = "sandbox allow-scripts allow-popups allow-forms; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'";
  }
  res.writeHead(200, headers);
  fs.createReadStream(full).pipe(res);
}
function send404(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
}

function replay(req, url, limit) {
  const since = Math.max(Number(url.searchParams.get('since') || 0), Number(req.headers['last-event-id'] || 0));
  const cursor = store.cursor();
  const source = url.searchParams.get('project');
  const reset = !Number.isSafeInteger(since) || since > cursor || (source && source !== String(project.id))
    || (since > 0 && since < Number(store.get('SELECT MIN(id) first FROM events').first) - 1);
  const events = reset ? [] : store.eventsSince(since, limit + 1);
  if (reset || events.length > limit) return { cursor, events: [], reset: true };
  return { cursor, events };
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const seg = p.split('/').filter(Boolean);      // ['api', ...]
  // 资料上传走原始字节：绝不能再顺手 JSON.parse 一遍，否则请求流被提前消费，
  // 后面 readRawBody 永远等不到 data 事件，请求会挂死到超时。
  const isRawUpload = p === '/api/coach/files' && req.method === 'POST';
  const body = (!isRawUpload && ['POST', 'PUT', 'PATCH'].includes(req.method))
    ? await readBody(req) : {};

  /* ---------- 公共 ---------- */
  if (p === '/api/login' && req.method === 'POST') return handleLogin(req, res, body);
  if (p === '/api/logout' && req.method === 'POST') {
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie('tl_st', '', 0) });
  }
  if (p === '/api/ping') {
    const me = currentUser(req);
    if (me) store.run('UPDATE students SET last_seen_ms = ? WHERE id = ?', Date.now(), me.id);
    return sendJson(res, 200, {
      server_ms: Date.now(), online: store.onlineStudentIds().length,
      seen: !!me, cursor: store.cursor(),
    });
  }
  // 只给对外读接口设入场码门槛；导师登录接口在其自身段落里校验导师态
  if (['/api/state', '/api/poll', '/api/events'].includes(p) && !requireCode(req, res, url)) return;
  if (p === '/api/state') {
    const me = currentUser(req);
    if (me) store.run('UPDATE students SET last_seen_ms = ? WHERE id = ?', Date.now(), me.id);
    return sendJson(res, 200, publicState(me, req));
  }
  if (p === '/api/poll') {
    return sendJson(res, 200, replay(req, url, 200));
  }
  if (p === '/api/events') {
    const me = currentUser(req);
    if (me) store.run('UPDATE students SET last_seen_ms = ? WHERE id = ?', Date.now(), me.id);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    res.write(`retry: 2000\n\n`);
    clients.add(res);
    const batch = replay(req, url, 500);
    if (batch.reset) res.write('event: resync\ndata: {}\n\n');
    for (const e of batch.events) {
      res.write(`id: ${e.id}\nevent: msg\ndata: ${JSON.stringify(e)}\n\n`);
    }
    const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* noop */ } }, 25000);
    beat.unref?.();
    req.on('close', () => { clearInterval(beat); clients.delete(res); });
    return;
  }
  if (p === '/api/answer' && req.method === 'POST') {
    const me = currentUser(req);
    if (!me) return sendJson(res, 401, { error: '请先登录' });
    const round = roundOf(body.round_id);
    if (!round) return sendJson(res, 404, { error: '轮次不存在' });
    if (round.status !== 'open') return sendJson(res, 409, { error: '本题已收题，无法提交' });
    const q = store.roundWithQuestion(round.id);
    const mode = round.mode || 'quiz';
    // 抢答题：只有拿到作答权的人能提交，其他人明确收到「被谁抢走」而不是静默失败
    if (mode === 'buzz') {
      if (round.phase === 'buzz') return sendJson(res, 409, { error: '本题正在抢答中，先点抢答按钮' });
      if (Number(round.winner_id) !== Number(me.id)) {
        const w = store.get('SELECT name FROM students WHERE id = ?', Number(round.winner_id));
        return sendJson(res, 403, { error: `本题已被${w ? w.name : '他人'}抢到，只有抢到的人可以作答` });
      }
    }
    store.run('UPDATE students SET last_seen_ms = ? WHERE id = ?', Date.now(), me.id);
    const bonus = mode === 'buzz' && round.winner_id != null ? Number(store.settings().buzz_bonus) : 0;
    const { answer, already } = gradeAndSave(store, {
      round, question: q, studentId: Number(me.id),
      picked: body.picked, submittedMs: Date.now(), bonus,
    });
    const shaped = {
      round_id: Number(answer.round_id), score: Number(answer.score),
      is_correct: Number(answer.is_correct) === 1, base_score: Number(answer.base_score),
      speed_score: Number(answer.speed_score), bonus_score: Number(answer.bonus_score || 0),
      speed_pct: Math.round(Number(answer.speed_ratio) * 100),
      picked: arrOf(answer.picked),
      streak: Number(answer.streak), multiplier: Number(answer.multiplier),
      latency_ms: Number(answer.latency_ms), mode, already,
    };
    if (!already) invalidateBoardCache();
    return sendJson(res, 200, { ok: true, result: shaped, my: publicState(me, req).my });
  }
  if (p === '/api/buzz' && req.method === 'POST') {
    const me = currentUser(req);
    if (!me) return sendJson(res, 401, { error: '请先登录' });
    const round = roundOf(body.round_id);
    if (!round) return sendJson(res, 404, { error: '轮次不存在' });
    if ((round.mode || 'quiz') !== 'buzz') return sendJson(res, 409, { error: '本题不是抢答题' });
    if (round.status !== 'open') return sendJson(res, 409, { error: '本题已结束' });
    if (round.phase !== 'buzz') return sendJson(res, 409, { error: '本题已选定抢答者' });
    const s = store.settings();
    const now = Date.now();
    // 只接受「客户端自报的反应时间」，并且用服务端时间窗做上下界校验：
    // 反应时间不能大于「推送至今的真实间隔」（留 2 秒时钟误差容忍），也不能低于人类下限。
    const elapsed = now - Number(round.pushed_ms);
    let reaction = Math.trunc(Number(body.reaction_ms));
    if (!Number.isFinite(reaction) || reaction < 0) reaction = elapsed;
    const capped = Math.min(reaction, elapsed);
    const { entry, duplicate } = store.addBuzzEntry({
      roundId: round.id, studentId: Number(me.id),
      reactionMs: capped, arriveMs: now, pushedMs: Number(round.pushed_ms),
      minMs: Number(s.buzz_min_ms),
    });
    store.run('UPDATE students SET last_seen_ms = ? WHERE id = ?', Date.now(), me.id);
    const ranking = store.buzzRanking(round.id);
    const valid = ranking.filter((r) => r.valid);
    const mine = ranking.find((r) => r.student_id === Number(me.id));
    const payload = {
      round_id: Number(round.id), student_id: Number(me.id), name: me.name,
      reaction_ms: Number(entry.reaction_ms), valid: Number(entry.valid) === 1,
      reason: entry.reason, place: mine ? mine.place : null,
      entrants: valid.length, duplicate,
      leading: valid[0] ? { student_id: valid[0].student_id, name: valid[0].name, reaction_ms: valid[0].reaction_ms } : null,
    };
    return sendJson(res, 200, { ok: true, result: payload });
  }

  if (p === '/api/draw' && req.method === 'POST') {
    const me = currentUser(req);
    if (!me) return sendJson(res, 401, { error: '请先登录' });
    const session = store.openDrawSession();
    if (!session) return sendJson(res, 409, { error: '当前没有进行中的抽签' });
    store.run('UPDATE students SET last_seen_ms = ? WHERE id = ?', Date.now(), me.id);
    const { slot, fresh } = store.takeDrawSlot(session.id, Number(me.id));
    if (!slot) return sendJson(res, 409, { error: '签已经抽完了，请等讲师收签' });
    // 抽到即入组：学员自己立刻看到新组别，大屏的各组名单也同步填充
    store.run('UPDATE students SET group_name = ? WHERE id = ?', slot.group_name, me.id);
    invalidateBoardCache();
    const state = store.drawState(session.id);
    const payload = {
      session_id: Number(session.id), student_id: Number(me.id), name: me.name,
      group_name: slot.group_name, fresh, remaining: state.remaining,
      first_time: fresh, state, board: publicBoard(true),
    };
    if (fresh) emit('draw_taken', payload);
    return sendJson(res, 200, {
      ok: true, group_name: slot.group_name, remaining: state.remaining,
      already: !fresh, my: publicState(me, req).my,
    });
  }

  /* ---------- 导师 ---------- */
  if (p === '/api/coach/login' && req.method === 'POST') return handleCoachLogin(req, res, body);
  if (p === '/api/coach/logout' && req.method === 'POST') {
    const c = parseCookies(req);
    if (c.tl_co) coachSessions.delete(c.tl_co);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie('tl_co', '', 0) });
  }
  if (!p.startsWith('/api/coach/')) return sendJson(res, 404, { error: `未知接口 ${p}` });
  if (!requireCoach(req, res)) return;

  if (p === '/api/coach/state') {
    return sendJson(res, 200, {
      ...publicState(null, req),
      questions: store.all('SELECT * FROM questions ORDER BY id DESC').map((q) => store.fullQuestion(q)),
      rounds: store.all(`
        SELECT r.*, q.stem, q.type, q.answers FROM rounds r JOIN questions q ON q.id = r.question_id
        ORDER BY r.id DESC LIMIT 50`).map((r) => ({
        id: Number(r.id), seq: Number(r.seq), question_id: Number(r.question_id),
        mode: r.mode || 'quiz', phase: r.phase || 'answer', status: r.status,
        winner_id: r.winner_id == null ? null : Number(r.winner_id),
        stem: r.stem, type: r.type, answers: JSON.parse(r.answers),
        open_ms: Number(r.open_ms), base_score: Number(r.base_score), speed_bonus: Number(r.speed_bonus),
        pushed_ms: Number(r.pushed_ms), close_ms: r.close_ms ? Number(r.close_ms) : null,
        progress: store.progress(r.id),
        buzz: (r.mode || 'quiz') === 'buzz' ? store.buzzRanking(r.id) : null,
      })),
      students: store.leaderboard({ sort: 'total' }),
      groups: store.groupBoard(),
      decks: store.listDecks().map((d) => ({
        id: Number(d.id), name: d.name, pages: Number(d.pages),
        active: Number(d.active) === 1, page_idx: Number(d.page_idx), updated_ms: Number(d.updated_ms),
      })),
      deck_detail: store.activeDeck() ? {
        ...store.getDeck(store.activeDeck().id),
        pages: store.deckPages(store.activeDeck().id).map((pg) => ({
          id: Number(pg.id), idx: Number(pg.idx), kind: pg.kind, title: pg.title,
          file_id: pg.file_id == null ? null : Number(pg.file_id), url: pg.url, note: pg.note,
          bytes: pg.kind === 'html' ? Buffer.byteLength(pg.content || '') : 0,
        })),
      } : null,
      files: store.listFiles({ limit: 100 }).map((f) => ({
        ...fileRowPublic(f), pushed: Number(f.pushed) === 1, sha256: f.sha256,
      })),
      draw: (() => {
        const open = store.openDrawSession();
        return open ? {
          session_id: Number(open.id), group_count: Number(open.group_count),
          pool: open.pool, created_ms: Number(open.created_ms),
          state: store.drawState(open.id),
        } : null;
      })(),
      project: { id: project.id, name: project.name, note: project.note || '' },
      app_name: registry.appName(),
      projects: registry.list().map(projectRow),
      adjustments: store.all(`
        SELECT j.id, j.delta, j.reason, j.actor, j.created_ms, j.group_name, s.name, s.group_name AS stu_group
        FROM adjustments j LEFT JOIN students s ON s.id = j.student_id
        ORDER BY j.id DESC LIMIT 40`),
      settings_all: store.settings(),
      audit: auditBalance(store),
      online_ids: store.onlineStudentIds(),
      lottery_pool: {
        all: store.all('SELECT id, name, phone_tail, group_name FROM students').length,
        online: store.onlineStudentIds().length,
        after_exclude: lotteryPool('all').length,
      },
    });
  }

  if (p === '/api/coach/questions' && req.method === 'POST') {
    const q = {
      type: ['single', 'multi', 'bool'].includes(body.type) ? body.type : 'single',
      stem: String(body.stem || '').trim(),
      options: (body.options || []).map((o, i) => ({ key: o.key || String.fromCharCode(65 + i), text: String(o.text || '').trim() })).filter((o) => o.text),
      answers: normalizePicked(body.answers),
      analysis: String(body.analysis || ''), tag: String(body.tag || ''),
      open_ms: numOrNull(body.open_ms), base_score: numOrNull(body.base_score),
    };
    if (!q.stem || q.options.length < 2 || !q.answers.length) {
      return sendJson(res, 400, { error: '题干、至少两个选项、至少一个正确答案都不能少' });
    }
    const id = saveQuestion(q);
    emit('questions_changed', { count: Number(store.get('SELECT COUNT(*) c FROM questions').c) });
    return sendJson(res, 200, { ok: true, id });
  }
  if (p.startsWith('/api/coach/questions/') && req.method === 'PUT') {
    const id = Number(seg[3]);
    const q = store.get('SELECT * FROM questions WHERE id = ?', id);
    if (!q) return sendJson(res, 404, { error: '题目不存在' });
    const next = {
      type: ['single', 'multi', 'bool'].includes(body.type) ? body.type : q.type,
      stem: body.stem != null ? String(body.stem).trim() : q.stem,
      options: body.options ? body.options.map((o, i) => ({ key: o.key || String.fromCharCode(65 + i), text: String(o.text).trim() })).filter((o) => o.text) : JSON.parse(q.options),
      answers: body.answers ? normalizePicked(body.answers) : JSON.parse(q.answers),
      analysis: body.analysis != null ? String(body.analysis) : q.analysis,
      tag: body.tag != null ? String(body.tag) : q.tag,
      base_score: body.base_score !== undefined ? numOrNull(body.base_score) : q.base_score,
      open_ms: body.open_ms !== undefined ? numOrNull(body.open_ms) : q.open_ms,
    };
    if (!next.stem || next.options.length < 2 || !next.answers.length) {
      return sendJson(res, 400, { error: '题干、至少两个选项、至少一个正确答案都不能少' });
    }
    store.run(
      `UPDATE questions SET type=?, stem=?, options=?, answers=?, analysis=?, tag=?, base_score=?, open_ms=? WHERE id=?`,
      next.type, next.stem, JSON.stringify(next.options), JSON.stringify(next.answers),
      next.analysis, next.tag, next.base_score, next.open_ms, id
    );
    emit('questions_changed', { count: Number(store.get('SELECT COUNT(*) c FROM questions').c), id });
    return sendJson(res, 200, { ok: true });
  }
  if (p.startsWith('/api/coach/questions/') && req.method === 'DELETE') {
    const id = Number(seg[3]);
    const used = Number(store.get('SELECT COUNT(*) c FROM rounds WHERE question_id = ?', id).c);
    if (used) return sendJson(res, 409, { error: `该题已被 ${used} 次推送使用，请改用编辑而不是删除` });
    store.run('DELETE FROM questions WHERE id = ?', id);
    emit('questions_changed', { count: Number(store.get('SELECT COUNT(*) c FROM questions').c), id });
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/coach/questions/import' && req.method === 'POST') {
    const blocks = String(body.text || '').split(/\n\s*\n/);
    const made = [], failed = [];
    blocks.forEach((b, i) => {
      if (!b.trim()) return;
      const q = parseQuestionBlock(b);
      if (q) made.push(saveQuestion(q));
      else failed.push(i + 1);
    });
    if (made.length) emit('questions_changed', { count: Number(store.get('SELECT COUNT(*) c FROM questions').c) });
    return sendJson(res, 200, { ok: true, imported: made.length, failed_blocks: failed });
  }
  if (p === '/api/coach/push' && req.method === 'POST') {
    try {
      const id = pushRound(body.question_id, body.open_ms);
      return sendJson(res, 200, { ok: true, round_id: id });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }
  if (p === '/api/coach/close' && req.method === 'POST') {
    const id = Number(body.round_id || (store.liveRound() || {}).id || 0);
    if (!id) return sendJson(res, 404, { error: '当前没有开放中的题目' });
    const r = closeRound(id, { auto: false });
    return sendJson(res, r ? 200 : 409, r ? { ok: true } : { error: '该轮已结束' });
  }
  if (p === '/api/coach/next' && req.method === 'POST') {
    // 按题库顺序推下一题（未考过的最早一题）
    const used = store.all('SELECT DISTINCT question_id FROM rounds').map((r) => Number(r.question_id));
    const all = store.all('SELECT id FROM questions ORDER BY id');
    const next = all.find((q) => !used.includes(Number(q.id)));
    if (!next) return sendJson(res, 404, { error: '题库已用完' });
    const mode = body.mode === 'buzz' ? 'buzz' : 'quiz';
    return sendJson(res, 200, { ok: true, mode, round_id: pushRound(next.id, body.open_ms, mode) });
  }

  /* ---------- 抢答 ---------- */
  if (p === '/api/coach/buzz' && req.method === 'POST') {
    if (!body.question_id) return sendJson(res, 400, { error: '需要 question_id' });
    const id = pushRound(body.question_id, body.open_ms, 'buzz');
    return sendJson(res, 200, { ok: true, round_id: id });
  }
  if (p === '/api/coach/buzz/finish' && req.method === 'POST') {
    const live = store.liveRound();
    const id = Number(body.round_id || (live || {}).id || 0);
    if (!id) return sendJson(res, 404, { error: '没有开放中的轮次' });
    const r = finishBuzz(id);
    if (!r) return sendJson(res, 409, { error: '本题不是抢答题或已结束' });
    const ranking = store.buzzRanking(id);
    return sendJson(res, 200, {
      ok: true,
      winner: ranking.find((x) => x.valid) || null,
      entrants: ranking.filter((x) => x.valid).length,
    });
  }
  if (p === '/api/coach/buzz/reopen' && req.method === 'POST') {
    const live = store.liveRound();
    const round = roundOf(body.round_id || (live || {}).id);
    if (!round || (round.mode || 'quiz') !== 'buzz') return sendJson(res, 404, { error: '本题不是抢答题' });
    if (Number(store.get('SELECT COUNT(*) c FROM answers WHERE round_id = ?', round.id).c) > 0) {
      return sendJson(res, 409, { error: '本题已有人作答，不能重开抢答（请收题后另推一题）' });
    }
    const now = Date.now();
    const s = store.settings();
    store.run('DELETE FROM buzz_entries WHERE round_id = ?', round.id);
    store.run("UPDATE rounds SET phase = 'buzz', winner_id = NULL, pushed_ms = ?, open_ms = ? WHERE id = ?",
      now, Number(body.open_ms || s.buzz_open_ms), round.id);
    emit('buzz_reopen', { round_id: Number(round.id), pushed_ms: now, deadline_ms: now + Number(body.open_ms || s.buzz_open_ms) });
    startProgressTicker();
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- 大屏入场二维码 ---------- */
  if (p === '/api/coach/qr' && req.method === 'POST') {
    if (body.show != null) store.set('qr_show', body.show ? 1 : 0);
    if (body.with_code != null) store.set('qr_with_code', body.with_code ? 1 : 0);
    if (body.public_url !== undefined) {
      const u = String(body.public_url).trim().replace(/\/+$/, '').slice(0, 120);
      if (u && !/^https?:\/\/[\w.\-]+(:\d+)?(\/[\w.\-~%]*)*$/i.test(u)) {
        return sendJson(res, 400, { error: '对外地址格式不对，应形如 http://192.0.2.10 或 https://train.example.com' });
      }
      store.set('public_url', u);
    }
    const qr = studentUrl(req);
    emit('qr_changed', qr);
    return sendJson(res, 200, { ok: true, qr });
  }
  /* ---------- 大屏展示开关（排名公布范围） ---------- */
  if (p === '/api/coach/board-view' && req.method === 'POST') {
    const mode = ['always', 'reveal', 'hidden'].includes(body.rank_mode) ? body.rank_mode : null;
    if (!mode) return sendJson(res, 400, { error: 'rank_mode 需为 always / reveal / hidden' });
    store.set('board_rank', mode);
    invalidateBoardCache();
    // 立刻广播：大屏不需要刷新就能把榜单收起或放出来
    emit('view_changed', { rank_mode: mode, board: publicBoard(true) });
    return sendJson(res, 200, { ok: true, rank_mode: mode });
  }

  /* ---------- 项目管理 ---------- */
  if (p === '/api/coach/projects' && req.method === 'GET') {
    return sendJson(res, 200, {
      app_name: registry.appName(),
      active_id: project.id,
      projects: registry.list().map(projectRow),
    });
  }
  if (p === '/api/coach/projects' && req.method === 'POST') {
    let created;
    try { created = registry.create(body.name, { seedDemo: !!body.seed_demo, note: body.note }); }
    catch (e) { return sendJson(res, 400, { error: e.message }); }
    const was = { id: project.id, name: project.name };
    openProject(created.id);                    // 新项目直接切过去，避免「建完还在旧项目里录题」的误会
    emit('project_switched', {
      id: created.id, name: created.name, from: was,
      reason: 'created', board: publicBoard(true),
    });
    return sendJson(res, 200, { ok: true, project: projectRow(created), switched_from: was });
  }
  if (p === '/api/coach/projects/switch' && req.method === 'POST') {
    const target = registry.get(body.id);
    if (!target) return sendJson(res, 404, { error: '项目不存在' });
    if (target.id === project.id) return sendJson(res, 200, { ok: true, unchanged: true });
    const was = { id: project.id, name: project.name };
    try { openProject(target.id); } catch (e) { return sendJson(res, 400, { error: e.message }); }
    emit('project_switched', { id: target.id, name: target.name, from: was, reason: 'switched', board: publicBoard(true) });
    return sendJson(res, 200, { ok: true, from: was, to: { id: target.id, name: target.name } });
  }
  if (p === '/api/coach/projects/rename' && req.method === 'POST') {
    try {
      const q = registry.rename(body.id, body.name);
      if (q.id === project.id) project.name = q.name;
      emit('project_renamed', { id: q.id, name: q.name });
      return sendJson(res, 200, { ok: true, project: projectRow(q) });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }
  if (p === '/api/coach/projects/archive' && req.method === 'POST') {
    try {
      const q = registry.setArchived(body.id, !!body.archived);
      if (q.archived && q.id === project.id) {
        const next = registry.list().find((x) => !x.archived);
        if (next) openProject(next.id); else currentProjectOrInit();
        emit('project_switched', { id: project.id, name: project.name, reason: 'archived', board: publicBoard(true) });
      }
      return sendJson(res, 200, { ok: true, project: projectRow(q) });
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }
  if (p === '/api/coach/app-name' && req.method === 'POST') {
    const name = registry.setAppName(body.name);
    emit('brand_changed', { app_name: name });
    return sendJson(res, 200, { ok: true, app_name: name });
  }
  if (p === '/api/coach/projects/export' && req.method === 'GET') {
    // 导出前先 checkpoint，保证 WAL 里的最近写入已经在文件内，下载到的是一份能直接打开的库
    try { store.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* 已经干净 */ }
    const full = project.db_file;
    if (!fs.existsSync(full)) return sendJson(res, 404, { error: '数据文件还没生成' });
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': fs.statSync(full).size,
      'Content-Disposition': `attachment; filename="project-${encodeURIComponent(project.name)}-${new Date().toISOString().slice(0, 10)}.db"`,
    });
    return fs.createReadStream(full).pipe(res);
  }

  /* ---------- 资料文件 ---------- */
  if (p === '/api/coach/files' && req.method === 'POST') {
    const { base, ext, display } = sanitizeName(url.searchParams.get('name') || body.name);
    if (ext && !EXT_MIME[ext]) return sendJson(res, 415, { error: `不支持的文件类型 .${ext}` });
    const buf = await readRawBody(req, MAX_UPLOAD_MB * 1024 * 1024);
    if (!buf.length) return sendJson(res, 400, { error: '文件内容为空' });
    const stored = `${crypto.randomBytes(10).toString('hex')}${ext ? '.' + ext : ''}`;
    const dir = registry.filesDir(project.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, stored), buf);
    const f = store.addFile({
      name: display, stored, size: buf.length,
      mime: mimeOf(ext, req.headers['x-file-mime']),
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      note: String(url.searchParams.get('note') || body.note || '').slice(0, 80),
    });
    return sendJson(res, 200, { ok: true, file: fileRowPublic(f) });
  }
  if (p === '/api/coach/links' && req.method === 'POST') {
    const name = String(body.name || '').trim().slice(0, 120);
    if (!name) return sendJson(res, 400, { error: '链接标题不能为空' });
    const chk = safeExternalUrl(body.url);
    if (!chk.ok) return sendJson(res, 400, { error: chk.error });
    const link = store.addLink({ name, url: chk.value, note: String(body.note || '').slice(0, 80) });
    // 允许一步到位：加了链接顺手推送，省一次点击
    if (body.push) {
      store.markFilePushed(link.id);
      emit('file_push', { ...fileRowPublic(store.getFile(link.id)), by: '导师推送' });
      return sendJson(res, 200, { ok: true, file: fileRowPublic(store.getFile(link.id)), pushed: true });
    }
    return sendJson(res, 200, { ok: true, file: fileRowPublic(link) });
  }
  if (p === '/api/coach/links/update' && req.method === 'POST') {
    const f = store.getFile(body.file_id);
    if (!f) return sendJson(res, 404, { error: '链接不存在' });
    if (f.kind !== 'link') return sendJson(res, 409, { error: '这是上传的文件，不是外部链接' });
    if (body.url !== undefined) {
      const chk = safeExternalUrl(body.url);
      if (!chk.ok) return sendJson(res, 400, { error: chk.error });
      body.url = chk.value;
    }
    const upd = store.updateLink(f.id, body);
    emit('file_update', { file: fileRowPublic(upd) });
    return sendJson(res, 200, { ok: true, file: fileRowPublic(upd) });
  }
  if (p === '/api/coach/files/push' && req.method === 'POST') {
    const f = store.markFilePushed(body.file_id);
    if (!f) return sendJson(res, 404, { error: '文件不存在' });
    emit('file_push', { ...fileRowPublic(f), note: f.note || '', by: '导师推送' });
    return sendJson(res, 200, { ok: true, file: fileRowPublic(f) });
  }
  if (p === '/api/coach/files/hide' && req.method === 'POST') {
    // 从学员端撤下：只改数据库标记，磁盘文件保留
    store.run('UPDATE files SET pushed = 0 WHERE id = ?', Number(body.file_id));
    emit('file_hide', { file_id: Number(body.file_id) });
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/coach/files/delete' && req.method === 'POST') {
    const f = store.getFile(body.file_id);
    if (!f) return sendJson(res, 404, { error: '文件不存在' });
    store.deleteFileRow(f.id);
    // 磁盘文件不直接删：挪到 .removed 目录，误删可恢复；外部链接没有磁盘文件
    if (f.kind !== 'link') try {
      const dir = registry.filesDir(project.id);
      const gone = path.join(dir, '.removed');
      fs.mkdirSync(gone, { recursive: true });
      fs.renameSync(path.join(dir, f.stored), path.join(gone, `${Date.now()}-${f.stored}`));
    } catch (e) { console.error('[files] 挪走已删文件失败（记录已删除，文件留在原位）：', e.message); }
    emit('file_delete', { file_id: Number(f.id), name: f.name });
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- 课件 ---------- */
  if (p === '/api/coach/decks' && req.method === 'POST') {
    const d = store.createDeck(body.name);
    emit('decks_changed', { count: store.listDecks().length });
    return sendJson(res, 200, { ok: true, deck: d });
  }
  if (p === '/api/coach/decks/rename' && req.method === 'POST') {
    const d = store.renameDeck(body.deck_id, body.name);
    if (!d) return sendJson(res, 404, { error: '课件不存在' });
    emit('decks_changed', { count: store.listDecks().length });
    return sendJson(res, 200, { ok: true, deck: d });
  }
  if (p === '/api/coach/decks/delete' && req.method === 'POST') {
    const live = store.activeDeck();
    if (live && Number(live.id) === Number(body.deck_id)) store.setActiveDeck(null, 0);
    store.deleteDeck(body.deck_id);
    if (live && Number(live.id) === Number(body.deck_id)) emit('courseware_close', {});
    emit('decks_changed', { count: store.listDecks().length });
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/coach/decks/pages' && req.method === 'POST') {
    const deck = store.getDeck(body.deck_id);
    if (!deck) return sendJson(res, 404, { error: '课件不存在' });
    const kind = ['html', 'file', 'url'].includes(body.kind) ? body.kind : null;
    if (!kind) return sendJson(res, 400, { error: 'kind 需为 html / file / url' });
    let content = '', file = null, link = '';
    if (kind === 'html') {
      content = String(body.content || '');
      if (!content.trim()) return sendJson(res, 400, { error: '粘贴的 HTML 是空的' });
      if (content.length > 4 * 1024 * 1024) return sendJson(res, 400, { error: '单页 HTML 不能超过 4MB' });
    }
    if (kind === 'file') {
      file = store.getFile(body.file_id);
      if (!file) return sendJson(res, 404, { error: '要先上传 HTML 文件，再添加到课件' });
      if (file.kind === 'link') {
        return sendJson(res, 415, { error: `「${file.name}」是外部链接，不能作为本地课件页；请改用「外部网址」类型直接填地址` });
      }
      if (!(file.mime || '').startsWith('text/html')) {
        return sendJson(res, 415, { error: `「${file.name}」不是 HTML 文件，无法作为课件页` });
      }
    }
    if (kind === 'url') {
      const chk = safeExternalUrl(body.url);
      if (!chk.ok) return sendJson(res, 400, { error: chk.error });
      link = chk.value;
    }
    const page = store.addDeckPage(deck.id, {
      kind, title: String(body.title || '').slice(0, 80), content,
      file_id: file ? file.id : null, url: link, note: String(body.note || '').slice(0, 120),
    });
    emit('decks_changed', { count: store.listDecks().length, deck_id: deck.id });
    return sendJson(res, 200, { ok: true, page });
  }
  if (p === '/api/coach/decks/pages/move' && req.method === 'POST') {
    if (!store.moveDeckPage(body.page_id, body.delta)) return sendJson(res, 404, { error: '页不存在' });
    emit('decks_changed', { count: store.listDecks().length });
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/coach/decks/pages/delete' && req.method === 'POST') {
    if (!store.deleteDeckPage(body.page_id)) return sendJson(res, 404, { error: '页不存在' });
    const live = store.activeDeck();
    if (live) {
      const pages = store.deckPages(live.id);
      const idx = Math.min(Number(live.page_idx), Math.max(0, pages.length - 1));
      store.setDeckPageIdx(live.id, idx);
      if (pages.length) await showCoursewarePage(live, idx);
      else emit('courseware_close', { reason: 'no_pages' });
    }
    emit('decks_changed', { count: store.listDecks().length });
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/coach/courseware/open' && req.method === 'POST') {
    const deck = store.getDeck(body.deck_id);
    if (!deck) return sendJson(res, 404, { error: '课件不存在' });
    const pages = store.deckPages(deck.id);
    if (!pages.length) return sendJson(res, 400, { error: '这个课件还没有页，先加一页再推送' });
    const idx = Math.max(0, Math.min(Number(body.page ?? 0), pages.length - 1));
    store.setActiveDeck(deck.id, idx);
    await showCoursewarePage(store.getDeck(deck.id), idx);
    return sendJson(res, 200, { ok: true, page: idx, pages: pages.length });
  }
  if (p === '/api/coach/courseware/page' && req.method === 'POST') {
    const deck = store.activeDeck();
    if (!deck) return sendJson(res, 404, { error: '当前没有在播的课件' });
    const pages = store.deckPages(deck.id);
    if (!pages.length) return sendJson(res, 400, { error: '课件没有页' });
    let idx = body.index != null ? Number(body.index)
      : Number(deck.page_idx) + Number(body.delta || 1);
    idx = Math.max(0, Math.min(pages.length - 1, idx));
    if (idx === Number(deck.page_idx) && body.index == null && body.delta > 0) {
      return sendJson(res, 200, { ok: true, at_end: true, page: idx, pages: pages.length });
    }
    store.setDeckPageIdx(deck.id, idx);
    await showCoursewarePage(store.getDeck(deck.id), idx);
    return sendJson(res, 200, { ok: true, page: idx, pages: pages.length });
  }
  if (p === '/api/coach/courseware/close' && req.method === 'POST') {
    store.setActiveDeck(null, 0);
    emit('courseware_close', {});
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- 抽签分组 ---------- */
  if (p === '/api/coach/draw/start' && req.method === 'POST') {
    const s = store.settings();
    const pool = body.pool === 'all' ? 'all'
      : String(body.pool || '').startsWith('group:') ? String(body.pool) : 'online';
    let candidates = store.all('SELECT id, name, group_name FROM students');
    if (pool === 'online') {
      const ids = new Set(store.onlineStudentIds());
      candidates = candidates.filter((r) => ids.has(Number(r.id)));
    } else if (pool !== 'all') {
      const g = pool.slice(6);
      candidates = candidates.filter((r) => (r.group_name || '未分组') === g);
    }
    if (candidates.length < 2) {
      return sendJson(res, 400, { error: `可抽签的学员只有 ${candidates.length} 人，至少 2 人（当前范围：${pool === 'all' ? '全部学员' : pool === 'online' ? '在线学员' : pool.slice(6)}）` });
    }
    // 组数超过人数时降到人数，避免出现空组
    const gc = Math.max(2, Math.min(Number(body.group_count || s.draw_group_count), candidates.length));
    const names = (s.groups || []).slice(0, gc);
    const finalNames = names.length >= gc ? names : [...names, ...defaultGroupNames(gc).slice(names.length)];
    const open = store.openDrawSession();
    if (open) store.run("UPDATE draw_sessions SET status = 'closed', closed_ms = ? WHERE id = ?", Date.now(), open.id);
    const { session, sizes, total } = store.createDrawSession({
      groupCount: gc, pool, students: candidates, groupNames: finalNames,
    });
    store.set('draw_group_count', gc);
    store.set('draw_pool', pool);
    emit('draw_open', {
      session_id: Number(session.id), group_count: gc, pool,
      created_ms: Number(session.created_ms),
      sizes, total, candidates: candidates.map((c) => ({ id: Number(c.id), name: c.name })),
    });
    return sendJson(res, 200, { ok: true, session_id: Number(session.id), sizes, total, pool_size: candidates.length });
  }
  if (p === '/api/coach/draw/close' && req.method === 'POST') {
    const session = store.openDrawSession();
    if (!session) return sendJson(res, 404, { error: '当前没有进行中的抽签' });
    const state = store.drawState(session.id);
    const taken = new Set(state.groups.flatMap((g) => g.members.map((m) => m.student_id)));
    const pending = store.all('SELECT id, name, group_name FROM students')
      .filter((r) => !taken.has(Number(r.id)));
    const assigned = store.closeDrawSession(session.id, pending);
    let applied = 0;
    if (body.apply !== false) {
      applied = store.applyDrawGroups(session.id);
      emit('groups_changed', { reason: 'draw', board: publicBoard(true) });
    }
    const final = store.drawState(session.id);
    emit('draw_closed', {
      session_id: Number(session.id), auto_assigned: assigned, applied,
      state: final, board: publicBoard(true),
    });
    return sendJson(res, 200, { ok: true, auto_assigned: assigned, applied, state: final });
  }
  if (p === '/api/coach/draw/cancel' && req.method === 'POST') {
    const session = store.openDrawSession();
    if (!session) return sendJson(res, 404, { error: '当前没有进行中的抽签' });
    store.run("UPDATE draw_sessions SET status = 'closed', closed_ms = ? WHERE id = ?", Date.now(), session.id);
    emit('draw_cancel', { session_id: Number(session.id) });
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/coach/lottery/start' && req.method === 'POST') {
    const pool = ['all', 'online'].includes(body.pool) ? body.pool
      : String(body.pool || '').startsWith('group:') ? body.pool : 'all';
    const avail = lotteryPool(pool);
    if (!avail.length) return sendJson(res, 400, { error: '抽奖池为空（可能中奖者已全部剔除）' });
    const draw = Math.max(1, Math.min(Number(body.draw_count) || 1, avail.length));
    const r = store.run(
      "INSERT INTO lottery_rounds(prize, draw_count, pool, status, started_ms) VALUES(?,?,?,?,?)",
      String(body.prize || '').slice(0, 20) || '幸运奖', draw, pool, 'drawing', Date.now()
    );
    store.run("UPDATE lottery_rounds SET status = 'done', ended_ms = ? WHERE status = 'drawing' AND id <> ?", Date.now(), r.lastInsertRowid);
    emit('lottery_start', {
      lottery_id: r.lastInsertRowid, prize: String(body.prize || '').slice(0, 20) || '幸运奖',
      draw_count: draw, pool, pool_size: avail.length,
      names: avail.map((a) => a.name),
    });
    return sendJson(res, 200, { ok: true, lottery_id: r.lastInsertRowid, pool_size: avail.length });
  }
  if (p === '/api/coach/lottery/draw' && req.method === 'POST') {
    const lr = store.get('SELECT * FROM lottery_rounds WHERE id = ?', Number(body.lottery_id));
    if (!lr) return sendJson(res, 404, { error: '抽奖轮次不存在' });
    if (lr.status === 'done') return sendJson(res, 409, { error: '本轮已开过奖' });
    const s = store.settings();
    let avail = lotteryPool(lr.pool);
    // 同一轮内部去重（防并发重复中奖）
    const alreadyThisRound = new Set(store.all(
      'SELECT student_id FROM lottery_winners WHERE lottery_id = ?', lr.id).map((r) => Number(r.student_id)));
    avail = avail.filter((a) => !alreadyThisRound.has(a.id));
    if (!avail.length) return sendJson(res, 400, { error: '抽奖池已空' });
    const n = Math.min(Number(lr.draw_count), avail.length);
    const picks = [];
    const bag = avail.slice();
    for (let i = 0; i < n; i++) {
      const j = crypto.randomInt(0, bag.length);
      picks.push(bag.splice(j, 1)[0]);
    }
    const pts = Number(s.lottery_points);
    const now = Date.now();
    for (const p of picks) {
      store.run(
        `INSERT INTO lottery_winners(lottery_id, student_id, prize, points, drawn_ms) VALUES(?,?,?,?,?)
         ON CONFLICT(lottery_id, student_id) DO NOTHING`,
        lr.id, p.id, lr.prize, pts, now
      );
      if (pts !== 0) {
        store.run(
          'INSERT INTO adjustments(student_id, group_name, delta, reason, actor, created_ms) VALUES(?,?,?,?,?,?)',
          p.id, null, pts, `中奖：${lr.prize}`, 'lottery', now
        );
      }
    }
    store.run("UPDATE lottery_rounds SET status = 'done', ended_ms = ? WHERE id = ?", now, lr.id);
    const winners = store.all(
      `SELECT w.student_id, w.prize, w.points, s.name, s.group_name, s.phone_tail
       FROM lottery_winners w JOIN students s ON s.id = w.student_id WHERE w.lottery_id = ?`, lr.id
    ).map((w) => ({ ...w, student_id: Number(w.student_id), points: Number(w.points) }));
    // 广播给大屏的名单不带手机尾号
    const pubWinners = winners.map((w) => ({
      student_id: w.student_id, name: w.name, group_name: w.group_name,
      prize: w.prize, points: w.points,
    }));
    emit('lottery_win', {
      lottery_id: Number(lr.id), prize: lr.prize, winners: pubWinners,
      board: publicBoard(true),
      remaining_pool: lotteryPool(lr.pool).length,
    });
    return sendJson(res, 200, { ok: true, winners });
  }
  if (p === '/api/coach/lottery/reset' && req.method === 'POST') {
    if (body.mode === 'clear_winners') store.run('DELETE FROM lottery_winners');
    else if (body.mode === 'clear_rounds') store.run('DELETE FROM lottery_rounds');
    else return sendJson(res, 400, { error: 'mode 需为 clear_winners 或 clear_rounds' });
    emit('lottery_reset', { mode: body.mode });
    return sendJson(res, 200, { ok: true, pool: lotteryPool('all').length });
  }

  if (p === '/api/coach/adjust' && req.method === 'POST') {
    const delta = Math.trunc(Number(body.delta));
    if (!Number.isFinite(delta) || delta === 0) return sendJson(res, 400, { error: '加分数值不能为 0' });
    if (Math.abs(delta) > 1000) return sendJson(res, 400, { error: '单次加分上限 ±1000' });
    const reason = String(body.reason || '').slice(0, 60) || '导师手动加分';
    if (body.student_id) {
      const st = store.get('SELECT * FROM students WHERE id = ?', Number(body.student_id));
      if (!st) return sendJson(res, 404, { error: '学员不存在' });
      store.run(
        'INSERT INTO adjustments(student_id, group_name, delta, reason, actor, created_ms) VALUES(?,?,?,?,?,?)',
        st.id, null, delta, reason, 'coach', Date.now());
      emit('adjust', { student_id: Number(st.id), name: st.name, delta, reason });
    } else if (body.group_name) {
      const members = store.all('SELECT id, name FROM students WHERE group_name = ?', String(body.group_name));
      if (!members.length) return sendJson(res, 404, { error: '该组没有学员' });
      for (const m of members) {
        store.run(
          'INSERT INTO adjustments(student_id, group_name, delta, reason, actor, created_ms) VALUES(?,?,?,?,?,?)',
          m.id, String(body.group_name), delta, reason, 'coach', Date.now());
      }
      emit('adjust', { group_name: String(body.group_name), delta, reason, members: members.length });
    } else {
      return sendJson(res, 400, { error: '需要 student_id 或 group_name' });
    }
    return sendJson(res, 200, {
      ok: true,
      board: publicBoard(true),
      audit: auditBalance(store),
    });
  }
  if (p === '/api/coach/announce' && req.method === 'POST') {
    const text = String(body.text || '').trim().slice(0, 120);
    if (!text) return sendJson(res, 400, { error: '广播内容为空' });
    const r = store.run('INSERT INTO announcements(text, ms) VALUES(?,?)', text, Date.now());
    store.run('DELETE FROM announcements WHERE id <= (SELECT MAX(id) - 50 FROM announcements)');
    emit('announce', { id: r.lastInsertRowid, text, ms: Date.now() });
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/coach/move-student' && req.method === 'POST') {
    const st = store.get('SELECT * FROM students WHERE id = ?', Number(body.student_id));
    if (!st) return sendJson(res, 404, { error: '学员不存在' });
    // 允许显式移回「未分组」（传空字符串）；只有完全没带这个字段才是误操作
    if (body.group_name === undefined) return sendJson(res, 400, { error: '缺少目标分组（可用空字符串表示未分组）' });
    const g = String(body.group_name).slice(0, 16);
    store.run('UPDATE students SET group_name = ? WHERE id = ?', g, st.id);
    emit('student_moved', { student_id: Number(st.id), name: st.name, group_name: g || '未分组',
      board: publicBoard(true) });
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/coach/settings' && req.method === 'POST') {
    const numMap = {
      base_score: [0, 100], speed_bonus: [0, 100], streak_step: [0, 1],
      streak_cap: [0, 20], open_ms: [5000, 600000], online_window_ms: [10000, 1800000],
      lottery_points: [-100, 1000],
      buzz_open_ms: [1000, 60000], buzz_bonus: [0, 500], buzz_min_ms: [0, 1000],
      draw_group_count: [2, 20],
    };
    try {
      for (const [k, [lo, hi]] of Object.entries(numMap)) {
        if (body[k] == null) continue;
        const v = k === 'streak_step' ? Number(body[k]) : Math.trunc(Number(body[k]));
        if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`${k} 取值需在 ${lo}~${hi}`);
        store.set(k, v);
      }
      if (body.title != null) store.set('title', String(body.title).slice(0, 40));
      if (body.multi_mode != null) store.set('multi_mode', body.multi_mode === 'half' ? 'half' : 'strict');
      if (body.lottery_exclude_winners != null) store.set('lottery_exclude_winners', body.lottery_exclude_winners ? 1 : 0);
      if (body.access_code != null) store.set('access_code', String(body.access_code).replace(/\D/g, '').slice(0, 8));
      if (body.rank_mode != null) {
        const m = ['always', 'reveal', 'hidden'].includes(body.rank_mode) ? body.rank_mode : 'always';
        store.set('board_rank', m);
      }
      if (body.draw_pool != null) store.set('draw_pool', body.draw_pool === 'all' ? 'all' : 'online');
      if (body.public_url !== undefined) {
        const u = String(body.public_url).trim().replace(/\/+$/, '').slice(0, 120);
        if (u && !/^https?:\/\/[\w.\-]+(:\d+)?$/i.test(u)) {
          throw new Error('对外地址应形如 http://192.0.2.10 或 https://train.example.com（不要带路径）');
        }
        store.set('public_url', u);
      }
      if (body.qr_with_code != null) store.set('qr_with_code', body.qr_with_code ? 1 : 0);
      if (body.remote_map && typeof body.remote_map === 'object') {
        const ACTIONS = ['next', 'prev', 'action', 'stop', 'push', 'reveal', 'buzz', 'lottery', 'draw', 'none'];
        const map = {};
        for (const [key, act] of Object.entries(body.remote_map)) {
          const k = String(key).length === 1 ? key : String(key);      // 单字符键（空格）要原样保留
          if (k.length <= 16 && ACTIONS.includes(act)) map[k] = act;
        }
        store.set('remote_map', map);
      }
      if (Array.isArray(body.groups) && body.groups.length) {
        store.set('groups', body.groups.map((g) => String(g).trim().slice(0, 12)).filter(Boolean).slice(0, 20));
      }
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    emit('settings_changed', { settings: store.settings() });
    return sendJson(res, 200, { ok: true, settings: store.settings() });
  }
  if (p === '/api/coach/pass' && req.method === 'POST') {
    const np = String(body.new_pass || '');
    if (np.length < 4) return sendJson(res, 400, { error: '新口令至少 4 位' });
    if (!store.checkCoachPassword(body.old_pass || '')) return sendJson(res, 401, { error: '原口令不正确' });
    store.setCoachPassword(np);
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/coach/delete-student' && req.method === 'POST') {
    const st = store.get('SELECT * FROM students WHERE id = ?', Number(body.student_id));
    if (!st) return sendJson(res, 404, { error: '学员不存在' });
    const n = {
      answers: Number(store.get('SELECT COUNT(*) c FROM answers WHERE student_id = ?', st.id).c),
      adjusts: Number(store.get('SELECT COUNT(*) c FROM adjustments WHERE student_id = ?', st.id).c),
      prizes: Number(store.get('SELECT COUNT(*) c FROM lottery_winners WHERE student_id = ?', st.id).c),
    };
    if ((n.answers || n.adjusts || n.prizes) && body.confirm !== 'DELETE') {
      return sendJson(res, 409, {
        error: `该学员已有成绩（答题 ${n.answers}、加分 ${n.adjusts}、中奖 ${n.prizes}），`
          + `确认要连成绩一起删除请带 confirm=DELETE；只想清场请用「重置场次」`,
      });
    }
    store.transaction(() => {
      store.run('DELETE FROM answers WHERE student_id = ?', st.id);
      store.run('DELETE FROM adjustments WHERE student_id = ?', st.id);
      store.run('DELETE FROM lottery_winners WHERE student_id = ?', st.id);
      store.run('DELETE FROM students WHERE id = ?', st.id);
    });
    invalidateBoardCache();
    emit('student_deleted', { student_id: Number(st.id), name: st.name, board: publicBoard(true) });
    return sendJson(res, 200, { ok: true, removed: { ...n, student: 1 } });
  }
  if (p === '/api/coach/reset-session' && req.method === 'POST') {
    if (body.confirm !== 'RESET') return sendJson(res, 400, { error: '需带 confirm=RESET 二次确认' });
    store.transaction(() => {
      store.run('DELETE FROM answers');
      store.run('DELETE FROM adjustments');
      store.run('DELETE FROM buzz_entries');
      store.run('DELETE FROM rounds');
      store.run('DELETE FROM lottery_winners');
      store.run('DELETE FROM lottery_rounds');
      store.run('DELETE FROM draw_slots');
      store.run('DELETE FROM draw_sessions');
      store.run('DELETE FROM announcements');
      if (body.clear_courseware) { store.run('DELETE FROM deck_pages'); store.run('DELETE FROM decks'); }
      if (body.clear_files) { store.run('DELETE FROM files'); }
      if (body.clear_questions) { store.run('DELETE FROM questions'); }
      if (body.clear_students) store.run('DELETE FROM students');
      if (body.clear_events) store.run('DELETE FROM events');
    });
    invalidateBoardCache();
    stopProgressTicker();
    emit('session_reset', {
      clear_students: !!body.clear_students,
      clear_questions: !!body.clear_questions,
      clear_files: !!body.clear_files,
      clear_courseware: !!body.clear_courseware,
      ms: Date.now(),
    });
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/coach/rehearse' && req.method === 'POST') {
    // 排练模式：造虚拟学员并替他们答题，方便讲师独自把大屏跑起来看效果
    const n = Math.max(1, Math.min(Number(body.students) || 12, 200));
    const ratio = Math.max(0, Math.min(Number(body.correct_ratio ?? 0.7), 1));
    const rounds = store.all("SELECT id FROM rounds WHERE status = 'closed' ORDER BY id");
    const groups = store.settings().groups;
    let made = 0;
    for (let i = 0; i < n; i++) {
      const name = `${String(body.name_prefix || '排练学员')}${String(i + 1).padStart(2, '0')}`;
      const tail = String(1000 + Math.floor(Math.random() * 8999));
      const r = store.run(
        `INSERT INTO students(name, phone_tail, group_name, token, is_virtual, created_ms, last_seen_ms)
         VALUES(?,?,?,?,1,?,?)
         ON CONFLICT(name, phone_tail) DO UPDATE SET is_virtual = 1`,
        name, tail, groups[i % groups.length], newToken(), Date.now(), Date.now()
      );
      made++;
      const sid = r.lastInsertRowid || Number(store.get('SELECT id FROM students WHERE name = ? AND phone_tail = ?', name, tail)?.id);
      for (const rd of rounds) {
        if (Math.random() > 0.85) continue;                  // 偶尔缺席，让参与率有差异
        const q = store.roundWithQuestion(rd.id);
        const correct = Math.random() < ratio;
        const ans = JSON.parse(q.answers);
        const picked = correct ? ans : [String.fromCharCode(65 + Math.floor(Math.random() * JSON.parse(q.options).length))].filter((k) => !ans.includes(k));
        if (!picked.length) picked.push(ans[0] === 'A' ? 'B' : 'A');
        const lat = Math.floor(Math.random() * Number(q.open_ms) * 0.9) + 800;
        gradeAndSave(store, {
          round: roundOf(rd.id), question: q, studentId: sid,
          picked, submittedMs: Number(q.pushed_ms) + lat,
        });
      }
    }
    emit('rehearse', { students: made, note: '虚拟学员，仅用于排练', board: publicBoard(true) });
    return sendJson(res, 200, { ok: true, created: made, answered_rounds: rounds.length });
  }
  if (p === '/api/coach/purge-virtual' && req.method === 'POST') {
    const vs = store.all('SELECT id FROM students WHERE is_virtual = 1').map((r) => Number(r.id));
    store.transaction(() => {
      for (const id of vs) {
        store.run('DELETE FROM answers WHERE student_id = ?', id);
        store.run('DELETE FROM adjustments WHERE student_id = ?', id);
        store.run('DELETE FROM lottery_winners WHERE student_id = ?', id);
        store.run('DELETE FROM students WHERE id = ?', id);
      }
    });
    invalidateBoardCache();
    emit('virtual_purged', { removed: vs.length, board: publicBoard(true) });
    return sendJson(res, 200, { ok: true, removed: vs.length });
  }
  if (p === '/api/coach/screen' && req.method === 'POST') {
    const mode = body.mode === 'final' ? 'final' : 'live';
    const s = store.settings();
    const payload = mode === 'final'
      ? {
        mode, title: s.title,
        individuals: store.leaderboard({ with_tail: false }),
        groups: store.groupBoard(),
        rounds: store.roundCount(),
      }
      : { mode };
    emit('screen', payload);
    return sendJson(res, 200, { ok: true, mode });
  }
  if (p === '/api/coach/final' && req.method === 'GET') {
    const lb = store.leaderboard();
    return sendJson(res, 200, {
      title: store.settings().title, generated_ms: Date.now(),
      rounds: store.roundCount(), students: lb.length,
      individuals: lb, groups: store.groupBoard(),
      winners: store.recentWinners(100),
      audit: auditBalance(store),
    });
  }
  if (p === '/api/coach/export.csv') {
    const sort = url.searchParams.get('sort') === 'engagement' ? 'engagement' : 'total';
    const lb = store.leaderboard({ sort });
    const head = ['排名', '姓名', '手机尾号', '小组', '答题得分', '加分项', '总分', '答题数', '答对数', '正确率%', '平均速度%', '最高连胜', '中奖次数', '互动指数'];
    const lines = [head.join(',')];
    for (const r of lb) {
      lines.push([r.rank, csvCell(r.name), r.phone_tail, csvCell(r.group_name || '未分组'), r.quiz_score, r.adjust_score,
        r.total, r.answered, r.correct, r.accuracy, r.speed_pct, r.best_streak, r.prizes, r.engagement].join(','));
    }
    lines.push('');
    lines.push('小组排名,小组,成员数,总分,人均分,参与率%,正确率%,中奖次数,互动指数');
    for (const g of store.groupBoard()) {
      lines.push([g.rank, csvCell(g.group_name), g.members, g.total, g.per_capita, g.participate_pct, g.accuracy, g.prizes, g.engagement].join(','));
    }
    const csv = '﻿' + lines.join('\r\n');       // BOM，Excel 直接不乱码
    res.writeHead(200, {
      'Content-Type': MIME['.csv'],
      'Content-Disposition': `attachment; filename="training-live-final-${new Date().toISOString().slice(0, 10)}.csv"`,
      'Content-Length': Buffer.byteLength(csv),
    });
    return res.end(csv);
  }
  if (p === '/api/audit') {
    return sendJson(res, 200, { ok: true, ...auditBalance(store) });
  }
  return sendJson(res, 404, { error: `未知接口 ${req.method} ${p}` });
}
function csvCell(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }

/**
 * 学员端完整地址（供大屏二维码使用）。
 * 优先级：后台手填的 public_url > 请求头推断（含反代的 X-Forwarded-*）> 本机回环。
 * 手填这一项很必要：服务器走 NAT 时 hostname -I 只有内网地址，
 * 自动推断出来的链接学员手机根本打不开。
 */
function studentUrl(req) {
  const s = store.settings();
  let base = String(s.public_url || '').trim().replace(/\/+$/, '');
  if (!base && req) {
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (host) base = `${/^https?:/.test(host) ? '' : proto + '://' + host}`;
  }
  if (!base) base = `http://127.0.0.1:${PORT}`;
  const code = String(s.access_code || '');
  const withCode = Number(s.qr_with_code) === 1 && !!code;
  return {
    base,
    code,
    with_code: withCode,
    url: `${base}/student${withCode ? `?code=${encodeURIComponent(code)}` : ''}`,
    show: Number(s.qr_show) === 1,
  };
}

/* ============================ 首次启动固化 ============================ */
/**
 * 用环境变量固化入场码/导师口令/标题，只在全新库（没有 bootstrapped 标记）时生效一次。
 * 之后即使服务重启，也不会把导师在后台改过的口令悄悄改回去。
 */
function bootstrapFromEnv() {
  const done = store.get("SELECT value FROM settings WHERE key = 'bootstrapped'");
  if (done) return null;
  const applied = {};
  if (process.env.ACCESS_CODE !== undefined) {
    const code = String(process.env.ACCESS_CODE).replace(/\D/g, '').slice(0, 8);
    store.set('access_code', code);
    applied.access_code = code || '(未开启)';
  }
  if (process.env.COACH_PASS) {
    store.setCoachPassword(String(process.env.COACH_PASS).slice(0, 32));
    applied.coach_pass = '已设置为环境变量指定的口令';
  }
  if (process.env.SESSION_TITLE) {
    store.set('title', String(process.env.SESSION_TITLE).slice(0, 40));
    applied.title = store.settings().title;
  }
  store.set('bootstrapped', new Date().toISOString());
  return Object.keys(applied).length ? applied : null;
}

/* ============================ 服务启动 ============================ */
// 必须在开始接请求之前把项目库打开，否则 store 还是 null
const bootProject = currentProjectOrInit();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (p.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send404(res);
    if (/^\/files\/\d+(\/view)?$/.test(p)) {
      if (!apiAuthorized(req, url)) return sendJson(res, 401, { error: '需要入场码或登录', need_code: true });
      return serveFile(req, res, url, p.endsWith('/view') ? 'view' : 'download');
    }
    if (/^\/courseware\/\d+$/.test(p)) {
      if (!apiAuthorized(req, url)) return sendJson(res, 401, { error: '需要入场码或登录', need_code: true });
      return serveCoursewarePage(req, res, url);
    }
    return serveStatic(req, res, p);
  } catch (e) {
    console.error(`[error] ${req.method} ${p}: ${e.message}`);
    if (!res.headersSent) sendJson(res, 500, { error: e.message || '服务内部错误' });
    else try { res.end(); } catch { /* noop */ }
  }
});

// 端口被占 / 权限不足时必须显式失败并退出，绝不能留下「活着但不监听」的僵尸进程
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n[启动失败] 端口 ${PORT} 已被其他进程占用。`);
    console.error(`  先看谁占着：lsof -nP -iTCP:${PORT} -sTCP:LISTEN -t`);
    console.error(`  或换端口启动：PORT=8081 node --no-warnings server.js\n`);
  } else if (e.code === 'EACCES') {
    console.error(`\n[启动失败] 没有权限监听 ${PORT} 端口（1024 以下需要 root）。改用 PORT=8080，或由 systemd 以 root 运行。\n`);
  } else {
    console.error('[启动失败]', e.code || '', e.message);
  }
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 50);
});

server.listen(PORT, HOST, () => {
  // 先绑定成功再落数据，避免端口冲突时凭空多出一个数据目录
  const applied = bootstrapFromEnv();
  if (applied) console.log('[bootstrap] 按环境变量固化：' + JSON.stringify(applied));
  const liveRound = store.liveRound();
  if (liveRound) {
    startProgressTicker();
    console.log(`[resume] 恢复第 ${liveRound.seq} 题（${liveRound.mode === 'buzz' ? '抢答' : '作答'}阶段，服务重启不丢场次）`);
  }
  const s = store.settings();
  const stillDefault = store.checkCoachPassword('1234');
  const qn = Number(store.get('SELECT COUNT(*) c FROM questions').c);
  const sn = Number(store.get('SELECT COUNT(*) c FROM students').c);
  console.log('');
  console.log(`  ${registry.appName()}`);
  console.log(`  当前项目   ${project.name}（题库 ${qn} 题 · 学员 ${sn} 人）`);
  console.log(`  本机地址   http://127.0.0.1:${PORT}/`);
  console.log(`  学员端     http://127.0.0.1:${PORT}/student` + (s.access_code ? `?code=${s.access_code}` : ''));
  console.log(`  导师后台   http://127.0.0.1:${PORT}/coach      ` +
    (stillDefault ? '（初始口令 1234，请尽快在「设置」里改掉）' : '（口令已自定义）'));
  console.log(`  遥控器     http://127.0.0.1:${PORT}/remote      （翻页笔按键 / 手机点按都能推题）`);
  console.log(`  数据大屏   http://127.0.0.1:${PORT}/board` + (s.access_code ? `?code=${s.access_code}` : ''));
  console.log(`  场次标题   ${s.title}`);
  console.log(`  入场码     ` + (s.access_code ? s.access_code : '未设置（任何人可直接进入）'));
  console.log(`  排名公布   ` + ({ always: '实时公布', reveal: '只在每题揭晓后公布本题', hidden: '暂不公布' }[rankMode()]));
  console.log(`  数据文件   ${project.db_file}`);
  if (HOST === '0.0.0.0') {
    const nets = Object.values(os.networkInterfaces()).flat().filter((n) => n && n.family === 'IPv4' && !n.internal);
    console.log(`  局域网     ${nets.map((n) => `http://${n.address}:${PORT}/student`).join('  ')}   （同一 WiFi 的手机可直接访问）`);
  }
  console.log('');
});
process.on('SIGINT', () => { console.log('\n正在落盘并退出…'); store.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500); });
process.on('uncaughtException', (e) => console.error('[uncaught]', e));
