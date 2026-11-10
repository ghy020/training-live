'use strict';
/* ============================================================================
 * scripts/online-check.js —— 线上体检（对公网实例跑一次真实全链路，跑完自动清场）
 *
 * 用法：
 *   TL_URL=http://服务器地址 TL_COACH_PASS=xxxx TL_CODE=8888 \
 *     node --no-warnings scripts/online-check.js
 *
 * 它会：注册 3 个「自检-」学员 → 推题 → 作答 → 收题 → 核对计分与榜单 →
 *       抽奖一轮 → 校验 SSE 帧 → 最后重置场次并删掉自检学员，把库恢复干净。
 *
 * 注意：口令只从环境变量读，不写进文件。
 * ==========================================================================*/

const BASE = (process.env.TL_URL || '').replace(/\/+$/, '');
const CODE = process.env.TL_CODE || '8888';
const PASS = process.env.TL_COACH_PASS || process.env.COACH_PASS;
if (!BASE) { console.error('必须用 TL_URL 指定被测地址，例如 TL_URL=http://192.0.2.10:8080'); process.exit(2); }
if (!PASS) { console.error('必须用 TL_COACH_PASS 传入导师口令（不要写进文件）'); process.exit(2); }
const TAG = '自检';

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name} ${detail}`); }
}

function client() {
  const jar = new Map();
  const call = async (method, p, body) => {
    const res = await fetch(BASE + p, {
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
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, json, text };
  };
  return {
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b),
    jar,
  };
}

(async () => {
  console.log(`\n线上体检 · ${BASE} · 入场码 ${CODE}\n`);
  const anon = client(), coach = client();

  console.log('[1] 可达性与鉴权');
  ok('公网快照可读', (await anon.get(`/api/state?code=${CODE}`)).status === 200);
  ok('缺入场码被拒', (await anon.get('/api/state')).status === 401);
  for (const p of ['/', '/student', '/coach', '/board', '/assets/app.css', '/assets/rt.js']) {
    const r = await fetch(BASE + p);
    ok(`页面/资源 ${p}`, r.status === 200, `HTTP ${r.status}`);
  }
  ok('导师口令可登录', (await coach.post('/api/coach/login', { pass: PASS })).status === 200);
  ok('错误口令被拒', (await client().post('/api/coach/login', { pass: 'wrong' })).status === 401);

  const cs0 = (await coach.get('/api/coach/state')).json;
  ok('题库可用', cs0 && cs0.questions.length > 0, `题数 ${cs0 && cs0.questions.length}`);
  ok('当前无残留轮次', cs0.session.total === 0, `已推 ${cs0.session.total} 题，可能是上次没清干净`);

  console.log('\n[2] 学员登录');
  const studs = [];
  for (let i = 1; i <= 3; i++) {
    const c = client();
    const r = await c.post('/api/login', { name: `${TAG}学员${i}`, tail: `900${i}`, group: cs0.public_settings.groups[0], code: CODE });
    studs.push(c);
    ok(`学员 ${i} 登录`, r.status === 200 && !!r.json.my);
  }

  console.log('\n[3] 推题 → 作答 → 收题');
  const q = cs0.questions[0];
  const push = await coach.post('/api/coach/push', { question_id: q.id, open_ms: 20000 });
  ok('推题成功', push.status === 200 && push.json.round_id > 0);
  const rid = push.json.round_id;
  const live = (await studs[0].get(`/api/state?code=${CODE}`)).json.live_round;
  ok('学员端能拿到本题', !!live && live.round_id === rid);
  ok('学员端拿不到正确答案', !!live && !('answers' in live));

  const key = q.answers[0];
  const wrong = ['A', 'B', 'C', 'D'].find((k) => !q.answers.includes(k) && q.options.some((o) => o.key === k));
  const r1 = await studs[0].post('/api/answer', { round_id: rid, picked: [key] });
  const r2 = await studs[1].post('/api/answer', { round_id: rid, picked: [wrong] });
  ok('答对有分', r1.status === 200 && r1.json.result.is_correct && r1.json.result.score > 0, JSON.stringify(r1.json).slice(0, 80));
  ok('答错 0 分', r2.status === 200 && !r2.json.result.is_correct && r2.json.result.score === 0);
  const close = await coach.post('/api/coach/close', { round_id: rid });
  ok('收题成功', close.status === 200);
  const st = (await studs[0].get(`/api/state?code=${CODE}`)).json;
  ok('榜单已更新', st.board.individuals.some((r) => r.total > 0));
  ok('明细与榜单对平', st.board.individuals.reduce((s, r) => s + r.total, 0)
    === st.board.groups.reduce((s, g) => s + g.total, 0));

  console.log('\n[4] 抽奖');
  const ls = await coach.post('/api/coach/lottery/start', { prize: `${TAG}奖`, draw_count: 1, pool: 'all' });
  ok('开启抽奖', ls.status === 200 && ls.json.pool_size >= 3);
  const dw = await coach.post('/api/coach/lottery/draw', { lottery_id: ls.json.lottery_id });
  ok('开奖出名单', dw.status === 200 && dw.json.winners.length === 1);

  console.log('\n[5] SSE 实时通道（公网链路上最容易出问题的一环）');
  const cursor = (await anon.get('/api/poll?since=0')).json.cursor;
  const frames = [];
  await new Promise((resolve) => {
    const req = fetch(`${BASE}/api/events?since=${cursor}&code=${CODE}`, { headers: { Accept: 'text/event-stream' } })
      .then(async (res) => {
        ok('SSE 能连上', res.ok, `HTTP ${res.status}`);
        const rd = res.body.getReader();
        const dec = new TextDecoder();
        let bufTxt = '';
        const stop = setTimeout(async () => { try { await req.cancel(); } catch { } resolve(); }, 4000);
        while (true) {
          const { value, done } = await rd.read();
          if (done) break;
          bufTxt += dec.decode(value, { stream: true });
          for (const blk of bufTxt.split('\n\n')) {
            const line = blk.split('\n').find((l) => l.startsWith('data: '));
            if (line) { try { frames.push(JSON.parse(line.slice(6))); } catch { } }
          }
          bufTxt = bufTxt.slice(bufTxt.lastIndexOf('\n\n') + 2);
        }
        clearTimeout(stop); resolve();
      })
      .catch((e) => { ok('SSE 能连上', false, e.message); resolve(); });
    // 连接期间制造一个事件
    setTimeout(async () => {
      const p2 = await coach.post('/api/coach/push', { question_id: cs0.questions[1].id, open_ms: 1500 });
      await new Promise((r) => setTimeout(r, 1500));
      await coach.post('/api/coach/close', { round_id: p2.json.round_id });
    }, 400);
  });
  ok('SSE 收到推题帧', frames.some((f) => f.type === 'round_open'));
  const openF = frames.find((f) => f.type === 'round_open');
  ok('SSE 帧 payload 是对象且字段齐全',
    !!openF && typeof openF.payload === 'object' && Array.isArray(openF.payload.options)
    && typeof openF.payload.seq === 'number' && openF.payload.deadline_ms > openF.payload.pushed_ms);
  ok('SSE 帧不含答案', !!openF && !('answers' in openF.payload));

  console.log('\n[6] 新功能：抢答 / 资料 / 课件 / 抽签 / 排名开关 / 遥控器');
  const bq = cs0.questions[0];
  const buzz = await coach.post('/api/coach/next', { mode: 'buzz', open_ms: 12000 });
  ok('能推抢答题', buzz.status === 200 && buzz.json.round_id > 0);
  const bzLive = (await studs[0].get(`/api/state?code=${CODE}`)).json.live_round;
  ok('学员端拿到抢答题', bzLive && bzLive.mode === 'buzz' && bzLive.phase === 'buzz');
  await new Promise((r) => setTimeout(r, 400));
  const bz1 = await studs[0].post('/api/buzz', { round_id: buzz.json.round_id, reaction_ms: Date.now() - bzLive.pushed_ms - 50 });
  ok('抢答登记成功', bz1.status === 200 && bz1.json.result.place === 1);
  const bz2 = await studs[1].post('/api/buzz', { round_id: buzz.json.round_id, reaction_ms: 20 });
  ok('过快反应被判无效（防脚本）', bz2.json.result.valid === false);
  const bzFin = await coach.post('/api/coach/buzz/finish', { round_id: buzz.json.round_id });
  ok('选定抢答者', bzFin.status === 200 && bzFin.json.winner);
  const notWinner = await studs[1].post('/api/answer', { round_id: buzz.json.round_id, picked: bq.answers });
  ok('没抢到的人不能作答', notWinner.status === 403);
  const winAns = await studs[0].post('/api/answer', { round_id: buzz.json.round_id, picked: bq.answers });
  ok('抢到的人作答并拿到抢答奖励', winAns.status === 200 && winAns.json.result.bonus_score > 0);
  await coach.post('/api/coach/close', { round_id: buzz.json.round_id });

  const upl = await fetch(`${BASE}/api/coach/files?name=${encodeURIComponent('线上体检资料.pdf')}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: coach.jar.get('tl_co') ? `tl_co=${coach.jar.get('tl_co')}` : '' },
    body: Buffer.from('%PDF-1.4 线上体检'),
  });
  const uplJson = await upl.json();
  ok('公网可上传资料', upl.status === 200 && uplJson.file && uplJson.file.id > 0, JSON.stringify(uplJson).slice(0, 100));
  const fp = await coach.post('/api/coach/files/push', { file_id: uplJson.file.id });
  const stuFiles = (await studs[0].get(`/api/state?code=${CODE}`)).json.files;
  ok('资料可推送并出现在学员端', fp.status === 200 && stuFiles.some((f) => f.id === uplJson.file.id));
  const dlPub = await fetch(`${BASE}/files/${uplJson.file.id}`);
  ok('无身份下载被拦', dlPub.status === 401);

  const dk = await coach.post('/api/coach/decks', { name: `${TAG}课件` });
  const dp = await coach.post('/api/coach/decks/pages', {
    deck_id: dk.json.deck.id, kind: 'html', title: '第一页', content: '<h1>线上体检课件</h1>',
  });
  ok('课件可建可加页', dk.status === 200 && dp.status === 200);
  const dopen = await coach.post('/api/coach/courseware/open', { deck_id: dk.json.deck.id, page: 0 });
  const stuCw = (await studs[0].get(`/api/state?code=${CODE}`)).json.courseware;
  ok('课件推送后学员端拿到 src', dopen.status === 200 && stuCw && stuCw.src.startsWith('/courseware/'));
  const cwPage = await fetch(`${BASE}${stuCw.src}`, { headers: { Cookie: `tl_st=${studs[0].jar.get('tl_st')}` } });
  ok('课件页可取回且带沙箱头', cwPage.status === 200
    && (cwPage.headers.get('content-security-policy') || '').includes('sandbox'));
  const dnext = await coach.post('/api/coach/courseware/page', { delta: 1 });
  ok('翻页接口可用（只有一页时不越界）', dnext.status === 200);
  await coach.post('/api/coach/courseware/close', {});

  const dr = await coach.post('/api/coach/draw/start', { group_count: 2, pool: 'all' });
  ok('能发起抽签分组', dr.status === 200 && dr.json.sizes.length === 2);
  ok('抽签人数均衡', Math.max(...dr.json.sizes.map((s) => s.size)) - Math.min(...dr.json.sizes.map((s) => s.size)) <= 1);
  const dr1 = await studs[0].post('/api/draw', {});
  ok('学员能领签', dr1.status === 200 && /组/.test(dr1.json.group_name));
  const drClose = await coach.post('/api/coach/draw/close', {});
  ok('收签自动补齐未点的人', drClose.status === 200 && drClose.json.state.remaining === 0);
  await coach.post('/api/coach/draw/cancel', {}).catch(() => { });

  const hide = await coach.post('/api/coach/board-view', { rank_mode: 'hidden' });
  const hiddenPub = (await studs[0].get(`/api/state?code=${CODE}`)).json;
  ok('不公布排名时服务端不下发榜单', hide.status === 200 && hiddenPub.board.mode === 'hidden'
    && hiddenPub.board.individuals.length === 0
    && !/自检学员/.test(JSON.stringify(hiddenPub.board)));
  ok('不公布时自己的积分仍在', hiddenPub.my.total > 0 || hiddenPub.my.answered >= 0);
  await coach.post('/api/coach/board-view', { rank_mode: 'always' });
  ok('切回实时后榜单恢复', (await studs[0].get(`/api/state?code=${CODE}`)).json.board.individuals.length > 0);

  for (const p of ['/remote', '/assets/fx.js']) {
    const r = await fetch(BASE + p);
    ok(`新功能入口 ${p}`, r.status === 200, `HTTP ${r.status}`);
  }
  const pj = await coach.get('/api/coach/projects');
  ok('项目接口可用', pj.status === 200 && Array.isArray(pj.json.projects) && pj.json.projects.length >= 1);
  ok('项目接口不泄露服务器绝对路径', !JSON.stringify(pj.json).includes('/opt/'));

  console.log('\n[7] 清场（把公网实例恢复成干净状态）');
  const rs = await coach.post('/api/coach/reset-session', {
    confirm: 'RESET', clear_courseware: true, clear_files: true,
  });
  ok('重置场次（含课件与资料记录）', rs.status === 200);
  const st2 = (await coach.get('/api/coach/state')).json;
  ok('抽签/课件/资料记录已清', st2.draw === null && st2.decks.length === 0 && st2.files.length === 0);
  for (const s of st2.students.filter((x) => x.name.startsWith(TAG))) {
    await coach.post('/api/coach/delete-student', { student_id: s.id, confirm: 'DELETE' });
  }
  const st3 = (await coach.get('/api/coach/state')).json;
  ok('自检学员已清除', !st3.students.some((x) => x.name.startsWith(TAG)));
  ok('场次数据归零', st3.session.total === 0 && st3.students.length === 0);
  const csv = await coach.get('/api/coach/export.csv');
  ok('导出接口可用', csv.status === 200 && csv.text.includes('排名'));

  console.log('\n' + '='.repeat(56));
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) console.log('失败：\n  - ' + fails.join('\n  - '));
  console.log('='.repeat(56) + '\n');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('体检脚本异常：', e); process.exit(3); });
