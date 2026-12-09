// Nichola's Command Centre — one daily view across Club Pilates, Third Space, Gymtechs/Onyx and personal.
// Bindings: HUB (own KV), CP_KV (Club Pilates dashboard KV), TS_KV (Third Space dashboard KV).
// Reads tasks straight from the two existing dashboards and writes ticks back to them, so there is one source of truth.

const TZ = 'Australia/Brisbane';
const CP_URL = 'https://icy-pine-4f18.nichola-b57.workers.dev';
const TS_URL = 'https://third-space.nichola-b57.workers.dev';
const ME = 'Nichola';

// ---------- helpers ----------
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
const html = (h, s = 200, extra = {}) => new Response(h, { status: s, headers: { 'content-type': 'text/html;charset=utf-8', ...extra } });
async function getJSON(kv, k) { const v = await kv.get(k); if (!v) return null; try { return JSON.parse(v); } catch { return null; } }
const putJSON = (kv, k, v) => kv.put(k, JSON.stringify(v));
function localDate(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}
const weekday = (ds) => new Date(ds + 'T00:00:00Z').getUTCDay();
function addDays(ds, n) { const d = new Date(ds + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
async function sha(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }
function eq(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }

// ---------- auth (passcode created on first visit, stored hashed) ----------
async function authState(env, request) {
  const auth = await getJSON(env.HUB, 'auth');
  if (!auth) return { setup: true };
  const c = request.headers.get('cookie') || '';
  const m = c.match(/(?:^|;\s*)cc=([a-f0-9]+)/);
  const want = await sha(auth.hash + ':cc-v1');
  return { ok: !!(m && eq(m[1], want)), token: want };
}
function cookieHeader(token) { return `cc=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000`; }

// ---------- tasks ----------
async function loadTasks(env, today) {
  const w = weekday(today);
  const tasks = [];
  const [cpList, cpTodos, cpChecks, tsList, tsTodos, tsChecks, mine, myChecks] = await Promise.all([
    getJSON(env.CP_KV, 'checklist'), getJSON(env.CP_KV, 'todos'), getJSON(env.CP_KV, 'checks'),
    getJSON(env.TS_KV, 'checklist'), getJSON(env.TS_KV, 'todos'), getJSON(env.TS_KV, 'checks'),
    getJSON(env.HUB, 'tasks'), getJSON(env.HUB, 'mychecks'),
  ]);
  // Club Pilates daily checklist (days = {weekday: order})
  for (const it of cpList || []) {
    if (it.owner !== ME || !it.days || !it.days[w]) continue;
    tasks.push({ src: 'cp-check', biz: 'club', id: it.id, text: it.text, note: it.note || '', kind: 'Checklist', order: it.days[w], done: !!(cpChecks && cpChecks[today] && cpChecks[today][it.id]) });
  }
  // Third Space repeating checklist (weekly days[] or monthly dom)
  for (const it of tsList || []) {
    if (!(it.owner === ME || it.owner === 'Team')) continue;
    const due = it.freq === 'monthly' ? new Date(today + 'T00:00:00Z').getUTCDate() === it.dom : (it.days || []).includes(w);
    if (!due) continue;
    tasks.push({ src: 'ts-check', biz: 'tsa', id: it.id, text: it.text, note: it.note || '', kind: it.owner === 'Team' ? 'Checklist · team' : 'Checklist', team: it.owner === 'Team', order: 50, done: !!(tsChecks && tsChecks[today] && tsChecks[today][it.id]) });
  }
  // To-dos from both dashboards
  const todo = (list, src, biz, owners) => {
    for (const t of list || []) {
      if (!owners.includes(t.owner)) continue;
      const doneToday = t.done && t.doneAt && localDate(t.doneAt) === today;
      if (t.done && !doneToday) continue;
      tasks.push({ src, biz, id: t.id, text: t.text, note: t.notes || '', due: t.due || '', high: !!t.high, kind: t.owner === 'Team' ? 'To-do · team' : 'To-do', team: t.owner === 'Team', order: 100, done: !!t.done });
    }
  };
  todo(cpTodos, 'cp-todo', 'club', [ME]);
  todo(tsTodos, 'ts-todo', 'tsa', [ME, 'Team']);
  // Personal + Gymtechs (stored here)
  for (const t of mine || []) {
    if (t.repeat === 'daily' || (t.repeat === 'weekdays' && w >= 1 && w <= 5)) {
      tasks.push({ src: 'me-rep', biz: t.biz, id: t.id, text: t.text, note: t.notes || '', kind: t.repeat === 'daily' ? 'Every day' : 'Weekdays', order: 60, done: !!(myChecks && myChecks[today] && myChecks[today][t.id]) });
      continue;
    }
    if (t.repeat) continue;
    const doneToday = t.done && t.doneAt && localDate(t.doneAt) === today;
    if (t.done && !doneToday) continue;
    tasks.push({ src: 'me', biz: t.biz, id: t.id, text: t.text, note: t.notes || '', due: t.due || '', high: !!t.high, kind: 'To-do', order: 100, done: !!t.done });
  }
  for (const t of tasks) t.overdue = !!(t.due && t.due < today && !t.done);
  const flags = (await getJSON(env.HUB, 'flags')) || {};
  for (const t of tasks) { const f = flags[t.src + ':' + t.id]; t.flag = (f === 0 || f === 1 || f === 2) ? f : (t.high ? 1 : 0); }
  return tasks;
}

async function tickCheck(kv, today, id, keep) {
  const checks = (await getJSON(kv, 'checks')) || {};
  const day = checks[today] || (checks[today] = {});
  if (day[id]) delete day[id]; else day[id] = { by: ME, at: Date.now() };
  const keys = Object.keys(checks).sort();
  while (keys.length > keep) delete checks[keys.shift()];
  await putJSON(kv, 'checks', checks);
}
async function toggleTodo(kv, id) {
  const list = (await getJSON(kv, 'todos')) || [];
  const t = list.find(x => x.id === id);
  if (!t) return false;
  const now = Date.now();
  t.done = !t.done;
  if (t.done) { t.doneAt = now; t.doneBy = ME; } else { delete t.doneAt; delete t.doneBy; }
  await putJSON(kv, 'todos', list);
  const log = (await getJSON(kv, 'todolog')) || [];
  log.unshift({ at: now, who: ME, action: t.done ? 'completed (from Command Centre)' : 'reopened (from Command Centre)', text: String(t.text).slice(0, 120) });
  await putJSON(kv, 'todolog', log.slice(0, 500));
  return true;
}
async function addTodo(kv, text, due, high, owner) {
  const list = (await getJSON(kv, 'todos')) || [];
  const now = Date.now();
  list.unshift({ id: crypto.randomUUID(), text, owner: owner || ME, due: due || '', notes: '', done: false, created: now, createdBy: ME, shared: false, high: !!high });
  await putJSON(kv, 'todos', list);
  const log = (await getJSON(kv, 'todolog')) || [];
  log.unshift({ at: now, who: ME, action: 'added (from Command Centre)', text: text.slice(0, 120) });
  await putJSON(kv, 'todolog', log.slice(0, 500));
}

async function handleTask(request, env) {
  const b = await request.json().catch(() => ({}));
  const today = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : localDate();
  if (b.action === 'tick') {
    if (b.src === 'cp-check') await tickCheck(env.CP_KV, today, b.id, 60);
    else if (b.src === 'ts-check') await tickCheck(env.TS_KV, today, b.id, 120);
    else if (b.src === 'me-rep') await tickCheck2(env.HUB, 'mychecks', today, b.id);
    else if (b.src === 'cp-todo') { if (!(await toggleTodo(env.CP_KV, b.id))) return json({ error: 'Task not found' }, 404); }
    else if (b.src === 'ts-todo') { if (!(await toggleTodo(env.TS_KV, b.id))) return json({ error: 'Task not found' }, 404); }
    else if (b.src === 'me') {
      const list = (await getJSON(env.HUB, 'tasks')) || [];
      const t = list.find(x => x.id === b.id); if (!t) return json({ error: 'Task not found' }, 404);
      t.done = !t.done; t.doneAt = t.done ? Date.now() : null;
      await putJSON(env.HUB, 'tasks', list);
    }
    return json({ ok: true });
  }
  if (b.action === 'add') {
    const text = String(b.text || '').trim().slice(0, 240);
    if (!text) return json({ error: 'Add some text first' }, 400);
    const due = /^\d{4}-\d{2}-\d{2}$/.test(b.due || '') ? b.due : '';
    const own = String(b.owner || '');
    if (b.biz === 'club') await addTodo(env.CP_KV, text, due, b.high, ['Anna', 'Tyson', 'Nichola', 'Simone', 'Anyone'].includes(own) ? own : '');
    else if (b.biz === 'tsa') await addTodo(env.TS_KV, text, due, b.high, ['Nichola', 'Fernanda', 'Dhara', 'Team'].includes(own) ? own : '');
    else {
      const list = (await getJSON(env.HUB, 'tasks')) || [];
      const repeat = ['daily', 'weekdays'].includes(b.repeat) ? b.repeat : '';
      list.unshift({ id: crypto.randomUUID(), text: (own && own !== 'Nichola' && /^[A-Za-z ]{2,20}$/.test(own)) ? ('For ' + own + ': ' + text) : text, biz: ['gym', 'btm'].includes(b.biz) ? b.biz : 'personal', due: repeat ? '' : due, repeat, high: !!b.high, done: false, created: Date.now(), notes: '' });
      await putJSON(env.HUB, 'tasks', list);
    }
    return json({ ok: true });
  }
  if (b.action === 'delete' && (b.src === 'me' || b.src === 'me-rep')) {
    const list = (await getJSON(env.HUB, 'tasks')) || [];
    await putJSON(env.HUB, 'tasks', list.filter(x => x.id !== b.id));
    return json({ ok: true });
  }
  return json({ error: 'Unknown action' }, 400);
}
async function tickCheck2(kv, key, today, id) {
  const checks = (await getJSON(kv, key)) || {};
  const day = checks[today] || (checks[today] = {});
  if (day[id]) delete day[id]; else day[id] = Date.now();
  const keys = Object.keys(checks).sort();
  while (keys.length > 120) delete checks[keys.shift()];
  await putJSON(kv, key, checks);
}

// ---------- goals ----------
// ---------- priority flags (0 none, 1 urgent, 2 important) ----------
async function handleFlag(request, env) {
  const b = await request.json().catch(() => ({}));
  const key = String(b.key || '').slice(0, 200);
  const level = Number(b.level);
  if (!key || ![0, 1, 2].includes(level)) return json({ error: 'bad flag' }, 400);
  const flags = (await getJSON(env.HUB, 'flags')) || {};
  flags[key] = level;
  await putJSON(env.HUB, 'flags', flags);
  return json({ ok: true });
}

async function handleGoals(request, env) {
  let goals = (await getJSON(env.HUB, 'goals')) || [];
  if (request.method === 'GET') return json({ goals });
  const b = await request.json().catch(() => ({}));
  if (b.action === 'add') {
    const title = String(b.title || '').trim().slice(0, 160);
    if (!title) return json({ error: 'Give the goal a name' }, 400);
    goals.push({ id: crypto.randomUUID(), title, area: ['club', 'tsa', 'gym', 'btm', 'personal'].includes(b.area) ? b.area : 'personal', target: b.target || '', why: String(b.why || '').slice(0, 400), progress: 0, done: false, created: Date.now() });
  } else {
    const g = goals.find(x => x.id === b.id);
    if (!g) return json({ error: 'Goal not found' }, 404);
    if (b.action === 'progress') g.progress = Math.max(0, Math.min(100, parseInt(b.progress, 10) || 0));
    else if (b.action === 'done') { g.done = !g.done; if (g.done) g.progress = 100; }
    else if (b.action === 'delete') goals = goals.filter(x => x.id !== b.id);
    else return json({ error: 'Unknown action' }, 400);
  }
  await putJSON(env.HUB, 'goals', goals);
  return json({ goals });
}

// ---------- calendars (private iCal links) ----------
const pad = (n) => String(n).padStart(2, '0');
const FMT = new Map();
function tzOffset(tz, ms) {
  if (tz === 'Australia/Brisbane') return 10 * 3600e3; // no daylight saving, skip the slow path
  try {
    let f = FMT.get(tz);
    if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); FMT.set(tz, f); }
    const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
  } catch { return 10 * 3600e3; }
}
function zoned(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo, d, h, mi, s);
  let ms = guess - tzOffset(tz, guess);
  return guess - tzOffset(tz, ms);
}
function validTz(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return TZ; } }
function parseDT(val, params) {
  const allDay = /VALUE=DATE(?!-)/.test(params) || /^\d{8}$/.test(val);
  const m = val.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/);
  if (!m) return null;
  const [, y, mo, d, h = '0', mi = '0', s = '0', z] = m;
  if (allDay) return { allDay: true, ms: Date.UTC(+y, +mo - 1, +d), y: +y, mo: +mo - 1, d: +d, h: 0, mi: 0, s: 0, tz: 'UTC' };
  const tzm = params.match(/TZID=("?)([^;:"]+)\1/);
  const tz = z ? 'UTC' : validTz(tzm ? tzm[2] : TZ);
  return { allDay: false, ms: z ? Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) : zoned(+y, +mo - 1, +d, +h, +mi, +s, tz), y: +y, mo: +mo - 1, d: +d, h: +h, mi: +mi, s: +s, tz };
}
function parseDuration(v) {
  const m = v.match(/P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/); if (!m) return 0;
  return ((+m[1] || 0) * 7 * 86400 + (+m[2] || 0) * 86400 + (+m[3] || 0) * 3600 + (+m[4] || 0) * 60 + (+m[5] || 0)) * 1000;
}
const unesc = (s) => s.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1');
function parseICS(text) {
  const lines = text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/);
  const evs = []; let cur = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = { exdates: [] }; continue; }
    if (line === 'END:VEVENT') { if (cur) evs.push(cur); cur = null; continue; }
    if (!cur) continue;
    const i = line.indexOf(':'); if (i < 0) continue;
    const left = line.slice(0, i), val = line.slice(i + 1);
    const name = left.split(';')[0].toUpperCase(), params = left.slice(name.length);
    if (name === 'SUMMARY') cur.summary = unesc(val);
    else if (name === 'LOCATION') cur.location = unesc(val);
    else if (name === 'UID') cur.uid = val;
    else if (name === 'STATUS') cur.status = val.toUpperCase();
    else if (name === 'DTSTART') cur.startRaw = [val, params];
    else if (name === 'DTEND') cur.endRaw = [val, params];
    else if (name === 'DURATION') cur.duration = parseDuration(val);
    else if (name === 'RRULE') cur.rrule = Object.fromEntries(val.split(';').map(p => p.split('=')));
    else if (name === 'EXDATE') (cur.exRaw = cur.exRaw || []).push([val, params]);
    else if (name === 'RECURRENCE-ID') cur.ridRaw = [val, params];
  }
  return evs;
}
// Turn raw dates into times only for events that could matter, to keep CPU low on big calendars.
function hydrate(e) {
  if (e.startRaw) e.start = parseDT(...e.startRaw);
  if (e.endRaw) e.end = parseDT(...e.endRaw);
  if (e.ridRaw) e.recurrenceId = parseDT(...e.ridRaw);
  for (const [val, params] of e.exRaw || []) for (const v of val.split(',')) { const p = parseDT(v, params); if (p) e.exdates.push(p.ms); }
  return e;
}
const DAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
function occurrences(ev, from, to) {
  const s = ev.start; if (!s) return [];
  const len = ev.end ? ev.end.ms - s.ms : (ev.duration || (s.allDay ? 86400e3 : 3600e3));
  const mk = (y, mo, d) => s.allDay ? Date.UTC(y, mo, d) : (s.tz === 'UTC' ? Date.UTC(y, mo, d, s.h, s.mi, s.s) : zoned(y, mo, d, s.h, s.mi, s.s, s.tz));
  if (!ev.rrule) return (s.ms < to && s.ms + len > from) ? [[s.ms, len]] : [];
  const r = ev.rrule, freq = r.FREQ, interval = Math.max(1, +r.INTERVAL || 1);
  const until = r.UNTIL ? (parseDT(r.UNTIL, '') || {}).ms : Infinity;
  const count = r.COUNT ? +r.COUNT : Infinity;
  const ex = new Set(ev.exdates);
  const out = []; let n = 0;
  const base = new Date(Date.UTC(s.y, s.mo, s.d));
  const push = (y, mo, d) => {
    const ms = mk(y, mo, d);
    if (ms < s.ms) return true;
    if (ms > until || n >= count) return false;
    n++;
    if (!ex.has(ms) && ms < to && ms + len > from) out.push([ms, len]);
    return ms < to;
  };
  // jump close to the window instead of walking from years ago (only safe without COUNT)
  let k0 = 0;
  if (!r.COUNT && from > s.ms) {
    const gap = from - s.ms;
    if (freq === 'DAILY') k0 = Math.floor(gap / (86400e3 * interval)) - 2;
    else if (freq === 'WEEKLY') k0 = Math.floor(gap / (7 * 86400e3 * interval)) - 2;
    else if (freq === 'MONTHLY') k0 = Math.floor(gap / (30.44 * 86400e3 * interval)) - 2;
    else if (freq === 'YEARLY') k0 = Math.floor(gap / (365.25 * 86400e3 * interval)) - 2;
    k0 = Math.max(0, k0);
  }
  for (let k = k0; k < k0 + 3000; k++) {
    if (freq === 'DAILY') {
      const d = new Date(base); d.setUTCDate(d.getUTCDate() + k * interval);
      if (!push(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())) break;
    } else if (freq === 'WEEKLY') {
      const days = r.BYDAY ? r.BYDAY.split(',').map(x => DAYS[x.slice(-2)]).sort() : [base.getUTCDay()];
      const ws = new Date(base); ws.setUTCDate(ws.getUTCDate() - ws.getUTCDay() + k * 7 * interval);
      let go = true;
      for (const wd of days) { const d = new Date(ws); d.setUTCDate(d.getUTCDate() + wd); if (!push(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())) { go = false; break; } }
      if (!go) break;
    } else if (freq === 'MONTHLY' || freq === 'YEARLY') {
      const step = freq === 'MONTHLY' ? k * interval : k * interval * 12;
      const y = s.y + Math.floor((s.mo + step) / 12), mo = (s.mo + step) % 12;
      const dim = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
      let days = [];
      if (r.BYDAY) {
        for (const tok of r.BYDAY.split(',')) {
          const m = tok.match(/^([+-]?\d+)?([A-Z]{2})$/); if (!m) continue;
          const wd = DAYS[m[2]], all = [];
          for (let d = 1; d <= dim; d++) if (new Date(Date.UTC(y, mo, d)).getUTCDay() === wd) all.push(d);
          if (m[1]) { const i = +m[1]; const pick = i > 0 ? all[i - 1] : all[all.length + i]; if (pick) days.push(pick); } else days.push(...all);
        }
      } else if (r.BYMONTHDAY) days = r.BYMONTHDAY.split(',').map(x => +x < 0 ? dim + 1 + +x : +x);
      else days = [s.d];
      if (freq === 'YEARLY' && r.BYMONTH && !r.BYMONTH.split(',').map(Number).includes(mo + 1)) continue;
      let go = true;
      for (const d of days.filter(d => d >= 1 && d <= dim).sort((a, b) => a - b)) if (!push(y, mo, d)) { go = false; break; }
      if (!go) break;
    } else { return (s.ms < to && s.ms + len > from) ? [[s.ms, len]] : []; }
  }
  return out;
}
// Teaching feed from the studio roster: read straight from the shared studio store (Cloudflare blocks worker-to-worker fetches on workers.dev)
async function fetchICSFor(env, url) {
  const m = /^https:\/\/icy-pine-4f18\.[^\/]+\/cal\/[a-f0-9]{32}\/([a-z]+)\.ics$/.exec(url || '');
  if (!m || !env.CP_KV) return fetchICS(url);
  if (m[1] === 'events') return studioEventsICS(env);
  const ro = (await getJSON(env.CP_KV, 'iroster')) || { rows: [] };
  const who = m[1];
  const pad = (n) => String(n).padStart(2, '0');
  const utc = (date, mins) => { const p = date.split('-').map(Number); const x = new Date(Date.UTC(p[0], p[1] - 1, p[2], 0, mins) - 10 * 3600000); return x.getUTCFullYear() + pad(x.getUTCMonth() + 1) + pad(x.getUTCDate()) + 'T' + pad(x.getUTCHours()) + pad(x.getUTCMinutes()) + '00Z'; };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Command Centre//Teaching//EN'];
  for (const r of (ro.rows || [])) {
    if (r.closed || String(r.instructor || '').trim().split(/\s+/)[0].toLowerCase() !== who) continue;
    const end = r.end != null ? r.end : r.start + 50;
    const title = 'Teaching' + (r.style ? ': ' + r.style : '') + (r.cover ? ' (cover requested)' : '');
    lines.push('BEGIN:VEVENT', 'UID:' + r.id + '-' + who + '@cps-roster', 'DTSTAMP:' + stamp, 'DTSTART:' + utc(r.date, r.start), 'DTEND:' + utc(r.date, end), 'SUMMARY:' + title.replace(/[;,]/g, ' '), 'LOCATION:Club Pilates Sippy Downs', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
// Club Pilates month overview (events, campaigns, emails, workshops, QLD public holidays, closures), read from the studio store.
// Mirrors calendarView() in the Club Pilates worker. Ready items show a tick, items needing work a cross.
const QLD_HOLIDAYS = [['2026-12-24', 'Christmas Eve (holiday from 6pm)'], ['2026-12-25', 'Christmas Day'], ['2026-12-26', 'Boxing Day'], ['2026-12-28', 'Boxing Day holiday'],
  ['2027-01-01', "New Year's Day"], ['2027-01-26', 'Australia Day'], ['2027-03-26', 'Good Friday'], ['2027-03-27', 'Day after Good Friday'], ['2027-03-28', 'Easter Sunday'], ['2027-03-29', 'Easter Monday'],
  ['2027-04-26', 'Anzac Day'], ['2027-05-03', 'Labour Day'], ['2027-10-04', "King's Birthday"], ['2027-12-24', 'Christmas Eve (holiday from 6pm)'], ['2027-12-25', 'Christmas Day'], ['2027-12-26', 'Boxing Day'], ['2027-12-27', 'Christmas Day holiday'], ['2027-12-28', 'Boxing Day holiday']];
async function studioEventsICS(env) {
  const [C0, gr0, iev0] = await Promise.all(['calendar', 'grassroots', 'i_events'].map((k) => getJSON(env.CP_KV, k)));
  const C = C0 || {}, gr = gr0 || {}, marks = C.marks || {}, items = [];
  const isD = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  for (const [d, t] of QLD_HOLIDAYS) items.push({ key: 'h:' + d, date: d, title: 'Public holiday: ' + t });
  for (const e of C.events || []) items.push({ key: 'c:' + e.id, date: e.date, end: e.end, time: e.time, title: e.title, status: e.status, note: e.note, kind: e.kind });
  for (const w of Array.isArray(gr.workshops) ? gr.workshops : []) if (isD(w.date)) items.push({ key: 'w:' + w.id, date: w.date, time: w.time, dur: parseInt(w.duration, 10) || 0, title: 'Workshop: ' + (w.name || ''), status: (w.email ? ['scheduled', 'sent'].includes(w.email.status) : (/done/i.test(w.status || '') || (!/approved/i.test(w.status || '') && /confirm|booked|ready|scheduled|live/i.test(w.status || '')))) ? 'ready' : 'todo', note: w.what });
  for (const g of Array.isArray(gr.events) ? gr.events : []) if (isD(g.date)) items.push({ key: 'g:' + g.id, date: g.date, title: g.name || 'Grassroots event', note: g.notes });
  for (const e of Array.isArray(iev0) ? iev0 : []) if (isD(e.date)) items.push({ key: 'i:' + e.id, date: e.date, time: e.time, title: e.title, note: e.details });
  const pad = (n) => String(n).padStart(2, '0');
  const esc = (s) => String(s || '').replace(/[\;,]/g, (c) => '\\' + c).replace(/\n/g, ' ');
  const ymd = (d) => d.replace(/-/g, '');
  const mins = (t) => { const x = /^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(t || ''); if (!x) return null; let h = +x[1] % 12; if ((x[3] || '').toLowerCase() === 'pm' || (!x[3] && +x[1] >= 1 && +x[1] <= 6)) h += 12; if (+x[1] === 12 && (x[3] || '').toLowerCase() !== 'am') h = 12; return h * 60 + (+x[2] || 0); };
  const utc = (date, m) => { const p = date.split('-').map(Number); const x = new Date(Date.UTC(p[0], p[1] - 1, p[2], 0, m) - 10 * 3600000); return x.getUTCFullYear() + pad(x.getUTCMonth() + 1) + pad(x.getUTCDate()) + 'T' + pad(x.getUTCHours()) + pad(x.getUTCMinutes()) + '00Z'; };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Command Centre//Studio month overview//EN'];
  for (const it of items) {
    if (!isD(it.date)) continue;
    const mk = marks[it.key]; const st = mk ? (mk === 'none' ? '' : mk) : (it.status || '');
    const title = (st === 'ready' ? '✓ ' : st === 'todo' ? '✗ ' : '') + (it.kind === 'closed' && !/closed/i.test(it.title) ? 'Studio closed: ' : '') + it.title;
    const m = !it.end || it.end === it.date ? mins(it.time) : null;
    const end = isD(it.end) && it.end > it.date ? it.end : it.date;
    const next = new Date(end + 'T00:00:00Z'); next.setUTCDate(next.getUTCDate() + 1);
    lines.push('BEGIN:VEVENT', 'UID:' + it.key.replace(/[^A-Za-z0-9:-]/g, '') + '@cps-month', 'DTSTAMP:' + stamp,
      m != null ? 'DTSTART:' + utc(it.date, m) : 'DTSTART;VALUE=DATE:' + ymd(it.date),
      m != null ? 'DTEND:' + utc(it.date, m + (it.dur || 60)) : 'DTEND;VALUE=DATE:' + next.toISOString().slice(0, 10).replace(/-/g, ''),
      'SUMMARY:' + esc(title), 'DESCRIPTION:' + esc((st === 'todo' ? 'Work needed. ' : st === 'ready' ? 'Scheduled and ready. ' : '') + (it.note || '')), 'LOCATION:Club Pilates Sippy Downs', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
async function fetchICS(url) {
  const cache = caches.default;
  const key = new Request('https://cc-cache.internal/' + encodeURIComponent(url));
  let res = await cache.match(key);
  if (!res) {
    const r = await fetch(url.replace(/^webcal:/, 'https:'), { headers: { 'user-agent': 'CommandCentre/1.0' } });
    if (!r.ok) throw new Error('Calendar link returned ' + r.status);
    const text = await r.text();
    res = new Response(text, { headers: { 'cache-control': 'max-age=600' } });
    await cache.put(key, res.clone());
  }
  return res.text();
}
async function loadEvents(env, fromDs, toDs) {
  const cals = (await getJSON(env.HUB, 'calendars')) || [];
  const from = zoned(+fromDs.slice(0, 4), +fromDs.slice(5, 7) - 1, +fromDs.slice(8, 10), 0, 0, 0, TZ);
  const to = zoned(+toDs.slice(0, 4), +toDs.slice(5, 7) - 1, +toDs.slice(8, 10), 0, 0, 0, TZ);
  const events = [], errors = [];
  await Promise.all(cals.map(async (c) => {
    try {
      const lo = addDays(fromDs, -2).replace(/-/g, ''), hi = addDays(toDs, 1).replace(/-/g, '');
      const evs = parseICS(await fetchICSFor(env, c.url)).filter(e => {
        if (!e.startRaw) return false;
        if (e.rrule) return !(e.rrule.UNTIL && e.rrule.UNTIL.slice(0, 8) < lo);
        const ymd = (e.ridRaw ? e.ridRaw[0] : e.startRaw[0]).slice(0, 8), ymd2 = e.startRaw[0].slice(0, 8);
        const endYmd = e.endRaw ? e.endRaw[0].slice(0, 8) : ymd2;
        return (ymd2 <= hi && endYmd >= lo) || (ymd <= hi && ymd >= lo);
      }).map(hydrate);
      const overrides = new Map();
      for (const e of evs) if (e.recurrenceId && e.uid) overrides.set(e.uid + '|' + e.recurrenceId.ms, e);
      for (const e of evs) {
        if (e.recurrenceId || e.status === 'CANCELLED') {
          if (e.recurrenceId && e.status !== 'CANCELLED') for (const [ms, len] of occurrences({ ...e, rrule: null }, from, to)) events.push(ev(c, e, ms, len));
          continue;
        }
        for (const [ms, len] of occurrences(e, from, to)) {
          if (e.uid && overrides.has(e.uid + '|' + ms)) continue;
          events.push(ev(c, e, ms, len));
        }
      }
    } catch (err) { errors.push(c.name + ': ' + err.message); }
  }));
  events.sort((a, b) => (b.allDay - a.allDay) || a.start - b.start);
  return { events, errors };
}
function ev(c, e, ms, len) {
  const allDay = !!e.start.allDay;
  // all-day events are stored as UTC dates; shift so they sit on the local day
  const start = allDay ? ms - 10 * 3600e3 : ms;
  return { cal: c.name, biz: c.biz, title: e.summary || '(No title)', location: e.location || '', start, end: start + len, allDay, day: allDay ? new Date(ms).toISOString().slice(0, 10) : localDate(ms) };
}

async function handleSettings(request, env) {
  let cals = (await getJSON(env.HUB, 'calendars')) || [];
  if (request.method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (b.action === 'add') {
      const url = String(b.url || '').trim();
      if (!/^(https|webcal):\/\/calendar\.google\.com\/calendar\/ical\//.test(url) && !/^(https|webcal):\/\/.+\.ics(\?|$)/.test(url)) return json({ error: 'That doesn\u2019t look like a private iCal link. It should start with https://calendar.google.com/calendar/ical/' }, 400);
      cals.push({ id: crypto.randomUUID(), name: String(b.name || 'Calendar').slice(0, 40), biz: ['club', 'tsa', 'gym', 'btm', 'personal'].includes(b.biz) ? b.biz : 'personal', url });
    } else if (b.action === 'delete') cals = cals.filter(c => c.id !== b.id);
    await putJSON(env.HUB, 'calendars', cals);
  }
  return json({ calendars: cals.map(c => ({ id: c.id, name: c.name, biz: c.biz })) });
}

// ---------- Dashboard inbox (Notion) ----------
// Tasks sent from Claude (e.g. on iPhone) land in the Notion database "Dashboard inbox" in My Control Room.
// A cron trigger runs syncInbox every few minutes and adds each New row to the right dashboard.
const INBOX_DB = 'eb14c2be76a647e69de74910a16d788d';
const INBOX_OWNERS = { club: ['Nichola', 'Anna', 'Tyson', 'Simone', 'Anyone'], tsa: ['Nichola', 'Fernanda', 'Dhara', 'Team'] };
const INBOX_DASH = { 'Club Pilates': 'club', 'Third Space': 'tsa', 'Gymtechs': 'gym', 'Beyond The Method': 'btm', 'Personal': 'personal' };
async function notionApi(env, path, method, body) {
  const r = await fetch('https://api.notion.com/v1/' + path, { method, headers: { Authorization: 'Bearer ' + env.NOTION_TOKEN, 'Notion-Version': '2022-06-28', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Notion ' + r.status + ': ' + (j.message || ''));
  return j;
}
const ptext = (a) => (a || []).map(x => x.plain_text || '').join('').trim();
async function addInboxTodo(kv, t) {
  const list = (await getJSON(kv, 'todos')) || [];
  const now = Date.now();
  list.unshift({ id: crypto.randomUUID(), text: t.text, owner: t.owner, due: t.due || '', notes: t.notes || '', done: false, created: now, createdBy: ME, shared: false, high: !!t.high });
  await putJSON(kv, 'todos', list);
  const log = (await getJSON(kv, 'todolog')) || [];
  log.unshift({ at: now, who: ME, action: 'added from Claude', text: t.text.slice(0, 120) });
  await putJSON(kv, 'todolog', log.slice(0, 500));
}
async function syncInbox(env) {
  if (!env.NOTION_TOKEN) return { skipped: 'no token' };
  const q = await notionApi(env, 'databases/' + INBOX_DB + '/query', 'POST', { filter: { property: 'Status', select: { equals: 'New' } }, page_size: 50 });
  const seen = (await getJSON(env.HUB, 'inboxSeen')) || [];
  let added = 0;
  for (const pg of q.results || []) {
    const p = pg.properties || {};
    const text = ptext(p.Task && p.Task.title).slice(0, 240);
    const dash = INBOX_DASH[p.Dashboard && p.Dashboard.select && p.Dashboard.select.name] || 'personal';
    let owner = (p.Owner && p.Owner.select && p.Owner.select.name) || 'Nichola';
    const due = ((p.Due && p.Due.date && p.Due.date.start) || '').slice(0, 10);
    const notes = ptext(p.Notes && p.Notes.rich_text).slice(0, 500);
    const high = !!(p.Priority && p.Priority.checkbox);
    let status = 'Added', result = '';
    try {
      if (!text) throw new Error('No task text');
      if (seen.includes(pg.id)) result = 'Already added';
      else {
        if (dash === 'club' || dash === 'tsa') {
          if (!INBOX_OWNERS[dash].includes(owner)) owner = 'Nichola';
          await addInboxTodo(dash === 'club' ? env.CP_KV : env.TS_KV, { text, owner, due, notes, high });
        } else {
          const list = (await getJSON(env.HUB, 'tasks')) || [];
          list.unshift({ id: crypto.randomUUID(), text, biz: dash, due, repeat: '', high, done: false, created: Date.now(), notes: owner !== 'Nichola' ? ('For ' + owner + (notes ? '. ' + notes : '')) : notes });
          await putJSON(env.HUB, 'tasks', list);
        }
        seen.push(pg.id); while (seen.length > 500) seen.shift();
        await putJSON(env.HUB, 'inboxSeen', seen);
        added++; result = 'Added to ' + dash + ' for ' + owner;
      }
    } catch (e) { status = 'Problem'; result = String(e.message || e).slice(0, 200); }
    await notionApi(env, 'pages/' + pg.id, 'PATCH', { properties: { Status: { select: { name: status } }, Result: { rich_text: [{ text: { content: result } }] } } }).catch(() => {});
  }
  await putJSON(env.HUB, 'inboxLast', { at: Date.now(), added });
  return { added };
}

// ---------- router ----------
// ---------- recurring tasks for the week view ----------
// Club Pilates recurring tasks owned by Nichola come from the studio dashboard (CP_KV 'recurring').
// Other businesses' recurring tasks live in HUB 'recurring'; until that key is set, the default below is used.
const HUB_RECURRING_DEFAULT = [{ id: 'tsa-payroll', text: 'Run payroll', biz: 'tsa', freq: 'weekly', day: 2 }];
function recurOn(tpl, ds) {
  const d = new Date(ds + 'T00:00:00Z'); const w = d.getUTCDay(); const dom = d.getUTCDate();
  if (tpl.freq === 'daily') return w >= 1 && w <= 5;
  if (tpl.freq === 'weekly') return w === tpl.day;
  if (tpl.freq === 'fortnightly') { if (!tpl.anchor) return false; const diff = Math.round((d - new Date(tpl.anchor + 'T00:00:00Z')) / 86400000); return diff >= 0 && diff % 14 === 0; }
  if (tpl.freq === 'monthly') { const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); const target = tpl.day === 0 ? last : Math.min(tpl.day, last); return dom === target; }
  return false;
}
async function weekRecurring(env, today) {
  let cp = []; try { cp = (await getJSON(env.CP_KV, 'recurring')) || []; } catch (e) { cp = []; }
  let hub = null; try { hub = await getJSON(env.HUB, 'recurring'); } catch (e) { hub = null; }
  if (!Array.isArray(hub)) hub = HUB_RECURRING_DEFAULT;
  const tpls = (Array.isArray(cp) ? cp : []).filter((t) => !t.paused && (t.owner || '') === ME).map((t) => Object.assign({}, t, { biz: 'club' })).concat(hub.filter((t) => !t.paused));
  const out = [];
  for (let i = 0; i < 14; i++) { const ds = addDays(today, i); for (const t of tpls) if (recurOn(t, ds)) out.push({ day: ds, text: t.text, biz: t.biz, freq: t.freq }); }
  return out;
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(syncInbox(env).catch(() => {})); },
  async fetch(request, env) {
    const url = new URL(request.url);
    const st = await authState(env, request);
    if (url.pathname === '/setup' && request.method === 'POST') {
      if (!st.setup) return Response.redirect(url.origin + '/', 303);
      const f = await request.formData().catch(() => null);
      const p = f ? String(f.get('passcode') || '') : '';
      if (p.length < 6) return html(gate('setup', 'Use at least 6 characters.'), 400);
      const salt = crypto.randomUUID();
      const hash = await sha(salt + ':' + p);
      await putJSON(env.HUB, 'auth', { salt, hash });
      return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': cookieHeader(await sha(hash + ':cc-v1')) } });
    }
    if (url.pathname === '/login' && request.method === 'POST') {
      const auth = await getJSON(env.HUB, 'auth');
      const f = await request.formData().catch(() => null);
      const p = f ? String(f.get('passcode') || '') : '';
      if (!auth || !eq(await sha(auth.salt + ':' + p), auth.hash)) return html(gate('login', 'That passcode didn\u2019t work.'), 401);
      return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': cookieHeader(await sha(auth.hash + ':cc-v1')) } });
    }
    if (url.pathname === '/logout') return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': 'cc=; Path=/; Max-Age=0' } });
    if (st.setup) return html(gate('setup'));
    if (url.pathname === '/api/desk' && request.method === 'POST') { const dk = request.headers.get('x-task-key') || ''; if (!env.TASK_KEY || !eq(await sha('task:' + dk), await sha('task:' + env.TASK_KEY))) return new Response('Forbidden', { status: 403 }); const dt = await request.text(); if (dt.length > 300000) return new Response('Too big', { status: 413 }); try { JSON.parse(dt); } catch (e) { return new Response('Bad JSON', { status: 400 }); } await env.HUB.put('desk_snap', dt); return Response.json({ ok: true }); } if (!st.ok && !(env.TASK_KEY && request.method === 'GET' && url.pathname === '/api/today' && eq(await sha('task:' + (request.headers.get('x-task-key') || '')), await sha('task:' + env.TASK_KEY)))) return url.pathname.startsWith('/api/') ? json({ error: 'Signed out' }, 401) : html(gate('login'));

    try {
      if (url.pathname === '/api/desk') { const ds = await env.HUB.get('desk_snap'); return new Response(ds || JSON.stringify({ pages: [] }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }); } if (url.pathname === '/home') { const hv = await env.HUB.get('home_v2'); if (hv) return new Response(hv, { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } }); } if (url.pathname === '/api/today') {
        const today = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('date') || '') ? url.searchParams.get('date') : localDate();
        const [tasks, cal, goals] = await Promise.all([loadTasks(env, today), loadEvents(env, today, addDays(today, 2)), getJSON(env.HUB, 'goals')]);
        return json({ today, tasks, events: cal.events, calErrors: cal.errors, goals: goals || [] });
      }
      if (url.pathname === '/api/week') {
        const today = localDate();
        const cal = await loadEvents(env, today, addDays(today, 14));
        return json({ today, events: cal.events, calErrors: cal.errors, recurring: await weekRecurring(env, today) });
      }
      if (url.pathname === '/api/month') { const f = url.searchParams.get('from') || ''; const from = /^\d{4}-\d{2}-\d{2}$/.test(f) ? f : localDate(); const cal = await loadEvents(env, from, addDays(from, 41)); return json({ from, events: cal.events, calErrors: cal.errors }); }
      if (url.pathname === '/api/task' && request.method === 'POST') return handleTask(request, env);
      if (url.pathname === '/api/flag' && request.method === 'POST') return handleFlag(request, env);
      if (url.pathname === '/api/goals') return handleGoals(request, env);
      if (url.pathname === '/api/settings') return handleSettings(request, env);
    } catch (err) { return json({ error: err.message }, 500); }
    if (url.pathname === '/classic') return html(APP); if (url.pathname === '/' || url.pathname === '/index.html') { const hv2 = await env.HUB.get('home_v2'); if (hv2) return new Response(hv2, { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } }); return html(APP); } 
    return new Response('Not found', { status: 404 });
  },
};

// ---------- pages ----------
const FONT = '<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap" rel="stylesheet">';
function gate(mode, msg = '') {
  const setup = mode === 'setup';
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Command Centre</title>${FONT}
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#F6F1EA;font-family:Poppins,system-ui,sans-serif;color:#2B2421}
form{background:#fff;padding:40px 36px;border-radius:14px;width:min(340px,86vw);box-shadow:0 1px 0 rgba(0,0,0,.04)}
h1{font-weight:500;font-size:22px;margin:0 0 6px}p{color:#7A6F68;font-size:14px;margin:0 0 22px;line-height:1.5}
input{width:100%;box-sizing:border-box;padding:12px 14px;border:1px solid #E3D9CE;border-radius:8px;font:inherit;margin-bottom:12px}
button{width:100%;padding:12px;border:0;border-radius:8px;background:#2B2421;color:#fff;font:inherit;cursor:pointer}.e{color:#A23B2A;font-size:13px;margin:-4px 0 12px}</style></head>
<body><form method="post" action="/${setup ? 'setup' : 'login'}"><h1>Command Centre</h1><p>${setup ? 'Choose a passcode for your dashboard. It\u2019s just for you.' : 'Welcome back.'}</p>
${msg ? `<div class="e">${msg}</div>` : ''}<input type="password" name="passcode" placeholder="Passcode" autofocus autocomplete="${setup ? 'new-password' : 'current-password'}"><button>${setup ? 'Set passcode' : 'Open'}</button></form></body></html>`;
}

const APP = `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Command Centre</title>${FONT}
<style>
:root{--bg:#F6F1EA;--card:#fff;--ink:#2B2421;--soft:#7A6F68;--line:#EAE1D6;
--club:#3A6EA5;--clubT:#E6EEF7;--tsa:#8A5A3B;--tsaT:#F2E8DF;--gym:#3F7A52;--gymT:#E5F0E8;--btm:#1F1F1F;--btmT:#ECECEC;--personal:#6B6460;--personalT:#EEEBE8}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:Poppins,system-ui,sans-serif;font-size:14px;font-weight:400}
header{padding:28px 32px 0;max-width:1240px;margin:0 auto}
.hello{font-size:26px;font-weight:500;margin:0}.date{color:var(--soft);margin:4px 0 18px}
nav{display:flex;gap:4px;flex-wrap:wrap;border-bottom:1px solid var(--line)}
nav a{padding:10px 14px;color:var(--soft);text-decoration:none;border-bottom:2px solid transparent;cursor:pointer;white-space:nowrap}
nav a.on{color:var(--ink);border-color:var(--ink)}nav a.club{border-color:var(--club);color:var(--club)}nav a.tsa{border-color:var(--tsa);color:var(--tsa)}nav a.gym.on,nav a.gym:hover{border-color:var(--gym);color:var(--gym)}nav a.btm.on,nav a.btm:hover{border-color:var(--btm);color:var(--btm)}
nav .sp{flex:1}
main{max-width:1240px;margin:0 auto;padding:24px 32px 60px}
.grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:24px}
@media(max-width:860px){.grid{grid-template-columns:1fr}header,main{padding-left:16px;padding-right:16px}}
.card{background:var(--card);border-radius:14px;padding:22px 22px 18px;margin-bottom:24px}
h2{font-size:13px;font-weight:500;text-transform:uppercase;letter-spacing:.08em;color:var(--soft);margin:0 0 14px;display:flex;justify-content:space-between;align-items:center}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.chip{border:1px solid var(--line);background:#fff;border-radius:99px;padding:5px 12px;font:inherit;font-size:12px;cursor:pointer;color:var(--soft)}
.chip.on{background:var(--ink);color:#fff;border-color:var(--ink)}
.chip[data-b=club].on{background:var(--club);border-color:var(--club)}.chip[data-b=tsa].on{background:var(--tsa);border-color:var(--tsa)}.chip[data-b=gym].on{background:var(--gym);border-color:var(--gym)}.chip[data-b=btm].on{background:var(--btm);border-color:var(--btm)}.chip[data-b=personal].on{background:var(--personal);border-color:var(--personal)}
.task{display:flex;gap:12px;align-items:flex-start;padding:11px 10px 11px 12px;border-left:3px solid var(--c);border-radius:6px;margin-bottom:6px;background:var(--t)}
.task.done{opacity:.45}.task.done .tx{text-decoration:line-through}
.box{width:18px;height:18px;border:1.5px solid var(--c);border-radius:5px;flex:none;margin-top:1px;cursor:pointer;display:grid;place-items:center;background:#fff}
.task.done .box{background:var(--c)}.task.done .box:after{content:'';width:5px;height:9px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg) translate(-1px,-1px)}
.tx{flex:1;line-height:1.45}.meta{font-size:11.5px;color:var(--soft);margin-top:2px}.meta b{font-weight:500;color:var(--c)}
.od{color:#A23B2A!important;font-weight:500}.hi{color:#A23B2A}
.x{border:0;background:none;color:var(--soft);cursor:pointer;font-size:16px;line-height:1;padding:0 2px}
.b-club{--c:var(--club);--t:var(--clubT)}.b-tsa{--c:var(--tsa);--t:var(--tsaT)}.b-gym{--c:var(--gym);--t:var(--gymT)}.b-btm{--c:var(--btm);--t:var(--btmT)}.b-personal{--c:var(--personal);--t:var(--personalT)}
.add{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;padding-top:14px;border-top:1px solid var(--line)}
.add input[type=text]{flex:1 1 220px}
input,select,textarea{font:inherit;font-size:13px;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:#fff;color:var(--ink)}
button.go{font:inherit;font-size:13px;padding:9px 16px;border:0;border-radius:8px;background:var(--ink);color:#fff;cursor:pointer}
.ev{display:flex;gap:12px;padding:9px 0;border-bottom:1px solid var(--line)}.ev:last-child{border:0}
.ev .tm{width:66px;flex:none;color:var(--soft);font-size:12.5px;padding-top:1px}.ev .dot{width:8px;height:8px;border-radius:50%;background:var(--c);margin-top:6px;flex:none}
.ev .t{font-weight:500}.ev .l{font-size:12px;color:var(--soft)}
.ev.past{opacity:.45}
.day{font-weight:500;margin:18px 0 4px}.day:first-child{margin-top:0}
.goal{padding:12px 0;border-bottom:1px solid var(--line)}.goal:last-child{border:0}
.goal .gt{display:flex;justify-content:space-between;gap:10px;font-weight:500}.goal .gm{font-size:12px;color:var(--soft);margin:3px 0 8px}
.bar{height:6px;background:var(--line);border-radius:9px;overflow:hidden}.bar i{display:block;height:100%;background:var(--c)}
input[type=range]{width:100%;accent-color:var(--ink);padding:0;border:0}
.empty{color:var(--soft);font-style:normal;padding:6px 0}
.note{background:var(--bg);border-radius:10px;padding:14px 16px;color:var(--soft);line-height:1.6;font-size:13px}
.note ol{margin:6px 0 0 18px;padding:0}
.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--soft);margin-top:8px}.legend span:before{content:'';display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--c);margin-right:6px}
.err{color:#A23B2A;font-size:12px;margin-top:8px}
.big{font-size:30px;font-weight:300;line-height:1}.stat{display:flex;gap:28px;margin-bottom:6px}.stat div span{display:block;font-size:12px;color:var(--soft);margin-top:4px}
.ph{padding:40px 24px;text-align:center;color:var(--soft);line-height:1.6}
.links a{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--line);color:var(--ink);text-decoration:none}.links a:last-child{border:0}.links a span{color:var(--soft);font-size:12px}.links a:hover{color:var(--tsa)}
.links a.key{font-weight:500}
.pad{background:var(--card);border-radius:14px;padding:16px 20px;margin-bottom:24px;display:grid;gap:12px}.pad .row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.pad .lbl{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:var(--soft);width:140px;flex:none}.pill{display:inline-flex;gap:6px;align-items:center;padding:7px 14px;border-radius:99px;background:var(--t);color:var(--c);border:1px solid var(--c);text-decoration:none;font-size:13px;font-weight:500;cursor:pointer}.pill i{font-style:normal;font-weight:400;opacity:.75}.pill.off{opacity:.45;cursor:default}.pad .small a{color:var(--soft);font-size:13px;text-decoration:none}.pad .small a:hover{color:var(--ink)}.b-founder{--c:#A61B33;--t:#F7E6E8}
@media(max-width:600px){.pad .lbl{width:100%}}
</style></head><body>
<header><p class="hello" id="hello">Hello</p><p class="date" id="date"></p>
<nav id="nav"><a data-v="today" class="on">Today</a><a data-v="week">Week</a><a data-v="goals">Goals</a><a data-v="team">Team</a><span class="sp"></span><a data-v="settings">Settings</a></nav></header>
<main id="main"></main>
<script>
const BIZ={club:'Club Pilates',tsa:'Third Space',gym:'Gymtechs / Onyx',btm:'Beyond The Method',personal:'Personal'};
const DASH=[['Club Pilates','club','https://icy-pine-4f18.nichola-b57.workers.dev'],['Third Space','tsa','https://third-space.nichola-b57.workers.dev'],['Gymtechs / Onyx','gym',''],['Beyond The Method','btm','']];
const APPR=[['Third Space','tsa','https://claude.ai/artifact/JNmfyvwRN7Ugd4oshZ9BrF'],['Club Pilates','club','https://claude.ai/artifact/BhzZ3Rfof5rx6yb5s6Xuxu'],['Beyond The Method','btm','https://claude.ai/artifact/2CZgY2GdA8yecZBrG9Kkdj'],['Founder','founder','https://claude.ai/artifact/UvWcH7PuZTdDCaCL8KNFd8'],['Gymtechs / Onyx','gym','https://claude.ai/artifact/2s7KMjSEB4cwsmhDgqRykJ']];
const FSOC=[['Instagram','https://www.instagram.com/nichola_stevenson/'],['Facebook','https://facebook.com/396657290190530'],['LinkedIn','https://www.linkedin.com/in/nichola-stevenson-1230768/'],['Buffer calendar','https://publish.buffer.com/calendar']];
function pill(n,b,u,internal){if(internal)return '<a class="pill b-'+b+'" data-go="'+b+'" href="#">'+n+'</a>';if(!u)return '<span class="pill off b-'+b+'">'+n+' <i>not set up yet</i></span>';return '<a class="pill b-'+b+'" href="'+u+'" target="_blank" rel="noopener">'+n+' <i>&#8599;</i></a>';}
function launchpad(){const cols=[['Club Pilates','club'],['Third Space','tsa'],['Gymtechs / Onyx','gym'],['Beyond The Method','btm'],['Founder','founder']];return '<style>.padcols{display:grid;grid-template-columns:repeat(5,minmax(140px,1fr));gap:12px;margin-bottom:12px}.padcol{display:grid;gap:6px;align-content:start}.padcol .pill{justify-self:start}@media (max-width:760px){.padcols{grid-template-columns:repeat(2,minmax(0,1fr))}}</style><div class="pad"><div class="padcols">'+cols.map(function(x){const d=DASH.find(function(r){return r[1]===x[1]});const a=APPR.find(function(r){return r[1]===x[1]});return '<div class="padcol"><span class="lbl">'+x[0]+'</span>'+(d?pill('Dashboard',d[1],d[2],!d[2]):'')+(a?pill('Approve posts',a[1],a[2],false):'')+(x[1]==='club'?pill('Sales strategy','club','https://claude.ai/artifact/WiM4Qjb1PXZ1kqqbdYEsqd',false):'')+(x[1]==='btm'?pill('Business plan','btm','https://claude.ai/artifact/X4TB8u9n7aZbnYeufrDxGb',false)+pill('Studio prototype','btm','https://claude.ai/artifact/HymXXrKfKzV2LHLUPcXzab',false):'')+'</div>'}).join('')+'</div><div class="row small"><span class="lbl">Founder channels</span>'+FSOC.map(f=>'<a href="'+f[1]+'" target="_blank" rel="noopener">'+f[0]+'</a>').join(' · ')+'</div></div>';}
document.addEventListener('click',e=>{const a=e.target.closest('[data-go]');if(a){e.preventDefault();go(a.dataset.go);}});
let S={view:'today',filter:'all',data:null,week:null,cals:null};
const $=s=>document.querySelector(s);
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtT=ms=>new Date(ms).toLocaleTimeString('en-AU',{timeZone:'Australia/Brisbane',hour:'numeric',minute:'2-digit'}).replace(' ','').toLowerCase();
const fmtD=ds=>new Date(ds+'T00:00:00Z').toLocaleDateString('en-GB',{timeZone:'UTC',weekday:'long',day:'numeric',month:'long'});
const shortD=ds=>new Date(ds+'T00:00:00Z').toLocaleDateString('en-GB',{timeZone:'UTC',day:'numeric',month:'short'});
async function api(p,b){const r=await fetch(p,b?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}:{});if(r.status===401){location.reload();return{}};const j=await r.json();if(j.error)alert(j.error);return j;}
function greet(){const h=+new Date().toLocaleString('en-GB',{timeZone:'Australia/Brisbane',hour:'2-digit',hour12:false});$('#hello').textContent=(h<12?'Good morning':h<17?'Good afternoon':'Good evening')+', Nichola';}
document.querySelectorAll('nav a[data-v]').forEach(a=>a.onclick=()=>{S.view=a.dataset.v;document.querySelectorAll('nav a[data-v]').forEach(x=>x.classList.toggle('on',x===a));render();});

async function load(){S.data=await api('/api/today');$('#date').textContent=fmtD(S.data.today);render();}
function team(){
  const L=(n,u,s)=>'<a href="'+u+'" target="_blank" rel="noopener" style="display:block;padding:10px 0;border-bottom:1px solid var(--line,#e6ddd1);color:inherit;text-decoration:none"><b style="font-weight:500">'+n+'</b> <span style="opacity:.5">&#8599;</span>'+(s?'<br><span style="color:var(--soft);font-size:13px">'+s+'</span>':'')+'</a>';
  const R=(a,b,c)=>'<div style="display:flex;gap:12px;padding:10px 0;border-bottom:1px solid var(--line,#e6ddd1)">'+(a?'<b style="font-weight:500;min-width:72px">'+a+'</b>':'')+'<span style="flex:1">'+b+'</span><span style="color:var(--soft);font-size:13px;white-space:nowrap">'+c+'</span></div>';
  const team=[['Alex','Chief of Staff. Daily brief and Friday review (being built). Lives in the Alex chat.','Building'],['Tammy','Club Pilates admin in ClubReady. Lives in the Club Pilates chat and the studio dashboard.','Next'],['Frankie','All marketing, Meta and design. Runs the weekly content and the publisher.','Running'],['Penny','Finance reporting from Xero and Momence.','Not started'],['Sophie','Third Space admin, once Dhara has her list.','Later'],['James','Gymtechs.','Parked']];
  const autos=[['Ads cost-per-lead review','Daily 5:59am'],['Third Space ad stats','6:34, 11:34, 4:34 (Mac)'],['Club Pilates email tasks','6:38am, 12:38pm (Mac)'],['Social publisher, all brands','7:13am, 1:13pm'],['Third Space stories','Mon 6:47am'],['Beyond The Method content','Mon 5:56am'],['Club Pilates content','Thu 6:32am'],['Founder content','Sun 4:41pm']];
  $('#main').innerHTML='<div class="grid">'+
  '<div class="card"><h2>AI team</h2>'+team.map(x=>R(x[0],x[1],x[2])).join('')+'</div>'+
  '<div class="card"><h2>Chats in Claude</h2><div style="padding:10px 0;border-bottom:1px solid var(--line,#e6ddd1)"><b style="font-weight:500">Alex, Chief of Staff</b><br><span style="color:var(--soft);font-size:13px">The starred chat in the Claude app. Start here.</span></div>'+
    L('Club Pilates chat','https://claude.ai/chat/6a8da3d4-4486-4a39-9501-d7b716afbecb','Tammy. Latest Club Pilates chat until they are combined.')+
    L('Third Space chat','https://claude.ai/chat/25b0493b-80d9-433c-83cd-310141538395','Third Space only')+
    L('Beyond The Method chat','https://claude.ai/chat/75de8e0e-df4b-4c8e-93f4-9a9ae977de07','Heroboard education')+'</div>'+
  '<div class="card"><h2>Automations running</h2>'+autos.map(x=>R('',x[0],x[1])).join('')+'<p style="color:var(--soft);font-size:13px;margin:10px 0 0">Every run logs a line in My AI Activity.</p></div>'+
  '<div class="card"><h2>Records</h2>'+
    L('My AI Activity','https://app.notion.com/p/6f77435103dd49cd8014ca8cd220a27b','Notion log of every automated run')+
    L('System audit and action plan','https://claude.ai/artifact/2Fmqo1YT69Dujv76YPGsMM','The numbered action list')+
    L('Ads cost per lead','https://claude.ai/artifact/9GBRyUMdAUTxSQKivbRnbz','Live Meta figures and recommendations')+
    L('All artifacts','https://claude.ai/artifacts','Old pages are in the Archive folder')+'</div>'+
  '</div>';}
function render(){const v=S.view;if(v==='today')today();else if(v==='week')week();else if(v==='goals')goals();else if(v==='gym')gym();else if(v==='btm')btm();else if(v==='team')team();else settings();}

function sortTasks(t){return t.slice().sort((a,b)=>(a.done-b.done)||((b.flag===1?2:b.flag===2?1:0)-(a.flag===1?2:a.flag===2?1:0))||(b.overdue-a.overdue)||(b.high-a.high)||((a.due||'9')<(b.due||'9')?-1:(a.due||'9')>(b.due||'9')?1:0)||(a.order-b.order));}
function taskRow(t){
  const bits=['<b>'+BIZ[t.biz]+'</b>',esc(t.kind)];
  if(t.due){bits.push(t.overdue?'<span class="od">Overdue · '+shortD(t.due)+'</span>':(t.due===S.data.today?'Due today':'Due '+shortD(t.due)));}
  if(t.flag===1)bits.push('<span class="hi">Urgent</span>');else if(t.flag===2)bits.push('<span style="color:#b7791f;font-weight:500">Important</span>');
  const fc=t.flag===1?'#b42318':t.flag===2?'#b7791f':'#c9bfb3';
  const fb='<button class="x" title="Flag priority" data-fk="'+esc(t.src+':'+t.id)+'" data-fl="'+(t.flag||0)+'" onclick="flagTask(this)" style="color:'+fc+';font-size:18px">&#9873;</button>';
  const del=(t.src==='me'||t.src==='me-rep')?'<button class="x" title="Delete" onclick="delTask(\\''+t.src+'\\',\\''+t.id+'\\')">&times;</button>':'';
  return '<div class="task b-'+t.biz+(t.done?' done':'')+'"><div class="box" onclick="tick(\\''+t.src+'\\',\\''+t.id+'\\')"></div><div class="tx">'+esc(t.text)+(t.note?'<div class="meta">'+esc(t.note)+'</div>':'')+'<div class="meta">'+bits.join(' · ')+'</div></div>'+fb+del+'</div>';
}
async function flagTask(el){const k=el.dataset.fk;const cur=+el.dataset.fl||0;const nx=cur===0?1:cur===1?2:0;const t=S.data.tasks.find(x=>(x.src+':'+x.id)===k);if(t){t.flag=nx;render();}await api('/api/flag',{key:k,level:nx});}
async function tick(src,id){const t=S.data.tasks.find(x=>x.src===src&&x.id===id);if(t){t.done=!t.done;render();}await api('/api/task',{action:'tick',src,id,date:S.data.today});load();}
async function delTask(src,id){if(!confirmDel())return;await api('/api/task',{action:'delete',src,id});load();}
function confirmDel(){return true;}
async function addTask(e,fixedBiz){e.preventDefault();const f=e.target;const text=f.text.value.trim();if(!text)return;
  await api('/api/task',{action:'add',text,biz:fixedBiz||f.biz.value,due:f.due.value,repeat:f.repeat?f.repeat.value:'',high:f.high.checked});f.text.value='';load();}
var VB={tsa:'Third Space',club:'Club Pilates',gym:'Gymtechs / Onyx',btm:'Beyond the Method',personal:'Personal'};
var VOWN={club:['Nichola','Anna','Tyson','Simone','Anyone'],tsa:['Nichola','Fernanda','Dhara','Team']};
var VPERSON={anna:'club',tyson:'club',simone:'club',fernanda:'tsa',fern:'tsa',dhara:'tsa'};
var VBIZ=[['third space','tsa'],['3rd space','tsa'],['tsa','tsa'],['the clinic','tsa'],['clinic','tsa'],['club pilates','club'],['club plays','club'],['club play','club'],['club pilate','club'],['club palates','club'],['clubpilates','club'],['pilates','club'],['the studio','club'],['studio','club'],['beyond the method','btm'],['beyond method','btm'],['beyond','btm'],['btm','btm'],['gymtechs','gym'],['gym techs','gym'],['gym tech','gym'],['gymtex','gym'],['gym tex','gym'],['gymtech','gym'],['jim tex','gym'],['jim techs','gym'],['onyx','gym'],['onix','gym'],['personal','personal'],['for me','personal'],['for myself','personal']];
var VDAYS=['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
function vPad(n){return (n<10?'0':'')+n}
function vISO(d){return d.getFullYear()+'-'+vPad(d.getMonth()+1)+'-'+vPad(d.getDate())}
function vCut(s,ph){var i=s.indexOf(' '+ph+' ');if(i<0)return s;return (s.slice(0,i)+' '+s.slice(i+ph.length+2)).replace(/ +/g,' ')}
function parseVoice(raw,now){
  now=now||new Date();
  var s=' '+String(raw||'').toLowerCase().replace(/[^a-z0-9' ]/g,' ').replace(/ +/g,' ').trim()+' ';
  var r={biz:'',owner:'',high:false,due:'',text:''};
  var hp=['this is high priority','this is a high priority','its high priority','it s high priority','high priority','top priority','this is urgent','urgent','asap','as soon as possible','important'];
  for(var i=0;i<hp.length;i++){if(s.indexOf(' '+hp[i]+' ')>=0){r.high=true;s=vCut(s,hp[i])}}
  var d=null,dp=[['by end of the week',5],['by the end of the week',5],['end of the week',5],['end of week',5],['by tomorrow',-1],['tomorrow',-1],['by today',0],['today',0],['next week',1]];
  for(i=0;i<dp.length&&!d;i++){if(s.indexOf(' '+dp[i][0]+' ')>=0){var x=new Date(now.getFullYear(),now.getMonth(),now.getDate());
    if(dp[i][1]===-1)x.setDate(x.getDate()+1);
    else if(dp[i][1]===5){var add=(5-x.getDay()+7)%7;x.setDate(x.getDate()+add)}
    else if(dp[i][1]===1){x.setDate(x.getDate()+((8-x.getDay())%7||7))}
    d=x;s=vCut(s,dp[i][0])}}
  for(i=0;i<7&&!d;i++){var w=VDAYS[i];var pre=['by next '+w,'next '+w,'by '+w,'on '+w,'this '+w,w];
    for(var k=0;k<pre.length;k++){if(s.indexOf(' '+pre[k]+' ')>=0){var y=new Date(now.getFullYear(),now.getMonth(),now.getDate());var dd=(i-y.getDay()+7)%7||7;if(pre[k].indexOf('next ')>=0&&dd<7)dd+=0;y.setDate(y.getDate()+dd);d=y;s=vCut(s,pre[k]);break}}}
  if(d)r.due=vISO(d);
  var names=['anna','tyson','simone','fernanda','fern','dhara','nichola','nic','me','myself'];
  var verbs=['leave a note for','leave a task for','leave note for','leave task for','add a task for','add a note for','add task for','add note for','make a task for','make a note for','create a task for','create a note for','a note for','a task for','note for','task for','remind','ask','get','tell','for'];
  for(i=0;i<verbs.length&&!r.owner;i++){for(k=0;k<names.length;k++){var ph=verbs[i]+' '+names[k];if(s.indexOf(' '+ph+' ')>=0){var n=names[k];
    if(n==='me'||n==='myself'||n==='nic'||n==='nichola')r.owner='Nichola';else if(n==='fern')r.owner='Fernanda';else r.owner=n.charAt(0).toUpperCase()+n.slice(1);
    if(VPERSON[n])r.biz=r.biz||VPERSON[n];
    s=vCut(s,ph);break}}}
  for(i=0;i<VBIZ.length;i++){var b=VBIZ[i][0];var forms=['leave a task for '+b,'leave a note for '+b,'add a task for '+b,'add a note for '+b,'a task for '+b,'a note for '+b,'task for '+b,'note for '+b,'for '+b,'at '+b,'in '+b,b];
    for(k=0;k<forms.length;k++){if(s.indexOf(' '+forms[k]+' ')>=0){if(!r.biz||forms[k]!==b||true){r.biz=VBIZ[i][1]}s=vCut(s,forms[k]);break}}
    if(r.biz&&s.indexOf(' '+b+' ')<0&&i<VBIZ.length)break}
  if(!r.biz)r.biz='personal';
  if(r.owner&&VOWN[r.biz]&&VOWN[r.biz].indexOf(r.owner)<0){ if(VPERSON[r.owner.toLowerCase()]&&r.owner!=='Nichola'){} }
  var lead=['leave a task','leave a note','add a task','add a note','make a task','create a task','new task','a task','a note','please','can you','could you','to','and','that','saying','says','say','just'];
  var t=s.trim()+' ';t=' '+t;var changed=true;
  while(changed){changed=false;for(i=0;i<lead.length;i++){if(t.indexOf(' '+lead[i]+' ')===0){t=t.slice(lead[i].length+1);changed=true}}}
  var tail=['please','thanks','thank you','and','okay','ok'];changed=true;
  while(changed){changed=false;for(i=0;i<tail.length;i++){var e=' '+tail[i]+' ';if(t.length>=e.length&&t.slice(t.length-e.length)===e){t=t.slice(0,t.length-e.length+1);changed=true}}}
  t=t.replace(/ +/g,' ').trim();
  var orig=String(raw||'').replace(/[^A-Za-z0-9' ]/g,' ').split(' '),cmap={};
  for(i=0;i<orig.length;i++){var o=orig[i];if(o&&o!==o.toLowerCase()&&i>0&&!cmap[o.toLowerCase()])cmap[o.toLowerCase()]=o}
  t=t.split(' ').map(function(wd){return cmap[wd]||wd}).join(' ');
  r.text=t?t.charAt(0).toUpperCase()+t.slice(1):'';
  return r;
}
var VS={rec:null,heard:''};
function vEl(id){return document.getElementById(id)}
function vOwnersHtml(biz,sel){var o=VOWN[biz];if(!o)return '';return o.map(function(n){return '<option'+(n===sel?' selected':'')+'>'+n+'</option>'}).join('')}
function vBizHtml(sel){return Object.keys(VB).map(function(k){return '<option value="'+k+'"'+(k===sel?' selected':'')+'>'+VB[k]+'</option>'}).join('')}
function vInit(){if(vEl('vfab'))return;
  var b=document.createElement('button');b.id='vfab';b.type='button';b.setAttribute('aria-label','Speak a task');b.title='Speak a task';
  b.style.cssText='position:fixed;right:18px;bottom:22px;z-index:900;width:62px;height:62px;border-radius:50%;border:0;background:#694927;color:#FBF8F3;box-shadow:0 6px 18px rgba(42,26,12,.28);cursor:pointer;display:flex;align-items:center;justify-content:center';
  b.innerHTML='<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  b.onclick=vOpen;document.body.appendChild(b);
  var m=document.createElement('div');m.id='vsheet';
  m.style.cssText='position:fixed;inset:0;z-index:950;background:rgba(42,26,12,.35);display:none;align-items:flex-end;justify-content:center';
  m.innerHTML='<div style="background:#FBF8F3;width:100%;max-width:560px;border-radius:18px 18px 0 0;padding:20px 18px 26px;font-family:Poppins,system-ui,sans-serif;color:#2A1A0C;box-shadow:0 -8px 30px rgba(42,26,12,.18)"><div id="vbody"></div></div>';
  m.onclick=function(e){if(e.target===m)vClose()};document.body.appendChild(m)}
function vClose(){try{if(VS.rec)VS.rec.abort()}catch(e){}VS.rec=null;vEl('vsheet').style.display='none'}
var vLbl='font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#8a6a45;margin:14px 0 6px';
var vInp='width:100%;box-sizing:border-box;font:inherit;font-size:16px;padding:11px 12px;border:1px solid #e3d8c8;border-radius:10px;background:#fff;color:#2A1A0C';
var vBtn='font:inherit;font-size:15px;font-weight:500;padding:12px 18px;border-radius:999px;border:0;cursor:pointer';
function vOpen(){vInit();vEl('vsheet').style.display='flex';var SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SR){vTypeView('Voice isn&#8217;t available in this browser, so type it the way you&#8217;d say it.');return}
  vEl('vbody').innerHTML='<div style="'+vLbl+';margin-top:0">Listening</div><div id="vlive" style="font-size:20px;line-height:1.4;min-height:84px;color:#2A1A0C">Say something like &#8220;Leave a note for Anna to chase the freeze request, high priority&#8221;</div><div style="display:flex;gap:10px;margin-top:16px"><button type="button" style="'+vBtn+';background:#694927;color:#FBF8F3;flex:1" onclick="vStop()">Done</button><button type="button" style="'+vBtn+';background:#efe6d8;color:#2A1A0C" onclick="vTypeView()">Type instead</button><button type="button" style="'+vBtn+';background:transparent;color:#8a6a45" onclick="vClose()">Cancel</button></div>';
  var r=new SR();VS.rec=r;VS.heard='';r.lang='en-AU';r.interimResults=true;r.continuous=false;
  r.onresult=function(e){var f='',it='';for(var i=0;i<e.results.length;i++){if(e.results[i].isFinal)f+=e.results[i][0].transcript;else it+=e.results[i][0].transcript}VS.heard=(f+it).trim();var l=vEl('vlive');if(l)l.textContent=VS.heard||'...'};
  r.onerror=function(e){VS.rec=null;if(e.error==='not-allowed'||e.error==='service-not-allowed')vTypeView('Microphone access is blocked. Allow it in your browser settings, or type it here.');else if(!VS.heard)vTypeView('I didn&#8217;t catch that. Try again, or type it here.')};
  r.onend=function(){VS.rec=null;if(VS.heard)vConfirm(parseVoice(VS.heard),VS.heard)};
  try{r.start()}catch(e){vTypeView()}}
function vStop(){if(VS.rec){try{VS.rec.stop()}catch(e){}}else if(VS.heard){vConfirm(parseVoice(VS.heard),VS.heard)}}
function vTypeView(msg){try{if(VS.rec)VS.rec.abort()}catch(e){}VS.rec=null;
  vEl('vbody').innerHTML=(msg?'<div style="font-size:13px;color:#8a6a45;margin-bottom:8px">'+msg+'</div>':'')+'<div style="'+vLbl+';margin-top:0">Your task</div><textarea id="vtyped" rows="3" style="'+vInp+'" placeholder="Leave a task for Third Space to order cleanser by Friday"></textarea><div style="display:flex;gap:10px;margin-top:14px"><button type="button" style="'+vBtn+';background:#694927;color:#FBF8F3;flex:1" onclick="var v=document.getElementById(&#39;vtyped&#39;).value;if(v.trim())vConfirm(parseVoice(v),v)">Next</button><button type="button" style="'+vBtn+';background:transparent;color:#8a6a45" onclick="vClose()">Cancel</button></div>';
  setTimeout(function(){var t=vEl('vtyped');if(t)t.focus()},50)}
function vConfirm(p,heard){
  vEl('vbody').innerHTML='<div style="font-size:12px;color:#8a6a45;margin-bottom:2px">I heard</div><div style="font-size:14px;color:#6b5a48;font-style:normal;margin-bottom:4px">&#8220;'+String(heard).replace(/[<>&]/g,'')+'&#8221;</div>'
   +'<div style="'+vLbl+'">Task</div><input id="vtext" style="'+vInp+'">'
   +'<div style="display:flex;gap:10px"><div style="flex:1"><div style="'+vLbl+'">Business</div><select id="vbiz" style="'+vInp+'" onchange="vBizChange()">'+vBizHtml(p.biz)+'</select></div><div style="flex:1" id="vownwrap"><div style="'+vLbl+'">For</div><select id="vown" style="'+vInp+'"></select></div></div>'
   +'<div style="display:flex;gap:10px;align-items:flex-end"><div style="flex:1"><div style="'+vLbl+'">Due</div><input id="vdue" type="date" style="'+vInp+'"></div><label style="flex:1;display:flex;align-items:center;gap:8px;font-size:15px;padding:12px 0"><input id="vhigh" type="checkbox" style="width:20px;height:20px;accent-color:#694927"> High priority</label></div>'
   +'<div id="vmsg" style="font-size:13px;color:#b42318;min-height:18px;margin-top:8px"></div>'
   +'<div style="display:flex;gap:10px;margin-top:6px"><button type="button" id="vsave" style="'+vBtn+';background:#694927;color:#FBF8F3;flex:1" onclick="vSave()">Add task</button><button type="button" style="'+vBtn+';background:#efe6d8;color:#2A1A0C" onclick="vOpen()">Again</button><button type="button" style="'+vBtn+';background:transparent;color:#8a6a45" onclick="vClose()">Cancel</button></div>';
  vEl('vtext').value=p.text;vEl('vdue').value=p.due;vEl('vhigh').checked=p.high;VS.owner=p.owner;vBizChange()}
function vBizChange(){var biz=vEl('vbiz').value,o=VOWN[biz],w=vEl('vownwrap'),sel=vEl('vown');
  if(!o){w.style.visibility='hidden';sel.innerHTML='';return}w.style.visibility='visible';
  var want=VS.owner&&o.indexOf(VS.owner)>=0?VS.owner:'Nichola';sel.innerHTML=vOwnersHtml(biz,want)}
async function vSave(){var text=vEl('vtext').value.trim();if(!text){vEl('vmsg').textContent='Add the task wording first.';return}
  var biz=vEl('vbiz').value,owner=VOWN[biz]?vEl('vown').value:(VS.owner&&VS.owner!=='Nichola'?VS.owner:'');
  var btn=vEl('vsave');btn.disabled=true;btn.textContent='Adding...';
  try{var j=await api('/api/task',{action:'add',text:text,biz:biz,due:vEl('vdue').value,high:vEl('vhigh').checked,owner:owner,via:'voice'});
    if(j&&j.error){vEl('vmsg').textContent=j.error;btn.disabled=false;btn.textContent='Add task';return}
    vEl('vbody').innerHTML='<div style="font-size:18px;padding:18px 0 6px">Added to '+VB[biz]+(owner&&owner!=='Nichola'?' for '+owner:'')+'.</div>';
    setTimeout(vClose,1300);if(typeof load==='function')load()}
  catch(e){vEl('vmsg').textContent='That didn&#8217;t save. Check your connection and try again.';btn.disabled=false;btn.textContent='Add task'}}

window.addEventListener('load',function(){try{vInit()}catch(e){}});
function addForm(fixed){return '<form class="add" onsubmit="addTask(event'+(fixed?",'"+fixed+"'":'')+')"><input type="text" name="text" placeholder="Add a task">'+
  (fixed?'':'<select name="biz"><option value="personal">Personal</option><option value="club">Club Pilates</option><option value="tsa">Third Space</option><option value="gym">Gymtechs / Onyx</option><option value="btm">Beyond The Method</option></select>')+
  '<input type="date" name="due" value="'+S.data.today+'"><select name="repeat" title="Repeat (personal, Gymtechs and Beyond The Method only)"><option value="">Once</option><option value="daily">Every day</option><option value="weekdays">Weekdays</option></select>'+
  '<label style="display:flex;align-items:center;gap:6px;color:var(--soft);font-size:12px"><input type="checkbox" name="high">Priority</label><button class="go">Add</button></form>';}

function evRows(list,now){if(!list.length)return '<div class="empty">Nothing in the diary.</div>';
  return list.map(e=>'<div class="ev b-'+e.biz+(!e.allDay&&e.end<now?' past':'')+'"><div class="tm">'+(e.allDay?'All day':fmtT(e.start))+'</div><div class="dot"></div><div><div class="t">'+esc(e.title)+'</div><div class="l">'+esc(e.cal)+(e.location?' · '+esc(e.location):'')+'</div></div></div>').join('');}

function board(list,later){
  const base=['club','tsa','gym','btm','personal'];
  const extra=[];list.concat(later).forEach(function(t){if(base.indexOf(t.biz)<0&&extra.indexOf(t.biz)<0)extra.push(t.biz)});
  const cols=base.concat(extra);
  const css='<style>.tboard{margin-bottom:18px}.tcols{display:grid;grid-template-columns:repeat('+cols.length+',minmax(180px,1fr));gap:10px;overflow-x:auto;padding-bottom:4px}.tcol{min-width:0;border:1px solid var(--line,#e6ded3);border-radius:12px;padding:10px}.tch{display:flex;justify-content:space-between;align-items:center;font-weight:600;font-size:14px;margin:0 0 10px;padding-bottom:8px;border-bottom:1px solid var(--line,#e6ded3)}.tch span{font-weight:500;font-size:12px;opacity:.75}.tcol details{margin-top:10px}.tcol summary{cursor:pointer;font-size:12px;color:var(--soft)}@media (max-width:900px){.tcols{grid-template-columns:repeat('+cols.length+',minmax(250px,82vw))}}</style>';
  return css+'<div class="card tboard"><h2>Today by business</h2><div class="tcols">'+cols.map(function(b){
    const L=list.filter(function(t){return t.biz===b&&!t.done});
    const D=list.filter(function(t){return t.biz===b&&t.done});
    const U=later.filter(function(t){return t.biz===b});
    const od=L.filter(function(t){return t.overdue}).length;
    return '<div class="tcol"><div class="tch"><span class="b-'+b+'" style="font-size:14px;opacity:1;font-weight:600">'+(BIZ[b]||b)+'</span><span>'+L.length+' to do'+(od?' · '+od+' overdue':'')+'</span></div>'+
      (L.length?L.map(taskRow).join(''):'<div class="empty">Nothing due.</div>')+
      (U.length?'<details><summary>Coming up ('+U.length+')</summary>'+U.map(taskRow).join('')+'</details>':'')+
      (D.length?'<details><summary>Done today ('+D.length+')</summary>'+D.map(taskRow).join('')+'</details>':'')+'</div>';
  }).join('')+'</div></div>';
}
function today(){
  const d=S.data;if(!d){$('#main').innerHTML='<div class="empty">Loading…</div>';return;}
  const all=(S.filter==='team'?d.tasks.filter(t=>t.team):d.tasks.filter(t=>!t.team)), open=all.filter(t=>!t.done);
  const list=sortTasks(all.filter(t=>S.filter==='all'||S.filter==='team'||t.biz===S.filter)).filter(t=>t.due===''||t.due<=d.today||t.done||!t.due);
  const later=sortTasks(all.filter(t=>t.due&&t.due>d.today&&!t.done&&(S.filter==='all'||S.filter==='team'||t.biz===S.filter)));
  const counts=b=>open.filter(t=>t.biz===b).length;
  const chips=['all','club','tsa','gym','btm','personal'].map(b=>'<button class="chip'+(S.filter===b?' on':'')+'" data-b="'+b+'" onclick="S.filter=\\''+b+'\\';render()">'+(b==='all'?'Everything':BIZ[b])+(b==='all'?' ('+open.length+')':' ('+counts(b)+')')+'</button>').join('')+'<button class="chip'+(S.filter==='team'?' on':'')+'" onclick="S.filter=&quot;team&quot;;render()">Team tasks ('+d.tasks.filter(t=>t.team&&!t.done).length+')</button>';
  const now=Date.now();
  const tEv=d.events.filter(e=>e.day===d.today), tmr=d.events.filter(e=>e.day!==d.today&&e.day>d.today).slice(0,8);
  const doneN=all.filter(t=>t.done).length, od=open.filter(t=>t.overdue).length;
  const g=(d.goals||[]).filter(x=>!x.done);
  $('#main').innerHTML=launchpad()+(S.filter==='all'?board(list,later):'')+'<div class="grid"><div><div class="card"><h2>Today\\'s list</h2>'+
   (new Date(d.today+'T12:00:00').getDay()===1?'<a href="https://claude.ai/artifact/2CZgY2GdA8yecZBrG9Kkdj" target="_blank" rel="noopener" style="display:block;margin:0 0 14px;padding:12px 14px;border-radius:10px;background:var(--btmT);color:var(--btm);font-weight:500;text-decoration:none">Monday: approve next week&#8217;s Beyond The Method posts &#8599;</a>':'')+'<div class="stat"><div><div class="big">'+open.length+'</div><span>still to do</span></div><div><div class="big">'+doneN+'</div><span>done today</span></div>'+(od?'<div><div class="big od">'+od+'</div><span>overdue</span></div>':'')+'</div>'+
   '<div class="chips">'+chips+'</div>'+(S.filter==='all'?'<p class="empty" style="padding:6px 0">Your list is split by business in the columns above.</p>':(list.length?list.map(taskRow).join(''):'<div class="empty">Clear. Enjoy it.</div>'))+addForm()+'</div>'+
   (S.filter!=='all'&&later.length?'<div class="card"><h2>Coming up</h2>'+later.slice(0,12).map(taskRow).join('')+'</div>':'')+
  '</div><div><div class="card"><h2>In the diary today</h2>'+evRows(tEv,now)+
   (d.calErrors&&d.calErrors.length?'<div class="err">'+d.calErrors.map(esc).join('<br>')+'</div>':'')+
   '<div class="legend"><span class="b-club">Club</span><span class="b-tsa">Third Space</span><span class="b-gym">Gymtechs</span><span class="b-btm">Beyond The Method</span><span class="b-personal">Personal</span></div></div>'+
   '<div class="card"><h2>Tomorrow</h2>'+evRows(tmr.filter(e=>e.day===tmrDay()),0)+'</div>'+
   '<div class="card"><h2>Goals <a style="font-size:12px;text-transform:none;letter-spacing:0;color:var(--soft);cursor:pointer" onclick="go(\\'goals\\')">All goals</a></h2>'+(g.length?g.slice(0,5).map(goalMini).join(''):'<div class="empty">No goals yet. Add your first under Goals.</div>')+'</div></div></div>';
}
function tmrDay(){const x=new Date(S.data.today+'T00:00:00Z');x.setUTCDate(x.getUTCDate()+1);return x.toISOString().slice(0,10);}
function go(v){S.view=v;document.querySelectorAll('nav a[data-v]').forEach(x=>x.classList.toggle('on',x.dataset.v===v));render();window.scrollTo(0,0);}
function goalMini(x){return '<div class="goal b-'+x.area+'"><div class="gt"><span>'+esc(x.title)+'</span><span style="color:var(--soft);font-weight:400">'+x.progress+'%</span></div><div class="gm">'+BIZ[x.area]+(x.target?' · by '+shortD(x.target):'')+'</div><div class="bar"><i style="width:'+x.progress+'%"></i></div></div>';}

async function week(){$('#main').innerHTML='<div class="empty">Loading the week…</div>';S.week=await api('/api/week');const w=S.week;const days={};
  for(const e of w.events)(days[e.day]=days[e.day]||[]).push(e);const rec={};(w.recurring||[]).forEach(function(r){(rec[r.day]=rec[r.day]||[]).push(r)});
  const out=[];for(let i=0;i<14;i++){const x=new Date(w.today+'T00:00:00Z');x.setUTCDate(x.getUTCDate()+i);const ds=x.toISOString().slice(0,10);const R=rec[ds]||[],E=days[ds]||[];out.push('<div class="day">'+(i===0?'Today':fmtD(ds))+'<span style="float:right;font-weight:400;font-size:12px;color:var(--soft)">'+(R.length?R.length+' recurring':'')+(R.length&&E.length?' · ':'')+(E.length?E.length+' in the diary':'')+'</span></div>'+(R.length?'<div style="display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 8px">'+R.map(function(r){return '<span class="pill b-'+r.biz+'" style="font-size:12px;padding:4px 10px">&#8635; '+esc(r.text)+' · '+(BIZ[r.biz]||r.biz)+(r.freq==='fortnightly'?' (fortnightly)':r.freq==='monthly'?' (monthly)':'')+'</span>'}).join('')+'</div>':'')+evRows(E,i===0?Date.now():0));}
  $('#main').innerHTML='<div class="card" style="max-width:760px"><h2>The next two weeks</h2>'+out.join('')+(w.calErrors.length?'<div class="err">'+w.calErrors.map(esc).join('<br>')+'</div>':'')+'</div>';}

async function goals(){const r=await api('/api/goals');const gs=r.goals||[];
  const row=x=>'<div class="goal b-'+x.area+'"><div class="gt"><span'+(x.done?' style="text-decoration:line-through;color:var(--soft)"':'')+'>'+esc(x.title)+'</span><span><button class="chip" onclick="gAct(\\''+x.id+'\\',\\'done\\')">'+(x.done?'Reopen':'Achieved')+'</button> <button class="x" onclick="gAct(\\''+x.id+'\\',\\'delete\\')">&times;</button></span></div>'+
   '<div class="gm"><b style="color:var(--c);font-weight:500">'+BIZ[x.area]+'</b>'+(x.target?' · by '+shortD(x.target):'')+(x.why?' · '+esc(x.why):'')+'</div>'+
   '<input type="range" min="0" max="100" step="5" value="'+x.progress+'" style="accent-color:var(--c)" onchange="gProg(\\''+x.id+'\\',this.value)"><div class="gm" style="margin:0">'+x.progress+'% there</div></div>';
  const by=a=>gs.filter(x=>x.area===a);
  $('#main').innerHTML='<div class="grid"><div class="card"><h2>Goals</h2>'+(gs.length?['personal','club','tsa','gym','btm'].filter(a=>by(a).length).map(a=>by(a).map(row).join('')).join(''):'<div class="empty">Nothing here yet.</div>')+'</div>'+
   '<div class="card"><h2>Add a goal</h2><form onsubmit="gAdd(event)" style="display:grid;gap:10px"><input name="title" placeholder="What are you aiming for?"><select name="area"><option value="personal">Personal</option><option value="club">Club Pilates</option><option value="tsa">Third Space</option><option value="gym">Gymtechs / Onyx</option><option value="btm">Beyond The Method</option></select><label style="font-size:12px;color:var(--soft)">Target date<input type="date" name="target" style="width:100%;margin-top:4px"></label><textarea name="why" rows="3" placeholder="Why it matters (optional)"></textarea><button class="go">Add goal</button></form></div></div>';}
async function gAdd(e){e.preventDefault();const f=e.target;await api('/api/goals',{action:'add',title:f.title.value,area:f.area.value,target:f.target.value,why:f.why.value});goals();load();}
async function gAct(id,action){await api('/api/goals',{action,id});goals();}
async function gProg(id,p){await api('/api/goals',{action:'progress',id,progress:p});goals();}

function gym(){const d=S.data;const t=sortTasks(d.tasks.filter(x=>x.biz==='gym'));
  $('#main').innerHTML='<div class="grid"><div class="card b-gym"><h2 style="color:var(--gym)">Gymtechs / Onyx tasks</h2>'+(t.length?t.map(taskRow).join(''):'<div class="empty">No Gymtechs tasks today.</div>')+addForm('gym')+'</div>'+
  '<div class="card"><div class="ph"><div style="font-size:18px;color:var(--gym);font-weight:500;margin-bottom:6px">Gymtechs dashboard</div>Not built yet. When it is, its numbers and team tasks will plug in here the same way Club Pilates and Third Space do.</div></div></div>';}

function btm(){const d=S.data;const t=sortTasks(d.tasks.filter(x=>x.biz==='btm'));
  $('#main').innerHTML='<div class="grid"><div class="card b-btm"><h2 style="color:var(--btm)">Beyond The Method tasks</h2>'+(t.length?t.map(taskRow).join(''):'<div class="empty">No Beyond The Method tasks today.</div>')+addForm('btm')+'</div>'+
  '<div class="card"><div class="ph"><div style="font-size:18px;color:var(--btm);font-weight:500;margin-bottom:6px">Heroboard content approvals</div>Every Monday, approve the posts for the following week on @beyondthe_method.<br><br><a href="https://claude.ai/artifact/2CZgY2GdA8yecZBrG9Kkdj" target="_blank" rel="noopener" style="color:var(--btm);font-weight:500">Open the approvals page &#8599;</a></div></div></div>';}

async function settings(){const r=await api('/api/settings');const c=r.calendars||[];
  $('#main').innerHTML='<div class="grid"><div class="card"><h2>Calendars</h2>'+(c.length?c.map(x=>'<div class="ev b-'+x.biz+'"><div class="dot"></div><div style="flex:1"><div class="t">'+esc(x.name)+'</div><div class="l">'+BIZ[x.biz]+'</div></div><button class="x" onclick="calDel(\\''+x.id+'\\')">&times;</button></div>').join(''):'<div class="empty">No calendars added yet.</div>')+
  '<form class="add" onsubmit="calAdd(event)" style="display:grid;gap:8px"><input name="name" placeholder="Name, e.g. Personal Gmail"><select name="biz"><option value="personal">Personal</option><option value="club">Club Pilates</option><option value="tsa">Third Space</option><option value="gym">Gymtechs / Onyx</option><option value="btm">Beyond The Method</option></select><input name="url" placeholder="Paste the secret iCal address"><button class="go">Add calendar</button></form></div>'+
  '<div class="card"><h2>Finding the iCal link</h2><div class="note">Do this once for each Google account, on a computer:<ol><li>Open Google Calendar signed in as that account.</li><li>Click the cog, then <b>Settings</b>.</li><li>On the left, under <b>Settings for my calendars</b>, click your name.</li><li>Scroll right down to <b>Secret address in iCal format</b> and click the copy icon.</li><li>Paste it here and pick the business it belongs to.</li></ol><p style="margin:10px 0 0">The link only lets this dashboard read your diary. Keep it private, like a password. New events can take up to 10 minutes to appear.</p></div>'+
  '<p style="margin-top:16px"><a href="/logout" style="color:var(--soft)">Sign out</a></p></div></div>';}
async function calAdd(e){e.preventDefault();const f=e.target;const r=await api('/api/settings',{action:'add',name:f.name.value,biz:f.biz.value,url:f.url.value});if(r.calendars){settings();load();}}
async function calDel(id){await api('/api/settings',{action:'delete',id});settings();load();}

greet();load();setInterval(()=>{if(S.view==='today')load();},5*60*1000);
</script></body></html>`;



