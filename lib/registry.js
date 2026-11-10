'use strict';
/* ============================================================================
 * lib/registry.js —— 项目注册表（跨项目的元数据）
 *
 * 为什么要单独一层：
 *   培训是「一场一场」的，讲师要求「新项目里不能有任何以前项目的资料」。
 *   最稳妥的做法不是给每张表加 project_id（那会污染全部查询，漏一处就串数据），
 *   而是**一个项目一个 SQLite 文件**，本层只负责：
 *     - 项目清单（名称、目录、创建/最近使用时间、备注）
 *     - 当前激活项目
 *     - 全局软件名称（品牌名，与「场次标题」分开：标题属于某个项目，品牌名属于整个系统）
 *
 * 落盘用「写临时文件 + rename」原子替换：进程中途被杀也不会留下半个 JSON。
 * ==========================================================================*/

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_APP_NAME = '培训现场互动系统';

class Registry {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'registry.json');
    this.projectsDir = path.join(dataDir, 'projects');
    fs.mkdirSync(this.projectsDir, { recursive: true });
    this.data = this._load();
    this._normalize();
    this._save();
  }

  _load() {
    if (!fs.existsSync(this.file)) {
      return { app_name: DEFAULT_APP_NAME, active_id: null, projects: [] };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!raw || !Array.isArray(raw.projects)) throw new Error('结构不对');
      return raw;
    } catch (e) {
      // 注册表坏了绝不能覆盖它：先备份成 .bad，再用内存里的空表继续，等人工修
      const badFile = this.file + '.bad-' + new Date().toISOString().replace(/[:.]/g, '-');
      try { fs.copyFileSync(this.file, badFile); } catch { /* 备份失败也继续 */ }
      console.error(`[registry] 注册表解析失败（${e.message}），已另存为 ${path.basename(badFile)}，本次以空表启动`);
      return { app_name: DEFAULT_APP_NAME, active_id: null, projects: [] };
    }
  }

  _save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);          // 原子替换
  }

  /** 目录名用 id，避免用项目名当路径带来的转义/重名/穿越风险 */
  _newId(name) {
    const slug = String(name || '').replace(/[^\w\u4e00-\u9fa5-]+/g, '').slice(0, 12);
    return `${Date.now().toString(36)}${slug ? '-' + slug : ''}-${crypto.randomBytes(3).toString('hex')}`;
  }

  _normalize() {
    if (!this.data.app_name) this.data.app_name = DEFAULT_APP_NAME;
    this.data.projects = this.data.projects.filter((p) => p && p.id && p.dir);
    for (const p of this.data.projects) {
      p.db_file = path.join(this.dataDir, p.dir);
      p.files_dir = path.join(this.dataDir, p.dir.replace(/\.db$/, ''), 'files');
    }
  }

  /* ---------- 查询 ---------- */
  list() {
    return this.data.projects.slice()
      .sort((a, b) => (b.last_used_ms || 0) - (a.last_used_ms || 0));
  }
  get(id) {
    return this.data.projects.find((p) => p.id === id) || null;
  }
  appName() { return this.data.app_name; }
  setAppName(name) {
    const clean = String(name || '').trim().slice(0, 30) || DEFAULT_APP_NAME;
    this.data.app_name = clean;
    this._save();
    return clean;
  }
  activeId() { return this.data.active_id; }
  active() {
    return this.data.active_id ? this.get(this.data.active_id) : null;
  }

  /* ---------- 变更 ---------- */
  create(name, { seedDemo = false, note = '' } = {}) {
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) throw new Error('项目名称不能为空');
    if (this.data.projects.some((p) => p.name === clean && !p.archived)) {
      throw new Error(`已有同名项目「${clean}」，换个名字或切过去用`);
    }
    const id = this._newId(clean);
    const relDir = `projects/${id}.db`;
    const p = {
      id, name: clean, note: String(note || '').slice(0, 120),
      dir: relDir,
      db_file: path.join(this.dataDir, relDir),
      files_dir: path.join(this.dataDir, 'projects', id, 'files'),
      created_ms: Date.now(), last_used_ms: 0, archived: 0,
      seed_demo: !!seedDemo,
    };
    fs.mkdirSync(p.files_dir, { recursive: true });
    this.data.projects.push(p);
    this._normalize();
    this._save();
    return p;
  }

  rename(id, name) {
    const p = this.get(id);
    if (!p) throw new Error('项目不存在');
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) throw new Error('名称不能为空');
    p.name = clean;
    this._save();
    return p;
  }

  setNote(id, note) {
    const p = this.get(id);
    if (!p) throw new Error('项目不存在');
    p.note = String(note || '').slice(0, 120);
    this._save();
    return p;
  }

  /** 通用补丁（只允许改安全字段，路径/ id 不可改） */
  patch(id, obj) {
    const p = this.get(id);
    if (!p) throw new Error('项目不存在');
    if ('note' in obj) p.note = String(obj.note || '').slice(0, 120);
    if ('name' in obj) p.name = String(obj.name || '').trim().slice(0, 40) || p.name;
    if ('seed_demo' in obj) p.seed_demo = !!obj.seed_demo;
    if ('legacy' in obj) p.legacy = !!obj.legacy;
    this._save();
    return p;
  }

  /** 归档只是从列表里收起来，数据文件原样保留，随时可恢复 */
  setArchived(id, archived) {
    const p = this.get(id);
    if (!p) throw new Error('项目不存在');
    p.archived = archived ? 1 : 0;
    if (p.archived && this.data.active_id === p.id) this.data.active_id = null;
    this._save();
    return p;
  }

  /** 切换当前项目：只改激活指针，数据文件本身不动 */
  activate(id) {
    const p = this.get(id);
    if (!p) throw new Error('项目不存在');
    if (p.archived) throw new Error('该项目已归档，请先恢复');
    p.last_used_ms = Date.now();
    this.data.active_id = p.id;
    this._save();
    return p;
  }

  touch(id) {
    const p = this.get(id);
    if (!p) return;
    p.last_used_ms = Date.now();
    this._save();
  }

  /**
   * 项目统计。
   * 不去反复打开别的项目的库（WAL 下只读打开有坑，也慢），
   * 而是在项目被切走/关闭时把当时的真实计数回写到注册表里。
   * files/bytes 直接看目录，永远准确。
   */
  stat(id) {
    const p = this.get(id);
    if (!p) return null;
    const out = {
      questions: 0, students: 0, rounds: 0,
      files: 0, bytes: 0, db_bytes: 0,
      stats_ms: p.stats_ms || 0,
    };
    try { out.db_bytes = fs.statSync(p.db_file).size; } catch { /* 还没建库 */ }
    try {
      const names = fs.readdirSync(p.files_dir).filter((f) => f !== '.removed' && !f.startsWith('.'));
      out.files = names.length;
      out.bytes = names.reduce((s, f) => s + fs.statSync(path.join(p.files_dir, f)).size, 0);
    } catch { /* 目录还没生成 */ }
    if (p.stats) Object.assign(out, p.stats);
    return out;
  }
  saveStats(id, stats) {
    const p = this.get(id);
    if (!p) return;
    p.stats = {
      questions: Number(stats.questions) || 0,
      students: Number(stats.students) || 0,
      rounds: Number(stats.rounds) || 0,
    };
    p.stats_ms = Date.now();
    this._normalize();
    this._save();
  }

  dbPath(id) {
    const p = this.get(id);
    if (!p) throw new Error('项目不存在');
    return p.db_file;
  }
  filesDir(id) {
    const p = this.get(id);
    if (!p) throw new Error('项目不存在');
    fs.mkdirSync(p.files_dir, { recursive: true });
    return p.files_dir;
  }
}

module.exports = { Registry, DEFAULT_APP_NAME };
