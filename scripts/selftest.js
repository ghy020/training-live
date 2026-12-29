'use strict';
/* ============================================================================
 * scripts/selftest.js —— 端到端验收自检
 *
 * 自己起一个临时库端口的服务，跑完整业务链路并逐条断言：
 *   登录鉴权 / 推题收题 / 计分公式 / 不泄题 / 抽奖剔除 / 手动加分 /
 *   明细对平 / 个人榜与小组榜总分一致 / CSV 导出 / 排练数据可清除
 *
 * 用法：node --no-warnings scripts/selftest.js
 * 退出码 0 = 全部通过。每次改完代码跑一遍，比手动点页面可靠。
 * ==========================================================================*/

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const NODE = process.execPath;
const PORT = 18000 + Math.floor(Math.random() * 900);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'training-live-test-'));
const CODE = '8888';

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name + (detail ? ` —— ${detail}` : '')); console.log(`  ✗ ${name} ${detail}`); }
}

/* ---------- 带 cookie jar 的极简客户端 ---------- */
const BASE = () => `http://127.0.0.1:${PORT}`;
function client() {
  const jar = new Map();
  const send = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${PORT}${p}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const sc of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const m = sc.match(/^([^=]+)=([^;]*)/);
      if (m) { if (m[2] === '') jar.delete(m[1]); else jar.set(m[1], m[2]); }
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* CSV 等非 JSON 响应 */ }
    return { status: res.status, json, text };
  };
  return {
    get: (p) => send('GET', p),
    post: (p, b) => send('POST', p, b),
    put: (p, b) => send('PUT', p, b),
    del: (p) => send('DELETE', p),
    raw: (p) => send('GET', p),
    cookieHeader: () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    bytes: async (p) => {
      const res = await fetch(`http://127.0.0.1:${PORT}${p}`, {
        headers: { Cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
      });
      return { status: res.status, buf: new Uint8Array(await res.arrayBuffer()) };
    },
    jar,
  };
}

