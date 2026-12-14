// Cleans a book on GitHub's computers, so the cleanup keeps going after the web page is closed.
// Runs inside the private "clean-book-jobs" repo's workflows (see runner/jobs-repo/). It opens this app's
// own page in a headless Chrome and calls the same fxClean() the "Clean up and download" button uses,
// saving progress to the branch progress/<job> as it goes, so an interrupted run carries on where it stopped.
//
//   node clean-job.mjs clean <job> [attempt]   clean one book (from the "Clean a book" workflow)
//   node clean-job.mjs wake                     restart books that were waiting for the free AI limit (hourly, only while needed)
//
// env: GH_TOKEN, REPO (owner/name of the jobs repo), GROQ_KEY, APP (path to index.html)
import { readFileSync } from 'node:fs';

const { GH_TOKEN, REPO, GROQ_KEY } = process.env;
const APP = process.env.APP || new URL('../index.html', import.meta.url).pathname;
const API = `${process.env.GH_API || 'https://api.github.com'}/repos/${REPO}`;
const MAX_RUN_MS = 5 * 3600e3 + 20 * 60e3;   // GitHub stops a job at 6 hours; save and continue in a fresh run before that
const MAX_SLEEP_MS = 20 * 60e3;              // longer waits for the free AI limit: stop (no idle minutes used) and come back hourly
const SAVE_EVERY_MS = 90e3;
const started = Date.now();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function gh(method, path, body, accept = 'application/vnd.github+json') {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(path.startsWith('http') ? path : API + path, {
      method, headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    if (res.status >= 500 && attempt < 4) { await new Promise(r => setTimeout(r, 3000 * (attempt + 1))); continue; }
    return res;
  }
}
async function raw(path, ref) {
  const res = await gh('GET', `/contents/${encodeURI(path)}${ref ? '?ref=' + encodeURIComponent(ref) : ''}`, null, 'application/vnd.github.raw+json');
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub said ${res.status} reading ${path}: ${(await res.text()).slice(0, 200)}`);
  return Buffer.from(await res.arrayBuffer());
}
async function putFile(path, buf, message) {
  const cur = await gh('GET', `/contents/${encodeURI(path)}`);
  const sha = cur.ok ? (await cur.json()).sha : undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await gh('PUT', `/contents/${encodeURI(path)}`, { message, content: Buffer.from(buf).toString('base64'), ...(sha ? { sha } : {}) });
    if (res.ok) return;
    if (res.status === 409 && attempt < 4) { await new Promise(r => setTimeout(r, 2000)); continue; } // someone else committed at the same moment
    throw new Error(`GitHub said ${res.status} saving ${path}: ${(await res.text()).slice(0, 200)}`);
  }
}
// progress/<job>: one commit, replaced each time (no history piles up), with state.json (the book so far) and status.json
async function saveProgress(id, files) {
  const tree = [];
  for (const [name, text] of Object.entries(files)) {
    const b = await gh('POST', '/git/blobs', { content: Buffer.from(text).toString('base64'), encoding: 'base64' });
    if (!b.ok) throw new Error(`GitHub said ${b.status} saving progress`);
    tree.push({ path: name, mode: '100644', type: 'blob', sha: (await b.json()).sha });
  }
  const t = await gh('POST', '/git/trees', { tree }); const c = await gh('POST', '/git/commits', { message: `Progress on ${id}`, tree: (await t.json()).sha, parents: [] });
  const sha = (await c.json()).sha, ref = `heads/progress/${id}`;
  const u = await gh('PATCH', `/git/refs/${ref}`, { sha, force: true });
  if (u.status === 422 || u.status === 404) { const r = await gh('POST', '/git/refs', { ref: 'refs/' + ref, sha }); if (!r.ok) throw new Error(`GitHub said ${r.status} making the progress branch`); }
  else if (!u.ok) throw new Error(`GitHub said ${u.status} saving progress`);
}
let lastState = null; // the latest state.json, so a status-only update keeps it
const setStatus = (id, status) => saveProgress(id, { 'status.json': JSON.stringify({ ...status, at: Date.now() }), ...(lastState ? { 'state.json': lastState } : {}) });
const dispatch = (workflow, inputs) => gh('POST', `/actions/workflows/${workflow}/dispatches`, { ref: 'main', inputs });

async function clean(id, attempt) {
  if (!/^[\w.-]{1,100}$/.test(id || '')) throw new Error('bad job id');
  if (await raw(`jobs/${id}/done.json`)) { log('already done'); return; }
  const job = JSON.parse(await raw(`jobs/${id}/job.json`));
  const book = await raw(`jobs/${id}/${job.file}`);
  lastState = (await raw('state.json', `progress/${id}`))?.toString() || (await raw(`jobs/${id}/resume.json`))?.toString() || null;
  log(`cleaning ${job.name}${lastState ? ' (carrying on from saved progress)' : ''}, attempt ${attempt}`);
  if (!GROQ_KEY && job.useAi) { await setStatus(id, { state: 'error', text: 'The Groq key is missing. Press "Clean up on GitHub" again in the app so it can save the key.' }); return; }
  await setStatus(id, { state: 'running', text: lastState ? 'Carrying on from saved progress…' : 'Starting…', pct: 0 });

  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: process.env.CHROME_PATH ? undefined : 'chrome', executablePath: process.env.CHROME_PATH || undefined });
  const page = await browser.newPage();
  page.on('pageerror', e => log('page error:', e.message));
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') log('page:', m.text().slice(0, 300)); });
  await page.route(/^https:\/\/clean-book\.app(\/|$)/, r => new URL(r.request().url()).pathname === '/' ? r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: readFileSync(APP) }) : r.fulfill({ status: 404, body: '' }));
  const testHook = process.env.CBF_TEST_HOOK ? await import(process.env.CBF_TEST_HOOK) : null; // tests only: fake AI replies
  if (testHook) await testHook.routes(page);
  await page.goto('https://clean-book.app/');
  if (testHook) await testHook.after(page);
  let lastSay = 0, sayText = '', pct = 0, saving = Promise.resolve();
  await page.exposeFunction('cbfSave', async json => { lastState = json; saving = saving.then(() => setStatus(id, { state: 'running', text: sayText, pct })).catch(e => log('save failed', e.message)); await saving; });
  await page.exposeFunction('cbfSay', async (t, p) => {
    sayText = t; if (p != null) pct = p;
    if (Date.now() - lastSay > 60e3) { lastSay = Date.now(); saving = saving.then(() => setStatus(id, { state: 'running', text: t, pct })).catch(e => log('status failed', e.message)); }
  });
  await page.exposeFunction('cbfTimeUp', () => Date.now() - started > MAX_RUN_MS);
  const r = await page.evaluate(async ({ job, bookB64, resume, key, maxWait, every }) => {
    const toBuf = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
    const toB64 = buf => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
    for (const k of ['swears', 'magic', 'myfixes']) if (typeof job[k] === 'string') $(k).value = job[k];
    $('sttGroqKey').value = key; window.cbfMaxWait = maxWait;
    $('aiPaid').checked = !!job.paid;
    let R = null;
    if (resume) { R = JSON.parse(resume); R.book = toBuf(R.book); for (const [k, v] of Object.entries(R.aiUse || {})) localStorage.setItem(k, v); }
    const f = new File([toBuf(bookB64)], job.name, { type: job.type || '', lastModified: 0 });
    let timeUp = false, last = 0, said = '', frac = 0;
    // one bar for the whole book: each sweep is an equal share, the last check is the final 2%
    const overall = () => { if (/^Last check/.test(said)) return 98; const m = said.match(/Sweep (\d+) of (\d+)/); if (!m) return R ? null : 0; return Math.min(97, Math.round(97 * ((+m[1] - 1) + frac) / +m[2])); };
    try {
      const out = await fxClean(f, { useAi: job.useAi, sweeps: job.sweeps, resume: R, every,
        stop: () => { if (Date.now() - last > 60e3) { last = Date.now(); window.cbfTimeUp().then(v => { timeUp = v; }); } return timeUp; },
        say: t => { said = t; window.cbfSay(t, overall()); }, prog: (v, max) => { frac = max ? v / max : 0; window.cbfSay(said, overall()); },
        checkpoint: async s => {
          const aiUse = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith('cbf-ai-use|')) aiUse[k] = localStorage.getItem(k); }
          await window.cbfSave(JSON.stringify({ ...s, book: toB64(s.book), aiUse }));
        } });
      return { ok: true, book: toB64(await out.blob.arrayBuffer()), name: out.name, html: out.html };
    } catch (e) { return { ok: false, wait: e instanceof FxWait ? e.until : 0, message: e.message }; }
  }, { job, bookB64: book.toString('base64'), resume: lastState, key: GROQ_KEY || '', maxWait: MAX_SLEEP_MS, every: SAVE_EVERY_MS });
  await saving; await browser.close();

  if (r.ok) {
    await putFile(`jobs/${id}/${r.name}`, Buffer.from(r.book, 'base64'), `Cleaned ${job.name}`);
    await putFile(`jobs/${id}/done.json`, JSON.stringify({ name: r.name, html: r.html, finished: Date.now() }), `Finished ${job.name}`);
    await gh('DELETE', `/git/refs/heads/progress/${id}`);
    log('done:', r.name);
  } else if (r.wait) {
    if (r.wait - Date.now() < 2 * 60e3) { // out of time for this run: carry on in a fresh one
      await setStatus(id, { state: 'running', text: 'Carrying on in a fresh run…', pct });
      const d = await dispatch('clean.yml', { job: id, attempt: '1' }); log('continuing in a new run', d.status);
    } else {
      await setStatus(id, { state: 'waiting', until: r.wait, text: 'Waiting for the free AI limit to reset.', pct });
      const d = await gh('PUT', '/actions/workflows/wake.yml/enable'); log('waiting until', new Date(r.wait).toISOString(), 'wake enabled:', d.status);
    }
  } else {
    await setStatus(id, { state: 'error', text: r.message, pct });
    log('stopped:', r.message);
  }
}

async function wake() {
  const res = await gh('GET', '/git/matching-refs/heads/progress/');
  const refs = res.ok ? await res.json() : [];
  let waiting = 0;
  for (const ref of refs) {
    const id = ref.ref.replace('refs/heads/progress/', '');
    const st = JSON.parse((await raw('status.json', `progress/${id}`)) || '{}');
    if (st.state !== 'waiting') continue;
    if (st.until <= Date.now() + 10 * 60e3) { const d = await dispatch('clean.yml', { job: id, attempt: '1' }); log('restarting', id, d.status); }
    else { waiting++; log(id, 'still waiting until', new Date(st.until).toISOString()); }
  }
  if (!waiting) { const d = await gh('PUT', '/actions/workflows/wake.yml/disable'); log('nothing else waiting, hourly check turned off:', d.status); }
}

const [cmd, a1, a2] = process.argv.slice(2);
try {
  if (cmd === 'wake') await wake();
  else await clean(a1, +a2 || 1);
} catch (e) {
  console.error(e);
  if (cmd === 'clean' && /^[\w.-]{1,100}$/.test(a1 || '')) {
    const attempt = +a2 || 1;
    if (attempt < 3) { await dispatch('clean.yml', { job: a1, attempt: String(attempt + 1) }).catch(() => {}); log('something broke; trying again in a new run'); }
    else await setStatus(a1, { state: 'error', text: 'It stopped three times in a row: ' + e.message }).catch(() => {});
  }
  process.exit(1);
}
