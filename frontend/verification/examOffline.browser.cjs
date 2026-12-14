// Offline-resilience browser tests for the exam page, against a stateful mock
// of the exam API that applies the same rules as the database function
// (activation, server deadlines, answer versions, idempotent submit).
//
// Run after `npm run build`, with Playwright + Chromium available:
//   node verification/examOffline.browser.cjs
// It starts `vite preview` on port 4173 and stops it during offline phases so
// a reload must come from the exam page's offline cache.
const { chromium } = require('playwright');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const os = require('os');
const FRONTEND = path.resolve(__dirname, '..');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-offline-'));
const URL_BASE = 'http://localhost:4173';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
let server = null;
const results = [];
const log = (ok, name) => { results.push([ok, name]); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function startStatic() {
  if (server) return;
  server = spawn('npx', ['vite', 'preview', '--port', '4173', '--strictPort'], { cwd: FRONTEND, stdio: 'ignore', detached: true });
  for (let i = 0; i < 50; i++) {
    try { execSync(`curl -sf -o /dev/null ${URL_BASE}/`); return; } catch { await sleep(200); }
  }
  throw new Error('static server did not start');
}
function stopStatic() {
  if (!server) return;
  try { process.kill(-server.pid, 'SIGKILL'); } catch {}
  server = null;
  try { execSync('pkill -f "vite preview --port 417[3]"'); } catch {}
}

function makeServer(mode, secsPerQuestion, examSecs) {
  const quizId = 'quiz1';
  const qs = [0, 1, 2].map(i => ({
    _id: `${quizId}-q${i}`, text: `Question text ${i + 1}`, difficulty: 'Easy',
    options: i === 1 ? [] : ['Alpha', 'Beta', 'Gamma'], questionType: i === 1 ? 'shortAnswer' : 'multipleChoice',
    timeLimit: secsPerQuestion, points: 1,
  }));
  const s = {
    mode, started: Date.now(), state: {}, completed: false, reason: null, submits: 0, answerReqs: [], fail500: false,
    dropResponseOnce: false,
  };
  s.examDeadline = s.started + (mode === 'overall' ? examSecs : secsPerQuestion * qs.length) * 1000;
  const finishIfExpired = now => { if (!s.completed && now >= s.examDeadline) { s.completed = true; s.reason = 'time_expired'; } };
  s.handle = (p, body) => {
    const now = Date.now();
    if (p.endsWith('/auth/me')) return [200, { id: 's1', _id: 's1', name: 'Student', email: 's@example.com', role: 'student' }];
    if (p.endsWith('/active')) {
      finishIfExpired(now);
      if (s.completed) return [200, { attemptId: 'a1', status: 'completed' }];
      const questionStates = {}; const savedAnswers = {}; const answerVersions = {};
      for (const [qid, st] of Object.entries(s.state)) {
        questionStates[qid] = { activatedAt: st.activatedAt, deadlineAt: st.deadlineAt };
        if (st.answer !== undefined) savedAnswers[qid] = st.answer;
        if (st.seq !== undefined) answerVersions[qid] = st.seq;
      }
      return [200, { attemptId: 'a1', status: 'in-progress', serverNow: new Date(now).toISOString(),
        quiz: { _id: quizId, title: `Offline test (${mode})`, description: '', timeLimit: 1, timingMode: mode, cameraMonitoring: false, questions: qs },
        questionStates, savedAnswers, answerVersions }];
    }
    if (p.endsWith('/activate')) {
      finishIfExpired(now);
      if (s.completed) return [200, { attemptId: 'a1', status: 'completed', expired: true }];
      const id = body.questionId;
      if (!s.state[id]) s.state[id] = { activatedAt: new Date(now).toISOString(),
        deadlineAt: new Date(mode === 'overall' ? s.examDeadline : Math.min(now + secsPerQuestion * 1000, s.examDeadline)).toISOString() };
      return [200, { attemptId: 'a1', status: 'in-progress', serverNow: new Date(now).toISOString(), questionId: id, ...s.state[id] }];
    }
    if (p.endsWith('/answer')) {
      s.answerReqs.push({ ...body, at: now });
      if (s.fail500) return [500, { success: false, error: { message: 'Internal server error' } }];
      finishIfExpired(now);
      if (s.completed) return [409, { success: false, error: { message: 'Exam already submitted' } }];
      const st = s.state[body.questionId];
      if (!st) return [400, { success: false, error: { message: 'Question has not been activated' } }];
      if (typeof body.clientSeq === 'number' && st.seq !== undefined && body.clientSeq <= st.seq) {
        return [200, { attemptId: 'a1', status: 'in-progress', saved: true, questionId: body.questionId, confirmedSeq: st.seq }];
      }
      if (Date.parse(st.deadlineAt) <= now) return [409, { success: false, error: { message: 'Question deadline has passed' } }];
      st.answer = body.selectedAnswer; st.seq = body.clientSeq;
      return [200, { attemptId: 'a1', status: 'in-progress', saved: true, questionId: body.questionId, confirmedSeq: st.seq }];
    }
    if (p.endsWith('/submit-all')) {
      s.submits++;
      if (!s.completed) { s.completed = true; s.reason = 'student'; }
      return [200, { submitted: true }];
    }
    if (p.endsWith('/report-violation')) return [200, { recorded: true }];
    if (p.endsWith('/results')) return [200, { attempt: { id: 'a1', status: 'completed' }, quiz: { title: 'x', questions: [] }, answers: [] }];
    return [200, []];
  };
  return s;
}

async function wire(ctx, srv) {
  await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false }));
  await ctx.route('**/api/**', async route => {
    const r = route.request(); const p = new URL(r.url()).pathname;
    if (srv.offline) return route.abort('internetdisconnected');
    let body = {}; try { body = r.postDataJSON() || {}; } catch {}
    const [status, data] = srv.handle(p, body);
    if (srv.dropResponseOnce && p.endsWith('/answer') && status === 200) {
      srv.dropResponseOnce = false;
      return route.abort('connectionreset'); // server applied it, response lost
    }
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(status < 300 ? { success: true, data } : data) });
  });
}