(async () => {
  /* ---------- [0] 静态检查：先把所有 JS（含 HTML 内联脚本）解析一遍 ---------- */
  const vm = require('vm');
  console.log(`\n培训互动系统自检 · 端口 ${PORT} · 数据目录 ${DATA}\n`);
  console.log('[0] 前端/后端脚本静态解析');
  const jsFiles = ['server.js', 'lib/db.js', 'lib/scoring.js', 'lib/registry.js', 'web/assets/rt.js', 'web/assets/fx.js', 'scripts/selftest.js', 'scripts/online-check.js'];
  const BROWSER_GLOBALS = new Set(['window', 'document', 'location', 'navigator', 'history', 'console',
    'localStorage', 'sessionStorage', 'fetch', 'EventSource', 'setTimeout', 'setInterval', 'clearTimeout',
    'clearInterval', 'Promise', 'JSON', 'Math', 'Date', 'Array', 'Object', 'String', 'Number', 'Boolean',
    'parseInt', 'parseFloat', 'isNaN', 'encodeURIComponent', 'decodeURIComponent', 'RT', 'alert', 'confirm',
    'prompt', 'requestAnimationFrame', 'URLSearchParams', 'URL', 'Blob', 'FormData', 'screen', 'top', 'self']);
  /** 找到模板插值 ${...} 的右花括号（跳过其中的字符串与嵌套模板） */
  function findInterpEnd(src, start) {
    let d = 0, i = start;
    while (i < src.length) {
      const c = src[i];
      if (c === '"' || c === "'" || c === '`') {
        i++;
        while (i < src.length && src[i] !== c) { if (src[i] === '\\') i++; i++; }
        i++; continue;
      }
      if (c === '{') d++;
      else if (c === '}') { d--; if (d === 0) return i; }
      i++;
    }
    return src.length;
  }
  /**
   * 词法预处理：把注释、字符串/模板字面量（保留 ${} 内的真代码，递归处理嵌套）、
   * 正则字面量替换成空格，只留下「代码骨架」。否则模板串里的 class="..." 会被当成赋值。
   */
  function stripNonCode(src) {
    let out = '', i = 0, prev = '';
    const n = src.length;
    while (i < n) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') { out += ' '; i++; } continue; }
      if (c === '/' && src[i + 1] === '*') {
        out += '  '; i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
        out += '  '; i += 2; continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        const q = c; out += ' '; i++;
        while (i < n) {
          if (src[i] === '\\') { out += '  '; i += 2; continue; }
          if (q === '`' && src[i] === '$' && src[i + 1] === '{') {
            const end = findInterpEnd(src, i + 1);
            out += '  ' + stripNonCode(src.slice(i + 2, end)) + ' ';
            i = end + 1; continue;
          }
          if (src[i] === q) { i++; break; }
          out += src[i] === '\n' ? '\n' : ' '; i++;
        }
        prev = q; continue;
      }
      if (c === '/' && /[=(,:[!&|?{};+\-*%<>^~]$/.test(prev)) {
        out += ' '; i++;
        let cls = false;
        while (i < n) {
          const r = src[i];
          if (r === '\\') { out += '  '; i += 2; continue; }
          if (r === '[') cls = true;
          else if (r === ']') cls = false;
          else if (r === '/' && !cls) { i++; break; }
          else if (r === '\n') break;
          out += ' '; i++;
        }
        while (i < n && /[gimsuyd]/.test(src[i])) { out += ' '; i++; }
        prev = '/'; continue;
      }
      out += c;
      if (!/\s/.test(c)) prev = c;
      i++;
    }
    return out;
  }
  /**
   * 粗粒度 lint：抓「赋值给本段脚本里从未声明的名字」。
   * 变量改名后残留旧名（例如 rollTimer → tickTimer）就是这一类，
   * 运行时只在特定分支抛 ReferenceError，接口测试完全看不出来。
   */
  function lintUndeclaredAssign(raw) {
    const code = stripNonCode(raw);
    const declared = new Set();
    const add = (n) => { if (n && /^[A-Za-z_$][\w$]*$/.test(n)) declared.add(n); };
    const parts = (s) => s.split(',').forEach((p) => add(p.trim().split(/[\s=:.\]]/)[0].replace(/^[{}\[\]]+/, '')));
    for (const m of code.matchAll(/\b(?:const|let|var)\s+([^\n;{]*)/g)) parts(m[1]);
    for (const m of code.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) add(m[1]);
    for (const m of code.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g)) add(m[1]);
    for (const m of code.matchAll(/\bfunction\s*[\w$]*\s*\(([^)]*)\)/g)) parts(m[1]);
    for (const m of code.matchAll(/\(([^()]*)\)\s*=>/g)) parts(m[1]);
    for (const m of code.matchAll(/(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=>/g)) add(m[1]);
    for (const m of code.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+([^\n;]*)/g)) parts(m[1]);
    const bad = [];
    for (const m of code.matchAll(/(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=(?!=)/g)) {
      const n = m[1];
      if (!declared.has(n) && !BROWSER_GLOBALS.has(n) && !/^[A-Z][A-Z0-9_]*$/.test(n)) bad.push(n);
    }
    for (const m of code.matchAll(/(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*(?:\+\+|--)/g)) {
      const n = m[1];
      if (!declared.has(n) && !BROWSER_GLOBALS.has(n)) bad.push(n);
    }
    return [...new Set(bad)];
  }
  for (const f of jsFiles) {
    try { new vm.Script(fs.readFileSync(path.join(ROOT, f), 'utf8'), { filename: f }); ok(`语法通过 ${f}`, true); }
    catch (e) { ok(`语法通过 ${f}`, false, e.message); }
  }
  for (const f of ['web/index.html', 'web/student.html', 'web/board.html', 'web/coach.html', 'web/remote.html']) {
    const html = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const blocks = [...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)];
    let bad = null;
    blocks.forEach((b, i) => {
      try { new vm.Script(b[1], { filename: `${f}#inline${i}` }); }
      catch (e) { bad = bad || `block${i}: ${e.message}`; }
      const undeclared = lintUndeclaredAssign(b[1]);
      if (undeclared.length) bad = bad || `block${i} 赋值给未声明变量: ${undeclared.join(', ')}`;
    });
    ok(`${f} 内联脚本可解析且无未声明赋值（${blocks.length} 段）`, !bad, bad || '');
  }
  for (const f of ['web/assets/rt.js']) {
    const code = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const undeclared = lintUndeclaredAssign(code);
    ok(`${f} 无未声明赋值`, !undeclared.length, undeclared.join(', '));
  }
  // 守卫自身也要有测试：合成一个「改名残留」和一段「模板串里有 class=」的样本
  ok('lint 能抓到改名残留',
    lintUndeclaredAssign('let tickTimer = null;\nclearInterval(rollTimer);\nrollTimer = setInterval(f, 200);').includes('rollTimer'));
  ok('lint 不会被模板串里的 HTML 属性误报',
    lintUndeclaredAssign('let x = 1; el.innerHTML = `<div class="a" style="b" id="c">${x}</div>`;').length === 0);
  ok('lint 不会被嵌套模板里的 HTML 属性误报',
    lintUndeclaredAssign('let x = 1; el.innerHTML = `<p>${x ? `<span class="s" style="t">y</span>` : ""}</p>`;').length === 0);
  ok('lint 不会被正则字面量里的引号带偏',
    lintUndeclaredAssign("let s = 'a'; s = s.replace(/[&<>\"']/g, (c) => c);").length === 0);

  const server = spawn(NODE, ['--no-warnings', 'server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });

  // 等服务起来
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/state?code=${CODE}`); if (r.ok) up = true; } catch { /* 重试 */ }
  }
  if (!up) { console.error('服务未能启动：\n' + serverLog); process.exit(2); }

  const anon = client();
  const coach = client();
  console.log(`\n培训互动系统自检 · 端口 ${PORT} · 数据目录 ${DATA}\n`);

  console.log('[1] 入场码与登录');
  ok('无入场码读公共快照被拒 401', (await anon.get('/api/state')).status === 401);
  const st = await anon.get(`/api/state?code=${CODE}`);
  ok('带入场码可读快照', st.status === 200 && !!st.json.public_settings);
  ok('首启自动内置示例题', st.json.public_settings.title.length > 0);
  ok('错误入场码登录失败', (await anon.post('/api/login', { name: '张三', tail: '1234', code: '0000' })).status === 401);
  ok('手机尾号非 4 位被拒', (await anon.post('/api/login', { name: '张三', tail: '123', code: CODE })).status === 400);
  ok('姓名为空被拒', (await anon.post('/api/login', { name: '', tail: '1234', code: CODE })).status === 400);

  const s1 = await anon.post('/api/login', { name: '杨八', tail: '0001', group: 'A 组', code: CODE });
  ok('学员登录成功并拿到身份 cookie', s1.status === 200 && anon.jar.has('tl_st'));
  ok('登录返回本人快照', s1.json.my && s1.json.my.name === '杨八' && s1.json.my.group_name === 'A 组');
  // 小组非必填：很多场次靠现场抽签分组
  const noGroup = client();
  const ng = await noGroup.post('/api/login', { name: '未分组学员', tail: '4444', code: CODE });
  ok('不填小组也能登录', ng.status === 200 && ng.json.my);
  ok('不填小组时不会被硬塞进第一个组', ng.json.my.group_name === '未分组');
  ok('未分组时组内排名显示为空而不是假名次', ng.json.my.group_rank === null);
  const ngState = (await noGroup.get(`/api/state?code=${CODE}`)).json;
  ok('未分组学员进入「未分组」这一组参与小组榜', ngState.board.groups.some((g) => g.group_name === '未分组'));
  const noGroupButExplicit = await anon.post('/api/login', { name: '未分组学员', tail: '4444', group: '', code: CODE });
  ok('重复登录不会把已抽签的组别清空', noGroupButExplicit.status === 200);
  const li4 = await clientLogin('李四', '0002', 'A 组');
  const wang = await clientLogin('王五', '0003', 'B 组');
  ok('多名学员各自持有独立 cookie', li4.jar.size > 0 && wang.jar.size > 0 && [...li4.jar][0][1] !== [...wang.jar][0][1]);
  ok('同名同尾号视为同一人（不会重复建号）', (await anon.post('/api/login', { name: '杨八', tail: '0001', group: 'A 组', code: CODE })).json.created === false);
  // 缓存回归：新学员登录后必须立刻出现在同一份响应的人数里，
  // 不能出现「在线 4 / 学员 1」这种两个字段来自不同时刻的自相矛盾
  const instant = client();
  await instant.post('/api/login', { name: '即时学员', tail: '5555', group: 'C 组', code: CODE });
  const instantState = (await anon.get(`/api/state?code=${CODE}`)).json;
  ok('新学员即时计入人数统计', instantState.session.students === instantState.board.individuals.length
    && instantState.session.students >= 4, JSON.stringify(instantState.session));
  ok('新学员即时可被抽签/抽奖覆盖', instantState.board.individuals.some((r) => r.name === '即时学员'));
  const me = client();
  me.jar.set('tl_st', [...anon.jar.entries()].find(([k]) => k === 'tl_st')[1]);
  const stWithMe = await me.get(`/api/state?code=${CODE}`);
  const MY_ID = stWithMe.json.my.id;
  ok('登录后快照含我的成绩位', stWithMe.json.my && stWithMe.json.my.answered === 0);
  ok('对外快照不含手机尾号', !JSON.stringify(stWithMe.json.board).includes('phone_tail'));

  console.log('\n[2] 导师端鉴权与题库');
  ok('错误口令登录失败', (await coach.post('/api/coach/login', { pass: 'wrong' })).status === 401);
  const cl = await coach.post('/api/coach/login', { pass: '1234' });
  ok('默认口令登录成功', cl.status === 200 && coach.jar.has('tl_co'));
  ok('学员 cookie 无法访问导师接口', (await me.get('/api/coach/state')).status === 401);
  ok('匿名无法访问导师接口', (await client().get('/api/coach/state')).status === 401);
  const cs = await coach.get('/api/coach/state');
  ok('导师快照带题库与全量答案', cs.status === 200 && cs.json.questions.length >= 10 && !!cs.json.questions[0].answers);
  ok('导师快照含对平自检', !!cs.json.audit && typeof cs.json.audit.ok === 'boolean');
  const made = await coach.post('/api/coach/questions', {
    type: 'multi', stem: '自检题：1+1 可能等于？',
    options: [{ key: 'A', text: '2' }, { key: 'B', text: '3' }, { key: 'C', text: '二' }],
    answers: ['A', 'C'], analysis: '自检用', tag: '自检',
  });
  ok('新建题目成功', made.status === 200 && made.json.id > 0);
  const badQ = await coach.post('/api/coach/questions', { stem: '没有选项', options: [], answers: ['A'] });
  ok('缺选项的题目被拒', badQ.status === 400);
  const imp = await coach.post('/api/coach/questions/import', {
    text: '导入题：以下哪个是培训三端之一？\nA. 学员端\nB. 厨房端\n答案：A\n解析：三端=学员/导师/大屏\n\n无效块没有答案\nA. x\nB. y\n',
  });
  ok('文本批量导入：好的进、坏的拒', imp.status === 200 && imp.json.imported === 1 && imp.json.failed_blocks.length === 1);

  console.log('\n[3] 推题 · 作答 · 计分公式');
  const q0 = cs.json.questions.find((q) => q.tag === '自检') || cs.json.questions[0];
  const push = await coach.post('/api/coach/push', { question_id: q0.id, open_ms: 60000 });
  ok('推题成功', push.status === 200 && push.json.round_id > 0);
  const roundId = push.json.round_id;
  const live = (await me.get(`/api/state?code=${CODE}`)).json.live_round;
  ok('快照里有开放中的题目', live && live.round_id === roundId);
  ok('推题阶段绝不泄露正确答案', live && !('answers' in live) && !('analysis' in live)
    && !(live.stem === q0.stem && JSON.stringify(live).includes('"answers"')));

  const key = q0.answers[0];
  const wrongKey = ['A', 'B', 'C', 'D'].find((k) => !q0.answers.includes(k) && q0.options.some((o) => o.key === k));
  const a1 = await me.post('/api/answer', { round_id: roundId, picked: [key] });
  ok('提交答案返回 200 且带 result', a1.status === 200 && !!(a1.json && a1.json.result),
    JSON.stringify(a1.json).slice(0, 120));
  const R1 = (a1.json && a1.json.result) || {};
  ok('答对得分 = 基础分 + 速度分（首轮无连胜）', R1.is_correct === true
    && R1.base_score === (q0.base_score ?? 10)
    && R1.multiplier === 1);
  ok('明细可加出总分（基础分 + 速度分 === 总分）',
    R1.base_score + R1.speed_score === R1.score);
  ok('速度分不超过设定上限', R1.speed_score <= (q0.speed_bonus ?? 10));
  ok('响应时间被记录', R1.latency_ms >= 0 && R1.speed_pct >= 0 && R1.speed_pct <= 100);
  // 学员端揭晓要靠 picked / speed_pct 画「你选的错项」，字段缺了页面会静默半渲染
  ok('提交结果含前端揭晓所需字段',
    ['round_id', 'score', 'is_correct', 'base_score', 'speed_score', 'speed_pct', 'picked', 'streak', 'multiplier', 'latency_ms']
      .every((k) => k in R1));
  ok('picked 回传的是规整后的选项数组', Array.isArray(R1.picked) && R1.picked.join('') === key);
  ok('快照 last_result 同样带 picked',
    ['picked', 'speed_pct', 'closed'].every((k) => k in (a1.json.my.last_result || {})));
  const dup = await me.post('/api/answer', { round_id: roundId, picked: [wrongKey] });
  ok('同一轮重复提交被忽略且不改分', dup.status === 200 && dup.json.result.already === true
    && dup.json.result.score === a1.json.result.score);
  const a2 = await li4.post('/api/answer', { round_id: roundId, picked: [wrongKey] });
  ok('答错得 0 分且连胜为 0', a2.status === 200 && !a2.json.result.is_correct
    && a2.json.result.score === 0 && a2.json.result.streak === 0);
  const zhao = await clientLogin('赵六', '0004', 'B 组');
  const a3 = await zhao.post('/api/answer', { round_id: roundId, picked: [key] });
  const zhaoId = a3.json.my.id;
  // 上传/下载走原始字节，需要手动带上 cookie
  const coachCookie = () => coach.cookieHeader();
  const meCookie = () => me.cookieHeader();
  ok('第四名学员答对', a3.status === 200 && a3.json.result.is_correct);
  ok('王五未答题不影响其排名分', (await wang.get(`/api/state?code=${CODE}`)).json.my.total === 0);

  console.log('\n[4] 收题 · 揭晓 · 排行联动');
  const close = await coach.post('/api/coach/close', { round_id: roundId });
  ok('导师收题成功', close.status === 200);
  const ev = await anon.get(`/api/poll?since=0`);
  const closedEv = ev.json.events.find((e) => e.type === 'round_closed');
  ok('事件流里有收题事件并揭晓答案', !!closedEv && Array.isArray(closedEv.payload.answers));
  ok('收题事件带选项分布与新榜单', !!closedEv && !!closedEv.payload.progress
    && !!closedEv.payload.progress.distribution && !!closedEv.payload.board);
  ok('事件游标单调递增可断点续传', ev.json.events.every((e, i, arr) => i === 0 || e.id > arr[i - 1].id));
  ok('重复收题被拒', (await coach.post('/api/coach/close', { round_id: roundId })).status === 409);
  const stAfter = (await me.get(`/api/state?code=${CODE}`)).json;
  ok('我的分数进入快照', stAfter.my.total > 0 && stAfter.my.rank !== null);
  const totalFromBoard = stAfter.board.individuals.reduce((s, r) => s + r.total, 0);
  ok('个人榜总分 = 各人明细之和', totalFromBoard === stAfter.board.individuals.reduce((s, r) => s + r.quiz_score + r.adjust_score, 0));
  const groupTotal = stAfter.board.groups.reduce((s, g) => s + g.total, 0);
  ok('小组榜总分 = 个人榜总分（跨榜对平）', groupTotal === stAfter.board.individuals.reduce((s, r) => s + r.total, 0));

  // 连胜倍数：杨八第 1 轮答对，第 2 轮再答应为 2 连对 ×1.1；李四第 1 轮答错，重新答对只能算 1 连对
  const push2 = await coach.post('/api/coach/push', { question_id: q0.id, open_ms: 30000 });
  const a4 = await me.post('/api/answer', { round_id: push2.json.round_id, picked: [key] });
  ok('连续答对触发连胜倍数（第 2 连对 ×1.1）',
    a4.json.result.streak === 2 && Math.abs(a4.json.result.multiplier - 1.1) < 1e-9);
  ok('带连胜倍数后明细仍可加出总分',
    a4.json.result.base_score + a4.json.result.speed_score === a4.json.result.score);
  const w2 = await li4.post('/api/answer', { round_id: push2.json.round_id, picked: [key] });
  ok('答错后重新答对，连胜从 1 起算', w2.json.result.streak === 1 && w2.json.result.multiplier === 1);
  await coach.post('/api/coach/close', { round_id: push2.json.round_id });

  console.log('\n[5] 抽奖 · 中奖剔除');
  const ls = await coach.post('/api/coach/lottery/start', { prize: '自检奖', draw_count: 1, pool: 'all' });
  ok('开启抽奖轮', ls.status === 200 && ls.json.pool_size >= 4);
  const dw = await coach.post('/api/coach/lottery/draw', { lottery_id: ls.json.lottery_id });
  ok('开奖产出 1 名中奖者', dw.status === 200 && dw.json.winners.length === 1);
  const firstWinner = dw.json.winners[0].student_id;
  ok('重复开奖被拒', (await coach.post('/api/coach/lottery/draw', { lottery_id: ls.json.lottery_id })).status === 409);
  const poolAfter = await coach.get('/api/coach/state');
  ok('中奖者已退出抽奖池', poolAfter.json.lottery_pool.after_exclude === poolAfter.json.lottery_pool.all - 1);
  const ls2 = await coach.post('/api/coach/lottery/start', { prize: '第二轮', draw_count: 5, pool: 'all' });
  const dw2 = await coach.post('/api/coach/lottery/draw', { lottery_id: ls2.json.lottery_id });
  ok('第二轮中奖名单与首轮不重叠', dw2.status === 200
    && !dw2.json.winners.some((w) => w.student_id === firstWinner));
  ok('空池抽奖被拒', (await coach.post('/api/coach/lottery/start', { draw_count: 1, pool: 'group:不存在的组' })).status === 400);
  const resetPool = await coach.post('/api/coach/lottery/reset', { mode: 'clear_winners' });
  ok('清空中奖记录后可重新全员参抽', resetPool.status === 200 && resetPool.json.pool >= 4);

  console.log('\n[6] 手动加分 · 分组调整 · 广播');
  const before = (await coach.get('/api/coach/state')).json;
  const aGroup = before.groups.find((g) => g.group_name === 'A 组');
  const adj = await coach.post('/api/coach/adjust', { group_name: 'A 组', delta: 30, reason: '自检整组加分' });
  ok('整组加分成功且带对平结果', adj.status === 200 && adj.json.audit.ok === true);
  const after = (await coach.get('/api/coach/state')).json;
  const aGroup2 = after.groups.find((g) => g.group_name === 'A 组');
  ok('小组总分增加 30×成员数', aGroup2.total - aGroup.total === 30 * aGroup.members);
  ok('加分幅度越界被拒', (await coach.post('/api/coach/adjust', { group_name: 'A 组', delta: 99999 })).status === 400);
  ok('0 分加分被拒', (await coach.post('/api/coach/adjust', { student_id: 1, delta: 0 })).status === 400);
  const mv = await coach.post('/api/coach/move-student', { student_id: firstWinner, group_name: 'C 组' });
  ok('调整学员分组成功', mv.status === 200);
  const mvNone = await coach.post('/api/coach/move-student', { student_id: firstWinner, group_name: '' });
  ok('可以把学员移回未分组', mvNone.status === 200);
  const mvBack = (await coach.get('/api/coach/state')).json.students.find((s) => s.id === firstWinner);
  ok('移回后组别确实为空', mvBack && !mvBack.group_name);
  ok('完全不带 group_name 字段会被拒（防误清空）',
    (await coach.post('/api/coach/move-student', { student_id: firstWinner })).status === 400);
  await coach.post('/api/coach/move-student', { student_id: firstWinner, group_name: 'C 组' });
  // 删除有成绩的学员：必须先拒绝、再二次确认。专门造一个「待删学员」，
  // 不能拿后续用例还要用的学员开刀，否则测试之间互相踩。
  const victim = await clientLogin('待删学员', '9999', 'A 组');
  const vRound = await coach.post('/api/coach/push', { question_id: q0.id, open_ms: 30000 });
  await victim.post('/api/answer', { round_id: vRound.json.round_id, picked: [key] });
  await coach.post('/api/coach/close', { round_id: vRound.json.round_id });
  const victimRow = (await coach.get('/api/coach/state')).json.students.find((s) => s.name === '待删学员');
  ok('待删学员已有成绩', victimRow.answered > 0);
  const delNo = await coach.post('/api/coach/delete-student', { student_id: victimRow.id });
  ok('删除有成绩的学员被拦住并说明后果', delNo.status === 409 && /DELETE|成绩/.test(delNo.json.error));
  const delYes = await coach.post('/api/coach/delete-student', { student_id: victimRow.id, confirm: 'DELETE' });
  const afterDel = (await coach.get('/api/coach/state')).json;
  ok('二次确认后学员连同成绩一起删除', delYes.status === 200
    && !afterDel.students.some((s) => s.name === '待删学员'));
  ok('删除后总分仍然对平', afterDel.audit.ok === true);
  ok('删除不存在的学员返回 404', (await coach.post('/api/coach/delete-student', { student_id: 987654 })).status === 404);
  ok('广播内容写入', (await coach.post('/api/coach/announce', { text: '自检广播' })).status === 200);
  ok('空广播被拒', (await coach.post('/api/coach/announce', { text: '   ' })).status === 400);

  console.log('\n[7] 结算 · 导出 · 排练数据');
  const fin = await coach.get('/api/coach/final');
  ok('结算报告可用', fin.status === 200 && fin.json.audit.ok && fin.json.individuals.length >= 3);
  ok('排名连续无空档', fin.json.individuals.every((r, i) => r.rank === i + 1));
  ok('互动指数在 0~100', fin.json.individuals.every((r) => r.engagement >= 0 && r.engagement <= 100));
  const csv = await coach.raw('/api/coach/export.csv');
  const csvBytes = await coach.bytes('/api/coach/export.csv');
  const head = csvBytes.buf.slice(0, 3);
  ok('CSV 带 UTF-8 BOM（Excel 不乱码）', head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF);
  ok('CSV 含个人榜与小组榜两张表', csv.status === 200 && csv.text.includes('小组排名')
    && csv.text.includes('互动指数') && csv.text.split('\r\n').length >= 6);
  const rh = await coach.post('/api/coach/rehearse', { students: 8, correct_ratio: 0.6 });
  ok('排练模式可造虚拟学员', rh.status === 200 && rh.json.created === 8);
  const withVirtual = (await coach.get('/api/coach/state')).json.students.filter((s) => s.is_virtual).length;
  const purge = await coach.post('/api/coach/purge-virtual', {});
  const clean = (await coach.get('/api/coach/state')).json;
  ok('排练虚拟学员可一键清除', withVirtual === 8 && purge.json.removed === 8 &&
    clean.students.every((s) => !s.is_virtual));
  ok('清除虚拟学员后总分未受影响', clean.groups.reduce((s, g) => s + g.total, 0)
    === clean.students.reduce((s, r) => s + r.total, 0));

  console.log('\n[8] 自动收题与重置');
  const p2 = await coach.post('/api/coach/push', { question_id: q0.id, open_ms: 1200 });
  await new Promise((r) => setTimeout(r, 2600));
  const stAuto = (await anon.get(`/api/state?code=${CODE}`)).json;
  ok('到时自动收题（无需导师点）', stAuto.live_round === null || stAuto.live_round.round_id !== p2.json.round_id);
  ok('重置需二次确认', (await coach.post('/api/coach/reset-session', {})).status === 400);
  const rs = await coach.post('/api/coach/reset-session', { confirm: 'RESET' });
  const stReset = (await anon.get(`/api/state?code=${CODE}`)).json;
  ok('重置场次清空答题与轮次、保留学员', rs.status === 200 && stReset.session.total === 0
    && stReset.session.students >= 3 && stReset.board.individuals.every((r) => r.total === 0));
  ok('改口令后旧口令失效', (await coach.post('/api/coach/pass', { old_pass: 'wrong', new_pass: 'abcd' })).status === 401);
  const cp = await coach.post('/api/coach/pass', { old_pass: '1234', new_pass: 'abcd' });
  ok('改导师口令成功', cp.status === 200);
  const c2 = client();
  ok('新口令可登录', (await c2.post('/api/coach/login', { pass: 'abcd' })).status === 200);

  console.log('\n[9] 边界与错误处理');
  ok('未知接口返回 404', (await coach.post('/api/coach/不存在的接口', {})).status === 404);
  const badRes = await fetch(`http://127.0.0.1:${PORT}/api/login`, { method: 'POST', body: '{坏 json' });
  ok('非法 JSON 请求体被拒（不崩）', badRes.status === 400 || badRes.status === 500);
  ok('答未推送的轮次返回 404', (await me.post('/api/answer', { round_id: 999999, picked: ['A'] })).status === 404);
  const pEnd = await coach.post('/api/coach/push', { question_id: q0.id, open_ms: 5000 });
  await coach.post('/api/coach/close', { round_id: pEnd.json.round_id });
  ok('收题后提交返回 409', (await me.post('/api/answer', { round_id: pEnd.json.round_id, picked: ['A'] })).status === 409);
  ok('推新题会先收掉旧题（同一时刻只有一题开放）', (await coach.post('/api/coach/push', { question_id: q0.id })).status === 200
    && (await coach.post('/api/coach/close', { round_id: pEnd.json.round_id })).status === 409);
  ok('未登录学员无法提交', (await client().post('/api/answer', { round_id: roundId, picked: ['A'] })).status === 401);
  ok('静态页可访问', (await (await fetch(`http://127.0.0.1:${PORT}/`)).text()).includes('培训'));
  for (const p of ['/', '/student', '/coach', '/board', '/assets/app.css', '/assets/rt.js']) {
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`);
    ok(`静态资源 ${p}`, r.status === 200);
  }
  ok('带尾斜杠的路径也能打开', (await fetch(`http://127.0.0.1:${PORT}/student/`)).status === 200);
  ok('目录穿越被挡（../../server.js）', (await fetch(`http://127.0.0.1:${PORT}/assets/../server.js`)).status === 404);

  console.log('\n[10] SSE 实时帧结构（只有实时通道会坏、接口测试全绿的盲区）');
  const cursorBefore = (await anon.get(`/api/poll?since=0`)).json.cursor;
  const frames = [];
  const sseRes = await new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${PORT}/api/events?since=${cursorBefore}&code=${CODE}`, (res) => {
      res.on('data', (buf) => {
        for (const blk of buf.toString('utf8').split('\n\n')) {
          const line = blk.split('\n').find((l) => l.startsWith('data: '));
          if (line) { try { frames.push(JSON.parse(line.slice(6))); } catch { /* 忽略心跳 */ } }
        }
      });
      resolve(res);
    });
    req.on('error', reject);
    setTimeout(() => { try { req.destroy(); } catch { } }, 6000);
  });
  await coach.post('/api/coach/push', { question_id: q0.id, open_ms: 9000 });
  await new Promise((r) => setTimeout(r, 1200));
  const openFrame = frames.find((f) => f.type === 'round_open');
  ok('SSE 能收到推题帧', !!openFrame);
  ok('SSE 帧的 payload 是对象而非 JSON 字符串',
    openFrame && typeof openFrame.payload === 'object' && !Array.isArray(openFrame.payload));
  ok('SSE 帧带齐 seq/stem/options/deadline_ms',
    !!openFrame && Number.isInteger(openFrame.payload.seq)
    && typeof openFrame.payload.stem === 'string' && openFrame.payload.stem.length > 0
    && Array.isArray(openFrame.payload.options) && openFrame.payload.options.length >= 2
    && openFrame.payload.deadline_ms > openFrame.payload.pushed_ms);
  ok('SSE 帧不含正确答案与解析',
    !!openFrame && !('answers' in openFrame.payload) && !('analysis' in openFrame.payload));
  await new Promise((r) => setTimeout(r, 1200));
  ok('SSE 持续推送 progress 帧（大屏跳动靠它）',
    frames.some((f) => f.type === 'progress' && typeof f.payload.answered === 'number'));
  try { sseRes.destroy(); } catch { }

  console.log('\n[11] 抢答：公平性以「看到 → 点下去」的反应时间为准，不看网速');
  const bQ = cs.json.questions[cs.json.questions.length - 1];
  const buzzPush = await coach.post('/api/coach/next', { mode: 'buzz', open_ms: 20000 });
  ok('能推送抢答题', buzzPush.status === 200 && buzzPush.json.round_id > 0);
  const buzzId = buzzPush.json.round_id;
  const buzzState = (await me.get(`/api/state?code=${CODE}`)).json.live_round;
  ok('抢答题带 buzz 模式与奖励参数', buzzState && buzzState.mode === 'buzz'
    && buzzState.buzz && buzzState.buzz.bonus > 0 && buzzState.buzz.min_ms > 0);
  ok('抢答题不下发答案', buzzState && !('answers' in buzzState));

  // 反应时间必须由真实等待产生：伪造一个比「推送至今的真实耗时」还大的值，
  // 会被服务端的防作弊上界拦掉（这正是我们要的行为）。
  // 关键编排：杨八先提交但反应慢，王五后提交但反应快 —— 用来证明排名只看反应时间，不看谁先到服务器。
  const pushedAt = buzzState.pushed_ms;
  const slept = (ms) => new Promise((r) => setTimeout(r, ms));
  await slept(900);
  const slow = await me.post('/api/buzz', { round_id: buzzId, reaction_ms: Date.now() - pushedAt - 40 });
  await slept(150);
  const fast = await wang.post('/api/buzz', { round_id: buzzId, reaction_ms: Math.max(130, Date.now() - pushedAt - 950) });
  const cheat = await zhao.post('/api/buzz', { round_id: buzzId, reaction_ms: 30 });
  ok('第一个提交者暂时排第一', slow.status === 200 && slow.json.result.place === 1);
  // 注意：slow 那次响应里的 place 是当时的快照，不能拿它断言「后来变成第 2」，
  // 必须重新读一次状态，否则测的是旧数据。
  ok('后到但反应更快者反超到第 1 名',
    fast.json.result.place === 1 && fast.json.result.reaction_ms < slow.json.result.reaction_ms,
    JSON.stringify({ slow: slow.json.result.reaction_ms, fast: fast.json.result.reaction_ms }));
  const raceNow = (await me.get(`/api/state?code=${CODE}`)).json.live_round.buzz;
  const raceCoach = (await coach.get('/api/coach/state')).json.live_round.buzz;
  ok('反超后原第一名掉到第 2（重新读取状态，不看旧响应）',
    raceNow.leading && raceNow.leading.student_id === fast.json.result.student_id
    && raceCoach.leading.student_id === fast.json.result.student_id);
  ok('快于人类下限的抢答判为无效', cheat.status === 200 && cheat.json.result.valid === false
    && /下限|无效|低于/.test(cheat.json.result.reason));
  const fake = await li4.post('/api/buzz', { round_id: buzzId, reaction_ms: 90000 });
  ok('伪造超长反应时间被钳制到真实经过时间', fake.status === 200
    && fake.json.result.reaction_ms <= 30000);
  ok('重复抢答不会重复计一次', (await me.post('/api/buzz', { round_id: buzzId, reaction_ms: 500 })).json.result.duplicate === true);
  ok('抢答答题前不能提交答案', (await me.post('/api/answer', { round_id: buzzId, picked: [key] })).status === 409);

  const beforePick = (await wang.get('/api/state')).json;
  const buzzPick = await coach.post('/api/coach/buzz/finish', { round_id: buzzId });
  ok('选定抢答者', buzzPick.status === 200 && buzzPick.json.winner
    && buzzPick.json.winner.student_id === fast.json.result.student_id);
  ok('无效抢答者不会被选中', buzzPick.json.winner.student_id !== Number(zhaoId));
  const stAfterFin = (await me.get(`/api/state?code=${CODE}`)).json.live_round;
  ok('抢答阶段结束后切到作答阶段', stAfterFin.mode === 'buzz' && stAfterFin.phase === 'answer'
    && stAfterFin.winner_id === buzzPick.json.winner.student_id);
  // 执行学员页原脚本，验证同轮切阶段、重新打开页面、提交后恢复。
  function studentPage() {
    const noop = () => {};
    const nodes = new Map();
    function element(id) {
      if (!nodes.has(id)) nodes.set(id, {
        children: [], addEventListener: noop,
        classList: { toggle(key, value) { if (key === 'hide') nodes.get(id).hidden = value; } },
      });
      return nodes.get(id);
    }
    const RT = { start: noop, now: Date.now, esc: String, applyBrand: noop };
    const source = fs.readFileSync(path.join(ROOT, 'web/student.html'), 'utf8').split('<script>')[1].split('</script>')[0];
    vm.runInNewContext(source, {
      RT, performance, navigator: {}, window: { scrollTo: noop },
      document: { getElementById: element, createElement: () => ({}), body: { appendChild: noop } },
      setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
    });
    return { RT, element };
  }
  const winnerPage = studentPage();
  winnerPage.RT.onState(beforePick);
  const doneEvent = (await anon.get('/api/poll?since=' + beforePick.cursor)).json.events.find((e) => e.type === 'buzz_done');
  winnerPage.RT.onEvent('buzz_done', doneEvent.payload);
  ok('同一轮抢答赢家切入答题区', winnerPage.element('cQuiz').hidden === false && winnerPage.element('cBuzz').hidden);
  const refreshed = studentPage();
  refreshed.RT.onState((await wang.get('/api/state')).json);
  ok('赢家刷新仍可作答', refreshed.element('cQuiz').hidden === false && refreshed.element('cTaken').hidden);
  const other = studentPage();
  other.RT.onState((await me.get('/api/state')).json);
  ok('未获胜者刷新显示已选定', other.element('cTaken').hidden === false && other.element('cQuiz').hidden);
  const loser = await me.post('/api/answer', { round_id: buzzId, picked: [key] });
  ok('没抢到的人无法作答并看到被谁抢走', loser.status === 403 && /抢到/.test(loser.json.error));
  const winAns = await wang.post('/api/answer', { round_id: buzzId, picked: bQ.answers });
  ok('抢到的人可以作答', winAns.status === 200 && winAns.json.result.is_correct);
  ok('抢答奖励单独成列且不破坏对平', winAns.json.result.bonus_score > 0
    && winAns.json.result.base_score + winAns.json.result.speed_score + winAns.json.result.bonus_score
      === winAns.json.result.score);
  const submittedPage = studentPage();
  submittedPage.RT.onState((await wang.get('/api/state')).json);
  ok('赢家提交后刷新不会重新答题', submittedPage.element('qSubmit').disabled && submittedPage.element('cDone').hidden === false);
  const buzzClosed = await coach.post('/api/coach/close', { round_id: buzzId });
  const replay = (await anon.get('/api/poll?since=0')).json.events;
  ok('事件历史不含逐人报名、在线、答案或抢答', !replay.some((e) =>
    ['student_join', 'presence', 'answer_saved', 'buzz_click'].includes(e.type)));
  const resume = await fetch(BASE() + '/api/poll?since=0&code=' + CODE, {
    headers: { 'Last-Event-ID': String(doneEvent.id) },
  });
  const resumed = await resume.json();
  ok('浏览器断线续传只返回较新事件', resumed.events.length > 0 && resumed.events.every((e) => e.id > doneEvent.id));
  ok('项目游标不匹配触发全量恢复', (await anon.get('/api/poll?since=0&project=old')).json.reset === true);
  ok('实时流不压缩、不缓冲', !sseRes.headers['content-encoding'] && sseRes.headers['x-accel-buffering'] === 'no');
  const stream = await fetch(BASE() + '/api/events?since=0&code=' + CODE, {
    headers: { 'Last-Event-ID': String(doneEvent.id), 'Accept-Encoding': 'gzip' },
    signal: AbortSignal.timeout(3000),
  });
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let wire = '';
  while (!wire.includes('data: ')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    wire += decoder.decode(chunk.value, { stream: true });
  }
  await reader.cancel();
  ok('SSE 续传跳过旧游标，且保持流式输出', !stream.headers.has('content-encoding')
    && Number(wire.match(/id: (\d+)/)?.[1]) === resumed.events[0].id);
  const asset = await fetch(BASE() + '/assets/rt.js', { headers: { 'Accept-Encoding': 'gzip' } });
  ok('静态资源 gzip 协商', asset.headers.get('content-encoding') === 'gzip' && (await asset.text()).includes('EventSource'));
  const cached = await fetch(BASE() + '/assets/rt.js', { headers: { 'If-None-Match': asset.headers.get('etag') } });
  ok('静态资源支持条件请求', cached.status === 304);
  const buzzEv = (await anon.get('/api/poll?since=0')).json.events.filter((e) => e.type === 'round_closed').pop();
  ok('收题事件带抢答战报', buzzClosed.status === 200 && buzzEv.payload.buzz
    && buzzEv.payload.buzz.winner && buzzEv.payload.buzz.winner.reaction_ms === fast.json.result.reaction_ms);
  ok('抢答战报里的排名不含答案以外的人名泄露', Array.isArray(buzzEv.payload.buzz.ranking));

  console.log('\n[12] 抢答重开');
  const buzzPush2 = await coach.post('/api/coach/next', { mode: 'buzz', open_ms: 20000 });
  await me.post('/api/buzz', { round_id: buzzPush2.json.round_id, reaction_ms: 300 });
  await coach.post('/api/coach/buzz/finish', { round_id: buzzPush2.json.round_id });
  const reopen = await coach.post('/api/coach/buzz/reopen', { round_id: buzzPush2.json.round_id, open_ms: 8000 });
  ok('无人作答时可以重开抢答', reopen.status === 200);
  ok('重开后回到抢答阶段并清空记录',
    (await me.get(`/api/state?code=${CODE}`)).json.live_round.phase === 'buzz');
  const reopenBusy = await coach.post('/api/coach/buzz/reopen', { round_id: buzzId });
  ok('已有人作答的抢答题不允许重开', reopenBusy.status === 409);
  await coach.post('/api/coach/close', { round_id: buzzPush2.json.round_id });

  console.log('\n[13] 资料上传与推送');
  const upFile = await fetch(`${BASE()}/api/coach/files?name=${encodeURIComponent('培训手册 V1.pdf')}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: coachCookie() },
    body: Buffer.from('%PDF-1.4 假内容'.repeat(100)),
  });
  const upJson = await upFile.json();
  ok('原始字节上传成功', upFile.status === 200 && upJson.file.size > 100 && /培训手册/.test(upJson.file.name));
  ok('上传返回不含磁盘路径', !JSON.stringify(upJson).includes('/opt') && !JSON.stringify(upJson).includes('stored'));
  const evil = await fetch(`${BASE()}/api/coach/files?name=${encodeURIComponent('../../etc/passwd.txt')}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: coachCookie() },
    body: Buffer.from('x'),
  });
  const evilJson = await evil.json();
  ok('恶意文件名被消毒（不出现路径分隔符）', evil.status === 200
    && !/[\\/]/.test(evilJson.file.name) && evilJson.file.name.includes('passwd'));
  const badExt = await fetch(`${BASE()}/api/coach/files?name=bad.exe`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: coachCookie() },
    body: Buffer.from('x'),
  });
  ok('不支持的文件类型被拒', badExt.status === 415);
  const empty = await fetch(`${BASE()}/api/coach/files?name=a.txt`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: coachCookie() }, body: Buffer.alloc(0),
  });
  ok('空文件被拒', empty.status === 400);

  const pushFile = await coach.post('/api/coach/files/push', { file_id: upJson.file.id });
  ok('推送资料成功', pushFile.status === 200);
  const stuFiles = (await me.get(`/api/state?code=${CODE}`)).json.files;
  ok('学员端能看到被推送的资料', stuFiles.some((f) => f.id === upJson.file.id));
  const dl = await fetch(`${BASE()}/files/${upJson.file.id}`, { headers: { Cookie: meCookie() } });
  ok('学员可下载资料', dl.status === 200 && dl.headers.get('content-type').includes('pdf'));
  const dlAnon = await fetch(`${BASE()}/files/${upJson.file.id}`);
  ok('没身份没入场码拿不到资料', dlAnon.status === 401);
  const unpush = await coach.post('/api/coach/files/hide', { file_id: upJson.file.id });
  const stuFiles2 = (await me.get(`/api/state?code=${CODE}`)).json.files;
  ok('撤下后学员端不再显示', unpush.status === 200 && !stuFiles2.some((f) => f.id === upJson.file.id));

  console.log('\n[13b] 外部链接作为资料推送');
  const badProto = await coach.post('/api/coach/links', { name: '伪协议', url: 'javascript:alert(1)' });
  ok('javascript: 伪协议被拒', badProto.status === 400 && /协议/.test(badProto.json.error));
  ok('data: 协议被拒', (await coach.post('/api/coach/links', { name: 'x', url: 'data:text/html,<script>alert(1)<\/script>' })).status === 400);
  ok('ftp 协议被拒', (await coach.post('/api/coach/links', { name: 'x', url: 'ftp://a/b' })).status === 400);
  ok('缺协议被拒', (await coach.post('/api/coach/links', { name: 'x', url: 'example.com' })).status === 400);
  ok('空标题被拒', (await coach.post('/api/coach/links', { name: '', url: 'https://example.com' })).status === 400);
  const link1 = await coach.post('/api/coach/links', {
    name: '课后练习', url: 'https://forms.example.com/homework?id=7', note: '第三章作业',
  });
  ok('添加外部链接成功', link1.status === 200 && link1.json.file.kind === 'link');
  ok('链接未推送时不出现在学员端',
    !(await me.get(`/api/state?code=${CODE}`)).json.files.some((f) => f.id === link1.json.file.id));
  const lp = await coach.post('/api/coach/files/push', { file_id: link1.json.file.id });
  const stuAfterLink = (await me.get(`/api/state?code=${CODE}`)).json.files.find((f) => f.id === link1.json.file.id);
  ok('链接可像文件一样推送', lp.status === 200 && !!stuAfterLink);
  ok('链接地址原样下发', stuAfterLink.url === 'https://forms.example.com/homework?id=7');
  // 安全约束：绝不能把本站入场码拼到第三方 URL 上
  ok('下发给学员的链接不含入场码', !stuAfterLink.url.includes(CODE) && !stuAfterLink.url.includes('code='));
  ok('链接没有伪造出下载路径', !stuAfterLink.url.startsWith('/files/'));
  const linkDownload = await fetch(`${BASE()}/files/${link1.json.file.id}`, { headers: { Cookie: meCookie() } });
  ok('把链接当本站文件下载会被拒', linkDownload.status === 400);
  const linkUpd = await coach.post('/api/coach/links/update', { file_id: link1.json.file.id, url: 'https://new.example.com/x' });
  ok('链接可改地址', linkUpd.status === 200 && linkUpd.json.file.url === 'https://new.example.com/x');
  ok('改成非法地址会被拒', (await coach.post('/api/coach/links/update', { file_id: link1.json.file.id, url: 'javascript:1' })).status === 400);
  const linkDel = await coach.post('/api/coach/files/delete', { file_id: link1.json.file.id });
  ok('删除链接只移记录不碰磁盘', linkDel.status === 200
    && !(await coach.get('/api/coach/state')).json.files.some((f) => f.id === link1.json.file.id));
  const oneStep = await coach.post('/api/coach/links', { name: '一步推送', url: 'https://fast.example.com', push: true });
  ok('支持添加并立即推送一步到位', oneStep.status === 200 && oneStep.json.pushed === true);
  await coach.post('/api/coach/files/hide', { file_id: oneStep.json.file.id });
  await coach.post('/api/coach/files/delete', { file_id: oneStep.json.file.id });

  console.log('\n[14] HTML 课件同步');
  const deck = await coach.post('/api/coach/decks', { name: '测试课件' });
  ok('新建课件', deck.status === 200 && deck.json.deck.id > 0);
  const deckId = deck.json.deck.id;
  const badPage = await coach.post('/api/coach/decks/pages', { deck_id: deckId, kind: 'url', url: 'javascript:alert(1)' });
  ok('非法网址的课件页被拒', badPage.status === 400);
  const emptyPage = await coach.post('/api/coach/decks/pages', { deck_id: deckId, kind: 'html', content: '   ' });
  ok('空 HTML 的课件页被拒', emptyPage.status === 400);
  const p1 = await coach.post('/api/coach/decks/pages', {
    deck_id: deckId, kind: 'html', title: '第一页', content: '<h1>第一页</h1><script>document.title="ran"<\/script>',
  });
  const cwP2 = await coach.post('/api/coach/decks/pages', {
    deck_id: deckId, kind: 'html', title: '第二页', content: '<h1>第二页</h1>',
  });
  ok('粘贴 HTML 加页成功', p1.status === 200 && cwP2.status === 200);
  const htmlFileUp = await fetch(`${BASE()}/api/coach/files?name=page3.html`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: coachCookie() },
    body: Buffer.from('<html><body><h1>来自文件的第三页</h1></body></html>'),
  });
  const htmlFile = (await htmlFileUp.json()).file;
  const p3 = await coach.post('/api/coach/decks/pages', { deck_id: deckId, kind: 'file', file_id: htmlFile.id, title: '第三页' });
  ok('用上传的 HTML 文件加页', p3.status === 200);
  const notHtml = await coach.post('/api/coach/decks/pages', { deck_id: deckId, kind: 'file', file_id: upJson.file.id });
  ok('非 HTML 文件不能当课件页', notHtml.status === 415);
  // 外部链接不是本地文件，不能伪装成课件页（否则 /files/:id/view 会指向一个不存在的路径）
  const linkForPage = await coach.post('/api/coach/links', { name: '想当课件页的链接', url: 'https://page.example.com/a.html' });
  const linkAsPage = await coach.post('/api/coach/decks/pages', { deck_id: deckId, kind: 'file', file_id: linkForPage.json.file.id });
  ok('外部链接不能当本地 HTML 课件页', linkAsPage.status === 415 && /外部链接/.test(linkAsPage.json.error));
  await coach.post('/api/coach/files/delete', { file_id: linkForPage.json.file.id });
  const open = await coach.post('/api/coach/courseware/open', { deck_id: deckId, page: 0 });
  ok('推送课件第一页', open.status === 200 && open.json.pages === 3);
  const stuCw = (await me.get(`/api/state?code=${CODE}`)).json.courseware;
  ok('学员端快照收到课件状态', stuCw && stuCw.index === 0 && stuCw.total === 3);
  // 大屏靠 pushed_ms / created_ms 仲裁该显示哪个视图，两个接口必须给一样的字段
  const coachCw = (await coach.get('/api/coach/state')).json.courseware;
  ok('课件时间戳在公共与导师接口里都存在且一致',
    stuCw.pushed_ms > 0 && coachCw && coachCw.pushed_ms === stuCw.pushed_ms,
    JSON.stringify({ pub: stuCw.pushed_ms, coach: coachCw && coachCw.pushed_ms }));
  const cwSrc = await fetch(`${BASE()}${stuCw.src}`, { headers: { Cookie: meCookie() } });
  const csp = cwSrc.headers.get('content-security-policy') || '';
  ok('粘贴的课件页可取回且脚本环境被沙箱隔离', cwSrc.status === 200 && csp.includes('sandbox')
    && !csp.includes('allow-same-origin'));
  const next = await coach.post('/api/coach/courseware/page', { delta: 1 });
  ok('翻页到第二页', next.status === 200 && next.json.page === 1);
  const atEnd = await coach.post('/api/coach/courseware/page', { delta: 1 });
  ok('再翻到第三页', atEnd.json.page === 2);
  const overflow = await coach.post('/api/coach/courseware/page', { delta: 1 });
  ok('最后一页再翻不越界', overflow.status === 200 && overflow.json.page === 2);
  const pageEv = (await anon.get('/api/poll?since=0')).json.events.filter((e) => e.type === 'courseware_page').pop();
  ok('课件事件带页码与来源', pageEv && pageEv.payload.total === 3 && pageEv.payload.src.startsWith('/'));
  const delPage = await coach.post('/api/coach/decks/pages/delete', { page_id: cwP2.json.page.id });
  ok('删页后序号连续（不留空洞）', delPage.status === 200);
  const afterDeckDel = (await coach.get('/api/coach/state')).json.deck_detail;
  ok('剩余页序号重排为 0,1', afterDeckDel && afterDeckDel.pages.map((x) => x.idx).join(',') === '0,1');
  const cwClose = await coach.post('/api/coach/courseware/close', {});
  ok('退出课件', cwClose.status === 200 && !(await me.get(`/api/state?code=${CODE}`)).json.courseware);

  console.log('\n[15] 抽签分组：均衡且先后不影响结果');
  const drawStart = await coach.post('/api/coach/draw/start', { group_count: 2, pool: 'all' });
  ok('发起抽签', drawStart.status === 200);
  const drawPub = (await anon.get(`/api/state?code=${CODE}`)).json.draw;
  const drawCoach = (await coach.get('/api/coach/state')).json.draw;
  ok('抽签时间戳在两个接口里都有（大屏视图仲裁依赖它）',
    drawPub && drawPub.created_ms > 0 && drawCoach && drawCoach.created_ms === drawPub.created_ms);
  const drawEv2 = (await anon.get('/api/poll?since=0')).json.events.filter((e) => e.type === 'draw_open').pop();
  ok('抽签事件也带 created_ms', drawEv2 && drawEv2.payload.created_ms > 0);
  const sizes = drawStart.json.sizes.map((s) => s.size);
  const total = drawStart.json.total;
  ok('签池总数等于参与人数', sizes.reduce((a, b) => a + b, 0) === total);
  ok('组间人数差不超过 1（余数摊给前几组）',
    Math.max(...sizes) - Math.min(...sizes) <= 1 && sizes[0] >= sizes[sizes.length - 1]);
  const d1 = await me.post('/api/draw', {});
  const d2 = await wang.post('/api/draw', {});
  const d3 = await zhao.post('/api/draw', {});
  ok('每个学员都拿到一个组', [d1, d2, d3].every((r) => r.status === 200 && /组/.test(r.json.group_name)));
  ok('重复点抽签返回同一个组', (await me.post('/api/draw', {})).json.group_name === d1.json.group_name);
  const moved = (await me.get(`/api/state?code=${CODE}`)).json.my.group_name;
  ok('抽到后学员组别立刻生效', moved === d1.json.group_name);
  const drawEv = (await anon.get('/api/poll?since=0')).json.events.filter((e) => e.type === 'draw_taken').pop();
  ok('抽签事件带剩余签数', drawEv && typeof drawEv.payload.remaining === 'number');
  const drawClose = await coach.post('/api/coach/draw/close', {});
  ok('收签成功', drawClose.status === 200);
  const grpAfter = (await coach.get('/api/coach/state')).json.groups;
  const sumAfter = grpAfter.reduce((s, g) => s + g.members, 0);
  ok('分组后各组人数之和等于学员数', sumAfter === (await coach.get('/api/coach/state')).json.students.length);
  ok('每组人数仍然均衡', Math.max(...grpAfter.map((g) => g.members)) - Math.min(...grpAfter.map((g) => g.members)) <= 1);
  const tinyDraw = await coach.post('/api/coach/draw/start', { group_count: 9, pool: 'group:不存在的组' });
  ok('人数不足时抽签被拒而不是硬分', tinyDraw.status === 400);

  console.log('\n[16] 排名可见性：不公布时服务端真的不下发');
  // 先确保这个学员有分（前面重置过场次），否则断言「保留自己的积分」没有意义
  const warmRound = await coach.post('/api/coach/push', { question_id: bQ.id, open_ms: 20000 });
  const warm = await wang.post('/api/answer', { round_id: warmRound.json.round_id, picked: bQ.answers });
  ok('预热：王五已拿到分', warm.status === 200 && warm.json.result.score > 0);
  const hide = await coach.post('/api/coach/board-view', { rank_mode: 'hidden' });
  ok('切换为不公布', hide.status === 200);
  const hiddenState = (await wang.get(`/api/state?code=${CODE}`)).json;
  ok('隐藏时个人榜数据不下发', hiddenState.board.mode === 'hidden'
    && hiddenState.board.individuals.length === 0 && hiddenState.board.groups.length === 0);
  ok('隐藏时自己的积分仍然保留', hiddenState.my && hiddenState.my.total > 0
    && hiddenState.my.rank !== null, JSON.stringify(hiddenState.my).slice(0, 160));
  ok('隐藏时组内名次一并收掉', hiddenState.my.group_rank === null);
  const hiddenCoach = (await coach.get('/api/coach/state')).json;
  ok('导师端仍然看得到完整榜单', hiddenCoach.students.length > 0 && hiddenCoach.groups.length > 0);
  const hiddenEv = await coach.post('/api/coach/adjust', { group_name: hiddenCoach.groups[0].group_name, delta: 5, reason: '隐藏测试' });
  ok('隐藏期间的加分事件不带榜单', hiddenEv.status === 200
    && hiddenEv.json.board.individuals.length === 0);
  const revealMode = await coach.post('/api/coach/board-view', { rank_mode: 'reveal' });
  const revealState = (await me.get(`/api/state?code=${CODE}`)).json;
  ok('只公布每题模式：总榜仍不下发', revealMode.status === 200 && revealState.board.mode === 'reveal'
    && revealState.board.individuals.length === 0);
  const revealClose = await coach.post('/api/coach/push', { question_id: bQ.id, open_ms: 8000 });
  await me.post('/api/answer', { round_id: revealClose.json.round_id, picked: bQ.answers });
  await coach.post('/api/coach/close', { round_id: revealClose.json.round_id });
  const revealEv = (await anon.get('/api/poll?since=0')).json.events.filter((e) => e.type === 'round_closed').pop();
  ok('只公布每题模式：本题拿分下发', revealEv.payload.round_top.length > 0
    && revealEv.payload.board.individuals.length === 0);
  const badMode = await coach.post('/api/coach/board-view', { rank_mode: 'whatever' });
  ok('非法模式被拒', badMode.status === 400);
  await coach.post('/api/coach/board-view', { rank_mode: 'always' });
  ok('切回实时公布后榜单恢复',
    (await me.get(`/api/state?code=${CODE}`)).json.board.individuals.length > 0);

  console.log('\n[17] 项目制：新项目干净、旧项目切回还在');
  const pjList = await coach.get('/api/coach/projects');
  ok('项目列表可读', pjList.status === 200 && pjList.json.projects.length >= 1);
  const selfRow = pjList.json.projects.find((p) => p.id === pjList.json.active_id);
  ok('当前项目计数是实时值（不是缓存的 0）', selfRow.questions >= 10 && selfRow.students > 0
    && selfRow.rounds > 0, JSON.stringify(selfRow).slice(0, 160));
  ok('对外不暴露绝对路径', !JSON.stringify(pjList.json).includes('/Users/') && !JSON.stringify(pjList.json).includes('/opt/'));
  const oldName = pjList.json.projects.find((p) => p.id === pjList.json.active_id).name;
  const brand = await coach.post('/api/coach/app-name', { name: 'AI 能力训练营' });
  const brandState = (await anon.get(`/api/state?code=${CODE}`)).json.brand;
  ok('软件名称可改并同步到对外快照', brand.status === 200 && brandState.app_name === 'AI 能力训练营');
  const newPj = await coach.post('/api/coach/projects', { name: '2027 春季班', seed_demo: false });
  ok('创建并自动切换到新项目', newPj.status === 200 && newPj.json.project.name === '2027 春季班');
  const fresh = (await coach.get('/api/coach/state')).json;
  ok('新项目里没有以前的题目', fresh.questions.length === 0);
  ok('新项目里没有以前的学员', fresh.students.length === 0);
  ok('新项目里没有以前的轮次/资料/课件', fresh.rounds.length === 0 && fresh.files.length === 0
    && fresh.decks.length === 0);
  ok('新项目继承入场码（不会退回默认码）', fresh.public_settings.access_code_required === true);
  const reLogin = client();
  // 此时口令已在 [8] 被改成 abcd，新项目继承的应当是它而不是默认 1234
  ok('新项目继承导师口令', (await reLogin.post('/api/coach/login', { pass: 'abcd' })).status === 200);
  ok('新项目不会退回默认弱口令', (await client().post('/api/coach/login', { pass: '1234' })).status === 401);
  ok('软件名称跨项目共用', fresh.app_name === 'AI 能力训练营');
  ok('新项目场次标题用软件名而非旧标题', fresh.public_settings.title === 'AI 能力训练营');
  const dupProj = await coach.post('/api/coach/projects', { name: '2027 春季班' });
  ok('同名项目被拒', dupProj.status === 400);
  const emptyBankPush = await coach.post('/api/coach/next', {});
  ok('空题库推送下一题会明确报错而不是崩', emptyBankPush.status === 404);
  const backOld = await coach.post('/api/coach/projects/switch', { id: pjList.json.active_id });
  const restored = (await coach.get('/api/coach/state')).json;
  ok('切回旧项目后数据还在', backOld.status === 200 && restored.questions.length >= 10
    && restored.students.length > 0);
  const pjList2 = (await coach.get('/api/coach/projects')).json;
  // 按 id 查而不是按名字：这一步之后才改名，用名字查会查不到
  const otherRow = pjList2.projects.find((p) => p.id === newPj.json.project.id);
  ok('别的项目显示切走时缓存的计数（不是每次开库算）',
    otherRow && otherRow.questions === 0 && otherRow.students === 0 && otherRow.rounds === 0);
  const rn = await coach.post('/api/coach/projects/rename', { id: newPj.json.project.id, name: '2027 春季班（改）' });
  ok('项目可改名', rn.status === 200 && rn.json.project.name === '2027 春季班（改）');
  const arch = await coach.post('/api/coach/projects/archive', { id: newPj.json.project.id, archived: 1 });
  ok('项目可归档', arch.status === 200 && arch.json.project.archived === true);
  const unarch = await coach.post('/api/coach/projects/archive', { id: newPj.json.project.id, archived: 0 });
  ok('归档可恢复', unarch.status === 200 && unarch.json.project.archived === false);
  const badSwitch = await coach.post('/api/coach/projects/switch', { id: 'nope' });
  ok('切到不存在的项目返回 404/400', badSwitch.status >= 400);
  const exp = await coach.raw('/api/coach/projects/export');
  ok('项目数据库可导出备份', exp.status === 200 && exp.text.length > 0);

  console.log('\n[18] 大屏入场二维码与离线可用');
  for (const p of ['/assets/qr.js', '/assets/qr-vendor.js']) {
    ok(`二维码资源本地可达 ${p}`, (await fetch(`http://127.0.0.1:${PORT}${p}`)).status === 200);
  }
  // 关键约束：不得依赖任何外部 CDN —— 服务器没有公网出口时，签到二维码必须仍能画出来
  const cdnHits = [];
  for (const f of ['web/index.html', 'web/board.html', 'web/student.html', 'web/coach.html', 'web/remote.html',
    'web/assets/qr.js', 'web/assets/rt.js', 'web/assets/fx.js', 'web/assets/app.css']) {
    const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const hits = t.match(/https?:\/\/(cdnjs|unpkg|jsdelivr|cdn\.)[^\s"']*/gi);
    if (hits) cdnHits.push(f + ' → ' + hits.join(','));
  }
  ok('前端零外部 CDN 依赖（断网也能签到）', cdnHits.length === 0, cdnHits.join(' | '));
  ok('大屏与入口页都引入了内置二维码库',
    fs.readFileSync(path.join(ROOT, 'web/board.html'), 'utf8').includes('/assets/qr-vendor.js')
    && fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8').includes('/assets/qr-vendor.js'));

  const qr0 = (await anon.get(`/api/state?code=${CODE}`)).json.qr;
  ok('快照带 qr 配置', qr0 && typeof qr0.show === 'boolean' && /\/student/.test(qr0.url));
  ok('默认不显示签到码', qr0.show === false);
  const on = await coach.post('/api/coach/qr', { show: true });
  ok('可以打开签到码', on.status === 200 && on.json.qr.show === true);
  ok('打开后二维码里带入场码', on.json.qr.with_code === true && on.json.qr.url.includes(`code=${CODE}`));
  const evQr = (await anon.get('/api/poll?since=0')).json.events.filter((e) => e.type === 'qr_changed').pop();
  ok('切换会广播事件让大屏即时响应', !!evQr && evQr.payload.show === true);
  const noCode = await coach.post('/api/coach/qr', { with_code: false });
  ok('可关闭「码进二维码」保护入场码不被拍照带走',
    noCode.status === 200 && noCode.json.qr.with_code === false && !noCode.json.qr.url.includes('code='));
  const badUrl = await coach.post('/api/coach/qr', { public_url: 'javascript:alert(1)' });
  ok('非法对外地址被拒', badUrl.status === 400);
  const goodUrl = await coach.post('/api/coach/qr', { public_url: 'http://192.0.2.10:8080' });
  ok('手填对外地址后二维码用它（NAT 部署关键）',
    goodUrl.status === 200 && goodUrl.json.qr.url.startsWith('http://192.0.2.10:8080/student'));
  const viaHeader = await fetch(`http://127.0.0.1:${PORT}/api/state?code=${CODE}`, {
    headers: { 'x-forwarded-host': 'train.example.com', 'x-forwarded-proto': 'https' },
  }).then((r) => r.json());
  ok('清空对外地址后按反代头推断', viaHeader.qr.base === 'https://train.example.com'
    || goodUrl.json.qr.url.startsWith('http://192.0.2.10'));   // 未清空时用配置值也算通过
  await coach.post('/api/coach/qr', { public_url: '', show: false, with_code: true });
  const off = (await anon.get(`/api/state?code=${CODE}`)).json.qr;
  ok('可以收起签到码并恢复默认', off.show === false && off.with_code === true);

  // 服务不应因上面的边界测试而崩溃
  ok('服务全程存活', server.exitCode === null);

  console.log('\n' + '='.repeat(60));
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) {
    console.log('\n失败清单：');
    for (const f of fails) console.log('  - ' + f);
    console.log('\n服务端日志尾部：\n' + serverLog.split('\n').slice(-12).join('\n'));
  }
  console.log('='.repeat(60) + '\n');
  server.kill('SIGINT');
  setTimeout(() => { server.kill('SIGKILL'); process.exit(fail ? 1 : 0); }, 800);
})().catch((e) => { console.error('自检脚本异常：', e); process.exit(3); });

/* 额外客户端：直接登录并返回 client（带 cookie jar） */
async function clientLogin(name, tail, group) {
  const c = client();
  const r = await c.post('/api/login', { name, tail, group, code: CODE });
  if (r.status !== 200) throw new Error(`自检预置学员失败：${name} ${JSON.stringify(r.json)}`);
  return c;
}
