'use strict';
/* ============================================================================
 * lib/scoring.js —— 计分内核
 *
 * 得分公式（与产品说明一致）：
 *   答对得基础分；越早提交速度加分越多；连续答对触发连胜倍数。
 *   score = round( (base*credit + speedBonus*ratio*credit) * multiplier )
 *   credit：全对 1；多选「漏选给半分」模式 0.5；答错 0
 *   ratio ：本轮剩余时间占比 0~1（超时提交为 0，但仍判对错）
 *   multiplier = 1 + min(连胜-1, streak_cap) * streak_step
 *
 * 关键约束：写入 answers 时保证 base_score + speed_score === score，
 * 这样任何对账脚本都能逐行验平，不会出现「明细加不出总分」。
 * ==========================================================================*/

const { clamp01 } = require('./db');

/** 把用户提交的选项规整成去重排序的字母数组 */
function normalizePicked(picked) {
  const arr = Array.isArray(picked) ? picked : [picked];
  return [...new Set(
    arr.filter((x) => x != null)
      .map((x) => String(x).trim().toUpperCase())
      .filter((x) => /^[A-Z]$/.test(x))
  )].sort();
}

function sameSet(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** 该学员在本轮之前，按轮次倒序数连续答对了多少轮（没答题不打断连胜） */
function streakBefore(store, studentId, roundId) {
  const rows = store.all(
    'SELECT is_correct FROM answers WHERE student_id = ? AND round_id < ? ORDER BY round_id DESC LIMIT 50',
    studentId, roundId
  );
  let n = 0;
  for (const r of rows) {
    if (Number(r.is_correct) === 1) n++;
    else break;
  }
  return n;
}

/**
 * 判分并落库。重复提交（同一轮同一人）直接返回已有结果，不覆盖。
 * @param {number} args.bonus 抢答奖励等专项加分（只有答对才生效，不叠连胜倍数）
 * @returns {object} 该条 answer 记录 + already 标记
 */
function gradeAndSave(store, { round, question, studentId, picked, submittedMs, bonus = 0 }) {
  const exist = store.get(
    'SELECT * FROM answers WHERE round_id = ? AND student_id = ?',
    round.id, studentId
  );
  if (exist) return { answer: exist, already: true };

  const answerKey = normalizePicked(safeArr(question.answers));
  const chosen = normalizePicked(picked);
  const s = store.settings();

  const fullCorrect = answerKey.length > 0 && sameSet(answerKey, chosen);
  let credit = 0;
  if (fullCorrect) credit = 1;
  else if (
    question.type === 'multi' && s.multi_mode === 'half' &&
    chosen.length > 0 && chosen.length < answerKey.length &&
    chosen.every((k) => answerKey.includes(k))   // 只漏选、没错选
  ) credit = 0.5;

  const latency = Math.max(0, Number(submittedMs) - Number(round.pushed_ms));
  const ratio = Number(round.open_ms) > 0
    ? clamp01((Number(round.open_ms) - latency) / Number(round.open_ms))
    : 0;

  const prevStreak = streakBefore(store, studentId, round.id);
  const streak = credit === 1 ? prevStreak + 1 : 0;
  const step = Number(s.streak_step), cap = Number(s.streak_cap);
  const multiplier = credit === 1 ? 1 + Math.min(Math.max(streak - 1, 0), cap) * step : 1;

  const baseOut = Math.round(Number(round.base_score) * credit * multiplier);
  const speedRaw = Number(round.speed_bonus) * ratio * credit;
  let score = Math.round((Number(round.base_score) * credit + speedRaw) * multiplier);
  if (score < baseOut) score = baseOut;          // 兜底：总分不小于基础分部分
  const speedOut = score - baseOut;              // 保证 base + speed 部分自洽
  const bonusOut = credit === 1 ? Math.max(0, Math.trunc(Number(bonus) || 0)) : 0;
  score = baseOut + speedOut + bonusOut;         // 明细三项之和 === score，任何对账都能逐行验平

  const ins = store.run(
    `INSERT INTO answers(round_id, student_id, picked, is_correct, base_score, speed_score, bonus_score,
                         speed_ratio, streak, multiplier, score, latency_ms, submitted_ms)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    round.id, studentId, JSON.stringify(chosen), fullCorrect ? 1 : 0,
    baseOut, speedOut, bonusOut, ratio, streak, multiplier, score, latency, submittedMs
  );

  const row = store.get('SELECT * FROM answers WHERE id = ?', ins.lastInsertRowid);
  return { answer: shape(row, fullCorrect, credit, multiplier, streak), already: false };
}

function shape(row, isCorrect, credit, multiplier, streak) {
  return {
    round_id: Number(row.round_id),
    student_id: Number(row.student_id),
    picked: safeArr(row.picked),
    is_correct: !!isCorrect,
    partial: credit === 0.5,
    base_score: Number(row.base_score),
    speed_score: Number(row.speed_score),
    bonus_score: Number(row.bonus_score || 0),
    score: Number(row.score),
    speed_pct: Math.round(Number(row.speed_ratio) * 100),
    streak: Number(streak),
    multiplier: Number(multiplier),
    latency_ms: Number(row.latency_ms),
  };
}

function safeArr(v) {
  if (Array.isArray(v)) return v;
  try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
}

/**
 * 对平自检（每次结算前、部署后都可调用）。三件事：
 *  A. 明细行内部：base_score + speed_score 必须等于 score
 *  B. 明细 vs SQL 独立汇总：排行榜 JS 算出的 total 必须等于两条子查询之和
 *  C. 小组榜 vs 成员个人分：组内成员总分之和必须等于小组总分
 * @returns {{ok:boolean, bad_answer_rows:number, total_mismatch:number, group_mismatch:number, sample:Array}}
 */
function auditBalance(store) {
  const bad = store.all(
    'SELECT id, base_score, speed_score, bonus_score, score FROM answers WHERE base_score + speed_score + bonus_score <> score'
  );

  const lb = store.leaderboard();
  const sqlTotal = new Map(store.all(`
      SELECT s.id AS id,
             (SELECT IFNULL(SUM(a.score), 0) FROM answers a WHERE a.student_id = s.id)
           + (SELECT IFNULL(SUM(j.delta), 0) FROM adjustments j WHERE j.student_id = s.id) AS total
      FROM students s`).map((r) => [Number(r.id), Number(r.total)]));
  let totalMismatch = 0;
  const personalByGroup = new Map();
  for (const r of lb) {
    if (Number(r.total) !== (sqlTotal.get(Number(r.id)) ?? 0)) totalMismatch++;
    if (r.total !== r.quiz_score + r.adjust_score) totalMismatch++;
    const g = r.group_name || '未分组';
    personalByGroup.set(g, (personalByGroup.get(g) || 0) + r.total);
  }

  let groupMismatch = 0;
  for (const g of store.groupBoard()) {
    if (Number(g.total) !== (personalByGroup.get(g.group_name) ?? 0)) groupMismatch++;
  }

  return {
    ok: bad.length === 0 && totalMismatch === 0 && groupMismatch === 0,
    bad_answer_rows: bad.length,
    total_mismatch: totalMismatch,
    group_mismatch: groupMismatch,
    sample: bad.slice(0, 5),
  };
}

module.exports = { gradeAndSave, normalizePicked, sameSet, streakBefore, auditBalance };