async function openExam(ctx) {
  const p = await ctx.newPage();
  p.on('pageerror', e => { if (!/reading 'title'|reading 'map'|reading 'length'/.test(e.message)) console.log('  pageerror:', e.message); });
  await p.goto(`${URL_BASE}/quiz/take/a1`, { waitUntil: 'domcontentloaded' });
  await gate(p);
  return p;
}
async function gate(p) {
  const btn = p.getByRole('button', { name: /Enter secure fullscreen/ });
  try { await btn.waitFor({ timeout: 4000 }); await btn.click(); } catch {}
  await sleep(500);
}
const statusText = async p => (await p.locator('[role=status][aria-live=polite]').first().textContent().catch(() => '')) || '';
async function waitFor(fn, ms = 15000, step = 250) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(step); }
  return false;
}
const option = (p, letter) => p.getByRole('button', { name: new RegExp(`^${letter}\\s`) }).first();
async function goTo(p, n) { await p.getByRole('button', { name: String(n), exact: true }).click(); await sleep(400); }
async function timerSeconds(p) {
  const t = await p.locator('.font-mono').first().textContent().catch(() => '');
  const m = /(\d+):(\d+)/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null;
}

async function net(ctx, srv, offline) { srv.offline = offline; await ctx.setOffline(offline); }
async function swInfo(p) {
  return p.evaluate(async () => ({
    controlled: !!navigator.serviceWorker.controller,
    caches: await Promise.all((await caches.keys()).map(async k => [k, (await (await caches.open(k)).keys()).length])),
  })).catch(e => ({ error: e.message }));
}
async function freshContext(browser) {
  return browser.newContext({ viewport: { width: 1280, height: 900 }, userAgent: UA });
}

