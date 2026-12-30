'use strict';
/* ============================================================================
 * lib/db.js —— 数据层
 * 零依赖，使用 Node 22 内置 node:sqlite（数据落单文件 data/app.db）
 *
 * 设计原则（踩过的坑，务必遵守）：
 *  1. 积分一律从明细行（answers + adjustments）派生，绝不冗余存 total 列，
 *     避免出现「明细改了、汇总没改」的对不平账。
 *  2. SQL 占位符数量与实参数量必须一致，不匹配时显式抛错，
 *     不允许 node:sqlite 静默把缺参当 NULL 从而显示 0。
 *  3. 推题时把当时的计分参数快照进 rounds 表，
 *     中途改设置不会把历史成绩算歪。
 * ==========================================================================*/

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS students (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  phone_tail   TEXT    NOT NULL,
  group_name   TEXT    NOT NULL DEFAULT '',
  token        TEXT,
  is_virtual   INTEGER NOT NULL DEFAULT 0,
  created_ms   INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_students_name_tail ON students(name, phone_tail);
CREATE INDEX IF NOT EXISTS idx_students_token ON students(token);

CREATE TABLE IF NOT EXISTS questions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  type        TEXT    NOT NULL DEFAULT 'single',   -- single | multi | bool
  stem        TEXT    NOT NULL,
  options     TEXT    NOT NULL,                    -- JSON [{key,text}]
  answers     TEXT    NOT NULL,                    -- JSON ["A"]
  analysis    TEXT    NOT NULL DEFAULT '',
  tag         TEXT    NOT NULL DEFAULT '',
  base_score  INTEGER,                             -- NULL = 跟随全局设置
  speed_bonus INTEGER,
  open_ms     INTEGER,
  created_ms  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rounds (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER NOT NULL,
  seq         INTEGER NOT NULL DEFAULT 1,
  mode        TEXT    NOT NULL DEFAULT 'quiz',     -- quiz 全员作答 | buzz 抢答
  phase       TEXT    NOT NULL DEFAULT 'answer',   -- buzz 时：buzz 抢答中 | answer 获胜者作答中
  status      TEXT    NOT NULL DEFAULT 'open',     -- open | closed
  open_ms     INTEGER NOT NULL,                    -- 答题/抢答时长（毫秒）
  base_score  INTEGER NOT NULL,                    -- 推送时的参数快照
  speed_bonus INTEGER NOT NULL,
  pushed_ms   INTEGER NOT NULL,
  close_ms    INTEGER,
  winner_id   INTEGER                              -- 抢答获胜者
);
CREATE INDEX IF NOT EXISTS idx_rounds_status ON rounds(status);

/* 抢答登记：reaction_ms 是「学员看到按钮 → 点下去」的纯本地耗时，
   与网速无关；arrive_ms 是服务端收到请求的时刻，只用于审计与并列破序。 */
CREATE TABLE IF NOT EXISTS buzz_entries (
  round_id     INTEGER NOT NULL,
  student_id   INTEGER NOT NULL,
  reaction_ms  INTEGER NOT NULL,
  arrive_ms    INTEGER NOT NULL,
  latency_ms   INTEGER NOT NULL,                   -- arrive_ms - pushed_ms，看送达延迟
  valid        INTEGER NOT NULL DEFAULT 1,         -- 反应快于人类下限的判为无效
  reason       TEXT    NOT NULL DEFAULT '',
  PRIMARY KEY (round_id, student_id)
);

CREATE TABLE IF NOT EXISTS files (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT    NOT NULL DEFAULT 'file',      -- file 上传的文件 | link 外部链接
  name       TEXT    NOT NULL,
  stored     TEXT    NOT NULL DEFAULT '',          -- 磁盘上的安全文件名（link 类型为空）
  url        TEXT    NOT NULL DEFAULT '',          -- kind=link 时的外部地址
  size       INTEGER NOT NULL DEFAULT 0,
  mime       TEXT    NOT NULL DEFAULT '',
  sha256     TEXT    NOT NULL DEFAULT '',
  note       TEXT    NOT NULL DEFAULT '',
  pushed     INTEGER NOT NULL DEFAULT 0,           -- 0 只在后台待推送，1 已推给学员
  pushed_ms  INTEGER,
  created_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS decks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL,
  active      INTEGER NOT NULL DEFAULT 0,          -- 当前正在投的课件（全局只允许一个）
  page_idx    INTEGER NOT NULL DEFAULT 0,
  created_ms  INTEGER NOT NULL,
  updated_ms  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deck_pages (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  deck_id   INTEGER NOT NULL,
  idx       INTEGER NOT NULL,
  kind      TEXT    NOT NULL,                       -- html | file | url
  title     TEXT    NOT NULL DEFAULT '',
  content   TEXT    NOT NULL DEFAULT '',            -- kind=html 时的源码
  file_id   INTEGER,                                -- kind=file 时指向 files
  url       TEXT    NOT NULL DEFAULT '',            -- kind=url 时的外部地址
  note      TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_pages_deck ON deck_pages(deck_id, idx);

/* 抽签分组：签池在服务端预先生成并打乱，学员按点击顺序领签。
   因为「哪个组在池子的第几个位置」是随机的，先到先得并不会让先点的人占到便宜。 */
CREATE TABLE IF NOT EXISTS draw_sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  group_count INTEGER NOT NULL,
  pool        TEXT    NOT NULL DEFAULT 'all',
  status      TEXT    NOT NULL DEFAULT 'open',     -- open | closed
  created_ms  INTEGER NOT NULL,
  closed_ms   INTEGER
);
CREATE TABLE IF NOT EXISTS draw_slots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  INTEGER NOT NULL,
  idx         INTEGER NOT NULL,
  group_name  TEXT    NOT NULL,
  student_id  INTEGER,
  taken_ms    INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_draw_slot ON draw_slots(session_id, idx);

CREATE TABLE IF NOT EXISTS answers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  round_id     INTEGER NOT NULL,
  student_id   INTEGER NOT NULL,
  picked       TEXT    NOT NULL,                   -- JSON ["A"]
  is_correct   INTEGER NOT NULL,
  base_score   INTEGER NOT NULL DEFAULT 0,
  speed_score  INTEGER NOT NULL DEFAULT 0,
  bonus_score  INTEGER NOT NULL DEFAULT 0,         -- 抢答奖励等专项加分，独立成列以便对平
  speed_ratio  REAL    NOT NULL DEFAULT 0,         -- 0~1，用于互动指数
  streak       INTEGER NOT NULL DEFAULT 1,         -- 本条答对后的连对次数
  multiplier   REAL    NOT NULL DEFAULT 1,
  score        INTEGER NOT NULL DEFAULT 0,
  latency_ms   INTEGER NOT NULL,
  submitted_ms INTEGER NOT NULL,
  UNIQUE (round_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_answers_student ON answers(student_id);

CREATE TABLE IF NOT EXISTS adjustments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER,                              -- 按个人加分时填
  group_name TEXT,                                 -- 按整组加分时填
  delta      INTEGER NOT NULL,
  reason     TEXT    NOT NULL DEFAULT '',
  actor      TEXT    NOT NULL DEFAULT 'coach',
  created_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_adjust_student ON adjustments(student_id);

CREATE TABLE IF NOT EXISTS lottery_rounds (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  prize      TEXT    NOT NULL DEFAULT '',
  draw_count INTEGER NOT NULL DEFAULT 1,
  pool       TEXT    NOT NULL DEFAULT 'all',       -- all | online | group:<名称>
  status     TEXT    NOT NULL DEFAULT 'drawing',   -- drawing | done
  started_ms INTEGER NOT NULL,
  ended_ms   INTEGER
);

CREATE TABLE IF NOT EXISTS lottery_winners (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  lottery_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  prize      TEXT    NOT NULL DEFAULT '',
  points     INTEGER NOT NULL DEFAULT 0,
  drawn_ms   INTEGER NOT NULL,
  UNIQUE (lottery_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_winners_student ON lottery_winners(student_id);

CREATE TABLE IF NOT EXISTS announcements (
  id  INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  ms   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  type    TEXT NOT NULL,
  payload TEXT NOT NULL,
  ms      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** 永远不通过 settings() 外泄的键 */
const SECRET_KEYS = ['coach_pass_hash', 'coach_salt'];

const DEFAULT_SETTINGS = {
  title: 'AI 能力培训 · 现场互动',

  base_score: 10,          // 答对基础分
  speed_bonus: 10,         // 最满速度加分（手越快拿得越多）
  streak_step: 0.1,        // 每连胜 1 轮的加成比例
  streak_cap: 5,           // 连胜加成封顶几档（0.1*5 = +50%）
  open_ms: 30000,          // 默认答题时长
  multi_mode: 'strict',    // strict 全对才得分 | half 漏选给半分
  online_window_ms: 120000,// 多久内有心跳算在线
  lottery_exclude_winners: 1, // 中奖者是否退出后续抽奖
  lottery_points: 0,       // 中奖是否额外加分
  access_code: '8888',     // 入场码；置空 = 关闭门槛
  groups: ['A 组', 'B 组', 'C 组', 'D 组'],
  /* ---- 抢答 ---- */
  buzz_open_ms: 8000,      // 抢答窗口（太短会有人还没看清按钮就过去了）
  buzz_bonus: 20,          // 抢到的人答对额外奖励
  buzz_min_ms: 120,        // 快于这个反应判为无效（防脚本/提前点击）
  /* ---- 抽签分组 ---- */
  draw_group_count: 4,     // 分几组
  draw_pool: 'online',     // online 只给在场学员分 | all 全部学员
  /* ---- 大屏展示开关 ---- */
  board_rank: 'always',    // always 实时公布 | reveal 只公布每题拿分 | hidden 完全不公布总榜
  board_show_answer_count: 1, // 大屏是否显示「答对 N 人」（不显示具体谁对谁错）
  /* ---- 大屏入场二维码 ---- */
  public_url: '',        // 对外访问地址（如 http://192.0.2.10 或 https://train.xx）；留空则按请求 Host 自动推断
  qr_show: 0,            // 大屏当前是否显示入场二维码
  qr_with_code: 1,       // 二维码里是否带上入场码（带了就免手输，但拍到屏幕的人也能拿到码）
  /* ---- 翻页笔按键映射（键名 → 动作）---- */
  remote_map: {
    PageDown: 'next', ArrowRight: 'next', ' ': 'next',
    PageUp: 'prev', ArrowLeft: 'prev',
    Enter: 'action', Escape: 'stop',
    Home: 'push', End: 'reveal',
  },
};

function placeholderCount(sql) {
  // 只数裸 ? 占位符（本项目不用命名参数）
  let n = 0, inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'") { inStr = !inStr; continue; }
    if (!inStr && c === '?') n++;
  }
  return n;
}

class Store {
  constructor(dbFile) {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    this.db = new DatabaseSync(dbFile);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.migrate();
    this._settingsCache = null;
    this.ensureDefaults();
  }

  /**
   * 老库升级：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，
   * 所以抢答（mode/phase/winner_id）必须显式 ALTER。逐列探测后再加，重复执行安全。
   */
  migrate() {
    const cols = (table) => this.all(`PRAGMA table_info(${table})`).map((r) => String(r.name));
    const addColumn = (table, name, decl) => {
      if (!cols(table).includes(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
    };
    addColumn('rounds', 'mode', "TEXT NOT NULL DEFAULT 'quiz'");
    addColumn('rounds', 'phase', "TEXT NOT NULL DEFAULT 'answer'");
    addColumn('rounds', 'winner_id', 'INTEGER');
    addColumn('answers', 'speed_ratio', 'REAL NOT NULL DEFAULT 0');
    addColumn('answers', 'bonus_score', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('questions', 'base_score', 'INTEGER');
    addColumn('questions', 'speed_bonus', 'INTEGER');
    addColumn('questions', 'open_ms', 'INTEGER');
    addColumn('files', 'pushed_ms', 'INTEGER');
    addColumn('files', 'kind', "TEXT NOT NULL DEFAULT 'file'");
    addColumn('files', 'url', "TEXT NOT NULL DEFAULT ''");
    // 说明：老库 stored 是 NOT NULL，但链接类型插入空字符串即可满足约束，
    // SQLite 的 ALTER ADD COLUMN 也无法改既有列的Nullability，这里不需要改表。
    addColumn('decks', 'active', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('decks', 'page_idx', 'INTEGER NOT NULL DEFAULT 0');
  }

  /* ---------- 基础封装：参数不匹配立刻抛错 ---------- */
  run(sql, ...args) {
    this._assertArgs(sql, args);
    const r = this.db.prepare(sql).run(...args.map(norm));
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }
  get(sql, ...args) {
    this._assertArgs(sql, args);
    const row = this.db.prepare(sql).get(...args.map(norm));
    return row ? { ...row } : null;
  }
  all(sql, ...args) {
    this._assertArgs(sql, args);
    return this.db.prepare(sql).all(...args.map(norm)).map((r) => ({ ...r }));
  }
  _assertArgs(sql, args) {
    const need = placeholderCount(sql);
    if (need !== args.length) {
      throw new Error(`SQL 占位符(${need}) 与实参(${args.length}) 不匹配：${sql.slice(0, 160)}`);
    }
  }

  /* ---------- 配置 ---------- */
  ensureDefaults() {
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      const hit = this.get('SELECT value FROM settings WHERE key = ?', k);
      if (!hit) this.run('INSERT INTO settings(key, value) VALUES(?, ?)', k, JSON.stringify(v));
    }
    if (!this.get("SELECT value FROM settings WHERE key = 'coach_salt'")) {
      const salt = crypto.randomBytes(8).toString('hex');
      this.run("INSERT INTO settings(key, value) VALUES('coach_salt', ?)", JSON.stringify(salt));
      this.setCoachPassword('1234'); // 首启默认弱口令，上线后请改
    }
  }
  settings() {
    if (this._settingsCache) return this._settingsCache;
    const out = { ...DEFAULT_SETTINGS };
    for (const row of this.all('SELECT key, value FROM settings')) {
      if (SECRET_KEYS.includes(row.key)) continue;          // 口令散列/盐永不外泄
      if (!(row.key in DEFAULT_SETTINGS)) { out[row.key] = row.value; continue; }
      try { out[row.key] = JSON.parse(row.value); } catch { out[row.key] = row.value; }
    }
    out.groups = Array.isArray(out.groups) && out.groups.length ? out.groups : DEFAULT_SETTINGS.groups;
    this._settingsCache = out;
    return out;
  }
  set(key, value) {
    this.run(
      `INSERT INTO settings(key, value) VALUES(?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key, JSON.stringify(value)
    );
    this._settingsCache = null;
  }
  /** 多语句原子提交：BEGIN/COMMIT/ROLLBACK 走 exec，避免 prepare 语义差异 */
  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }
  setCoachPassword(pass) {
    const saltRow = this.get("SELECT value FROM settings WHERE key = 'coach_salt'");
    const salt = saltRow ? JSON.parse(saltRow.value) : 'fallback-salt';
    const hash = crypto.createHash('sha256').update(`${salt}:${pass}`).digest('hex');
    this.run(
      `INSERT INTO settings(key, value) VALUES('coach_pass_hash', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      JSON.stringify(hash)
    );
  }
  checkCoachPassword(pass) {
    const row = this.get("SELECT value FROM settings WHERE key = 'coach_pass_hash'");
    if (!row) return false;
    const want = JSON.parse(row.value);
    const saltRow = this.get("SELECT value FROM settings WHERE key = 'coach_salt'");
    const salt = saltRow ? JSON.parse(saltRow.value) : 'fallback-salt';
    const got = crypto.createHash('sha256').update(`${salt}:${pass}`).digest('hex');
    // 定长比较，避免时序侧信道
    return crypto.timingSafeEqual(Buffer.from(want, 'hex'), Buffer.from(got, 'hex'));
  }

  /* ---------- 事件流（SSE / 轮询共用游标） ---------- */
  emit(type, payload) {
    const body = JSON.stringify(payload ?? {});
    const r = this.run('INSERT INTO events(type, payload, ms) VALUES(?, ?, ?)', type, body, Date.now());
    // 事件表只保留最近 8000 条，避免长跑膨胀
    if (r.lastInsertRowid % 500 === 0) {
      this.run(
        `DELETE FROM events WHERE id <= (SELECT MAX(id) - 8000 FROM events)`
      );
    }
    const row = this.get('SELECT id, type, payload, ms FROM events WHERE id = ?', r.lastInsertRowid);
    // payload 必须以「已解析对象」返回：广播时若把数据库里的 JSON 字符串原样塞进
    // JSON.stringify，客户端收到的就是字符串而不是对象，实时通道会静默失真。
    row.payload = safeParse(row.payload);
    return row;
  }
  eventsSince(cursor, limit = 200) {
    return this.all(`SELECT id, type, payload, ms FROM events WHERE id > ?
      AND type NOT IN ('student_join', 'presence', 'answer_saved', 'buzz_click')
      ORDER BY id LIMIT ?`,
      cursor, limit).map((e) => ({ ...e, payload: safeParse(e.payload) }));
  }
  cursor() {
    const r = this.get('SELECT IFNULL(MAX(id), 0) AS c FROM events');
    return Number(r.c);
  }

  /** 入场码校验：未设置入场码时视为开放（内网/本地演示场景） */
  checkAccessCode(code) {
    const s = this.settings();
    const want = String(s.access_code || '');
    if (!want) return true;
    return String(code || '').trim() === want;
  }

  /* ---------- 学员 ---------- */
  upsertStudent({ name, phone_tail, group_name }) {

    const now = Date.now();
    const exist = this.get('SELECT * FROM students WHERE name = ? AND phone_tail = ?', name, phone_tail);
    if (exist) {
      const token = exist.token || newToken();
      this.run('UPDATE students SET last_seen_ms = ?, token = ?, group_name = ? WHERE id = ?',
        now, token, group_name || exist.group_name, exist.id);
      return { student: this.get('SELECT * FROM students WHERE id = ?', exist.id), created: false, token };
    }
    const token = newToken();
    const r = this.run(
      'INSERT INTO students(name, phone_tail, group_name, token, is_virtual, created_ms, last_seen_ms) VALUES(?,?,?,?,0,?,?)',
      name, phone_tail, group_name || '', token, now, now
    );
    return { student: this.get('SELECT * FROM students WHERE id = ?', r.lastInsertRowid), created: true, token };
  }
  studentByToken(token) {
    if (!token) return null;
    return this.get('SELECT * FROM students WHERE token = ?', token);
  }
  onlineStudentIds() {
    const s = this.settings();
    const since = Date.now() - Number(s.online_window_ms);
    return this.all('SELECT id FROM students WHERE last_seen_ms >= ?', since).map((r) => Number(r.id));
  }

  /* ---------- 题目 ---------- */
  publicQuestion(q) {
    if (!q) return null;
    return {
      id: q.id, type: q.type, stem: q.stem,
      options: safeParse(q.options), tag: q.tag,
    };
  }
  fullQuestion(q) {
    if (!q) return null;
    return {
      ...this.publicQuestion(q),
      answers: safeParse(q.answers), analysis: q.analysis,
      base_score: q.base_score, speed_bonus: q.speed_bonus, open_ms: q.open_ms,
    };
  }

  /* ---------- 轮次 ---------- */
  liveRound() {
    return this.get(`SELECT r.*, q.type, q.stem, q.options, q.answers, q.analysis, q.tag
                    FROM rounds r JOIN questions q ON q.id = r.question_id
                    WHERE r.status = 'open' ORDER BY r.id DESC LIMIT 1`);
  }
  roundWithQuestion(id) {
    return this.get(`SELECT r.*, q.type, q.stem, q.options, q.answers, q.analysis, q.tag
                    FROM rounds r JOIN questions q ON q.id = r.question_id WHERE r.id = ?`, id);
  }
  roundCount() {
    return {
      total: Number(this.get('SELECT COUNT(*) c FROM rounds').c),
      closed: Number(this.get("SELECT COUNT(*) c FROM rounds WHERE status = 'closed'").c),
    };
  }

  /* ---------- 排行榜（全部从明细派生） ---------- */
  individuals() {
    return this.all(`
      SELECT s.id, s.name, s.phone_tail, s.group_name, s.is_virtual, s.last_seen_ms,
             (SELECT IFNULL(SUM(a.score), 0)     FROM answers a WHERE a.student_id = s.id) AS quiz_score,
             (SELECT IFNULL(SUM(j.delta), 0)     FROM adjustments j WHERE j.student_id = s.id) AS adjust_score,
             (SELECT COUNT(*)                    FROM answers a WHERE a.student_id = s.id) AS answered,
             (SELECT IFNULL(SUM(a.is_correct),0) FROM answers a WHERE a.student_id = s.id) AS correct,
             (SELECT IFNULL(MAX(a.streak), 0)    FROM answers a WHERE a.student_id = s.id AND a.is_correct = 1) AS best_streak,
             (SELECT IFNULL(AVG(a.speed_ratio),0)FROM answers a WHERE a.student_id = s.id) AS avg_speed_ratio,
             (SELECT COUNT(*)                    FROM lottery_winners w WHERE w.student_id = s.id) AS prizes
      FROM students s ORDER BY s.id`);
  }

  /**
   * 个人榜。
   * total = 答题得分 + 手动/中奖加分
   * engagement 互动指数(0~100) = 参与率40 + 响应速度30 + 正确率30
   */
  leaderboard(opts = {}) {
    const s = this.settings();
    const { total } = this.roundCount();
    const withTail = opts.with_tail !== false;
    const rows = this.individuals().map((r) => {
      const quiz = Number(r.quiz_score), adjust = Number(r.adjust_score);
      const answered = Number(r.answered), correct = Number(r.correct);
      const participate = total > 0 ? Math.min(1, answered / total) : 0;
      const speed = clamp01(Number(r.avg_speed_ratio));
      const accuracy = answered > 0 ? correct / answered : 0;
      const engagement = answered === 0
        ? 0
        : Math.round(participate * 40 + speed * 30 + accuracy * 30);
      const row = {
        id: Number(r.id), name: r.name, group_name: r.group_name,
        is_virtual: Number(r.is_virtual), last_seen_ms: Number(r.last_seen_ms),
        quiz_score: quiz, adjust_score: adjust, total: quiz + adjust,
        answered, correct, accuracy: Number((accuracy * 100).toFixed(1)),
        best_streak: Number(r.best_streak), prizes: Number(r.prizes),
        speed_pct: Math.round(speed * 100), engagement,
      };
      if (withTail) row.phone_tail = r.phone_tail;   // 只有导师端能看尾号
      return row;
    });
    const sorted = opts.sort === 'engagement'
      ? rows.slice().sort((a, b) => b.engagement - a.engagement || b.total - a.total || a.id - b.id)
      : rows.slice().sort((a, b) => b.total - a.total || b.engagement - a.engagement || a.id - b.id);
    return sorted.map((r, i) => ({ ...r, rank: i + 1 }));
  }

  groupBoard() {
    const s = this.settings();
    const lb = this.individuals();
    const by = new Map();
    for (const r of lb) {
      const g = r.group_name || '未分组';
      if (!by.has(g)) by.set(g, { group_name: g, members: 0, answered_members: 0, quiz_score: 0, adjust_score: 0, answered: 0, correct: 0, speed_sum: 0, prizes: 0 });
      const o = by.get(g);
      o.members += 1;
      o.quiz_score += Number(r.quiz_score);
      o.adjust_score += Number(r.adjust_score);
      o.answered += Number(r.answered);
      o.correct += Number(r.correct);
      o.speed_sum += Number(r.avg_speed_ratio) * Number(r.answered);
      o.prizes += Number(r.prizes);
      if (Number(r.answered) > 0) o.answered_members += 1;
    }
    const { total } = this.roundCount();
    const rows = [...by.values()].map((o) => {
      const perCap = o.members > 0 ? (o.quiz_score + o.adjust_score) / o.members : 0;
      const participate = total > 0 && o.members > 0 ? Math.min(1, o.answered / (total * o.members)) : 0;
      const speed = o.answered > 0 ? o.speed_sum / o.answered : 0;
      const accuracy = o.answered > 0 ? o.correct / o.answered : 0;
      return {
        group_name: o.group_name, members: o.members, answered_members: o.answered_members,
        quiz_score: o.quiz_score, adjust_score: o.adjust_score,
        total: o.quiz_score + o.adjust_score,
        per_capita: Math.round(perCap * 10) / 10,
        answered: o.answered, correct: o.correct,
        accuracy: Number((accuracy * 100).toFixed(1)),
        participate_pct: Math.round(participate * 100),
        prizes: o.prizes,
        engagement: Math.round((participate * 40 + speed * 30 + accuracy * 30)),
      };
    });
    return rows.sort((a, b) => b.total - a.total || b.engagement - a.engagement)
      .map((r, i) => ({ ...r, rank: i + 1 }));
  }

  /** 某轮实时答题进度：只有分布与人数，不含正确答案 */
  progress(roundId) {
    const ans = this.all(`
      SELECT COUNT(*) AS answered,
             IFNULL(SUM(is_correct), 0) AS correct,
             IFNULL(AVG(latency_ms), 0) AS avg_latency
      FROM answers WHERE round_id = ?`, roundId);
    const picks = this.all(
      'SELECT picked FROM answers WHERE round_id = ?', roundId).map((r) => safeParse(r.picked));
    const dist = {};
    for (const arr of picks) for (const k of arr) dist[k] = (dist[k] || 0) + 1;
    const row = ans[0] || { answered: 0, correct: 0, avg_latency: 0 };
    return {
      round_id: Number(roundId),
      answered: Number(row.answered),
      correct: Number(row.correct),
      avg_latency_ms: Math.round(Number(row.avg_latency)),
      distribution: dist,
    };
  }

  recentWinners(limit = 12) {
    return this.all(`
      SELECT w.id, w.lottery_id, w.student_id, w.prize, w.points, w.drawn_ms,
             s.name, s.group_name, l.prize AS round_prize
      FROM lottery_winners w
      JOIN students s ON s.id = w.student_id
      JOIN lottery_rounds l ON l.id = w.lottery_id
      ORDER BY w.drawn_ms DESC LIMIT ?`, limit)
      .map((r) => ({ ...r, student_id: Number(r.student_id), points: Number(r.points) }));
  }

  winnerStudentIds() {
    return this.all('SELECT DISTINCT student_id FROM lottery_winners').map((r) => Number(r.student_id));
  }

  /* ---------- 资料文件 ---------- */
  addFile({ name, stored, size, mime, sha256, note }) {
    const r = this.run(
      `INSERT INTO files(kind, name, stored, url, size, mime, sha256, note, pushed, created_ms)
       VALUES('file', ?,?, '', ?,?,?,?,0,?)`,
      name, stored, size, mime, sha256, note || '', Date.now()
    );
    return this.get('SELECT * FROM files WHERE id = ?', r.lastInsertRowid);
  }
  /** 外部链接：与上传文件同列一张表，共用推送/撤下/删除流程 */
  addLink({ name, url, note }) {
    const r = this.run(
      `INSERT INTO files(kind, name, stored, url, size, mime, sha256, note, pushed, created_ms)
       VALUES('link', ?,?, ?,0,'text/html','',?,0,?)`,
      name, '', url, note || '', Date.now()
    );
    return this.get('SELECT * FROM files WHERE id = ?', r.lastInsertRowid);
  }
  updateLink(id, { name, url, note }) {
    const f = this.getFile(id);
    if (!f) return null;
    this.run('UPDATE files SET name = ?, url = ?, note = ? WHERE id = ?',
      name != null ? String(name).slice(0, 120) : f.name,
      url != null ? String(url).slice(0, 500) : f.url,
      note != null ? String(note).slice(0, 80) : f.note,
      Number(id));
    return this.getFile(id);
  }
  getFile(id) { return this.get('SELECT * FROM files WHERE id = ?', Number(id)); }
  listFiles({ pushedOnly = false, limit = 200 } = {}) {
    return this.all(
      `SELECT * FROM files ${pushedOnly ? 'WHERE pushed = 1' : ''} ORDER BY id DESC LIMIT ?`, limit);
  }
  markFilePushed(id) {
    this.run('UPDATE files SET pushed = 1, pushed_ms = ? WHERE id = ?', Date.now(), Number(id));
    return this.getFile(id);
  }
  deleteFileRow(id) {
    this.run('DELETE FROM files WHERE id = ?', Number(id));
  }

  /* ---------- 课件 ---------- */
  createDeck(name) {
    const now = Date.now();
    const r = this.run('INSERT INTO decks(name, active, page_idx, created_ms, updated_ms) VALUES(?,0,0,?,?)',
      String(name || '未命名课件').slice(0, 40), now, now);
    return this.get('SELECT * FROM decks WHERE id = ?', r.lastInsertRowid);
  }
  getDeck(id) { return this.get('SELECT * FROM decks WHERE id = ?', Number(id)); }
  activeDeck() {
    return this.get('SELECT * FROM decks WHERE active = 1 ORDER BY updated_ms DESC LIMIT 1');
  }
  listDecks() {
    return this.all(`
      SELECT d.*, (SELECT COUNT(*) FROM deck_pages p WHERE p.deck_id = d.id) AS pages
      FROM decks d ORDER BY d.id DESC`);
  }
  deckPages(deckId) {
    return this.all('SELECT * FROM deck_pages WHERE deck_id = ? ORDER BY idx', Number(deckId));
  }
  addDeckPage(deckId, page) {
    const idx = Number(this.get(
      'SELECT IFNULL(MAX(idx), -1) m FROM deck_pages WHERE deck_id = ?', Number(deckId)).m) + 1;
    const r = this.run(
      `INSERT INTO deck_pages(deck_id, idx, kind, title, content, file_id, url, note)
       VALUES(?,?,?,?,?,?,?,?)`,
      Number(deckId), idx, page.kind, page.title || '', page.content || '',
      page.file_id == null ? null : Number(page.file_id), page.url || '', page.note || ''
    );
    this.run('UPDATE decks SET updated_ms = ? WHERE id = ?', Date.now(), Number(deckId));
    return this.get('SELECT * FROM deck_pages WHERE id = ?', r.lastInsertRowid);
  }
  updateDeckPage(pageId, patch) {
    const p = this.get('SELECT * FROM deck_pages WHERE id = ?', Number(pageId));
    if (!p) return null;
    this.run(
      `UPDATE deck_pages SET kind=?, title=?, content=?, file_id=?, url=?, note=? WHERE id=?`,
      patch.kind != null ? patch.kind : p.kind,
      patch.title != null ? String(patch.title) : p.title,
      patch.content != null ? String(patch.content) : p.content,
      patch.file_id !== undefined ? (patch.file_id == null ? null : Number(patch.file_id)) : p.file_id,
      patch.url != null ? String(patch.url) : p.url,
      patch.note != null ? String(patch.note) : p.note,
      p.id
    );
    this.run('UPDATE decks SET updated_ms = ? WHERE id = ?', Date.now(), p.deck_id);
    return this.get('SELECT * FROM deck_pages WHERE id = ?', p.id);
  }
  deleteDeckPage(pageId) {
    const p = this.get('SELECT * FROM deck_pages WHERE id = ?', Number(pageId));
    if (!p) return false;
    this.run('DELETE FROM deck_pages WHERE id = ?', p.id);
    // 重排序号，避免出现 0,1,3,5 这种跳号（页码显示会误导讲师）
    this.deckPages(p.deck_id).forEach((row, i) => {
      if (i !== row.idx) this.run('UPDATE deck_pages SET idx = ? WHERE id = ?', i, row.id);
    });
    this.run('UPDATE decks SET updated_ms = ? WHERE id = ?', Date.now(), p.deck_id);
    return true;
  }
  moveDeckPage(pageId, delta) {
    const p = this.get('SELECT * FROM deck_pages WHERE id = ?', Number(pageId));
    if (!p) return false;
    const rows = this.deckPages(p.deck_id);
    const i = rows.findIndex((r) => Number(r.id) === Number(p.id));
    const j = Math.max(0, Math.min(rows.length - 1, i + Number(delta)));
    if (i === j) return true;
    const moved = rows.splice(i, 1)[0];
    rows.splice(j, 0, moved);
    this.transaction(() => rows.forEach((r, k) => {
      if (Number(r.idx) !== k) this.run('UPDATE deck_pages SET idx = ? WHERE id = ?', k, r.id);
    }));
    return true;
  }
  setActiveDeck(deckId, pageIdx) {
    this.run('UPDATE decks SET active = 0');
    if (deckId) {
      this.run('UPDATE decks SET active = 1, page_idx = ?, updated_ms = ? WHERE id = ?',
        Number(pageIdx || 0), Date.now(), Number(deckId));
    }
    return this.getDeck(deckId);
  }
  setDeckPageIdx(deckId, idx) {
    this.run('UPDATE decks SET page_idx = ?, updated_ms = ? WHERE id = ?', Number(idx), Date.now(), Number(deckId));
    return this.getDeck(deckId);
  }
  deleteDeck(deckId) {
    this.run('DELETE FROM deck_pages WHERE deck_id = ?', Number(deckId));
    this.run('DELETE FROM decks WHERE id = ?', Number(deckId));
  }
  renameDeck(deckId, name) {
    this.run('UPDATE decks SET name = ?, updated_ms = ? WHERE id = ?',
      String(name || '').slice(0, 40), Date.now(), Number(deckId));
    return this.getDeck(deckId);
  }

  /* ---------- 抢答 ---------- */
  addBuzzEntry({ roundId, studentId, reactionMs, arriveMs, pushedMs, minMs }) {
    const exist = this.get('SELECT * FROM buzz_entries WHERE round_id = ? AND student_id = ?',
      roundId, studentId);
    if (exist) return { entry: exist, duplicate: true };
    const latency = Math.max(0, arriveMs - pushedMs);
    // 两种判无效：反应时间低于人类下限；或声称的反应时间比「题推送到此刻」的真实间隔还长
    const impossible = reactionMs < Number(minMs);
    const inconsistent = reactionMs > latency + 250;
    const valid = impossible || inconsistent ? 0 : 1;
    const reason = impossible ? `反应 ${reactionMs}ms 低于人类下限 ${minMs}ms`
      : inconsistent ? `声称 ${reactionMs}ms 但消息 ${latency}ms 后才到` : '';
    const r = this.run(
      `INSERT INTO buzz_entries(round_id, student_id, reaction_ms, arrive_ms, latency_ms, valid, reason)
       VALUES(?,?,?,?,?,?,?)`,
      roundId, studentId, reactionMs, arriveMs, latency, valid, reason
    );
    return { entry: this.get('SELECT * FROM buzz_entries WHERE round_id = ? AND student_id = ?',
      roundId, studentId), duplicate: false, rowid: r.lastInsertRowid };
  }
  /** 有效者按反应时间排；并列时用服务端收到时刻破序（同一毫秒内先到算前） */
  buzzRanking(roundId) {
    return this.all(`
      SELECT b.*, s.name, s.group_name
      FROM buzz_entries b JOIN students s ON s.id = b.student_id
      WHERE b.round_id = ? ORDER BY b.valid DESC, b.reaction_ms ASC, b.arrive_ms ASC`, Number(roundId))
      .map((r, i) => ({
        student_id: Number(r.student_id), name: r.name, group_name: r.group_name,
        reaction_ms: Number(r.reaction_ms), latency_ms: Number(r.latency_ms),
        valid: Number(r.valid) === 1, reason: r.reason, place: i + 1,
      }));
  }
  setBuzzWinner(roundId, studentId) {
    this.run('UPDATE rounds SET winner_id = ? WHERE id = ?', studentId == null ? null : Number(studentId), Number(roundId));
  }

  /* ---------- 抽签分组 ---------- */
  /**
   * 生成均衡签池：13 人 4 组 → 4/3/3/3（余数优先给前几组），再把签的顺序整体打乱。
   * 打乱的是「哪个位置放哪个组」，不是人数分配，所以无论谁先点，各组人数都锁定均衡。
   */
  createDrawSession({ groupCount, pool, students, groupNames }) {
    const g = Math.max(1, Math.min(Number(groupCount) || 1, 20));
    const names = (groupNames && groupNames.length ? groupNames : defaultGroupNames(g)).slice(0, g);
    const counts = names.map((_, i) => Math.floor(students.length / names.length)
      + (i < students.length % names.length ? 1 : 0));
    const bag = [];
    names.forEach((name, i) => { for (let k = 0; k < counts[i]; k++) bag.push(name); });
    for (let i = bag.length - 1; i > 0; i--) {                 // Fisher–Yates
      const j = crypto.randomInt(0, i + 1);
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
    const now = Date.now();
    const r = this.run(
      "INSERT INTO draw_sessions(group_count, pool, status, created_ms) VALUES(?,?, 'open', ?)",
      names.length, pool, now);
    const sid = r.lastInsertRowid;
    this.transaction(() => bag.forEach((name, i) => {
      this.run('INSERT INTO draw_slots(session_id, idx, group_name) VALUES(?,?,?)', sid, i, name);
    }));
    return {
      session: this.get('SELECT * FROM draw_sessions WHERE id = ?', sid),
      sizes: names.map((name, i) => ({ group_name: name, size: counts[i] })),
      total: bag.length,
    };
  }
  drawSession(id) { return this.get('SELECT * FROM draw_sessions WHERE id = ?', Number(id)); }
  openDrawSession() {
    return this.get("SELECT * FROM draw_sessions WHERE status = 'open' ORDER BY id DESC LIMIT 1");
  }
  /** 领签：同一人重复点返回原结果；池子空了返回 null */
  takeDrawSlot(sessionId, studentId) {
    const done = this.get(
      'SELECT * FROM draw_slots WHERE session_id = ? AND student_id = ?', Number(sessionId), Number(studentId));
    if (done) return { slot: done, fresh: false };
    const next = this.get(
      'SELECT * FROM draw_slots WHERE session_id = ? AND student_id IS NULL ORDER BY idx LIMIT 1',
      Number(sessionId));
    if (!next) return { slot: null, fresh: false };
    this.run('UPDATE draw_slots SET student_id = ?, taken_ms = ? WHERE id = ?',
      Number(studentId), Date.now(), next.id);
    return { slot: this.get('SELECT * FROM draw_slots WHERE id = ?', next.id), fresh: true };
  }
  drawState(sessionId) {
    const slots = this.all(`
      SELECT s.idx, s.group_name, s.taken_ms, s.student_id, st.name, st.group_name AS old_group
      FROM draw_slots s LEFT JOIN students st ON st.id = s.student_id
      WHERE s.session_id = ? ORDER BY s.idx`, Number(sessionId));
    const byGroup = new Map();
    for (const r of slots) {
      const g = r.group_name;
      if (!byGroup.has(g)) byGroup.set(g, { group_name: g, size: 0, filled: 0, members: [] });
      const o = byGroup.get(g);
      o.size++;
      if (r.student_id != null) {
        o.filled++;
        o.members.push({ student_id: Number(r.student_id), name: r.name, taken_ms: Number(r.taken_ms) });
      }
    }
    const taken = slots.filter((r) => r.student_id != null).length;
    return {
      slots: slots.map((r) => ({
        idx: Number(r.idx), group_name: r.group_name,
        student_id: r.student_id == null ? null : Number(r.student_id),
        name: r.name || null, taken_ms: r.taken_ms == null ? null : Number(r.taken_ms),
      })),
      groups: [...byGroup.values()],
      taken, total: slots.length, remaining: slots.length - taken,
    };
  }
  /** 收签：把还没点的人按剩余签位顺序补齐，保证没人被漏下 */
  closeDrawSession(sessionId, pendingStudents) {
    const sid = Number(sessionId);
    let assigned = 0;
    this.transaction(() => {
      const free = this.all(
        'SELECT * FROM draw_slots WHERE session_id = ? AND student_id IS NULL ORDER BY idx', sid);
      pendingStudents.slice(0, free.length).forEach((st, i) => {
        this.run('UPDATE draw_slots SET student_id = ?, taken_ms = ? WHERE id = ?',
          Number(st.id), Date.now(), free[i].id);
        assigned++;
      });
      this.run("UPDATE draw_sessions SET status = 'closed', closed_ms = ? WHERE id = ?", Date.now(), sid);
    });
    return assigned;
  }
  applyDrawGroups(sessionId) {
    const rows = this.all(`
      SELECT s.group_name, s.student_id FROM draw_slots s
      WHERE s.session_id = ? AND s.student_id IS NOT NULL`, Number(sessionId));
    this.transaction(() => {
      for (const r of rows) this.run('UPDATE students SET group_name = ? WHERE id = ?', r.group_name, Number(r.student_id));
    });
    return rows.length;
  }

  close() { try { this.db.close(); } catch { /* ignore */ } }
}

/* ---------- 小工具 ---------- */
function norm(v) {
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === undefined) return null;
  return v;
}
function clamp01(x) { return Math.max(0, Math.min(1, Number(x) || 0)); }
function safeParse(s) { try { return JSON.parse(s); } catch { return []; } }
function newToken() { return crypto.randomBytes(16).toString('hex'); }
/** 抽签时若项目里没预设组名，就按「第 N 组」临时补 */
function defaultGroupNames(n) {
  return Array.from({ length: Math.max(1, Math.min(20, Number(n) || 1)) }, (_, i) => `第 ${i + 1} 组`);
}

module.exports = { Store, DEFAULT_SETTINGS, clamp01, newToken, defaultGroupNames };