(async () => {
  execSync(`pkill -f "vite preview --port 417[3]" || true`);
  await startStatic();
  const browser = await chromium.launch();

  // ---------------------------------------------------------------- 1
  console.log('\n[1] Whole exam: offline answering, navigation, refresh while offline, reconnect');
  {
    const srv = makeServer('overall', 60, 300);
    const ctx = await freshContext(browser); await wire(ctx, srv);
    const p = await openExam(ctx);
    await option(p, 'B').click(); await sleep(800);
    log(srv.state['quiz1-q0']?.answer === 1, 'online answer reaches the server');
    log(/All answers synchronized/.test(await statusText(p)), 'status: All answers synchronized');
    await waitFor(async () => { const i = await swInfo(p); return i.controlled && i.caches?.[0]?.[1] > 3; }, 10000);
    console.log('  service worker:', JSON.stringify(await swInfo(p)));
    await net(ctx, srv, true);
    stopStatic(); // the web server is gone too
    await option(p, 'C').click(); await sleep(500);
    log(/Connection lost/.test(await statusText(p)) || await waitFor(async () => /Connection lost/.test(await statusText(p)), 4000), 'status: Connection lost');
    log(/saved on this device/.test(await statusText(p)), 'status shows answers saved on this device');
    await goTo(p, 2);
    const ta = p.locator('textarea');
    log(await ta.isEnabled().catch(() => false), 'offline navigation to an unopened question works (whole exam deadline)');
    await ta.fill('Answer typed offline'); await sleep(800);
    await p.screenshot({ path: path.join(OUT, 'off-1-overall-offline.png') });
    const before = await timerSeconds(p);
    await p.reload({ waitUntil: 'domcontentloaded' }).catch(e => console.log('  reload error', e.message));
    await gate(p);
    const loaded = await waitFor(async () => (await p.locator('textarea').count()) > 0 || (await option(p, 'A').count()) > 0, 8000);
    log(loaded, 'page reloads while offline from the cached exam shell');
    const after = await timerSeconds(p);
    log(before !== null && after !== null && after <= before && before - after < 15, `timer continues after offline refresh, not reset (${before}s -> ${after}s)`);
    const restoredText = await p.locator('textarea').inputValue().catch(() => null);
    log(restoredText === 'Answer typed offline', 'offline-typed answer restored after refresh');
    log(srv.state['quiz1-q0']?.answer === 1 && !srv.state['quiz1-q1'], 'server untouched while offline');
    await p.screenshot({ path: path.join(OUT, 'off-2-overall-refreshed-offline.png') });
    await startStatic();
    await net(ctx, srv, false);
    const synced = await waitFor(async () => srv.state['quiz1-q1']?.answer === 'Answer typed offline' && srv.state['quiz1-q0']?.answer === 2, 20000);
    log(synced, 'reconnect syncs both offline answers (including the question opened offline)');
    log(await waitFor(async () => /All answers synchronized/.test(await statusText(p)) && /Connected/.test(await statusText(p)), 8000), 'status: Connected + All answers synchronized');
    await p.screenshot({ path: path.join(OUT, 'off-3-overall-synced.png') });
    await ctx.close();
  }

  // ---------------------------------------------------------------- 2
  console.log('\n[2] Whole exam: time expires while offline, reconnect later');
  {
    const srv = makeServer('overall', 60, 14);
    const ctx = await freshContext(browser); await wire(ctx, srv);
    const p = await openExam(ctx);
    await option(p, 'A').click(); await sleep(700);
    await net(ctx, srv, true);
    await option(p, 'C').click(); await sleep(300); // made offline, before the deadline
    await waitFor(async () => /Exam time expired/.test(await statusText(p)), 20000);
    const st = await statusText(p);
    log(/Exam time expired/.test(st) && /Submission pending/.test(st), 'status: Exam time expired + Submission pending while offline');
    log(srv.submits === 0, 'no submission reached the server while offline');
    log(!(await option(p, 'B').isEnabled()), 'answers are locked after expiry');
    await p.screenshot({ path: path.join(OUT, 'off-4-expired-offline.png') });
    await sleep(3000); // "several" seconds later
    await net(ctx, srv, false);
    const done = await waitFor(async () => /teacher-results/.test(p.url()), 25000);
    log(done, 'after reconnect the exam is finalized and results open');
    log(srv.state['quiz1-q0']?.answer === 0, 'server keeps the answer it accepted in time; the offline change delivered after the deadline is not accepted');
    log(srv.submits <= 1 && srv.completed, `finalized once (submit calls: ${srv.submits}, reason: ${srv.reason})`);
    await ctx.close();
  }

  // ---------------------------------------------------------------- 3
  console.log('\n[3] Individual timing: question expires offline, next question waits for the server');
  {
    const srv = makeServer('perQuestion', 8, 0);
    const ctx = await freshContext(browser); await wire(ctx, srv);
    const p = await openExam(ctx);
    await option(p, 'B').click(); await sleep(600);
    await net(ctx, srv, true);
    await option(p, 'A').click(); await sleep(300);
    const advanced = await waitFor(async () => (await p.getByText('Waiting for the connection to open this question.').count()) > 0, 15000);
    log(advanced, 'Q1 expired offline and moved to Q2, which waits for the connection');
    log(!(await p.getByText('Question text 2').count()), 'Q2 text stays hidden until its timer can start');
    log(!srv.state['quiz1-q1'], 'Q2 not activated on the server while offline');
    await p.screenshot({ path: path.join(OUT, 'off-5-perq-waiting.png') });
    await sleep(4000);
    const reconnectAt = Date.now();
    await net(ctx, srv, false);
    const opened = await waitFor(async () => (await p.getByText('Question text 2').count()) > 0, 15000);
    log(opened, 'Q2 opens automatically after reconnect');
    const q2 = srv.state['quiz1-q1'];
    log(!!q2 && Date.parse(q2.activatedAt) >= reconnectAt - 500, 'Q2 timer started at server activation (no time lost offline)');
    log(srv.state['quiz1-q0']?.answer === 1, 'Q1 keeps its last answer saved before its deadline');
    const q1Rejected = await waitFor(async () => (await p.getByText(/not accepted/).count()) > 0, 8000);
    log(q1Rejected, 'the Q1 change made offline but delivered after Q1 deadline is reported as not accepted');
    await ctx.close();
  }

  // ---------------------------------------------------------------- 4
  console.log('\n[4] Failed server requests and duplicate delivery');
  {
    const srv = makeServer('overall', 60, 300);
    const ctx = await freshContext(browser); await wire(ctx, srv);
    const p = await openExam(ctx);
    srv.fail500 = true;
    await option(p, 'C').click();
    log(await waitFor(async () => /Synchronization failed/.test(await statusText(p)), 6000), 'status: Synchronization failed with retry countdown');
    await p.screenshot({ path: path.join(OUT, 'off-6-sync-failed.png') });
    const tries = srv.answerReqs.length;
    srv.fail500 = false;
    log(await waitFor(async () => srv.state['quiz1-q0']?.answer === 2, 20000), `automatic retry with backoff delivers it (attempts before fix: ${tries})`);
    srv.dropResponseOnce = true; const n0 = srv.answerReqs.length;
    await option(p, 'A').click();
    await waitFor(async () => /All answers synchronized/.test(await statusText(p)), 15000);
    const reqs = srv.answerReqs.slice(n0);
    log(reqs.length >= 2 && reqs.every(r => r.clientUpdateId === reqs[0].clientUpdateId && r.clientSeq === reqs[0].clientSeq),
      `lost response is retried with the same update ID and version (${reqs.length} requests)`);
    log(srv.state['quiz1-q0']?.answer === 0, 'duplicate delivery applied once, final answer correct');
    await ctx.close();
  }

  // ---------------------------------------------------------------- 5
  console.log('\n[5] Multiple tabs');
  {
    const srv = makeServer('overall', 60, 300);
    const ctx = await freshContext(browser); await wire(ctx, srv);
    const a = await openExam(ctx);
    const b = await openExam(ctx);
    log(await waitFor(async () => /another tab/.test(await statusText(a)) && /another tab/.test(await statusText(b)), 6000), 'both tabs show the other-tab notice');
    const tA = await timerSeconds(a); const tB = await timerSeconds(b);
    log(tA !== null && tB !== null && Math.abs(tA - tB) <= 2, `both tabs show the same server deadline (${tA}s / ${tB}s)`);
    await option(a, 'B').click();
    log(await waitFor(async () => (await b.locator('button.border-primary-500').count()) > 0, 5000), 'answer in tab A appears in tab B');
    await goTo(a, 3);
    await a.getByRole('button', { name: /^Submit/ }).click();
    log(await waitFor(async () => /teacher-results/.test(a.url()) && /teacher-results/.test(b.url()), 10000), 'submit in tab A closes tab B too');
    log(srv.submits === 1, `one submission reached the server (${srv.submits})`);
    await ctx.close();
  }

  // ---------------------------------------------------------------- 6
  console.log('\n[6] Browser crash/restart while offline');
  {
    const dir = fs.mkdtempSync(path.join(OUT, 'profile-'));
    const srv = makeServer('overall', 60, 300);
    let ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 1280, height: 900 }, userAgent: UA });
    await wire(ctx, srv);
    let p = await openExam(ctx);
    await option(p, 'A').click(); await sleep(1500);
    await net(ctx, srv, true);
    await option(p, 'B').click(); await sleep(500);
    await ctx.close(); // browser closed without a clean exit path
    stopStatic();
    ctx = await chromium.launchPersistentContext(dir, { viewport: { width: 1280, height: 900 }, userAgent: UA, offline: true });
    srv.offline = true;
    await wire(ctx, srv);
    p = await openExam(ctx);
    const recovered = await waitFor(async () => (await p.locator('button.border-primary-500').count()) > 0, 8000);
    log(recovered, 'after restart (still offline) the exam reopens with the unsent answer');
    log(srv.state['quiz1-q0']?.answer === 0, 'server still has the older answer until reconnect');
    await startStatic();
    await net(ctx, srv, false);
    log(await waitFor(async () => srv.state['quiz1-q0']?.answer === 1, 20000), 'after reconnect the unsent answer is synced');
    log(Object.keys(srv.state).length >= 1 && !srv.completed, 'same attempt continued (no new attempt)');
    await ctx.close();
  }

  await browser.close();
  stopStatic();
  const failed = results.filter(r => !r[0]);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); stopStatic(); process.exit(2); });
