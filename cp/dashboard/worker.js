// Club Pilates Sippy Downs: studio dashboard
// One-file Cloudflare Worker. Pulls read-only data from ClubReady in small
// batches, keeps only counts plus a few minimal cached fields, and serves a
// shared dashboard with a team to-do list.
//
// Secrets (set in Cloudflare, never in this file):
//   CR_API_KEY      the ClubReady API key
//   DASH_PASSCODE   the passcode the team types to open the dashboard
// Storage binding: STUDIO (a Workers KV namespace)

const STORE_ID = 13521;
const CR_BASE = 'https://www.clubready.com/api';
const AEST_OFFSET_MS = 10 * 60 * 60 * 1000; // Queensland: UTC+10, no daylight saving
const DAY = 24 * 60 * 60 * 1000;
const SUBREQUEST_BUDGET = 34; // ClubReady calls per run; Cloudflare's free plan allows 50 in total, including our storage reads and writes
const USER_PAGES_PER_RUN = 2; // keeps each run small enough for the free plan's CPU limit // Cloudflare's free plan allows 50 outbound calls per run
const OWNERS = ['Anna', 'Tyson', 'Nichola', 'Simone', 'Anyone'];

// Which ClubReady lead sources count as Meta. Edit this line to change it.
const META_RE = /facebook|instagram|\bmeta\b|ffm social/i;
// Package names that mean "paid up front".
const PREPAID_RE = /\bpif\b|paid in full|split from invoice|12 week paid/i;
const PREPAID_AMOUNT = 400; // any single invoice at or above this also counts as prepaid

// ---------- small helpers ----------

function parseDate(s) {
  if (!s) return null;
  const str = String(s);
  let m = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); // ClubReady's member list uses month/day/year
  if (m) return Date.UTC(+m[3], +m[1] - 1, +m[2]);
  const t = Date.parse(str);
  return Number.isNaN(t) ? null : t;
}
const aest = (ms) => new Date(ms + AEST_OFFSET_MS);
// ClubReady writes dates in the studio's own time, so read the calendar day straight off
// the text instead of shifting it by ten hours (that pushed late-afternoon leads into the next day).
function studioDay(s) {
  if (!s) return null;
  const str = String(s);
  let m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return m[3] + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0');
  const t = Date.parse(str);
  return Number.isNaN(t) ? null : aestDate(t);
}
const aestDate = (ms) => aest(ms).toISOString().slice(0, 10);
const aestMonth = (ms) => aest(ms).toISOString().slice(0, 7);
const aestHour = (ms) => aest(ms).getUTCHours();

function lastMonths(now, n) {
  const d = aest(now);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    out.push(x.toISOString().slice(0, 7));
  }
  return out;
}

function sourceGroup(name) {
  const s = (name || '').trim();
  if (!s) return 'No source recorded';
  if (META_RE.test(s)) return 'Meta (Facebook and Instagram)';
  if (/google/i.test(s)) return 'Google';
  if (/website|microsite|landing|account creation|mobile app|free intro/i.test(s)) return 'Website and app';
  if (/friend|family|member referral|referral/i.test(s)) return 'Referrals';
  if (/walk/i.test(s)) return 'Walk-ins';
  return 'Other';
}

async function getJSON(env, key) {
  const v = await env.STUDIO.get(key);
  if (!v) return null;
  try { return JSON.parse(v); } catch { return null; }
}
const putJSON = (env, key, val) => env.STUDIO.put(key, JSON.stringify(val));

// ---------- ClubReady (read-only GET requests only) ----------

async function cr(env, path, params) {
  if (!env.CR_API_KEY) throw new Error('CR_API_KEY is not set');
  const q = new URLSearchParams({ ...params, ApiKey: env.CR_API_KEY });
  const r = await fetch(`${CR_BASE}${path}?${q}`, {
    method: 'GET',
    headers: { Accept: 'application/json', 'X-Forwarded-For': '127.0.0.1' },
  });
  // Never put the URL (which holds the key) into an error message.
  if (!r.ok) throw new Error(`ClubReady ${path.split('/').slice(0, 3).join('/')} returned ${r.status}`);
  return r.json();
}

// ---------- refresh job (runs in small steps, every 10 minutes) ----------

function newAgg(now) {
  return {
    startedAt: now,
    people: 0,
    months: lastMonths(now, 6),
    addedByMonth: {},
    joinedByMonth: {},
    last30: {}, prev30: {}, stage30: {},
    last30Total: 0, prev30Total: 0,
    mtd: {}, prevMtd: {}, stageMtd: {}, mtdTotal: 0, prevMtdTotal: 0,
    mtdMonth: aestMonth(now), mtdDay: aest(now).getUTCDate(),
  };
}

function absorbUser(job, u, now) {
  const a = job.agg;
  a.people++;
  const added = parseDate(u.DateAdded);
  const addedDay = studioDay(u.DateAdded);
  if (added !== null && addedDay) {
    const mk = addedDay.slice(0, 7);
    // Month to date, and the same days of last month for a fair comparison.
    if (a.mtdMonth) {
      if (mk === a.mtdMonth && addedDay <= aestDate(now)) {
        const g = sourceGroup(u.ReferralTypeName);
        a.mtd[g] = (a.mtd[g] || 0) + 1;
        a.mtdTotal++;
        // ClubReady's "Current Leads" view leaves out anyone who is now a member.
        if (u.Member) a.mtdJoined = (a.mtdJoined || 0) + 1;
        else a.mtdCurrent = (a.mtdCurrent || 0) + 1;
        const st = (u.ProspectTypeName || 'No status').trim() || 'No status';
        a.stageMtd[st] = (a.stageMtd[st] || 0) + 1;
      } else if (mk === prevMonthKey(a.mtdMonth) && +addedDay.slice(8, 10) <= a.mtdDay) {
        const g = sourceGroup(u.ReferralTypeName);
        a.prevMtd[g] = (a.prevMtd[g] || 0) + 1;
        a.prevMtdTotal++;
      }
    }
    if (a.months.includes(mk)) a.addedByMonth[mk] = (a.addedByMonth[mk] || 0) + 1;
    const age = now - added;
    if (age >= 0 && age <= 30 * DAY) {
      const g = sourceGroup(u.ReferralTypeName);
      a.last30[g] = (a.last30[g] || 0) + 1;
      a.last30Total++;
      const st = (u.ProspectTypeName || 'No status').trim() || 'No status';
      a.stage30[st] = (a.stage30[st] || 0) + 1;
    } else if (age > 30 * DAY && age <= 60 * DAY) {
      const g = sourceGroup(u.ReferralTypeName);
      a.prev30[g] = (a.prev30[g] || 0) + 1;
      a.prev30Total++;
    }
  }
  const sinceDay = studioDay(u.MemberSinceDate);
  if (sinceDay) {
    const mk = sinceDay.slice(0, 7);
    if (a.months.includes(mk)) a.joinedByMonth[mk] = (a.joinedByMonth[mk] || 0) + 1;
  }
  if (u.Member) {
    const ended = parseDate(u.MembershipEndedDate);
    const expires = parseDate(u.MembershipExpiresDate);
    if (ended === null || (expires !== null && expires >= now)) {
      job.cands.push({ id: u.UserId, ex: expires, nm: [u.FirstName, u.LastName].filter(Boolean).join(' ').trim().slice(0, 60) });
    }
  }
}

function classifyMember(res, cand, now) {
  if (res.st === 'F') return 'frozen';
  if (res.n !== null && res.n !== undefined) return 'recurring';
  if (res.l && now - res.l <= 14 * DAY) return 'recurring';
  if (res.p && cand.ex !== null && cand.ex !== undefined && cand.ex >= now) return 'prepaid';
  return 'review';
}

async function checkMember(env, id, now) {
  const r = await cr(env, `/sales/members/${id}/status`, { StoreId: STORE_ID });
  let next = null, last = null, prepaid = 0, npk = null, nam = null, lref = null, lpk = null, lam = null;
  for (const v of r.Invoices || []) {
    const due = parseDate(v.PaymentDue);
    if (due !== null && due > now && (next === null || due < next)) { next = due; npk = v.PackageName; nam = v.AmountDue; }
    const paid = parseDate(v.PaymentMade);
    if (paid !== null && (last === null || paid > last)) last = paid;
const lr = due !== null ? due : paid;
if (lr !== null && (lref === null || lr > lref)) { lref = lr; lpk = v.PackageName; lam = v.AmountDue; }
    if (PREPAID_RE.test(v.PackageName || '') || (v.AmountDue || 0) >= PREPAID_AMOUNT) prepaid = 1;
  }
  // Dates, flags, membership name and amount. No emails or phone numbers.
const pk = next !== null ? npk : lpk, am = next !== null ? nam : lam;
return { st: r.MemberStatus === 'Frozen' ? 'F' : 'M', n: next, l: last, p: prepaid, pk: String(pk || '').slice(0, 80), am: typeof am === 'number' ? am : (am != null && !isNaN(+am) ? +am : null) };
}

async function finalise(env, job, now) {
  const counts = { recurring: 0, prepaid: 0, frozen: 0, review: 0 };
  const memberIds = [];
  const reviewIds = [];
const mrows = [];
for (const c of job.cands) {
    const res = job.res[c.id];
    if (!res) continue;
    const kind = classifyMember(res, c, now);
    counts[kind]++;
    if (kind !== 'review') memberIds.push(c.id); else reviewIds.push(c.id);
mrows.push({ n: c.nm || '', k: kind, pk: res.pk || '', am: typeof res.am === 'number' ? res.am : null, nx: res.n || null });
  }
  mrows.sort((x, y) => x.n.localeCompare(y.n));
await putJSON(env, 'memberlist', { at: now, rows: mrows });
const a = job.agg;
const today = aestDate(now);

  // Daily snapshot of member IDs (no names), used to work out who joined and who left.
  const snaps = (await getJSON(env, 'snaps')) || { byDate: {}, log: [] };
  const dates = Object.keys(snaps.byDate).sort();
  const prevDate = dates.filter((d) => d < today).pop();
  if (prevDate) {
    const prev = new Set(snaps.byDate[prevDate]);
    const cur = new Set(memberIds);
    let joined = 0, left = 0;
    for (const id of cur) if (!prev.has(id)) joined++;
    for (const id of prev) if (!cur.has(id)) left++;
    snaps.log = snaps.log.filter((x) => x.date !== today);
    snaps.log.push({ date: today, joined, left });
  }
  snaps.byDate[today] = memberIds;
  // Month to date: compare today's members with the last snapshot before the 1st
  // (or the first one this month), so someone who drops off and comes back is not counted twice.
  let mtd = null;
  {
    const month = today.slice(0, 7);
    const all = Object.keys(snaps.byDate).sort();
    const base = all.filter((d) => d < month + '-01').pop() || all.find((d) => d.startsWith(month) && d < today);
    if (base) {
      const was = new Set(snaps.byDate[base]);
      const cur = new Set(memberIds);
      let joined = 0, left = 0;
      for (const id of cur) if (!was.has(id)) joined++;
      for (const id of was) if (!cur.has(id)) left++;
      const rv = new Set(reviewIds); let gone = 0; for (const id of was) if (!cur.has(id) && !rv.has(id)) gone++;
      mtd = { month, base, joined, left, gone, startCount: was.size, nowCount: cur.size };
    }
  }
  for (const d of Object.keys(snaps.byDate).sort().slice(0, -120)) delete snaps.byDate[d];
  snaps.log = snaps.log.slice(-400);
  if (!snaps.since) snaps.since = today;
  await putJSON(env, 'snaps', snaps);

  const summary = {
    generatedAt: now,
    members: {
      active: counts.recurring + counts.prepaid,
      recurring: counts.recurring,
      prepaid: counts.prepaid,
      frozen: counts.frozen,
      review: counts.review,
    },
    movement: { since: snaps.since, log: snaps.log, mtd },
    joinedByMonth: a.joinedByMonth,
    leads: leadsFromAgg(a),
  };
  await putJSON(env, 'summary', summary);
  const meta = (await getJSON(env, 'meta')) || {};
  meta.lastDoneDate = today;
  meta.lastDoneAt = now;
  meta.lastError = null;
  await putJSON(env, 'meta', meta);
}

function leadsFromAgg(a) {
  return {
      months: a.months,
      addedByMonth: a.addedByMonth,
      last30: a.last30, prev30: a.prev30,
      last30Total: a.last30Total, prev30Total: a.prev30Total,
      stage30: a.stage30,
      mtd: a.mtd, prevMtd: a.prevMtd, stageMtd: a.stageMtd,
      mtdTotal: a.mtdTotal, prevMtdTotal: a.prevMtdTotal,
      mtdCurrent: a.mtdCurrent || 0, mtdJoined: a.mtdJoined || 0,
      mtdMonth: a.mtdMonth, mtdDay: a.mtdDay,
  };
}

// Leads only need the member list, not the slower per-member payment checks,
// so put them on the dashboard as soon as the list has been read.
async function publishLeadsEarly(env, job, now) {
  const summary = await getJSON(env, 'summary');
  if (!summary) return;
  summary.leads = leadsFromAgg(job.agg);
  summary.joinedByMonth = job.agg.joinedByMonth;
  summary.leadsAt = now;
  await putJSON(env, 'summary', summary);
}

// Month-to-date member movement straight from the nightly member lists.
function movementMtd(snaps, now) {
  if (!snaps || !snaps.byDate) return null;
  const today = aestDate(now), month = today.slice(0, 7);
  const all = Object.keys(snaps.byDate).sort();
  const latest = all[all.length - 1];
  if (!latest || !latest.startsWith(month)) return null;
  const base = all.filter((d) => d < month + '-01').pop() || all.find((d) => d.startsWith(month) && d < latest);
  if (!base) return null;
  const was = new Set(snaps.byDate[base]), cur = new Set(snaps.byDate[latest]);
  let joined = 0, left = 0;
  for (const id of cur) if (!was.has(id)) joined++;
  for (const id of was) if (!cur.has(id)) left++;
  return { month, base, latest, joined, left, startCount: was.size, nowCount: cur.size };
}

async function refreshClasses(env, now) {
  const from = aestDate(now);
  const to = aestDate(now + 7 * DAY);
  const rows = await cr(env, '/scheduling/class-schedule', { StoreID: STORE_ID, FromDate: from, ToDate: to });
  const list = (Array.isArray(rows) ? rows : []).map((c) => ({
    date: parseDate(c.Date) !== null ? aestDateFromUtcDay(parseDate(c.Date)) : null,
    start: c.StartTime || '',
    title: c.Title || '',
    who: [c.InstructorFirstName, (c.InstructorLastName || '').slice(0, 1)].filter(Boolean).join(' '),
    free: c.FreeSpots,
    max: c.MaxSpots,
  }));
  await putJSON(env, 'classes', { generatedAt: now, list });
}
// ClubReady gives a calendar date with no time zone. Treat it as the studio's own date.
const aestDateFromUtcDay = (utcMs) => new Date(utcMs).toISOString().slice(0, 10);

// ---------- LAZE: Leads, Appointments, Shows, Enrolments ----------
// Leads and Enrolments come from the member job. Appointments and Shows come from the
// rosters of the intro classes in the month. Only counts are stored, never names or IDs.
const LAZE_MAX_CLASSES = 22;

async function computeLaze(env, monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const rows = await cr(env, '/scheduling/class-schedule', { StoreID: STORE_ID, FromDate: monthKey + '-01', ToDate: monthKey + '-' + String(last).padStart(2, '0') });
  const intros = (Array.isArray(rows) ? rows : []).filter((c) => /intro/i.test(c.Title || '') && (c.MaxSpots - c.FreeSpots) > 0);
  const use = intros.slice(0, LAZE_MAX_CLASSES);
  const people = new Map();
  for (let i = 0; i < use.length; i += 10) {
    const batch = use.slice(i, i + 10);
    const rosters = await Promise.all(batch.map((c) => cr(env, '/scheduling/class-roster', { ClassScheduleId: c.ScheduleId, StoreID: STORE_ID })));
    for (const j of rosters) {
      for (const x of (j && Array.isArray(j.ClassRoster) ? j.ClassRoster : [])) {
        // Existing members using an intro class are not sales appointments.
        if (!(x.FirstTimeBooking === true || x.IsMember === false)) continue;
        const rec = people.get(x.UserId) || { showed: false, noShow: false };
        if (x.BookingStatusId === 5) rec.showed = true;
        else if (x.BookingStatusId === 6) rec.noShow = true;
        people.set(x.UserId, rec);
      }
    }
  }
  let shows = 0, noShows = 0;
  for (const r of people.values()) { if (r.showed) shows++; else if (r.noShow) noShows++; }
  return { appointments: people.size, shows, noShows, upcoming: people.size - shows - noShows, classes: use.length, truncated: intros.length > use.length };
}

async function maybeLaze(env, meta, now, hour, force) {
  if (!force && !(hour >= 5 && hour < 21)) return;
  const laze = (await getJSON(env, 'laze')) || { months: {} };
  const cur = aestDate(now).slice(0, 7);
  const prev = prevMonthKey(cur);
  let target = null;
  if (!laze.months[cur] || now - laze.months[cur].at > 60 * 60 * 1000) target = cur;
  else if (!laze.months[prev]) target = prev;
  if (!target) return;
  try {
    laze.months[target] = { at: now, ...(await computeLaze(env, target)) };
    await putJSON(env, 'laze', laze);
  } catch (e) {
    meta.lastError = { at: now, message: 'LASER: ' + String(e.message || e).slice(0, 180) };
    laze.months[target] = { ...(laze.months[target] || {}), at: now - 50 * 60 * 1000 }; // try again in ~10 minutes
    await putJSON(env, 'laze', laze);
    await putJSON(env, 'meta', meta);
  }
}
const prevMonthKey = (k) => { const [y, m] = k.split('-').map(Number); return m === 1 ? (y - 1) + '-12' : y + '-' + String(m - 1).padStart(2, '0'); };

async function runRefresh(env, opts = {}) {
  const now = Date.now();
  const today = aestDate(now);
  const meta = (await getJSON(env, 'meta')) || {};
  let job = await getJSON(env, 'job');
  let budget = SUBREQUEST_BUDGET;

  try {
    // Class numbers change all day, so refresh them every 30 minutes between 5am and 9pm.
    const h = aestHour(now);
    if ((opts.force || (h >= 5 && h < 21)) && (!meta.classesAt || now - meta.classesAt > 30 * 60 * 1000 || opts.force)) {
      try {
        await refreshClasses(env, now);
        meta.classesAt = now;
      } catch (e) {
        meta.lastError = { at: now, message: 'Classes: ' + String(e.message || e).slice(0, 180) };
        meta.classesAt = now; // do not hammer ClubReady if it keeps failing
      }
      budget--;
      await putJSON(env, 'meta', meta);
    }

    // Start the daily member job after 4am, or when forced.
    if (!job || job.phase === 'done') {
      const due = opts.force || meta.lastDoneDate !== today && h >= 4;
      if (!due) { await maybeLaze(env, meta, now, h, opts.force); try { await loyaltyStep(env, now); } catch (e) { meta.lastError = { at: now, message: 'Retention: ' + String(e.message || e).slice(0, 180) }; await putJSON(env, 'meta', meta); } return 'idle'; }
      job = { phase: 'users', page: 1, agg: newAgg(now), cands: [], res: {}, idx: 0, errors: 0 };
    }
    // Heartbeat: if a run is cut off by Cloudflare, the page can say so.
    meta.runStart = now; meta.runEnd = null;
    await putJSON(env, 'meta', meta);

    if (job.phase === 'users') {
      let pages = 0;
      while (budget > 0 && job.phase === 'users' && pages < USER_PAGES_PER_RUN) {
        pages++;
        const rows = await cr(env, `/club/${STORE_ID}/Users/all`, { StoreId: STORE_ID, PageSize: 500, PageNumber: job.page });
        budget--;
        const arr = Array.isArray(rows) ? rows : [];
        for (const u of arr) absorbUser(job, u, now);
        if (arr.length < 500) { job.phase = 'status'; job.idx = 0; await publishLeadsEarly(env, job, now); } else job.page++;
        if (job.page > 60) throw new Error('Member list was longer than expected');
      }
    }

    if (job.phase === 'status' && budget > 0) {
      const batch = job.cands.slice(job.idx, job.idx + budget);
      for (let i = 0; i < batch.length; i += 10) {
        const part = batch.slice(i, i + 10);
        const out = await Promise.all(part.map((c) => checkMember(env, c.id, now)));
        part.forEach((c, k) => { job.res[c.id] = out[k]; });
      }
      job.idx += batch.length;
      if (job.idx >= job.cands.length) job.phase = 'finish';
    }

    if (job.phase === 'finish') {
      await finalise(env, job, now);
      job = { phase: 'done' };
    }
    job.errors = 0;
  } catch (e) {
    meta.lastError = { at: now, message: String(e.message || e).slice(0, 200) };
    await putJSON(env, 'meta', meta);
    if (job) {
      job.errors = (job.errors || 0) + 1;
      if (job.errors > 12) job = { phase: 'done' }; // give up on this attempt, try again tomorrow
    }
  }
  if (job) await putJSON(env, 'job', job);
  if (meta.runStart === now) { const fresh = (await getJSON(env, 'meta')) || {}; fresh.runEnd = Date.now(); await putJSON(env, 'meta', fresh); }
  return job ? job.phase : 'idle';
}

// ---------- login ----------

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function isSignedIn(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/(?:^|;\s*)sd=([a-f0-9]+)/);
  if (!m || !env.DASH_PASSCODE) return false;
  return safeEqual(m[1], await hmacHex(env.DASH_PASSCODE, 'studio-dashboard-v1'));
}

const pageShell = (title, body) => `<!doctype html><html lang="en-AU"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;background:#f6f1e9;color:#3b2a20;display:grid;place-items:center;min-height:100vh;margin:0}
.box{background:#fffdf9;border:1px solid #e3d9c8;border-radius:12px;padding:28px;max-width:340px;width:calc(100% - 32px)}
input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #cdbfa8;width:100%;box-sizing:border-box;margin-top:10px}
button{background:#8a6a43;color:#fff;border-color:#8a6a43;cursor:pointer}p{color:#7a6a5c;font-size:14px}</style></head>
<body><div class="box">${body}</div></body></html>`;

const loginPage = (msg = '') => pageShell('Studio dashboard', `<h2 style="margin:0 0 6px">Studio dashboard</h2>
<p>Club Pilates Sippy Downs</p>${msg ? `<p style="color:#a33">${msg}</p>` : ''}
<form method="post" action="/login"><input type="password" name="passcode" placeholder="Passcode" autofocus autocomplete="current-password">
<button type="submit">Open</button></form>`);

// ---------- to-do list ----------

const PEOPLE = ['Anna', 'Tyson', 'Nichola', 'Simone'];

async function handleTidy(request, env) {
  const b = await request.json().catch(() => ({}));
  const text = String(b.text || '').trim().slice(0, 1500);
  if (!text) return Response.json({ text: '' });
  if (!env.AI) return Response.json({ text: text.slice(0, 300) });
  try {
    const out = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [
      { role: 'system', content: 'You turn a spoken note into a short, clear task for a Pilates studio team to-do list. Use British English. Keep every name, number, date, time, reason and action, including when someone is away or back. Start with the action, for example: Call Sarah Jones about her freeze, she is away until mid-January. Do it by Friday. Remove filler words, repetition and false starts. Write one or two short sentences, ideally under 200 characters. Do not add anything that was not said. Reply with the task text only, with no quotes or preamble.' },
      { role: 'user', content: text }], max_tokens: 160 });
    const c0 = out && out.choices && out.choices[0] && out.choices[0].message ? out.choices[0].message.content : '';
    let t = String((out && out.response) || c0 || (out && out.result && out.result.response) || '').trim();
    while (t.startsWith('"') || t.startsWith("'")) t = t.slice(1);
    while (t.endsWith('"') || t.endsWith("'")) t = t.slice(0, -1);
    if (!t || t.length > 300) t = text.slice(0, 300);
    return Response.json({ text: t });
  } catch (e) {
    return Response.json({ text: text.slice(0, 300), error: 'tidy failed: ' + String((e && e.message) || e).slice(0, 200) });
  }
}

const GR_KINDS = { partners: ['name', 'what', 'status', 'checked', 'notes'], events: ['name', 'date', 'owner', 'outcome', 'notes'], outreach: ['date', 'owner', 'what', 'leads'], ideas: ['idea', 'owner', 'status'], workshops: ['name', 'date', 'time', 'duration', 'what', 'owner', 'status', 'notes'] };
// Every workshop gets a Notice board reminder to include it in the newsletter (once per workshop).
async function wsNewsletterNotice(env, w, who) {
  if (!w || !w.date || w.nlNoticed) return false;
  const list = (await getJSON(env, 'mnotices')) || [];
  const d = new Date(w.date + 'T12:00:00Z').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  list.unshift({ id: crypto.randomUUID(), title: 'Newsletter: add the ' + (w.name || 'workshop') + ' workshop', details: '📰 Add it to the newsletter before it goes out\n📅 ' + d + (w.time ? ', ' + w.time : '') + '\n✏️ It is already in the Newsletter app preview', until: w.date, for: [], by: who || 'Dashboard', at: Date.now() });
  list.splice(60);
  await putJSON(env, 'mnotices', list);
  w.nlNoticed = Date.now();
  return true;
}
async function handleGrassroots(request, env) {
const body = await request.json().catch(() => ({}));
const g = (await getJSON(env, 'grassroots')) || {};
const kind = body.kind;
if (!GR_KINDS[kind]) return Response.json({ error: 'Unknown list' }, { status: 400 });
const list = Array.isArray(g[kind]) ? g[kind] : (kind === 'workshops' ? DEFAULT_WORKSHOPS.slice() : []);
const clean = (f) => { const o = {}; for (const k of GR_KINDS[kind]) { if (f && f[k] != null && f[k] !== '') o[k] = String(f[k]).trim().slice(0, 300); } return o; };
const who = cleanWho(body);
if (body.action === 'add') {
const f = clean(body.fields);
if (!Object.keys(f).length) return Response.json({ error: 'Add some details first' }, { status: 400 });
list.unshift({ id: crypto.randomUUID(), at: Date.now(), by: who, ...f });
list.splice(300);
if (kind === 'workshops') await wsNewsletterNotice(env, list[0], who);
} else if (body.action === 'update') {
const r = list.find((x) => x.id === body.id);
if (!r) return Response.json({ error: 'Not found' }, { status: 404 });
Object.assign(r, clean(body.fields), { upd: Date.now(), updBy: who });
} else if (body.action === 'delete') {
const i = list.findIndex((x) => x.id === body.id);
if (i >= 0) list.splice(i, 1);
} else return Response.json({ error: 'Unknown action' }, { status: 400 });
g[kind] = list;
await putJSON(env, 'grassroots', g);
return Response.json({ grassroots: g });
}
async function handleMNotices(request, env) {
const body = await request.json().catch(() => ({}));
let list = (await getJSON(env, 'mnotices')) || [];
const who = cleanWho(body);
const now = Date.now();
const old = new Date(now + 10 * 3600e3 - 14 * 86400e3).toISOString().slice(0, 10);
list = list.filter((n) => !n.until || n.until >= old);
if (body.action === 'add') {
const title = String(body.title || '').trim().slice(0, 140);
if (!title) return Response.json({ error: 'Add a headline first' }, { status: 400 });
list.unshift({ id: crypto.randomUUID(), title, details: String(body.details || '').trim().slice(0, 1500), until: /^\d{4}-\d{2}-\d{2}$/.test(body.until || '') ? body.until : '', for: (Array.isArray(body.for) ? body.for : []).filter((x) => PEOPLE.includes(x)), by: who || 'Someone', created: now, seen: {} });
list.splice(60);
} else if (body.action === 'seen') {
const n = list.find((x) => x.id === body.id);
if (n && who) { n.seen = n.seen || {}; n.seen[who] = now; }
} else if (body.action === 'delete') {
list = list.filter((x) => x.id !== body.id);
} else return Response.json({ error: 'Unknown action' }, { status: 400 });
await putJSON(env, 'mnotices', list);
return Response.json({ mnotices: list });
}
// Monthly newsletter draft: KV 'newsletter' = { 'YYYY-MM': { intro, items: { key: { off, text } }, extras: [{ id, title, text }], ideas: { id: true }, status, upd, by } }
async function handleNewsletter(request, env) {
  const body = await request.json().catch(() => ({}));
  const who = cleanWho(body);
  const month = String(body.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) return Response.json({ error: 'Unknown month' }, { status: 400 });
  const all = (await getJSON(env, 'newsletter')) || {};
  if (body.action === 'save') {
    const items = {}; for (const [k, v] of Object.entries(body.items || {}).slice(0, 80)) items[String(k).slice(0, 80)] = { off: !!(v && v.off), text: String((v && v.text) || '').slice(0, 800) };
    const extras = (Array.isArray(body.extras) ? body.extras : []).slice(0, 12).map((x) => ({ id: String(x.id || crypto.randomUUID()).slice(0, 40), title: String(x.title || '').slice(0, 120), text: String(x.text || '').slice(0, 1200) }));
    const ideas = {}; for (const [k, v] of Object.entries(body.ideas || {}).slice(0, 100)) if (v) ideas[String(k).slice(0, 40)] = true;
    all[month] = { intro: String(body.intro || '').slice(0, 2000), subject: String(body.subject || '').slice(0, 150), items, extras, ideas, status: body.status === 'ready' ? 'ready' : 'draft', upd: Date.now(), by: who || 'Someone' };
  } else return Response.json({ error: 'Unknown action' }, { status: 400 });
  for (const k of Object.keys(all)) if (k < aestDate(Date.now() - 200 * DAY).slice(0, 7)) delete all[k];
  await putJSON(env, 'newsletter', all);
  return Response.json({ ok: true, newsletter: all });
}
async function handleNlIdeas(request, env) {
  const body = await request.json().catch(() => ({}));
  let list = (await getJSON(env, 'nlideas')) || [];
  const who = cleanWho(body);
  if (body.action === 'add') {
    const text = String(body.text || '').trim().slice(0, 600);
    if (!text) return Response.json({ error: 'Type the idea first' }, { status: 400 });
    list.unshift({ id: crypto.randomUUID(), text, by: who || 'Someone', at: Date.now() });
    list.splice(100);
  } else if (body.action === 'delete') {
    list = list.filter((x) => x.id !== body.id);
  } else {
    return Response.json({ error: 'Unknown action' }, { status: 400 });
  }
  await putJSON(env, 'nlideas', list);
  return Response.json({ nlideas: list });
}

async function handleTodos(request, env) {
  const body = await request.json().catch(() => ({}));
  let list = (await getJSON(env, 'todos')) || [];
  let log = (await getJSON(env, 'todolog')) || [];
  const now = Date.now();
  const who = cleanWho(body);
  const note = (action, t, extra) => log.unshift({ at: now, who, action, id: t.id, text: String(t.text || '').slice(0, 120), ...(extra ? { detail: String(extra).slice(0, 300) } : {}) });
  if (body.action === 'add') {
    const text = String(body.text || '').trim().slice(0, 300);
    if (!text) return Response.json({ error: 'Add some text first' }, { status: 400 });
    const t = {
      id: crypto.randomUUID(), text,
      owner: OWNERS.includes(body.owner) ? body.owner : 'Anyone',
      due: /^\d{4}-\d{2}-\d{2}$/.test(body.due || '') ? body.due : '',
      notes: String(body.notes || '').trim().slice(0, 1000),
      done: false, created: now, createdBy: who, doneAt: null, doneBy: '', shared: body.shared === true,
      high: body.high === true,
    };
    list.unshift(t);
    trimTodos(list);
    note('added', t, [t.high ? 'High priority' : '', t.notes ? 'Notes: ' + t.notes : ''].filter(Boolean).join('. '));
  } else if (body.action === 'toggle') {
    const t = list.find((x) => x.id === body.id);
    if (!t) return Response.json({ error: 'Task not found' }, { status: 404 });
    t.done = !t.done;
    t.doneAt = t.done ? now : null;
    t.doneBy = t.done ? who : '';
    note(t.done ? 'completed' : 'reopened', t);
  } else if (body.action === 'delete') {
    const t = list.find((x) => x.id === body.id);
    if (!t) return Response.json({ error: 'Task not found' }, { status: 404 });
    list = list.filter((x) => x.id !== body.id);
    note('removed', t);
  } else if (body.action === 'due') {
    const t = list.find((x) => x.id === body.id);
    if (!t) return Response.json({ error: 'Task not found' }, { status: 404 });
    const nd = String(body.due || '').trim();
    if (nd && !(nd.length === 10 && !isNaN(Date.parse(nd)))) return Response.json({ error: 'Pick a date' }, { status: 400 });
    const was = t.due || '';
    t.due = nd;
    note('date changed', t, (was || 'no date') + ' to ' + (nd || 'no date'));
  } else if (body.action === 'share') {
    const t = list.find((x) => x.id === body.id);
    if (!t) return Response.json({ error: 'Task not found' }, { status: 404 });
    t.shared = !t.shared;
    note(t.shared ? 'shared with instructors' : 'unshared', t);
  } else if (body.action === 'owner') {
    const t = list.find((x) => x.id === body.id);
    if (!t) return Response.json({ error: 'Task not found' }, { status: 404 });
    if (!OWNERS.includes(body.owner)) return Response.json({ error: 'Choose who the task is for' }, { status: 400 });
    const was = t.owner;
    const hand = String(body.handover || '').trim().slice(0, 300);
    t.owner = body.owner;
    if (hand) {
      const stamp = 'Handed from ' + was + ' to ' + body.owner + (who ? ' by ' + who : '') + ': ' + hand;
      t.notes = (t.notes ? t.notes + '\n' : '') + stamp;
      t.notes = t.notes.slice(-1000);
    }
    note('reassigned', t, 'From ' + was + ' to ' + body.owner + (hand ? '. Note: ' + hand : ''));
  } else if (body.action === 'priority') {
    const t = list.find((x) => x.id === body.id);
    if (!t) return Response.json({ error: 'Task not found' }, { status: 404 });
    t.high = !t.high;
    note(t.high ? 'marked high priority' : 'removed high priority', t);
  } else if (body.action === 'notes') {
    const t = list.find((x) => x.id === body.id);
    if (!t) return Response.json({ error: 'Task not found' }, { status: 404 });
    t.notes = String(body.notes || '').trim().slice(0, 1000);
    note('notes updated', t, t.notes);
  } else {
    return Response.json({ error: 'Unknown action' }, { status: 400 });
  }
  log = log.slice(0, 1000);
  await putJSON(env, 'todos', list);
  await putJSON(env, 'todolog', log);
  return Response.json({ todos: list, log });
}

// ---------- daily checklist ----------

const DEFAULT_CHECKLIST = [{"id":"an01","text":"Check ClubReady lost members report and identify cancellations requiring follow-up","owner":"Anna","note":"","days":{"1":1,"2":1,"3":1,"4":1,"5":1}},{"id":"an02","text":"Check ClubReady member tasks and action all outstanding items","owner":"Anna","note":"","days":{"1":2,"2":2,"3":2,"4":2,"5":2}},{"id":"an03","text":"Check all new leads and the first visits report. Call and send SMS follow-ups, including anyone who attended but has not joined","owner":"Anna","note":"","days":{"1":3,"2":3,"3":3,"4":3,"5":3}},{"id":"an04","text":"Check overdue accounts and follow the past-due process","owner":"Anna","note":"Overdue payment procedure: call the member, send an SMS, issue the appropriate Gmail payment reminder and record the outcome in WorkIt/ClubReady as applicable. Unresolved accounts stay on the follow-up list.","days":{"1":4,"2":4,"3":4,"4":4,"5":4}},{"id":"an05","text":"Send the 24-hour missed-sale offer of Unlimited at $59.20 to eligible non-converters","owner":"Anna","note":"","days":{"1":5,"2":5,"3":5,"4":5,"5":5}},{"id":"an06","text":"Check and respond to emails","owner":"Anna","note":"","days":{"1":6,"2":6,"3":6,"4":6,"5":6}},{"id":"an07","text":"Check and respond to ClubReady SMS messages","owner":"Anna","note":"","days":{"1":7,"2":7,"3":7,"4":7,"5":7}},{"id":"an08","text":"Review every class from the previous day and call all no-shows","owner":"Anna","note":"","days":{"1":8,"2":8,"3":8,"4":8,"5":8}},{"id":"an09","text":"Check the ClubReady class schedule for changes, cancellations and booking issues","owner":"Anna","note":"","days":{"1":9,"2":9,"3":9,"4":9,"5":9}},{"id":"an10","text":"Update ClubReady member notes after calls, SMS and follow-ups","owner":"Anna","note":"","days":{"1":10,"2":10,"3":10,"4":10,"5":10}},{"id":"ty01","text":"Check voicemail and respond to messages or allocate follow-ups","owner":"Tyson","note":"","days":{"1":101,"2":101,"3":101,"4":101,"5":101}},{"id":"ty02","text":"Post three Instagram Stories from the studio","owner":"Tyson","note":"","days":{"1":102,"2":102,"3":102,"4":102,"5":102}},{"id":"ty03","text":"Check bathroom supplies, including toilet rolls, and studio stock","owner":"Tyson","note":"","days":{"1":103,"2":103,"3":103,"4":103,"5":103}},{"id":"ty04","text":"Restock Sippy Social coffee as required","owner":"Tyson","note":"","days":{"1":104,"2":104,"3":104,"4":104,"5":104}},{"id":"ty05","text":"Check promotional cards at local businesses","owner":"Tyson","note":"","days":{"1":105,"2":105,"3":105,"4":105,"5":105}},{"id":"ty06","text":"Check upcoming member milestones, update profile alerts, add names to whiteboard and put up milestone bags","owner":"Tyson","note":"","days":{"1":106,"2":106,"3":106,"4":106,"5":106}},{"id":"ni01","text":"Check cost per lead (CPL) and campaign performance","owner":"Nichola","note":"","days":{"1":201,"2":201,"3":201,"4":201,"5":201}},{"id":"ni02","text":"Check and respond to Meta comments and messages","owner":"Nichola","note":"","days":{"1":202,"2":202,"3":202,"4":202,"5":202}},{"id":"ni03","text":"Post class or introductory offers in relevant Facebook groups","owner":"Nichola","note":"","days":{"1":203,"2":203,"3":203,"4":203,"5":203}}];
const CHECKLIST_VER = "2026-10-30d";
async function loadChecklist(env) {
  const stored = await getJSON(env, "checklist"), ver = await getJSON(env, "checklistver");
  if (ver === CHECKLIST_VER && Array.isArray(stored)) return stored;
  const mine = Array.isArray(stored) ? stored.filter((i) => /^u/.test(String(i.id))) : []; // jobs added on the page are kept
  const items = DEFAULT_CHECKLIST.concat(mine);
  await putJSON(env, "checklist", items); await putJSON(env, "checklistver", CHECKLIST_VER);
  return items;
}

async function handleChecklist(request, env) {
  const body = await request.json().catch(() => ({}));
  const now = Date.now(), today = aestDate(now);
  const who = PEOPLE.includes(body.who) ? body.who : '';
  let items = await loadChecklist(env);
  let checks = (await getJSON(env, 'checks')) || {};
  let itemsChanged = false;
  if (body.action === 'tick') {
    if (!items.some((i) => i.id === body.id)) return Response.json({ error: 'Job not found' }, { status: 404 });
    const day = checks[today] || (checks[today] = {});
    if (day[body.id]) delete day[body.id]; else day[body.id] = { by: who, at: now };
    const keys = Object.keys(checks).sort();
    while (keys.length > 60) delete checks[keys.shift()];
  } else if (body.action === 'add') {
    const text = String(body.text || '').trim().slice(0, 200);
    const days = {};
    (Array.isArray(body.days) ? body.days : []).forEach((d) => { d = parseInt(d, 10); if (d >= 1 && d <= 6) days[d] = 1000 + items.length; });
    if (!text) return Response.json({ error: 'Add the job first' }, { status: 400 });
    if (!Object.keys(days).length) return Response.json({ error: 'Choose at least one day' }, { status: 400 });
    items.push({ id: 'u' + crypto.randomUUID().slice(0, 8), text, owner: OWNERS.includes(body.owner) ? body.owner : 'Anna', note: String(body.note || '').trim().slice(0, 500), days });
    items = items.slice(0, 150); itemsChanged = true;
  } else if (body.action === 'delete') {
    items = items.filter((i) => i.id !== body.id); itemsChanged = true;
  } else if (body.action === 'owner') {
    const it = items.find((i) => i.id === body.id);
    if (it && OWNERS.includes(body.owner)) { it.owner = body.owner; itemsChanged = true; }
  } else {
    return Response.json({ error: 'Unknown action' }, { status: 400 });
  }
  if (itemsChanged) await putJSON(env, 'checklist', items);
  await putJSON(env, 'checks', checks);
  return Response.json({ checklist: items, checks });
}

// ---------- recurring tasks ----------

const DEFAULT_RECURRING = [
  { id: "m-plan-socials", text: "Plan socials", owner: "Nichola", notes: '', freq: 'monthly', day: 1, anchor: '', dueDays: 3, paused: false },
  { id: "m-training-schedule", text: "Staff training schedule", owner: "Tyson", notes: '', freq: 'monthly', day: 1, anchor: '', dueDays: 3, paused: false },
  { id: "m-maintenance", text: "Maintenance schedule", owner: "Tyson", notes: '', freq: 'monthly', day: 1, anchor: '', dueDays: 3, paused: false },
  { id: "m-grassroots", text: "Plan grassroots", owner: "Tyson", notes: '', freq: 'monthly', day: 1, anchor: '', dueDays: 3, paused: false },
  { id: "m-newsletter", text: "Newsletter", owner: "Tyson", notes: '', freq: 'monthly', day: 15, anchor: '', dueDays: 3, paused: false },
  { id: "m-top-attendees", text: "Schedule a post: top attendees", owner: "Nichola", notes: '', freq: 'monthly', day: 15, anchor: '', dueDays: 3, paused: false },
  { id: "m-reel", text: "Create a reel of all milestones for the month", owner: "Nichola", notes: '', freq: 'monthly', day: 0, anchor: '', dueDays: 1, paused: false },
  { id: "m-audits", text: "Instructor audits", owner: "Tyson", notes: '', freq: 'monthly', day: 0, anchor: '', dueDays: 1, paused: false },
  { id: "m-long-pauses", text: "Check long pauses", owner: "Anna", notes: '', freq: 'monthly', day: 0, anchor: '', dueDays: 1, paused: false },
  { id: 'm-instructor-update', text: 'Monthly instructor update (staff newsletter)', owner: 'Tyson', notes: '', freq: 'monthly', day: 10, anchor: '', dueDays: 3, paused: false },
  { id: 'f-payroll', text: 'Run payroll', owner: 'Nichola', notes: 'Fortnightly, every second Tuesday. Last run Tue 27 Oct 2026.', freq: 'fortnightly', day: 2, anchor: '2026-11-10', dueDays: 0, paused: false },
  { id: "m-retention-review", text: "Monthly retention review", owner: "Anna", notes: "Review cancellation trends and the most common reasons for leaving. Review member retention and MIA activity. Check completion rates for all scheduled member check-ins.", freq: "monthly", day: 1, anchor: '', dueDays: 3, paused: false },
  { id: "m-sales-review", text: "Monthly intro class review", owner: "Anna", notes: "Review introductory class bookings, attendance and conversions.", freq: "monthly", day: 1, anchor: '', dueDays: 3, paused: false },
  { id: "w-report", text: "Weekly report to Nichola", owner: "Anna", notes: "Calls: total calls made and conversations completed. New leads: contacted and outstanding. Intro classes: booked, attended, no-shows. Conversions: intro attendees who became members. Cancellations: requested, processed, saved, reasons. MIA members: identified, contacted, re-engaged. Member check-ins: due, completed, overdue. Overdue payments: followed up and unresolved. Lost Member reconciliation: discrepancies found and corrected. Outstanding issues needing Tyson or Nichola.", freq: "weekly", day: 5, anchor: '', dueDays: 0, paused: false },
  { id: 'w-pif', text: 'Check paid-in-full (PIF) memberships', owner: 'Anna', notes: '', freq: 'weekly', day: 1, anchor: '', dueDays: 1, paused: false },
  { id: 'w-google-reviews', text: 'Schedule Google Review requests', owner: 'Anna', notes: '', freq: 'weekly', day: 2, anchor: '', dueDays: 1, paused: false },
  { id: 'w-lost-sheep', text: 'Run ClubReady Lost Sheep report (MIA members)', owner: 'Anna', notes: '', freq: 'weekly', day: 3, anchor: '', dueDays: 1, paused: false },
  { id: 'm-member-audit', text: 'Run full member audit and accuracy check', owner: 'Anna', notes: 'Run the full member audit report. Check that ClubReady records and tracking sheets are accurate, list any recurring operational problems and recommend improvements.', freq: 'monthly', day: 1, anchor: '', dueDays: 3, paused: false },
  { id: 'w-gbp-photo', text: 'Update Google Business Profile with a photo', owner: 'Nichola', notes: '', freq: 'weekly', day: 3, anchor: '', dueDays: 1, paused: false },
  { id: 'w-fb-cover', text: 'Review Facebook cover photo and change it if a campaign or promotion has changed', owner: 'Nichola', notes: 'As required: only change it when a campaign or promotion changes.', freq: 'weekly', day: 3, anchor: '', dueDays: 1, paused: false },
]; // the studio's monthly admin list; added once, then managed on the Recurring page
const FREQS = ['daily', 'weekly', 'fortnightly', 'monthly'];
const dayMs = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const msDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (d, n) => msDay(dayMs(d) + n * 86400000);
const dow = (d) => new Date(dayMs(d)).getUTCDay();
const lastOfMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12

// The most recent date on or before `today` that this template should have fired, or null.
function occurrence(tpl, today) {
  if (tpl.freq === 'daily') {
    const w = dow(today);
    return w === 0 ? addDays(today, -2) : w === 6 ? addDays(today, -1) : today;
  }
  if (tpl.freq === 'weekly') return addDays(today, -((dow(today) - tpl.day + 7) % 7));
  if (tpl.freq === 'fortnightly') {
    const diff = Math.round((dayMs(today) - dayMs(tpl.anchor)) / 86400000);
    if (diff < 0) return null;
    return addDays(tpl.anchor, Math.floor(diff / 14) * 14);
  }
  if (tpl.freq === 'monthly') {
    let y = +today.slice(0, 4), m = +today.slice(5, 7);
    const pick = (yy, mm) => { const last = lastOfMonth(yy, mm); const d = tpl.day === 0 ? last : Math.min(tpl.day, last); return yy + '-' + String(mm).padStart(2, '0') + '-' + String(d).padStart(2, '0'); };
    let occ = pick(y, m);
    if (occ > today) { m -= 1; if (m === 0) { m = 12; y -= 1; } occ = pick(y, m); }
    return occ;
  }
  return null;
}

function trimTodos(list) {
  while (list.length > 300) {
    let i = -1;
    for (let k = list.length - 1; k >= 0; k--) if (list[k].done) { i = k; break; }
    list.splice(i === -1 ? list.length - 1 : i, 1);
  }
  return list;
}

async function runRecurring(env, nowMs) {
  const now = nowMs || Date.now();
  if (aestHour(now) < 5) return 0;
  const today = aestDate(now);
  let recs = await getJSON(env, 'recurring');
  if (!Array.isArray(recs)) recs = [];
  let seeded = [];
  try { const p = JSON.parse((await env.STUDIO.get('recseed')) || '[]'); seeded = Array.isArray(p) ? p : (p === 1 ? DEFAULT_RECURRING.slice(0, 11).map((r) => r.id) : []); } catch (e) { seeded = []; }
  const fresh = DEFAULT_RECURRING.filter((r) => !seeded.includes(r.id)); // each starter job is added once, so removing one sticks
  if (fresh.length) {
    const have = new Set(recs.map((r) => r.id));
    for (const r of fresh) if (!have.has(r.id)) recs.push(Object.assign({ start: today, lastCreated: '', created: now }, r));
    await putJSON(env, 'recurring', recs);
    await env.STUDIO.put('recseed', JSON.stringify(DEFAULT_RECURRING.map((r) => r.id)));
  }
  if ((await env.STUDIO.get('recmig')) !== '3') { // tidy-up of overlapping jobs, 30 Oct 2026
    recs = recs.filter((r) => !['m-pif', 'm-admin-accuracy', 'm-staff-newsletter'].includes(r.id));
    const ren = { 'm-audits': 'Instructor audits', 'm-instructor-update': 'Monthly instructor update (staff newsletter)', 'm-member-audit': 'Run full member audit and accuracy check', 'w-lost-sheep': 'Run ClubReady Lost Sheep report (MIA members)' };
    for (const r of recs) if (ren[r.id]) r.text = ren[r.id];
    const ma = recs.find((r) => r.id === 'm-member-audit'); if (ma) ma.notes = 'Run the full member audit report. Check that ClubReady records and tracking sheets are accurate, list any recurring operational problems and recommend improvements.';
    await putJSON(env, 'recurring', recs); await env.STUDIO.put('recmig', '3');
  }
  const due = [];
  for (const r of recs) {
    if (r.paused) continue;
    const occ = occurrence(r, today);
    if (occ && occ >= (r.start || '') && occ > (r.lastCreated || '')) due.push([r, occ]);
  }
  if (!due.length) return 0;
  let todos = (await getJSON(env, 'todos')) || [];
  let log = (await getJSON(env, 'todolog')) || [];
  let made = 0;
  for (const [r, occ] of due) {
    r.lastCreated = occ;
    if (todos.some((t) => t.recurId === r.id && !t.done)) continue; // last one still open: do not pile up
    const t = {
      id: crypto.randomUUID(), text: r.text, owner: OWNERS.includes(r.owner) ? r.owner : 'Anyone',
      due: addDays(occ, r.dueDays || 0), notes: r.notes || '', done: false, created: now, createdBy: 'Auto', doneAt: null, doneBy: '', recurId: r.id,
    };
    todos.unshift(t);
    log.unshift({ at: now, who: 'Auto', action: 'added', id: t.id, text: t.text.slice(0, 120), detail: 'Repeating task (' + r.freq + ')' });
    made++;
  }
  trimTodos(todos);
  await putJSON(env, 'todos', todos);
  await putJSON(env, 'todolog', log.slice(0, 1000));
  await putJSON(env, 'recurring', recs);
  return made;
}

async function handleRecurring(request, env) {
  const body = await request.json().catch(() => ({}));
  let recs = (await getJSON(env, 'recurring')) || [];
  const now = Date.now(), today = aestDate(now);
  if (body.action === 'add') {
    const text = String(body.text || '').trim().slice(0, 300);
    if (!text) return Response.json({ error: 'Add the task first' }, { status: 400 });
    if (!FREQS.includes(body.freq)) return Response.json({ error: 'Choose how often' }, { status: 400 });
    let day = parseInt(body.day, 10);
    const r = { id: crypto.randomUUID(), text, owner: OWNERS.includes(body.owner) ? body.owner : 'Anyone', notes: String(body.notes || '').trim().slice(0, 1000), freq: body.freq, day: 0, anchor: '', dueDays: [0, 1, 2, 3, 7].includes(parseInt(body.dueDays, 10)) ? parseInt(body.dueDays, 10) : 0, paused: false, start: today, lastCreated: '', created: now };
    if (r.freq === 'weekly' || r.freq === 'fortnightly') {
      if (!(day >= 0 && day <= 6)) return Response.json({ error: 'Choose a day' }, { status: 400 });
      r.day = day;
      if (r.freq === 'fortnightly') { let a = today; while (dow(a) !== day) a = addDays(a, 1); r.anchor = a; }
    } else if (r.freq === 'monthly') {
      if (!(day >= 0 && day <= 28)) return Response.json({ error: 'Choose a day of the month' }, { status: 400 });
      r.day = day;
    }
    recs.push(r);
    recs = recs.slice(0, 100);
  } else if (body.action === 'delete') {
    recs = recs.filter((r) => r.id !== body.id);
  } else if (body.action === 'pause') {
    const r = recs.find((x) => x.id === body.id);
    if (r) r.paused = !r.paused;
  } else {
    return Response.json({ error: 'Unknown action' }, { status: 400 });
  }
  await putJSON(env, 'recurring', recs);
  // make today's task straight away if one is due
  await runRecurring(env, now);
  const todos = (await getJSON(env, 'todos')) || [];
  const rr = (await getJSON(env, 'recurring')) || [];
  return Response.json({ recurring: rr, todos });
}

// ---------- meetings ----------

async function handleMeetings(request, env) {
  const body = await request.json().catch(() => ({}));
  let list = (await getJSON(env, 'meetings')) || [];
  const now = Date.now();
  const who = PEOPLE.includes(body.who) ? body.who : '';
  if (body.action === 'add') {
    const title = String(body.title || '').trim().slice(0, 120) || 'Team meeting';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : aestDate(now);
    const summary = String(body.summary || '').trim().slice(0, 3000);
    if (!summary) return Response.json({ error: 'Add a short summary first' }, { status: 400 });
    const decisions = String(body.decisions || '').trim().slice(0, 2000);
    const attendees = (Array.isArray(body.attendees) ? body.attendees : []).filter((a) => PEOPLE.includes(a));
    let todos = (await getJSON(env, 'todos')) || [];
    let log = (await getJSON(env, 'todolog')) || [];
    const id = crypto.randomUUID();
    const actions = [];
    for (const a of (Array.isArray(body.actions) ? body.actions : []).slice(0, 15)) {
      const text = String((a && a.text) || '').trim().slice(0, 300);
      if (!text) continue;
      const t = {
        id: crypto.randomUUID(), text,
        owner: OWNERS.includes(a.owner) ? a.owner : 'Anyone',
        due: /^\d{4}-\d{2}-\d{2}$/.test(a.due || '') ? a.due : '',
        notes: 'From meeting: ' + title + ' (' + date + ')',
        done: false, created: now, createdBy: who, doneAt: null, doneBy: '', meetingId: id,
      };
      todos.unshift(t);
      log.unshift({ at: now, who, action: 'added', id: t.id, text: t.text.slice(0, 120), detail: 'From meeting: ' + title });
      actions.push({ taskId: t.id, text, owner: t.owner, due: t.due });
    }
    trimTodos(todos);
    log = log.slice(0, 1000);
    list.unshift({ id, date, title, attendees, summary, decisions, actions, created: now, createdBy: who });
    list = list.slice(0, 200);
    await putJSON(env, 'todos', todos);
    await putJSON(env, 'todolog', log);
    await putJSON(env, 'meetings', list);
    return Response.json({ meetings: list, todos, log });
  } else if (body.action === 'delete') {
    list = list.filter((m) => m.id !== body.id); // tasks already created stay on the to-do list
    await putJSON(env, 'meetings', list);
    return Response.json({ meetings: list });
  }
  return Response.json({ error: 'Unknown action' }, { status: 400 });
}

// ---------- useful links ----------
const DEFAULT_LINKS = [
  { id: 'merch', label: 'Club Pilates merchandise store', url: 'https://shop.boutiquefitnessstudios.com.au/', note: 'Official store', added: 0 },
  { id: 'intro', label: 'Intro class booking link', url: 'https://tinyurl.com/Club-Pilates-Sippy', note: 'Link for the intro class', added: 0 },
];

async function handleLinks(request, env) {
  const body = await request.json().catch(() => ({}));
  let list = await getJSON(env, 'links');
  if (!Array.isArray(list)) list = DEFAULT_LINKS.slice();
  if (body.action === 'add') {
    const label = String(body.label || '').trim().slice(0, 80);
    let url = String(body.url || '').trim();
    if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url;
    let ok = false;
    try { const u = new URL(url); ok = u.protocol === 'https:' || u.protocol === 'http:'; url = u.toString(); } catch (e) { ok = false; }
    if (!label || !ok) return Response.json({ error: 'Add a name and a web address' }, { status: 400 });
    list.push({ id: crypto.randomUUID(), label, url, note: String(body.note || '').trim().slice(0, 120), added: Date.now() });
    list = list.slice(0, 50);
  } else if (body.action === 'delete') {
    list = list.filter((l) => l.id !== body.id);
  } else {
    return Response.json({ error: 'Unknown action' }, { status: 400 });
  }
  await putJSON(env, 'links', list);
  return Response.json({ links: list });
}

// ---------- the page ----------

const DASHBOARD_HTML = `<!doctype html><html lang="en-AU"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Studio dashboard</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
:root{--bg:#f6f1e9;--card:#fffdf9;--line:#e3d9c8;--ink:#3b2a20;--mute:#7a6a5c;--accent:#8a6a43;--ok:#4d7a4d;--warn:#b0701f;--bad:#a33a2e;--t-people:#6f8f6a;--t-leads:#b5703f;--t-studio:#5f7f95;--t-tasks:#8a6a43;--t-meet:#8a7396;--t-links:#a69888;--o-Anna:#b5703f;--o-Tyson:#5f7f95;--o-Nichola:#6f8f6a;--o-Simone:#8a7396;--o-Anyone:#8a7f74}
@media (prefers-color-scheme:dark){:root{--bg:#1c1713;--card:#251f1a;--line:#3a3128;--ink:#efe6d8;--mute:#a69888;--accent:#c79a63;--ok:#8fbf8f;--warn:#e0a85a;--bad:#e07b6d;--t-people:#8fb48a;--t-leads:#d79a68;--t-studio:#86a9bf;--t-tasks:#c79a63;--t-meet:#b39cc2;--t-links:#7d7164;--o-Anna:#d79a68;--o-Tyson:#86a9bf;--o-Nichola:#8fb48a;--o-Simone:#b39cc2;--o-Anyone:#a69888}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:Poppins,system-ui,sans-serif;font-weight:400;line-height:1.5}
header{padding:20px 16px 4px;max-width:1100px;margin:0 auto;display:flex;flex-wrap:wrap;gap:8px 16px;align-items:baseline;justify-content:space-between}
h1{font-size:20px;font-weight:500;margin:0}h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;font-weight:500;color:var(--mute);margin:0 0 10px}
.sub{color:var(--mute);font-size:13px}main{max-width:1100px;margin:0 auto;padding:12px 16px 40px;display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}.wide{grid-column:1/-1}
.big{font-size:44px;font-weight:300;line-height:1.1}.row{display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px solid var(--line);font-size:14px}
.row:last-child{border-bottom:0}.mute{color:var(--mute)}.note{font-size:12px;color:var(--mute);margin-top:10px}
.up{color:var(--ok)}.down{color:var(--bad)}.warn{color:var(--warn)}.blank{color:var(--mute)}
.bars{display:flex;gap:6px;align-items:flex-end;height:70px;margin:10px 0 2px}.bar{flex:1;background:var(--accent);opacity:.8;border-radius:3px 3px 0 0;min-height:2px;position:relative}
.bar span{position:absolute;top:-16px;left:0;right:0;text-align:center;font-size:11px;color:var(--mute)}.lbl{display:flex;gap:6px;font-size:11px;color:var(--mute)}.lbl div{flex:1;text-align:center}
button,select,input,textarea{font:inherit;font-size:14px}button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:8px 14px;cursor:pointer}
button.ghost{background:transparent;color:var(--mute);border:1px solid var(--line)}input[type=text],input[type=date],select{padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)}
.todo{display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-bottom:1px solid var(--line)}.todo .body{flex:1;min-width:0}.todo .t{word-break:break-word}.todo.done .t{text-decoration:line-through;color:var(--mute)}
.tcols{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;margin-top:10px}.tcol{border:1px solid var(--line);border-radius:12px;padding:10px 12px;background:var(--bg);min-width:0}.tcol.mine{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}.tch{display:flex;justify-content:space-between;align-items:baseline;gap:8px;border-bottom:2px solid var(--line);padding-bottom:6px}.tch h3{margin:0;font-size:16px;font-weight:500}.tcol .todo{flex-wrap:wrap}.tcol .todo .body{flex:1 1 200px}.acts{display:grid;gap:6px}.tcol .acts{display:flex;flex-wrap:wrap;gap:6px;width:100%;padding-left:24px}.tcol .acts button{padding:4px 10px;font-size:12px}.tdone summary{cursor:pointer;color:var(--mute);font-size:13px;padding:8px 0}.todo .meta{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0}.todo textarea{width:100%;margin-top:4px;min-height:34px;resize:vertical;font:inherit;font-size:13px;padding:6px 8px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)}
.add{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}.add input[type=text]{flex:1;min-width:200px}.add .notesin{flex-basis:100%}.who{display:flex;gap:8px;align-items:center;margin-bottom:10px;font-size:13px;color:var(--mute)}
.laze{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:12px;margin:6px 0 4px}.laze .k{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--mute)}.laze .n{font-size:38px;font-weight:300;line-height:1.15}
.lk{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--line)}.lk a{color:var(--accent);font-weight:500;word-break:break-word}.lk .nt{font-size:12px;color:var(--mute)}.linkadd{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}.linkadd input[type=text]{flex:1;min-width:160px}
.ta{width:100%;min-height:84px;resize:vertical;font:inherit;font-size:14px;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);margin:4px 0 10px}.lblx{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--mute)}
.chk{display:flex;gap:14px;flex-wrap:wrap;margin:6px 0 10px;font-size:14px}.chk label{display:flex;gap:6px;align-items:center}.arow{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}.arow input[type=text]{flex:1;min-width:180px}
.pre{white-space:pre-wrap;word-break:break-word}
.card{border-top:3px solid var(--tc,var(--line))}.t-people{--tc:var(--t-people)}.t-leads{--tc:var(--t-leads)}.t-studio{--tc:var(--t-studio)}.t-tasks{--tc:var(--t-tasks)}.t-meet{--tc:var(--t-meet)}.t-links{--tc:var(--t-links)}
.pill.own{color:var(--oc);border-color:var(--oc);background:color-mix(in srgb,var(--oc) 12%,transparent)}.o-Anna{--oc:var(--o-Anna)}.o-Tyson{--oc:var(--o-Tyson)}.o-Nichola{--oc:var(--o-Nichola)}.o-Simone{--oc:var(--o-Simone)}.o-Anyone{--oc:var(--o-Anyone)}
.todo{border-left:3px solid transparent;padding-left:10px}.todo.od{border-left-color:var(--bad)}.todo.dt{border-left-color:var(--warn)}.todo.done{opacity:.75}.todo.hi{border-left:5px solid var(--bad);background:color-mix(in srgb,var(--bad) 6%,transparent)}.pill.hi{color:#fff;background:var(--bad);border-color:var(--bad);font-weight:500}.todo select.own{font-size:12px;padding:3px 8px;border-radius:99px;width:auto}.hilbl{display:flex;gap:6px;align-items:center;font-size:13px;color:var(--bad)}
.stack{display:flex;height:10px;border-radius:99px;overflow:hidden;margin:10px 0 4px;background:var(--line)}.stack div{height:100%}.leg{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:12px;color:var(--mute)}.leg i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px;vertical-align:baseline}
.meter{height:8px;border-radius:99px;background:var(--line);overflow:hidden;margin:6px 0 2px}.meter div{height:100%;border-radius:99px}
.chip{display:inline-block;font-size:11px;padding:2px 9px;border-radius:99px;margin-left:8px;vertical-align:middle;color:var(--c);border:1px solid var(--c);background:color-mix(in srgb,var(--c) 12%,transparent)}.chip.g{--c:var(--ok)}.chip.a{--c:var(--warn)}.chip.r{--c:var(--bad)}
.k-L{color:var(--t-leads)}.k-A{color:var(--t-studio)}.k-S{color:var(--t-people)}.k-E{color:var(--t-tasks)}
.ck{display:flex;gap:10px;align-items:flex-start;padding:7px 0;border-bottom:1px solid var(--line)}.ck:last-child{border-bottom:0}.ck .body{flex:1;min-width:0}.ck .t{word-break:break-word}.ck.done .t{text-decoration:line-through;color:var(--mute)}.ck .nt{font-size:12px;color:var(--mute)}.ck .meta{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.glance .ghead{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap}.gmore{color:var(--accent);text-decoration:none;font-weight:500}.ggrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:10px}.gl{display:block;background:var(--bg);border-radius:12px;padding:14px 16px;color:inherit;text-decoration:none;min-width:0}.gn{font-size:34px;line-height:1.1;margin-bottom:6px;font-variant-numeric:tabular-nums}.gl1{font-weight:500}.gl2{color:var(--mute);font-size:13px;margin-top:2px}.gfoot{color:var(--mute);font-size:13px;margin-top:12px}details.mg summary{cursor:pointer;color:var(--accent);font-weight:500;margin:6px 0}.tabs{display:flex;gap:8px;flex-wrap:wrap}.tabs button.on{background:var(--accent);color:#fff;border-color:var(--accent)}
.hrow{display:grid;grid-template-columns:150px 1fr;gap:4px 12px;padding:8px 0;border-bottom:1px solid var(--line);font-size:14px}.hrow .when{color:var(--mute);font-size:13px}.hrow .what{min-width:0;word-break:break-word}
@media(max-width:560px){.hrow{grid-template-columns:1fr}}
.pill{font-size:11px;padding:2px 8px;border-radius:99px;border:1px solid var(--line);color:var(--mute);white-space:nowrap}
.cls{display:grid;grid-template-columns:62px 1fr auto;gap:8px;padding:5px 0;border-bottom:1px solid var(--line);font-size:14px}.cls:last-child{border-bottom:0}
.big2{font-size:18px;font-weight:600;letter-spacing:0;text-transform:none;color:var(--ink);margin:0 0 14px}
.apps{display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));gap:20px 8px}
.app{position:relative;display:flex;flex-direction:column;align-items:center;gap:7px;text-decoration:none;color:var(--ink);font-size:12.5px;font-weight:500;text-align:center;line-height:1.25;-webkit-tap-highlight-color:transparent}
.app .ic{width:60px;height:60px;border-radius:17px;display:grid;place-items:center;box-shadow:0 3px 8px rgba(30,50,80,.18);transition:transform .15s}
.app:active .ic,.app:hover .ic{transform:scale(.96)}
.ic-svg svg{width:28px;height:28px;fill:none;stroke:#fff;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;display:block}
.app .bd{position:absolute;top:-6px;left:calc(50% + 18px);background:#D93A2B;color:#fff;font-size:11px;font-weight:600;min-width:21px;height:21px;border-radius:11px;display:grid;place-items:center;padding:0 6px;box-shadow:0 0 0 2px var(--card)}
.hcard{border-top:3px solid #3F6FAE}
.nbox{border-top:3px solid #3F6FAE}.nhead{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:12px}
.nlist{display:grid;gap:8px}
.ncard{position:relative;background:#F2F7FC;border:1px solid #D3E2F3;border-left:4px solid #87BEC3;border-radius:10px;padding:10px 12px;color:#2F4A6B}
.ncard.new{background:#E1ECF8;border-color:#BBD2EE;border-left-color:#3F6FAE}
.ntag{position:absolute;top:9px;right:10px;background:#5C8CC9;color:#fff;font-size:11px;font-weight:600;padding:1px 9px;border-radius:99px}
.nh{font-weight:600;font-size:15px;color:#2F4A6B;padding-right:46px;line-height:1.35}
.nb{margin-top:5px;display:grid;gap:2px}.nbl{display:flex;font-weight:500;font-size:14px;line-height:1.4;color:#2F4A6B}.nbl .ne{flex:0 0 20px}.nbl .nt{flex:1;min-width:0;word-break:break-word}
.nmeta{font-size:12px;font-weight:500;color:#5A7290;margin-top:7px}
.nacts{display:flex;gap:6px;margin-top:7px}.nacts button.nbtn{background:#3F6FAE;padding:4px 12px;font-size:12px}.ncard button.ghost{color:#5A7290;border-color:#BBD2EE}
.backbar{display:flex;align-items:center;gap:14px;padding:10px 16px}.backbar .big2{margin:0}
#main.sec .card{border-top:5px solid var(--sec)!important}#main.sec .backbar{background:var(--sec);border-color:var(--sec)}#main.sec .backbar .big2{color:#fff}#main.sec .backbar .ghost{background:rgba(255,255,255,.18);color:#fff;border-color:rgba(255,255,255,.5)}#main.sec .card>h2:first-child{color:var(--sec)}
.mtbl{width:100%;border-collapse:collapse;font-size:14px;min-width:560px}.mtbl th{text-align:left;font-size:12px;color:var(--mute);font-weight:500;border-bottom:1px solid var(--line);padding:6px 8px}.mtbl td{padding:7px 8px;border-bottom:1px solid var(--line)}
.mst{font-size:11px;padding:2px 9px;border-radius:99px;border:1px solid currentColor;white-space:nowrap}.mst.k-recurring{color:var(--ok)}.mst.k-prepaid{color:var(--t-studio)}.mst.k-frozen{color:var(--warn)}.mst.k-review{color:var(--bad)}
</style></head><body>
<div style="display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;background:#2B2421;padding:10px 16px;margin:0 0 12px;border-radius:12px;font:500 14px Poppins,system-ui,sans-serif"><a href="https://command-centre.nichola-b57.workers.dev/" target="_self" style="color:#fff;text-decoration:none">&#8592; Back to Command Centre</a><a href="https://claude.ai/artifact/WiM4Qjb1PXZ1kqqbdYEsqd" target="_blank" rel="noopener" style="color:#2B2421;background:#FFE14D;text-decoration:none;padding:5px 12px;border-radius:99px;font-weight:600">Sales strategy &#8599;</a></div>
<header><div><h1>Club Pilates Sippy Downs</h1><div class="sub" id="status">Loading...</div></div>
<div class="tabs"><button class="ghost" id="navDash">Home</button><button class="ghost" id="navMeet">Meetings</button><button class="ghost" id="navRec">Recurring</button><button class="ghost" id="navInstr">Instructors</button><button class="ghost" id="navHist">To-do history</button><button class="ghost" id="refresh">Refresh now</button></div></header>
<main id="main"></main>
<script>
const $=(t,a={},...k)=>{const e=document.createElement(t);for(const[x,v]of Object.entries(a)){if(x==='class')e.className=v;else if(x.startsWith('on'))e.addEventListener(x.slice(2),v);else e.setAttribute(x,v)}for(const c of k.flat())if(c!=null)e.append(c.nodeType?c:document.createTextNode(c));return e};
const fmtT=ms=>ms?new Intl.DateTimeFormat('en-AU',{timeZone:'Australia/Brisbane',weekday:'short',day:'numeric',month:'short',hour:'numeric',minute:'2-digit'}).format(new Date(ms)):'';
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const monLabel=k=>MON[+k.slice(5,7)-1];
const dash='\\u2014';
function clockMins(s){const m=/(\\d{1,2}):(\\d{2})(?::\\d{2})?\\s*([AaPp])?/.exec(s||'');if(!m)return 0;let h=+m[1];const ap=(m[3]||'').toLowerCase();if(ap==='p'&&h<12)h+=12;if(ap==='a'&&h===12)h=0;return h*60+ +m[2]}
function fmtClock(s){if(!/(\\d{1,2}):(\\d{2})/.test(s||''))return s||'';const t=clockMins(s),h=Math.floor(t/60),ap=h>=12?'pm':'am';return (h%12||12)+':'+String(t%60).padStart(2,'0')+ap}
function src(text,ts){return $('div',{class:'note'},'Source: '+text+(ts?'. Fetched '+fmtT(ts)+'.':'. No data yet.'))}
function blankPanel(title,why){return $('div',{class:'card'},$('h2',{},title),$('div',{class:'big blank'},dash),$('div',{class:'note'},why))}

function ownerPill(o,pre){return $('span',{class:'pill own o-'+(['Anna','Tyson','Nichola','Simone'].includes(o)?o:'Anyone')},(pre||'')+o)}
function tone(p,g,a){return p>=g?'g':(p>=a?'a':'r')}
function membersCard(s){
  if(!s)return blankPanel('Members','No data yet. The first refresh runs overnight, or press Refresh now.');
  const m=s.members;
  const tot=Math.max(1,m.recurring+m.prepaid+m.frozen+m.review),seg=(n,c)=>$('div',{style:'width:'+(n/tot*100)+'%;background:'+c});
  const dot=(c,t)=>$('span',{},$('i',{style:'background:'+c}),t);
  return $('div',{class:'card t-people'},$('h2',{},'Members'),$('div',{class:'big'},String(m.active)),$('div',{class:'mute'},'active members'),
    $('div',{class:'stack'},seg(m.recurring,'var(--t-people)'),seg(m.prepaid,'var(--t-studio)'),seg(m.frozen,'var(--t-links)'),seg(m.review,'var(--warn)')),
    $('div',{class:'leg'},dot('var(--t-people)','Recurring'),dot('var(--t-studio)','Paid up front'),dot('var(--t-links)','Frozen'),dot('var(--warn)','Needs a look')),
    $('div',{style:'margin-top:10px'}),
    $('div',{class:'row'},$('span',{},'On recurring invoices'),$('span',{},String(m.recurring))),
    $('div',{class:'row'},$('span',{},'Paid up front (PIF)'),$('span',{},String(m.prepaid))),
    $('div',{class:'row'},$('span',{},'Frozen (paused)'),$('span',{},String(m.frozen))),
    $('div',{class:'row'},$('span',{},'Needs a look (no invoice ahead, nothing recent)'),$('span',{class:m.review?'warn':'up'},String(m.review))),
    $('div',{class:'note'},'Active means a recurring invoice ahead, a payment in the last 14 days, or a paid-up-front plan that has not run out. The ClubReady end date is ignored.'),
    src('ClubReady API',s.generatedAt));
}

function movementCard(s){
  if(!s)return blankPanel('Net member movement','No data yet.');
  const log=(s.movement&&s.movement.log)||[];const thisMonth=new Date(Date.now()+10*3600e3).toISOString().slice(0,7);
  const mine=log.filter(x=>x.date.startsWith(thisMonth));let j=mine.reduce((a,x)=>a+x.joined,0),l=mine.reduce((a,x)=>a+x.left,0);
  const mt=s.movement&&s.movement.mtd&&s.movement.mtd.month===thisMonth?s.movement.mtd:null;if(mt){j=mt.joined;l=mt.left}
  const rows=[];
  if(log.length||mt){rows.push($('div',{class:'big '+(j-l>=0?'up':'down')},(j-l>0?'+':'')+(j-l)),$('div',{class:'mute'},'net month to date'+(mt?' ('+mt.startCount+' active at the start, '+mt.nowCount+' now)':'')),$('div',{style:'margin-top:10px'}),
    $('div',{class:'row'},$('span',{},'New or back on the active list'),$('span',{},String(j))),$('div',{class:'row'},$('span',{},'Off the active list (left, frozen or needs a look)'),$('span',{},String(l))))}
  else rows.push($('div',{class:'big blank'},dash),$('div',{class:'mute'},'Counting starts today. First figures tomorrow.'));
  rows.push($('div',{style:'margin-top:12px'},$('h2',{},'Joined by month (ClubReady join dates, approximate)')));
  const keys=s.leads.months;const max=Math.max(1,...keys.map(k=>s.joinedByMonth[k]||0));
  rows.push($('div',{class:'bars'},keys.map(k=>$('div',{class:'bar',style:'height:'+Math.round(((s.joinedByMonth[k]||0)/max)*100)+'%'},$('span',{},String(s.joinedByMonth[k]||0))))),$('div',{class:'lbl'},keys.map(k=>$('div',{},monLabel(k)))));
  rows.push($('div',{class:'note'},(mt?'Month to date compares today\\'s active members with the list at the start of the month ('+mt.base+'), so someone who drops off and comes back in the same month is not counted twice. ':'Net movement is worked out each night by comparing the list of current members with the night before. ')+'The bars use ClubReady join dates, so they only count brand-new memberships, not people coming back from a freeze or a late payment.'),src('ClubReady API',s.generatedAt));
  return $('div',{class:'card t-people'},$('h2',{},'Net member movement'),rows);
}

function leadsCard(s){
  if(!s)return blankPanel('New leads','No data yet.');
  const L0=s.leads,cm=new Date(Date.now()+10*3600e3).toISOString().slice(0,7);
  if(L0.mtdMonth===cm){
    const k2=Object.keys(Object.assign({},L0.mtd,L0.prevMtd)).sort((a,b)=>(L0.mtd[b]||0)-(L0.mtd[a]||0));
    const d2=L0.mtdTotal-L0.prevMtdTotal,p2=L0.prevMtdTotal?Math.round(d2/L0.prevMtdTotal*100):null;
    const hasCur=typeof L0.mtdCurrent==='number';
    return $('div',{class:'card t-leads'},$('h2',{},'New leads, month to date'),$('div',{class:'big'},String(hasCur?L0.mtdCurrent:L0.mtdTotal)),
      hasCur?$('div',{class:'mute'},'current leads added this month (matches ClubReady\\'s Leads Added report, Current Leads)'):null,
      hasCur&&L0.mtdJoined?$('div',{class:'row'},$('span',{},'Plus already joined as members'),$('span',{class:'up'},String(L0.mtdJoined))):null,
      hasCur?$('div',{class:'row'},$('span',{},'Everyone added this month'),$('span',{},String(L0.mtdTotal))):null,
      $('div',{class:d2>=0?'up':'down'},(d2>0?'+':'')+d2+(p2!==null?' ('+(p2>0?'+':'')+p2+'%)':'')+' everyone added, on the same days last month ('+L0.prevMtdTotal+' by day '+L0.mtdDay+')'),
      $('div',{style:'margin-top:10px'}),
      k2.map(k=>$('div',{class:'row'},$('span',{},k),$('span',{},(L0.mtd[k]||0)+' ',$('span',{class:'mute'},'(was '+(L0.prevMtd[k]||0)+')')))),
      $('div',{class:'note'},'The big number leaves out leads who have already joined, the same as ClubReady\\'s Current Leads view, so it can drop as people sign up. The comparison and sources use everyone added, so conversions do not make this month look worse. Sources are grouped from the ClubReady referral type; the Meta group is any source containing Facebook, Instagram or FFM Social.'),
      src('ClubReady API',s.leadsAt&&s.leadsAt>s.generatedAt?s.leadsAt:s.generatedAt));
  }
  const L=s.leads,keys=Object.keys(Object.assign({},L.last30,L.prev30)).sort((a,b)=>(L.last30[b]||0)-(L.last30[a]||0));
  const d=L.last30Total-L.prev30Total,pct=L.prev30Total?Math.round(d/L.prev30Total*100):null;
  const meta='Meta (Facebook and Instagram)';
  return $('div',{class:'card t-leads'},$('h2',{},'New leads, last 30 days'),$('div',{class:'big'},String(L.last30Total)),
    $('div',{class:d>=0?'up':'down'},(d>0?'+':'')+d+(pct!==null?' ('+(pct>0?'+':'')+pct+'%)':'')+' on the 30 days before ('+L.prev30Total+')'),
    $('div',{style:'margin-top:10px'}),
    keys.map(k=>$('div',{class:'row'},$('span',{},k),$('span',{},(L.last30[k]||0)+' ',$('span',{class:'mute'},'(was '+(L.prev30[k]||0)+')')))),
    $('div',{class:'note'},'Counts everyone added to ClubReady in the period. Sources are grouped from the ClubReady referral type; the Meta group is any source containing Facebook, Instagram or FFM Social.'),
    src('ClubReady API',s.generatedAt));
}

function stageCard(s){
  if(!s)return blankPanel('Where this month\\'s leads are now','No data yet.');
  const cm=new Date(Date.now()+10*3600e3).toISOString().slice(0,7),isM=s.leads.mtdMonth===cm&&s.leads.stageMtd;
  const st=isM?s.leads.stageMtd:s.leads.stage30,keys=Object.keys(st).sort((a,b)=>st[b]-st[a]);
  return $('div',{class:'card t-leads'},$('h2',{},isM?'Where this month\\'s leads are now':'Where the last 30 days of leads are now'),keys.map(k=>$('div',{class:'row'},$('span',{},k),$('span',{},String(st[k])))),src('ClubReady API (current lead status)',s.generatedAt));
}

function classesCard(c){
  if(!c)return blankPanel('Classes','No data yet.');
  const today=new Date(Date.now()+10*3600e3).toISOString().slice(0,10);const tomorrow=new Date(Date.now()+34*3600e3).toISOString().slice(0,10);
  const wk=c.list.filter(x=>x.max>0),booked=wk.reduce((a,x)=>a+(x.max-x.free),0),total=wk.reduce((a,x)=>a+x.max,0);
  const td=c.list.filter(x=>x.date===today).sort((a,b)=>clockMins(a.start)-clockMins(b.start));
  const quiet=c.list.filter(x=>(x.date===today||x.date===tomorrow)&&x.max>0&&x.free/x.max>=0.6);
  const bp=total?Math.round(booked/total*100):0,bt=tone(bp,70,50),bc={g:'var(--ok)',a:'var(--warn)',r:'var(--bad)'}[bt];
  return $('div',{class:'card t-studio'},$('h2',{},'Studio today'),
    $('div',{class:'row'},$('span',{},'Booked, next 7 days'),$('span',{},total?booked+' of '+total+' ('+bp+'%)':dash,total?$('span',{class:'chip '+bt},bt==='g'?'healthy':bt==='a'?'watch':'low'):null)),
    total?$('div',{class:'meter'},$('div',{style:'width:'+bp+'%;background:'+bc})):null,
    $('div',{class:'row'},$('span',{},'Quiet classes today or tomorrow (60%+ free)'),$('span',{class:quiet.length?'warn':'up'},String(quiet.length))),
    $('div',{style:'margin-top:8px'}),
    td.length?td.map(x=>$('div',{class:'cls'},$('span',{class:'mute'},fmtClock(x.start)),$('span',{},x.title+(x.who?' ('+x.who+')':'')),$('span',{class:x.max&&x.free/x.max>=0.6?'warn':(x.max&&x.free/x.max<=0.2?'up':'')},x.max?(x.max-x.free)+'/'+x.max:dash))):$('div',{class:'mute'},'No classes found for today.'),
    src('ClubReady API (class schedule)',c.generatedAt));
}

const fmtD=ms=>ms?new Intl.DateTimeFormat('en-AU',{timeZone:'Australia/Brisbane',weekday:'short',day:'numeric',month:'short'}).format(new Date(ms)):'';
const fmtDay=d=>d?new Intl.DateTimeFormat('en-AU',{timeZone:'UTC',weekday:'short',day:'numeric',month:'short'}).format(new Date(d+'T12:00:00Z')):'';
const todayAEST=()=>new Date(Date.now()+10*3600e3).toISOString().slice(0,10);
const HOT=/#hot\\s*-?\\s*leads?/i;
let curWho='';let addMsg='';
const getWho=()=>{if(curWho)return curWho;try{return localStorage.getItem('sdwho')||''}catch(e){return ''}};
const setWho=v=>{curWho=v;try{localStorage.setItem('sdwho',v)}catch(e){}};
let D={todos:[],todolog:[],laze:null,links:[],meetings:[],recurring:[],checklist:[],checks:{}};
const hotOpen=()=>D.todos.filter(t=>!t.done&&HOT.test((t.text||'')+' '+(t.notes||''))).sort((a,b)=>(a.due||'9999').localeCompare(b.due||'9999'));
const dueCount=()=>hotOpen().filter(t=>t.due&&t.due<=todayAEST()).length;
async function postTodo(b){
  const r=await fetch('/api/todos',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});
  if(r.ok){const j=await r.json();D.todos=j.todos;D.todolog=j.log||D.todolog;render();return true}
  let m='Something went wrong';try{m=(await r.json()).error||m}catch(e){}alert(m);return false}

function hotLeadsCard(){
  const hot=hotOpen(),today=todayAEST();
  const rows=hot.map(t=>{
    const name=(t.text||'').replace(HOT,'').replace(/\\s+/g,' ').trim()||t.text;
    let when,cls='mute';
    if(!t.due){when='no follow-up date';cls='warn'}
    else if(t.due<today){when='overdue, was '+fmtDay(t.due);cls='down'}
    else if(t.due===today){when='follow up today';cls='warn'}
    else when='follow up '+fmtDay(t.due);
    const nt=(t.notes||'').replace(HOT,'').trim();
    return $('div',{class:'todo'},
      $('input',{type:'checkbox',title:'Tick when followed up',onchange:()=>postTodo({action:'toggle',id:t.id})}),
      $('div',{class:'body'},$('div',{class:'t'},name),
        $('div',{class:'meta'},t.high?$('span',{class:'pill hi'},'High priority'):null,ownerPill(t.owner,'For '),$('span',{class:'pill '+cls,style:cls==='down'?'color:var(--bad);border-color:var(--bad)':cls==='warn'?'color:var(--warn);border-color:var(--warn)':''},when)),
        nt?$('div',{class:'note'},nt):null))});
  const due=dueCount();
  return $('div',{class:'card t-leads'},$('h2',{},'Hot leads'),
    $('div',{class:'big '+(due?'warn':'')},String(hot.length)),
    $('div',{class:due?'warn':'mute'},hot.length?(due?due+' to follow up today or overdue':'open hot leads, none due yet'):'No hot leads. Add a task with #hotlead and a follow-up date.'),
    $('div',{style:'margin-top:10px'}),rows,
    $('div',{class:'note'},'Any open task with #hotlead in it appears here, soonest follow-up first. Tick it when followed up. Full names are fine, but never phone numbers, emails or health details. Those stay in ClubReady.'));
}

function voiceBtn(input,owner,notesIn,add){
  const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  const b=$('button',{type:'button',class:'ghost',title:'Speak a task. It saves when you stop talking.',style:'font-weight:700'},'Voice note');
  if(!SR){b.onclick=()=>{input.focus();alert('Tap the task box, then use the microphone on your phone keyboard to speak.')};return b}
  let rec=null,said='';
  const reset=()=>{b.textContent='Voice note';b.style.background='';b.style.color='';b.style.borderColor='';b.disabled=false};
  b.onclick=()=>{
    if(rec){rec.stop();return}
    said='';rec=new SR();rec.lang='en-AU';rec.interimResults=true;rec.continuous=false;
    if(owner.value==='Anyone')owner.value='Anna';
    b.textContent='Listening... tap to stop';b.style.background='#E8461E';b.style.color='#fff';b.style.borderColor='#E8461E';
    rec.onresult=e=>{let t='';for(let i=0;i<e.results.length;i++)t+=e.results[i][0].transcript;said=t.trim();input.value=said.slice(0,300)};
    rec.onerror=e=>{if(e.error==='not-allowed'||e.error==='service-not-allowed')alert('Allow the microphone for this page in your browser settings, then try again.')};
    rec.onend=async()=>{rec=null;
      if(!said){reset();return}
      b.textContent='Saving...';b.disabled=true;
      try{const r=await fetch('/api/tidy',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:said})});const j=await r.json();if(j&&j.text)input.value=j.text}catch(err){}
      if(input.value.trim()!==said)notesIn.value=(notesIn.value?notesIn.value+' ':'')+'Spoken: '+said.slice(0,900);
      try{await add()}catch(err){}
      reset()};
    try{rec.start()}catch(err){rec=null;reset()}
  };
  return b;
}
function nlCard(){
  const input=$('input',{type:'text',placeholder:'Drop a newsletter idea or a bit of information',maxlength:'600'});
  const send=async b=>{const r=await fetch('/api/nlideas',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});const j=await r.json().catch(()=>({}));if(r.ok){D.nlideas=j.nlideas||[];render()}else alert(j.error||'Something went wrong')};
  const add=()=>{if(input.value.trim())send({action:'add',text:input.value})};
  input.addEventListener('keydown',e=>{if(e.key==='Enter')add()});
  const list=D.nlideas||[];
  return $('div',{class:'card wide t-meet',id:'nlideas'},$('h2',{},'Newsletter ideas'),
    $('div',{class:'add'},input,$('button',{onclick:add},'Add idea')),
    list.length?list.map(x=>$('div',{class:'row',style:'align-items:center'},$('span',{},x.text,$('span',{class:'mute',style:'font-size:12px;margin-left:8px'},(x.by||'')+', '+fmtD(x.at))),$('button',{class:'ghost',style:'padding:3px 10px;font-size:12px;flex:none',onclick:()=>send({action:'delete',id:x.id})},'Remove'))):$('div',{class:'mute',style:'padding:6px 0'},'Nothing here yet.'),
    $('div',{class:'note'},'Drop ideas and information for the next newsletter here as they come up, so nothing gets forgotten. Remove them once they have gone into a newsletter.'));
}
function todoCard(){
  const input=$('input',{type:'text',placeholder:'Add a task (add #hotlead for a hot lead)',maxlength:'300'});
  const owner=$('select',{},['Anna','Tyson','Nichola','Simone','Anyone'].map(o=>$('option',{value:o},o)));owner.value='Anyone';
  const due=$('input',{type:'date',title:'Follow-up or due date'});
  const notesIn=$('input',{type:'text',class:'notesin',placeholder:'Notes (optional)',maxlength:'1000'});
  const me=$('select',{},$('option',{value:''},'Choose your name'),['Anna','Tyson','Nichola','Simone'].map(o=>$('option',{value:o},o)));me.value=getWho();
  me.addEventListener('change',()=>setWho(me.value));
  const share=$('input',{type:'checkbox'});const shareLbl=$('label',{class:'mute',style:'display:flex;gap:6px;align-items:center;font-size:13px'},share,'Share with instructors');
  const hiIn=$('input',{type:'checkbox'});const hiLbl=$('label',{class:'hilbl'},hiIn,'High priority');
  const msg=$('div',{class:'note warn'},addMsg);
  const add=async()=>{
    if(!input.value.trim())return;
    if(HOT.test(input.value+' '+notesIn.value)&&!due.value){addMsg='A hot lead needs a follow-up date. Pick one in the date box, then press Add.';msg.textContent=addMsg;return}
    addMsg='';
    await postTodo({action:'add',text:input.value,owner:owner.value,due:due.value,notes:notesIn.value,shared:share.checked,high:hiIn.checked})};
  input.addEventListener('keydown',e=>{if(e.key==='Enter')add()});
  const dueEl=(t,urg)=>{const col=urg===' od'?'color:var(--bad);border-color:var(--bad)':urg===' dt'?'color:var(--warn);border-color:var(--warn)':'';const di=$('input',{type:'date',title:'Change the due date',style:'border:0;background:transparent;color:inherit;font:inherit;padding:0;cursor:pointer'});di.value=t.due||'';di.addEventListener('change',()=>postTodo({action:'due',id:t.id,due:di.value}));return $('label',{class:'pill',style:col+';cursor:pointer',title:'Change the due date'},t.due?(urg===' od'?'overdue, was ':'due '):'add a date ',di)};
  const handBack=(t,notes)=>{
    const saveNote=async()=>((notes.value||'')!==(t.notes||''))?await postTodo({action:'notes',id:t.id,notes:notes.value}):true;
    const nd=$('input',{type:'date',title:'Move to a new date',style:'font-size:12px;padding:3px 6px;border-radius:8px;width:auto'});
    nd.addEventListener('change',async()=>{if(!nd.value)return;if(await saveNote())postTodo({action:'due',id:t.id,due:nd.value})});
    const btn=to=>$('button',{class:'ghost',style:'padding:3px 10px;font-size:12px',onmousedown:e=>e.preventDefault(),onclick:async()=>{if(await saveNote())postTodo({action:'owner',id:t.id,owner:to,handover:''})}},'Back to '+to);
    return $('div',{style:'display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px'},$('span',{class:'mute',style:'font-size:12px'},'After your note:'),['Anna','Tyson'].filter(o=>o!==t.owner).map(btn),$('span',{class:'mute',style:'font-size:12px'},'or move the date'),nd)};
  const taskEl=t=>{
    const notes=$('textarea',{placeholder:'Add a note (saves when you click away)',maxlength:'1000',rows:'1'});notes.value=t.notes||'';
    const ownSel=$('select',{class:'own pill own o-'+(['Anna','Tyson','Nichola','Simone'].includes(t.owner)?t.owner:'Anyone'),title:'Reassign this task'},['Anna','Tyson','Nichola','Simone','Anyone'].map(o=>$('option',{value:o},'For '+o)));ownSel.value=t.owner;
    ownSel.addEventListener('change',()=>{const to=ownSel.value;if(to===t.owner)return;const h=prompt('Reassign to '+to+'. Add a handover note? (optional)','');if(h===null){ownSel.value=t.owner;return}postTodo({action:'owner',id:t.id,owner:to,handover:h})});
    const hb=t.done?null:handBack(t,notes);
    notes.addEventListener('change',()=>{if(hb&&hb.contains(document.activeElement))return;postTodo({action:'notes',id:t.id,notes:notes.value})});
    const tdy=new Date(Date.now()+10*3600e3).toISOString().slice(0,10),urg=(!t.done&&t.due)?(t.due<tdy?' od':(t.due===tdy?' dt':'')):'';
    return $('div',{class:'todo'+(t.done?' done':'')+urg+(t.high&&!t.done?' hi':'')},
      $('input',{type:'checkbox',title:'Tick when complete',...(t.done?{checked:''}:{}),onchange:()=>postTodo({action:'toggle',id:t.id})}),
      $('div',{class:'body'},$('div',{class:'t'},t.text),
        $('div',{class:'meta'},t.high&&!t.done?$('span',{class:'pill hi'},'High priority'):null,t.done?ownerPill(t.owner):ownSel,t.recurId?$('span',{class:'pill'},'repeating'):null,t.shared?$('span',{class:'pill',style:'color:var(--t-meet);border-color:var(--t-meet)'},'shared with instructors'):null,(t.done?(t.due?$('span',{class:'pill'},'due '+fmtDay(t.due)):null):dueEl(t,urg)),
          $('span',{class:'pill'},'added '+fmtD(t.created)+(t.createdBy?' by '+t.createdBy:'')),
          t.done?$('span',{class:'pill',style:'color:var(--ok);border-color:var(--ok)'},'completed '+fmtT(t.doneAt)+(t.doneBy?' by '+t.doneBy:'')):null),
        notes,hb),
      $('div',{class:'acts'},t.done?null:$('button',{class:'ghost',style:t.high?'color:var(--bad);border-color:var(--bad)':'',onclick:()=>postTodo({action:'priority',id:t.id})},t.high?'Not urgent':'Urgent'),$('button',{class:'ghost',onclick:()=>postTodo({action:'share',id:t.id})},t.shared?'Unshare':'Share'),$('button',{class:'ghost',onclick:()=>postTodo({action:'delete',id:t.id})},'Remove')))};
  const tdyC=new Date(Date.now()+10*3600e3).toISOString().slice(0,10);
  const byDue=(a,b)=>((b.high?1:0)-(a.high?1:0))||(a.due||'9999').localeCompare(b.due||'9999')||(a.created-b.created);
  const COLS=[['Anna',['Anna']],['Tyson',['Tyson']],['Nichola',['Nichola']],['Simone and Anyone',['Simone','Anyone']]];
  const known=['Anna','Tyson','Nichola','Simone'];
  const inCol=(t,ows)=>ows.includes(known.includes(t.owner)?t.owner:'Anyone');
  const list=$('div',{class:'tcols'},COLS.map(([label,ows])=>{
    const open=D.todos.filter(t=>!t.done&&inCol(t,ows)).sort(byDue);
    const done=D.todos.filter(t=>t.done&&inCol(t,ows)).sort((a,b)=>b.doneAt-a.doneAt);
    const od=open.filter(t=>t.due&&t.due<tdyC).length,hi=open.filter(t=>t.high).length;
    const mine=ows.includes(getWho());
    return $('section',{class:'tcol'+(mine?' mine':''),'aria-label':label+' tasks'},
      $('div',{class:'tch'},$('h3',{},label),$('span',{class:'mute'},open.length+' open'+(od?', '+od+' overdue':'')+(hi?', '+hi+' urgent':''))),
      open.length?open.map(taskEl):$('div',{class:'mute',style:'padding:10px 0'},'Nothing open.'),
      done.length?$('details',{class:'tdone'},$('summary',{},'Done ('+done.length+')'),done.slice(0,20).map(taskEl),done.length>20?$('div',{class:'mute'},'Older ones are in History.'):null):null)}));
  const items=D.todos;
  if(!items.length)list.append($('div',{class:'mute'},'Nothing on the list.'));
  return $('div',{class:'card wide t-tasks'},$('h2',{},'Team to-do list'),
    $('div',{class:'who'},$('span',{},'Who is using this screen?'),me),
    $('div',{class:'add'},input,voiceBtn(input,owner,notesIn,add),owner,due,notesIn,hiLbl,shareLbl,$('button',{onclick:add},'Add')),msg,list,
    $('div',{class:'note'},'Each person has their own column, with urgent and overdue tasks at the top. Your own column is outlined once you choose your name. Tick the box when a task is done and the date, time and name are recorded. To hand a task to someone else, change the name on it and add a handover note. Urgent tasks sit at the top in red. Removed tasks stay in the history. Changes show for everyone when the page is next opened or refreshed.'));
}

function lazeCard(){
  const s=D.summary,z=D.laze;
  if(!s||!z)return blankPanel('LASER: Leads, Appointments, Shows, Enrolments','No data yet. Leads and enrolments arrive with the member count; appointments and shows arrive a few minutes after it.');
  const cur=new Date(Date.now()+10*3600e3).toISOString().slice(0,7),pk=(k=>{const p=k.split('-').map(Number);return p[1]===1?(p[0]-1)+'-12':p[0]+'-'+String(p[1]-1).padStart(2,'0')})(cur);
  const get=k=>{const m=z.months&&z.months[k];if(!m)return null;return {L:(s.leads.addedByMonth&&s.leads.addedByMonth[k])||0,A:m.appointments,S:m.shows,E:(s.joinedByMonth&&s.joinedByMonth[k])||0,m}};
  const c=get(cur),p=get(pk);
  if(!c)return blankPanel('LASER: Leads, Appointments, Shows, Enrolments','This month has not been counted yet.');
  const pct=(a,b)=>b?Math.round(a/b*100)+'%':dash;
  const col=(k,n,sub)=>$('div',{},$('div',{class:'k k-'+k[0]},k),$('div',{class:'n'},String(n)),$('div',{class:'mute'},sub));
  const mname=new Intl.DateTimeFormat('en-AU',{timeZone:'UTC',month:'long'}).format(new Date(cur+'-15T12:00:00Z'));
  return $('div',{class:'card wide t-leads'},$('h2',{},'LASER this month ('+mname+')'),
    $('div',{class:'laze'},col('Leads',c.L,'added to ClubReady'),col('Appointments',c.A,pct(c.A,c.L)+' of leads'),col('Shows',c.S,pct(c.S,c.A)+' of appointments'),col('Enrolments',c.E,pct(c.E,c.S)+' of shows')),
    $('div',{class:'row'},$('span',{},'Booked intros still to come'),$('span',{},String(c.m.upcoming))),
    $('div',{class:'row'},$('span',{},'No-shows'),$('span',{class:c.m.noShows?'warn':'up'},String(c.m.noShows))),
    p?$('div',{class:'row'},$('span',{},'Last month'),$('span',{},p.L+' leads, '+p.A+' appointments, '+p.S+' shows, '+p.E+' enrolments')):null,
    $('div',{class:'note'},'Leads: people added to ClubReady this month. Appointments: people booked into an intro class dated this month. Shows: those marked as attended. Enrolments: memberships started this month (from ClubReady join dates, approximate). Each month is counted on its own, so a lead who books in one month and joins in the next counts in each month separately. Referrals will be added by hand later.'+(c.m.truncated?' Note: only the first '+c.m.classes+' intro classes were counted.':'')),
    src('ClubReady API (leads, join dates, intro class rosters)',c.m.at));
}

async function postLink(b){
  const r=await fetch('/api/links',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});
  if(r.ok){const j=await r.json();D.links=j.links;render();return true}
  let m='Something went wrong';try{m=(await r.json()).error||m}catch(e){}alert(m);return false}

function linksCard(){
  const name=$('input',{type:'text',placeholder:'Name, for example: Socks supplier',maxlength:'80'});
  const url=$('input',{type:'text',placeholder:'Web address',maxlength:'500'});
  const note=$('input',{type:'text',placeholder:'Note (optional)',maxlength:'120'});
  const add=async()=>{if(!name.value.trim()||!url.value.trim()){alert('Add a name and a web address');return}await postLink({action:'add',label:name.value,url:url.value,note:note.value})};
  url.addEventListener('keydown',e=>{if(e.key==='Enter')add()});
  const items=(D.links||[]).filter(l=>/^https?:\\/\\//i.test(l.url||''));
  return $('div',{class:'card wide t-links'},$('h2',{},'Useful links'),
    items.length?items.map(l=>$('div',{class:'lk'},$('div',{},$('a',{href:l.url,target:'_blank',rel:'noopener noreferrer'},l.label),l.note?$('div',{class:'nt'},l.note):null),$('button',{class:'ghost',onclick:()=>postLink({action:'delete',id:l.id})},'Remove'))):$('div',{class:'mute'},'No links yet.'),
    !items.some(l=>/sock/i.test(l.label))?$('div',{class:'note'},'No sock supplier saved yet. Add one below.'):null,
    $('div',{class:'linkadd'},name,url,note,$('button',{onclick:add},'Add link')));
}

function historyView(){
  const todos=D.todos,log=D.todolog||[];
  const open=todos.filter(t=>!t.done),done=todos.filter(t=>t.done).sort((a,b)=>b.doneAt-a.doneAt);
  const taskRow=t=>$('div',{class:'hrow'},$('div',{class:'when'},t.done?'Completed '+fmtT(t.doneAt)+(t.doneBy?' by '+t.doneBy:''):'Open'),
    $('div',{class:'what'},$('div',{},t.text),$('div',{class:'mute'},(t.high?'High priority. ':'')+'For '+t.owner+(t.due?', due '+t.due:'')+'. Added '+fmtD(t.created)+(t.createdBy?' by '+t.createdBy:'')+'.'),t.notes?$('div',{class:'note'},'Notes: '+t.notes):null));
  const evRow=e=>$('div',{class:'hrow'},$('div',{class:'when'},fmtT(e.at)),$('div',{class:'what'},$('strong',{},(e.who||'Someone')+' '+e.action),' ',e.text,e.detail?$('div',{class:'note'},e.detail):null));
  return [
    checklistHistory(),
    $('div',{class:'card wide t-tasks'},$('h2',{},'To-do summary'),$('div',{class:'row'},$('span',{},'Open'),$('span',{},String(open.length))),$('div',{class:'row'},$('span',{},'Completed'),$('span',{},String(done.length))),
      $('div',{class:'note'},'Everything below is kept so you can check who did what and when.')),
    $('div',{class:'card wide'},$('h2',{},'Open tasks'),open.length?open.map(taskRow):$('div',{class:'mute'},'Nothing open.')),
    $('div',{class:'card wide'},$('h2',{},'Completed tasks'),done.length?done.map(taskRow):$('div',{class:'mute'},'Nothing completed yet.')),
    $('div',{class:'card wide'},$('h2',{},'Activity log (newest first)'),log.length?log.slice(0,200).map(evRow):$('div',{class:'mute'},'No activity yet.'))
  ];
}

async function postMeeting(b){
  const r=await fetch('/api/meetings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});
  if(r.ok){const j=await r.json();D.meetings=j.meetings;if(j.todos)D.todos=j.todos;if(j.log)D.todolog=j.log;render();return true}
  let m='Something went wrong';try{m=(await r.json()).error||m}catch(e){}alert(m);return false}

function meetingForm(){
  const title=$('input',{type:'text',value:'Weekly team meeting',maxlength:'120'});
  const date=$('input',{type:'date'});date.value=todayAEST();
  const boxes=['Anna','Tyson','Nichola','Simone'].map(n=>{const c=$('input',{type:'checkbox',value:n});return {n,c}});
  const summary=$('textarea',{class:'ta',maxlength:'3000',placeholder:'Three to five lines on what was covered. Names are fine, but no phone numbers, emails or health details.'});
  const decisions=$('textarea',{class:'ta',maxlength:'2000',placeholder:'What was decided'});
  const rows=[];const arows=$('div',{});
  const addRow=()=>{const t=$('input',{type:'text',placeholder:'Action',maxlength:'300'});const o=$('select',{},['Anna','Tyson','Nichola','Simone','Anyone'].map(x=>$('option',{value:x},x)));o.value='Anyone';const d=$('input',{type:'date',title:'Due date'});rows.push({t,o,d});arows.append($('div',{class:'arow'},t,o,d))};
  addRow();addRow();addRow();
  const save=async()=>{
    const actions=rows.filter(x=>x.t.value.trim()).map(x=>({text:x.t.value,owner:x.o.value,due:x.d.value}));
    await postMeeting({action:'add',title:title.value,date:date.value,attendees:boxes.filter(b=>b.c.checked).map(b=>b.n),summary:summary.value,decisions:decisions.value,actions})};
  return $('div',{class:'card wide t-meet'},$('h2',{},'Add a meeting'),
    $('div',{class:'add'},title,date),
    $('div',{class:'lblx'},'Who was there'),$('div',{class:'chk'},boxes.map(b=>$('label',{},b.c,b.n))),
    $('div',{class:'lblx'},'Summary'),summary,$('div',{class:'lblx'},'Decisions'),decisions,
    $('div',{class:'lblx'},'Actions (each one goes onto the to-do list)'),arows,
    $('div',{class:'add'},$('button',{class:'ghost',onclick:addRow},'Add another action'),$('button',{onclick:save},'Save meeting')),
    $('div',{class:'note'},'Member and lead names are fine in meeting notes, but never phone numbers, emails or health details. Those stay in ClubReady.'));
}

function meetingsView(){
  const ms=D.meetings||[];const byId={};D.todos.forEach(t=>{byId[t.id]=t});
  const one=m=>{
    const acts=(m.actions||[]).map(a=>{const t=byId[a.taskId];const st=t?(t.done?'done '+fmtT(t.doneAt)+(t.doneBy?' by '+t.doneBy:''):'open'):'removed from the list';
      return $('div',{class:'row'},$('span',{},a.text+' ('+a.owner+(a.due?', due '+fmtDay(a.due):'')+')'),$('span',{class:t&&t.done?'up':(t?'warn':'mute')},st))});
    const open=(m.actions||[]).filter(a=>byId[a.taskId]&&!byId[a.taskId].done).length;
    return $('div',{class:'card wide t-meet'},$('h2',{},fmtDay(m.date)+': '+m.title),
      $('div',{class:'mute'},'Present: '+((m.attendees||[]).join(', ')||'not recorded')+(m.createdBy?'. Written up by '+m.createdBy:'')+'.'),
      $('div',{class:'lblx',style:'margin-top:10px'},'Summary'),$('div',{class:'pre'},m.summary),
      m.decisions?$('div',{},$('div',{class:'lblx',style:'margin-top:10px'},'Decisions'),$('div',{class:'pre'},m.decisions)):null,
      (m.actions||[]).length?$('div',{},$('div',{class:'lblx',style:'margin:10px 0 4px'},'Actions: '+open+' still open of '+m.actions.length),acts):null,
      $('div',{style:'margin-top:10px'},$('button',{class:'ghost',onclick:()=>{if(confirm('Remove this meeting from the page? Its actions stay on the to-do list.'))postMeeting({action:'delete',id:m.id})}},'Remove meeting')));
  };
  return [meetingForm()].concat(ms.length?ms.map(one):[$('div',{class:'card wide mute'},'No meetings recorded yet.')]);
}

const WD=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const ord=n=>n+(n%10===1&&n!==11?'st':n%10===2&&n!==12?'nd':n%10===3&&n!==13?'rd':'th');
function freqText(r){
  if(r.freq==='daily')return 'Every weekday';
  if(r.freq==='weekly')return 'Every '+WD[r.day];
  if(r.freq==='fortnightly')return 'Every second '+WD[r.day]+(r.anchor?' (first: '+fmtDay(r.anchor)+')':'');
  return r.day===0?'Monthly, on the last day':'Monthly, on the '+ord(r.day);
}
async function postRecurring(b){
  const r=await fetch('/api/recurring',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});
  if(r.ok){const j=await r.json();D.recurring=j.recurring;if(j.todos)D.todos=j.todos;render();return true}
  let m='Something went wrong';try{m=(await r.json()).error||m}catch(e){}alert(m);return false}

function recurringView(){
  const text=$('input',{type:'text',placeholder:'Task, for example: Check next week class cover',maxlength:'300'});
  const owner=$('select',{},['Anna','Tyson','Nichola','Simone','Anyone'].map(x=>$('option',{value:x},x)));owner.value='Anyone';
  const freq=$('select',{},[['weekly','Every week'],['fortnightly','Every second week'],['monthly','Every month'],['daily','Every weekday']].map(x=>$('option',{value:x[0]},x[1])));
  const day=$('select',{});
  const fill=()=>{day.replaceChildren();day.style.display=freq.value==='daily'?'none':'';
    if(freq.value==='monthly'){for(let i=1;i<=28;i++)day.append($('option',{value:String(i)},'on the '+ord(i)));day.append($('option',{value:'0'},'on the last day'))}
    else{[1,2,3,4,5,6,0].forEach(i=>day.append($('option',{value:String(i)},'on '+WD[i])))}};
  freq.addEventListener('change',fill);fill();
  const dueIn=$('select',{},[['0','Due the same day'],['1','Due the next day'],['2','Due in 2 days'],['3','Due in 3 days'],['7','Due in a week']].map(x=>$('option',{value:x[0]},x[1])));
  const notes=$('input',{type:'text',placeholder:'Notes (optional)',maxlength:'1000',class:'notesin'});
  const save=()=>postRecurring({action:'add',text:text.value,owner:owner.value,freq:freq.value,day:day.value,dueDays:dueIn.value,notes:notes.value});
  const form=$('div',{class:'card wide t-meet'},$('h2',{},'Add a repeating task'),
    $('div',{class:'add'},text,owner,freq,day,dueIn,notes,$('button',{onclick:save},'Add')),
    $('div',{class:'note'},'A new task appears on the to-do list each time it falls due (checked every ten minutes from 5am). If the last one has not been ticked off yet, a second one is not added, so the old one just stays overdue until it is done.'));
  const recs=D.recurring||[];
  const one=r=>$('div',{class:'row'},
    $('span',{},$('div',{},r.text),$('div',{class:'mute'},freqText(r)+' · '+r.owner+(r.dueDays?' · due '+r.dueDays+(r.dueDays===1?' day':' days')+' later':'')+(r.paused?' · paused':'')+(r.lastCreated?' · last added '+fmtDay(r.lastCreated):' · not added yet'))),
    $('span',{style:'display:flex;gap:6px;align-items:flex-start'},$('button',{class:'ghost',onclick:()=>postRecurring({action:'pause',id:r.id})},r.paused?'Resume':'Pause'),$('button',{class:'ghost',onclick:()=>{if(confirm('Remove this repeating task? Tasks already on the list stay.'))postRecurring({action:'delete',id:r.id})}},'Remove')));
  return [form,$('div',{class:'card wide t-meet'},$('h2',{},'Repeating tasks ('+recs.length+')'),recs.length?recs.map(one):$('div',{class:'mute'},'None yet.')),checklistManage()];
}

let CL_FILTER='Everyone';
async function postCheck(b){
  const r=await fetch('/api/checklist',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});
  if(r.ok){const j=await r.json();D.checklist=j.checklist;D.checks=j.checks;render();return true}
  let m='Something went wrong';try{m=(await r.json()).error||m}catch(e){}alert(m);return false}
const dayOf=ds=>new Date(ds+'T00:00:00Z').getUTCDay();
const itemsFor=(dw,f)=>(D.checklist||[]).filter(i=>i.days&&i.days[dw]!=null&&(!f||f==='Everyone'||i.owner===f)).sort((a,b)=>a.days[dw]-b.days[dw]);
const MON_FOCUS={Anna:"weekend leads, Friday to Sunday no-shows, first visits, overdue payments and outstanding member enquiries.",Tyson:"the Monday schedule, voicemail from the weekend, bathroom supplies, Sippy Social coffee, promotional cards and three Instagram Stories.",Nichola:"CPL and marketing performance, Meta comments and messages, and current class or introductory offers in Facebook groups."};
function mondayFocus(){return $('div',{class:'note',style:'margin:8px 0'},$('b',{},'Monday focus. '),...Object.keys(MON_FOCUS).filter(n=>CL_FILTER==='Everyone'||CL_FILTER===n).map(n=>$('span',{},n+': '+MON_FOCUS[n]+' ')))}
function checklistCard(){
  const today=todayAEST(),dw=dayOf(today),ticks=(D.checks&&D.checks[today])||{};
  const sel=$('select',{},['Everyone','Anna','Nichola','Tyson'].map(x=>$('option',{value:x},x==='Everyone'?'Everyone':x+' only')));sel.value=CL_FILTER;
  sel.addEventListener('change',()=>{CL_FILTER=sel.value;render()});
  const items=itemsFor(dw,CL_FILTER);
  const head=$('div',{style:'display:flex;justify-content:space-between;gap:10px;align-items:baseline;flex-wrap:wrap'},$('h2',{},'Daily checklist: '+WD[dw]),sel);
  if(dw===0||!items.length)return $('div',{class:'card wide t-tasks'},head,$('div',{class:'mute'},dw===0?'No checklist on Sundays.':'Nothing on the checklist for this view today.'));
  const done=items.filter(i=>ticks[i.id]).length,p=Math.round(done/items.length*100);
  return $('div',{class:'card wide t-tasks'},head,
    $('div',{class:'row'},$('span',{},done+' of '+items.length+' done'),$('span',{class:'chip '+(done===items.length?'g':(p>=50?'a':'r'))},done===items.length?'all done':(p>=50?'in progress':'not started'))),
    $('div',{class:'meter'},$('div',{style:'width:'+p+'%;background:'+(done===items.length?'var(--ok)':'var(--warn)')})),
    dw===1?mondayFocus():null,
    $('div',{style:'margin-top:6px'}),
    items.map(i=>{const k=ticks[i.id];
      return $('div',{class:'ck'+(k?' done':'')},$('input',{type:'checkbox',...(k?{checked:''}:{}),onchange:()=>postCheck({action:'tick',id:i.id})}),
        $('div',{class:'body'},$('div',{class:'t'},i.text),i.note?$('div',{class:'nt'},i.note):null),
        $('div',{class:'meta'},k?$('span',{class:'mute',style:'font-size:12px'},(k.by?k.by+', ':'')+fmtT(k.at)):null,ownerPill(i.owner)))}),
    $('div',{class:'note'},'Ticks reset every morning. Anything left unticked stays visible in the To-do history.'));
}
function checklistHistory(){
  const rows=[];const t0=Date.now()+10*3600e3;
  for(let n=0;n<14;n++){const ds=new Date(t0-n*864e5).toISOString().slice(0,10),dw=dayOf(ds);if(dw===0)continue;
    const its=itemsFor(dw),tk=(D.checks&&D.checks[ds])||{};if(!its.length)continue;
    const miss=its.filter(i=>!tk[i.id]);
    if(n===0&&!Object.keys(tk).length)continue;
    rows.push($('div',{class:'hrow'},$('div',{class:'when'},fmtDay(ds)),$('div',{class:'what'},$('div',{},(its.length-miss.length)+' of '+its.length+' done'),miss.length&&n>0?$('div',{class:'note'},'Not ticked: '+miss.map(i=>i.text).join('; ')):null)))}
  return $('div',{class:'card wide t-tasks'},$('h2',{},'Daily checklist history (last 14 days)'),rows.length?rows:$('div',{class:'mute'},'Nothing recorded yet.'));
}
function checklistManage(){
  const text=$('input',{type:'text',placeholder:'New job, for example: Check the lost property box',maxlength:'200'});
  const owner=$('select',{},['Anna','Nichola','Tyson','Anyone'].map(x=>$('option',{value:x},x)));
  const dayBoxes=[1,2,3,4,5,6].map(i=>{const c=$('input',{type:'checkbox',value:String(i)});return {i,c}});
  const note=$('input',{type:'text',placeholder:'Note (optional)',maxlength:'500',class:'notesin'});
  const add=()=>postCheck({action:'add',text:text.value,owner:owner.value,note:note.value,days:dayBoxes.filter(b=>b.c.checked).map(b=>b.i)});
  const all=(D.checklist||[]).slice().sort((a,b)=>a.text.localeCompare(b.text));
  const dn=i=>Object.keys(i.days).map(k=>WD[k].slice(0,3)).join(', ');
  return $('div',{class:'card wide t-tasks'},$('h2',{},'Daily checklist jobs ('+all.length+')'),
    $('div',{class:'add'},text,owner,note),$('div',{class:'chk'},dayBoxes.map(b=>$('label',{},b.c,WD[b.i]))),$('div',{class:'add'},$('button',{onclick:add},'Add to checklist')),
    $('details',{class:'mg'},$('summary',{},'Show or edit all jobs'),all.map(i=>$('div',{class:'row'},$('span',{},$('div',{},i.text),$('div',{class:'mute'},dn(i))),
      $('span',{style:'display:flex;gap:6px;align-items:flex-start'},ownerPill(i.owner),$('button',{class:'ghost',onclick:()=>{if(confirm('Remove this job from the checklist?'))postCheck({action:'delete',id:i.id})}},'Remove'))))));
}

/* ---------- home: app icons, notice board and sections ---------- */
const OWN_NAMES=['Anna','Tyson','Nichola','Simone'];
const ICO={
members:'<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/></svg>',
todo:'<svg viewBox="0 0 24 24"><path d="M5 12l4 4 10-10"/></svg>',
checklists:'<svg viewBox="0 0 24 24"><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/></svg>',
sales:'<svg viewBox="0 0 24 24"><path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/></svg>',
marketing:'<svg viewBox="0 0 24 24"><path d="M4 10v4l10 4V6z"/><path d="M14 9a3 3 0 0 1 0 6M7 15l1 5"/></svg>',
grassroots:'<svg viewBox="0 0 24 24"><path d="M12 21v-9"/><path d="M12 12c0-4 3-7 7-7 0 4-3 7-7 7z"/><path d="M12 15c0-3-2-5-6-5 0 3 2 5 6 5z"/></svg>',
finance:'<svg viewBox="0 0 24 24"><path d="M5 20V12M10 20V8M15 20v-5M20 20V5"/></svg>',
studio:'<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/></svg>',
instructors:'<svg viewBox="0 0 24 24"><circle cx="9" cy="9" r="3"/><circle cx="17" cy="10" r="2.5"/><path d="M3 20c0-3 3-5 6-5s6 2 6 5M15 20c0-2 1.5-3.5 4-3.5"/></svg>',
meetings:'<svg viewBox="0 0 24 24"><path d="M5 4h10l4 4v12H5z"/><path d="M15 4v4h4M8 13h8M8 17h6"/></svg>',
recurring:'<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 0 1 14-5l2 2M20 12a8 8 0 0 1-14 5l-2-2"/><path d="M20 4v5h-5M4 20v-5h5"/></svg>',
history:'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/></svg>',
links:'<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>'};
ICO.calendar='<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4M8 14h2M14 14h2M8 17h2"/></svg>';
ICO.newsletter='<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg>';
ICO.retention='<svg viewBox="0 0 24 24"><path d="M12 21s-7-4.5-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 11c0 5.5-7 10-7 10z"/></svg>';
ICO.approvals=(ICO.links||'').split('<path')[0]+'<path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>';
const icoEl=k=>{const s=document.createElement('span');s.className='ic-svg';s.innerHTML=ICO[k]||'';return s};
function myOpenTasks(){const me=getWho();const open=(D.todos||[]).filter(t=>!t.done&&!t.removed);return me?open.filter(t=>t.owner===me).length:open.filter(t=>t.due&&t.due<new Date(Date.now()+10*3600e3).toISOString().slice(0,10)).length}
function reviewCount(){const s=D.summary;return s&&s.members?s.members.review:0}
const APPS=[
{k:'members',n:'Members',c:'#2563EB',badge:reviewCount},
{k:'retention',n:'Retention',c:'#DB2777',badge:()=>D.loyalty&&D.loyalty.events?D.loyalty.events.filter(e=>e.give&&!e.given).length:0},
{k:'todo',n:'Staff to-do',c:'#F97316',badge:myOpenTasks},
{k:'checklists',n:'Checklists',c:'#0D9488'},
{k:'sales',n:'Sales',c:'#15803D',badge:()=>typeof dueCount==='function'?dueCount():0},
{k:'marketing',n:'Marketing',c:'#DC2626'},
{k:'approvals',n:'Social approvals',c:'#0EA5E9',href:'https://claude.ai/artifact/BhzZ3Rfof5rx6yb5s6Xuxu',ext:true},
{k:'grassroots',n:'Grassroots',c:'#92400E'},
{k:'finance',n:'Financials',c:'#1E3A8A'},
{k:'studio',n:'Studio today',c:'#CA8A04'},
{k:'newsletter',n:'Newsletter',c:'#0E7490',badge:()=>{const m=(D.newsletter||{})[nlNextMonth()];return m&&m.upd?0:1}},
{k:'calendar',n:'Month overview',c:'#111827',badge:()=>D.calendar&&D.calendar.items?D.calendar.items.filter(e=>e.status==='todo').length:0},
{k:'instructors',n:'Instructors',c:'#0369A1',href:'/instructors'},
{k:'meetings',n:'Meetings',c:'#57534E'},
{k:'recurring',n:'Recurring',c:'#9F1239'},
{k:'history',n:'History',c:'#334155'},
{k:'links',n:'Links',c:'#78716C'}];
function glanceCard(){const s=D.summary;if(!s)return null;const m=s.members||{};const cm=new Date(Date.now()+10*3600e3).toISOString().slice(0,7);const mt=s.movement&&s.movement.mtd&&s.movement.mtd.month===cm?s.movement.mtd:null;const L=s.leads||{};const lm=L.mtdMonth===cm;const open=(D.todos||[]).filter(t=>!t.done).length;const all=(m.active||0)+(m.frozen||0)+(m.review||0);const nj=(s.joinedByMonth&&s.joinedByMonth[cm])||0;const gone=mt&&typeof mt.gone==='number'?mt.gone:null;const net=gone===null?null:nj-gone;
const tile=(big,lab,sub,cls,href)=>$(href?'a':'div',Object.assign({class:'gl'},href?{href:href}:{}),$('div',{class:'gn'+(cls?' '+cls:'')},big),$('div',{class:'gl1'},lab),sub?$('div',{class:'gl2'},sub):null);
const fmtT=t=>t?new Date(t).toLocaleString('en-AU',{timeZone:'Australia/Brisbane',day:'numeric',month:'short',hour:'numeric',minute:'2-digit'}):'';
return $('div',{class:'card wide glance'},$('div',{class:'ghead'},$('h2',{},'Business at a glance'),$('a',{href:'#members',class:'gmore'},'More in Members')),
$('div',{class:'ggrid'},
tile(String(all),'Active members',(m.frozen||0)+' frozen'),
tile(String(nj),'New members this month',gone===null?'Cancellations show after the next refresh':gone+' cancelled this month'),
tile(net===null?'—':(net>0?'+':'')+net,'Net members, month to date','New members less cancellations',net===null?'':(net>=0?'up':'down')),
tile(lm?String(L.mtdTotal):'—','New leads this month',lm?L.prevMtdTotal+' by this day last month':''),
tile(String(m.review||0),'Members needing a look','No invoice ahead, nothing recent',m.review?'warn':''),
tile(String(open),'Open team actions','See Staff to-do','','#todo')),
$('div',{class:'gfoot'},'Updated: Members '+fmtT(s.generatedAt)+(s.leadsAt?' · Leads '+fmtT(s.leadsAt):'')+'. Sales and profit are in Financials.'));}
function appsCard(){
return $('div',{class:'card wide hcard',id:'apps'},$('h2',{class:'big2'},'Studio applications'),
$('div',{class:'apps'},APPS.map(a=>{const b=a.badge?a.badge():0;
return $('a',Object.assign({class:'app',href:a.href||('#'+a.k)},a.ext?{target:'_blank',rel:'noopener'}:{}),$('span',{class:'ic',style:'background:'+a.c},icoEl(a.k)),b?$('span',{class:'bd','aria-label':b+' waiting'},String(b)):null,$('span',{},a.n))})));
}
function backBar(title){
return $('div',{class:'card wide backbar'},$('button',{class:'ghost',onclick:()=>{location.hash='';window.scrollTo(0,0)}},'‹ Home'),$('h2',{class:'big2',style:'margin:0'},title));
}

/* notice board: emoji per line, bold headline, short bullets */
function nEmoji(s){
const t=' '+String(s||'').toLowerCase()+' ';
const R=[['⚠️',/\\b(urgent|important|essential|must|do not|don't)\\b/],['✅',/\\b(complete|completed|done|confirm|confirmed|tick|check|checked)\\b/],['🎁',/\\b(referral|referrals|refer|gift|giveaway)\\b/],['🏷️',/(\\$|\\b(price|prices|offer|offers|sale|discount|black friday)\\b)/],['🧦',/\\b(product|products|retail|merch|merchandise|socks|grip socks)\\b/],['🛍️',/\\b(collect|pick up|pickup)\\b/],['💳',/\\b(paid|payment|payments|prepaid)\\b/],['📦',/\\b(order|orders|delivery|arrived|received|stock)\\b/],['📅',/\\b(roster|schedule|shift|shifts|leave|holiday|holidays|closed|christmas|public holiday)\\b/],['🧘',/\\b(class|classes|reformer|chair|springboard|instructor|instructors|teach|teaching|cover)\\b/],['🎉',/\\b(milestone|milestones|celebrate|birthday|congratulations|welcome)\\b/],['🗓️',/\\b(book|booking|bookings|appointment|consult|intro)\\b/],['🧽',/\\b(clean|cleaning|tidy|laundry|towels|room)\\b/],['📣',/\\b(share|like|tag|instagram|facebook|post|social)\\b/],['👤',/\\b(member|members|client|clients)\\b/],['👥',/\\b(staff|team)\\b/],['📘',/\\b(training|policy|hr|waiver|education|workshop)\\b/]];
for(const [e,re] of R)if(re.test(t))return e;
return '';
}
function nParts(n){
const strip=s=>s.replace(/^\\s*(\\d+[.)]|[-•*–])\\s+/,'').trim();
let head=String(n.title||'').trim();
let lines=String(n.details||'').split(/\\r?\\n/);
const hl=head.split(/\\r?\\n/);head=hl[0].trim();if(hl.length>1)lines=hl.slice(1).concat(lines);
if(head.length>110){const m=head.match(/^(.+?[.!?])\\s+(\\S.*)$/);if(m){head=m[1];lines.unshift(m[2])}}
const out=[];
lines.forEach(l=>{l=l.trim();if(!l)return;
l.split(/\\s+(?=\\d+[.)]\\s)/).forEach(p=>{p=strip(p);if(!p)return;
if(p.length>140){p.split(/(?<=[.!?])\\s+(?=[A-Z0-9"'(])/).forEach(x=>{x=strip(x);if(x)out.push(x)})}else out.push(p)})});
return {head:strip(head)||head,bullets:out};
}
async function postNotice(b){
const r=await fetch('/api/mnotices',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});
if(!r.ok){alert('That did not save. Try again.');return false}
const j=await r.json();D.mnotices=j.mnotices||[];render();return true;
}
function mNoticesCard(){
const today=new Date(Date.now()+10*3600e3).toISOString().slice(0,10),me=getWho();
const list=(D.mnotices||[]).filter(n=>!n.until||n.until>=today);
const box=$('div',{class:'card wide nbox',id:'notice-board'});
box.append($('div',{class:'nhead'},$('h2',{class:'big2',style:'margin:0'},'Notice board'),$('span',{class:'mute',style:'font-size:13px'},list.length?list.length+' up':'')));
const wrap=$('div',{class:'nlist'});
list.forEach(n=>{
const seen=!!(me&&n.seen&&n.seen[me]);
const isNew=!seen&&Date.now()-n.created<5*864e5;
const p=nParts(n),he=nEmoji(p.head);
const forTxt=(n.for&&n.for.length)?'For '+n.for.join(' and '):'For everyone';
const card=$('div',{class:'ncard'+(isNew?' new':'')},
isNew?$('span',{class:'ntag'},'New'):null,
$('div',{class:'nh'},he?he+' ':'',p.head),
p.bullets.length?$('div',{class:'nb'},p.bullets.map(b=>{const e=nEmoji(b);return $('div',{class:'nbl'},$('span',{class:'ne'},e||'•'),$('span',{class:'nt'},b))})):null,
$('div',{class:'nmeta'},forTxt+' · '+(n.by||'Someone')+', '+fmtT(n.created)+(n.until?' · showing until '+n.until.split('-').reverse().join('/'):'')),
$('div',{class:'nacts'},me&&!seen?$('button',{class:'nbtn',onclick:()=>postNotice({action:'seen',id:n.id})},'Got it'):null,
$('button',{class:'ghost',style:'padding:4px 10px;font-size:12px',onclick:()=>{if(confirm('Take this notice down?'))postNotice({action:'delete',id:n.id})}},'Take down')));
wrap.append(card);
});
box.append(wrap);
if(!list.length)box.append($('div',{class:'mute'},'No notices up. Post one below for Anna, Tyson or the whole team.'));
if(!me){const sel=$('select',{},$('option',{value:''},'Choose your name'),OWN_NAMES.map(x=>$('option',{value:x},x)));sel.addEventListener('change',()=>{if(sel.value){setWho(sel.value);render()}});box.append($('div',{class:'who',style:'margin-top:10px'},$('span',{},'Who is reading?'),sel))}
const ti=$('input',{type:'text',maxlength:'140',placeholder:'Headline, e.g. New intro offer starts Monday',style:'width:100%;font-weight:600'});
const dt=$('textarea',{class:'ta',maxlength:'1500',rows:'3',placeholder:'Details (optional). One point per line, or numbered steps.'});
const un=$('input',{type:'date',title:'Hide after this day (optional)'});
const fors=OWN_NAMES.map(x=>{const c=$('input',{type:'checkbox',value:x});return {x,c}});
box.append($('details',{class:'mg',style:'margin-top:10px'},$('summary',{},'+ Post a notice'),
$('div',{style:'display:grid;gap:8px;margin-top:8px'},ti,dt,
$('div',{class:'chk'},$('span',{class:'mute'},'For (leave blank for everyone):'),fors.map(f=>$('label',{},f.c,f.x))),
$('label',{class:'mute',style:'font-size:13px'},'Show until (optional) ',un),
$('button',{style:'justify-self:start',onclick:async()=>{if(!ti.value.trim()){alert('Add a headline');return}if(!getWho()){alert('Choose your name first');return}
await postNotice({action:'add',title:ti.value,details:dt.value,until:un.value,for:fors.filter(f=>f.c.checked).map(f=>f.x)})}},'Post notice'))));
return box;
}

/* members list */
const KLABEL={recurring:'Active',prepaid:'Paid up front',frozen:'Paused',review:'Needs a look'};
function memberListCard(){
const ml=D.memberlist;
if(!ml||!Array.isArray(ml.rows)||!ml.rows.length)return blankPanel('Member list','The full list with names, memberships and what each person pays appears after the next full refresh from ClubReady. Press Refresh now, or it runs overnight.');
const q=$('input',{type:'text',placeholder:'Search a name or membership',style:'flex:1;min-width:180px'});
const f=$('select',{},$('option',{value:''},'All ('+ml.rows.length+')'),Object.keys(KLABEL).map(k=>$('option',{value:k},KLABEL[k]+' ('+ml.rows.filter(r=>r.k===k).length+')')));
const tb=$('tbody',{});
const money=v=>typeof v==='number'?'$'+v.toFixed(2):'';
const day=ms=>ms?new Intl.DateTimeFormat('en-AU',{day:'numeric',month:'short',timeZone:'UTC'}).format(new Date(ms)):'';
const draw=()=>{const s=q.value.trim().toLowerCase(),k=f.value;
const rows=ml.rows.filter(r=>(!k||r.k===k)&&(!s||(r.n+' '+r.pk).toLowerCase().includes(s)));
tb.replaceChildren(...rows.map(r=>$('tr',{},$('td',{},r.n),$('td',{},$('span',{class:'mst k-'+r.k},KLABEL[r.k]||r.k)),$('td',{},r.pk||''),$('td',{style:'text-align:right;white-space:nowrap'},money(r.am)),$('td',{style:'white-space:nowrap'},day(r.nx)))));
if(!rows.length)tb.append($('tr',{},$('td',{colspan:'5',class:'mute'},'Nobody matches.')))};
q.addEventListener('input',draw);f.addEventListener('change',draw);draw();
return $('div',{class:'card wide t-people',id:'member-list'},$('h2',{},'Member list'),
$('div',{class:'add'},q,f),
$('div',{style:'overflow-x:auto'},$('table',{class:'mtbl'},$('thead',{},$('tr',{},$('th',{},'Name'),$('th',{},'Status'),$('th',{},'Membership'),$('th',{style:'text-align:right'},'Paying'),$('th',{},'Next payment'))),tb)),
$('div',{class:'note'},'Paying is the amount on the next invoice (or the latest one if none is due). Paused means frozen in ClubReady. Needs a look means no invoice ahead and nothing paid in the last 14 days. Names only: no phone numbers or emails are kept here.'),src('ClubReady API',ml.at));
}

/* grassroots */
const GR={
partners:{title:'🤝 Local partners',main:'name',fields:[['name','Business','text'],['what','What we have there (cards, display, offer)','text'],['status','Status','select',['Active','Prospect','Paused']],['checked','Last checked','date'],['notes','Notes','text']]},
events:{title:'🎪 Community events',main:'name',fields:[['name','Event','text'],['date','Date','date'],['owner','Who','select',OWN_NAMES],['outcome','Leads or outcome','text'],['notes','Notes','text']]},
outreach:{title:'📍 Outreach log',main:'what',fields:[['date','Date','date'],['owner','Who','select',OWN_NAMES],['what','What we did','text'],['leads','Leads','number']]},
ideas:{title:'💡 Ideas board',main:'idea',fields:[['idea','Idea','text'],['owner','Who','select',OWN_NAMES],['status','Status','select',['Idea','Trying','Done','Parked']]]},
workshops:{title:'📅 Workshop calendar (12 months)',main:'name',fields:[['name','Workshop','text'],['date','Date','date'],['time','Time','text'],['duration','How long (minutes)','text'],['what','What it covers','text'],['owner','Who','select',OWN_NAMES],['status','Status','select',['Proposed','Approved','Confirmed','Done','Moved']],['notes','Notes','text']]}};
/* month calendar */
let calSel=null;
function calStyle(){if(document.getElementById('calcss'))return;const s=document.createElement('style');s.id='calcss';s.textContent=[
'.cal-wrap{display:grid;gap:22px;grid-template-columns:minmax(0,1fr)}',
'.cal-h{font-size:15px;font-weight:600;margin:0 0 8px}',
'.cal-g{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px}',
'.cal-w{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--mute);text-align:center;padding:2px 0}',
'.cal-c{min-height:84px;border:1px solid var(--line);border-radius:8px;padding:3px;display:flex;flex-direction:column;gap:2px;min-width:0;background:var(--card)}',
'.cal-x{border:0;background:transparent}',
'.cal-today{outline:2px solid var(--accent);outline-offset:-1px}',
'.cal-closed{background:color-mix(in srgb,var(--bad) 8%,var(--card))}',
'.cal-past{opacity:.55}',
'.cal-d{font-size:11px;color:var(--mute);font-weight:500}',
'.cal-e{position:relative;font-size:11.5px;line-height:1.3;color:var(--ink);border-left:3px solid;border-radius:4px;padding:2px 12px 2px 4px;border-left-width:5px;background:color-mix(in srgb,var(--kc,#999) 24%,var(--card));font-weight:600;overflow:hidden;cursor:default;overflow-wrap:break-word;hyphens:auto}',
'.cal-e.ed{cursor:pointer}.cal-e.sel{outline:2px solid var(--accent)}',
'.cal-ok,.cal-no{position:absolute;top:1px;right:2px;font-size:9px;font-weight:700;line-height:1}',
'.cal-ok{color:#2f8a4a}.cal-no{color:#c0392b}',
'.cal-leg{display:flex;flex-wrap:wrap;gap:8px 16px;font-size:13px;font-weight:500;color:var(--ink);margin:6px 0 14px}',
'.cal-leg span{display:inline-flex;align-items:center;gap:5px}',
'.cal-dot{width:14px;height:14px;border-radius:4px;display:inline-block}',
'.cal-form{display:grid;gap:8px;margin-top:14px;border-top:1px solid var(--line);padding-top:12px}',
'.cal-form .r{display:flex;gap:8px;flex-wrap:wrap}.cal-form .r>*{flex:1;min-width:130px}',
'.cal-sel{margin-top:12px;border:1px solid var(--line);border-radius:10px;padding:10px 12px;display:grid;gap:6px}',
'.cal-over{outline:2px dashed var(--accent);outline-offset:-2px}.cal-e[draggable=true]{cursor:grab}.cal-ws{margin-top:16px;border-top:1px solid var(--line);padding-top:12px}.cal-wsr{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--line)}.cal-wsr:last-child{border-bottom:0}.cal-wsr .nm{flex:1 1 220px;min-width:0}.cal-wsr .ac{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
'.cal-list{display:none}.cal-li{display:flex;gap:10px;align-items:flex-start;padding:7px 0;border-bottom:1px solid var(--line);font-size:13px}.cal-li .dt{min-width:86px;color:var(--mute);font-size:12px}.cal-li .cal-bar{flex:0 0 4px;width:4px;height:auto;align-self:stretch;border-radius:2px;margin:0}.cal-li .tx{flex:1;min-width:0}.cal-li .tx b{font-weight:500}.cal-mo{font-weight:600;font-size:14px;margin:12px 0 2px}',
'@media (max-width:640px){.cal-wrap{display:none}.cal-list{display:block}}'].join('');document.head.append(s)}
const calMov=e=>/^[cwi]:/.test(e.key);
let calWsAll=false;
const calTo24=t=>{t=String(t||'').toLowerCase().trim();if(!t)return '';const ap=t.slice(-2)==='pm'?'pm':(t.slice(-2)==='am'?'am':'');const p=t.replace('am','').replace('pm','').trim().split(':');let h=parseInt(p[0],10),m=parseInt(p[1]||'0',10);if(isNaN(h))return '';if(isNaN(m))m=0;if(ap==='pm'&&h<12)h+=12;if(ap==='am'&&h===12)h=0;return (h<10?'0':'')+h+':'+(m<10?'0':'')+m};
const calFrom24=v=>{if(!v)return '';const p=v.split(':');const h=parseInt(p[0],10),m=p[1]||'00';return ((h%12)||12)+':'+m+(h>=12?'pm':'am')};
function calWsEditor(id,date,time,dur,post,before){const lab=(t,el)=>$('label',{style:'display:flex;flex-direction:column;gap:3px;font-size:11.5px;color:var(--mute)'},t,el);
const dI=$('input',{type:'date',value:date||''}),tI=$('input',{type:'time',value:calTo24(time),step:'300'}),dS=$('select',{},$('option',{value:''},'Not set'),[30,50,90].map(n=>$('option',{value:String(n)},calLen(n))));dS.value=String(dur||'');if(dur&&!dS.value){dS.append($('option',{value:String(dur)},calLen(dur)));dS.value=String(dur)}
return $('div',{style:'display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-top:8px'},lab('Date',dI),lab('Start time',tI),lab('How long',dS),$('button',{style:'padding:6px 12px;font-size:13px',onclick:()=>{if(!dI.value){alert('Pick a date');return}if(before)before();post({action:'wsedit',id:id,date:dI.value,time:calFrom24(tI.value),duration:dS.value})}},'Save changes'))}
const calLen=d=>{const n=parseInt(d,10);if(!n)return '';const h=Math.floor(n/60),m=n%60;return (h?h+(h===1?' hr':' hrs'):'')+(h&&m?' ':'')+(m?m+' min':'')};
const CAL_WSE={requested:'Claude is building the email',preview:'Email preview ready for your approval',changes:'Changes requested, Claude is updating the email',approved:'Email approved, Claude is scheduling it',scheduled:'Email scheduled in Digital Stack',sent:'Email sent'};
const CAL_AUD={members:'Active members',prospects:'Prospects',former:'Former members',everyone:'Everyone',both:'Members and prospects'};
const CAL_KIND={closed:['Studio closed','#DC2626'],holiday:['Public holiday','#EAB308'],event:['Event','#16A34A'],campaign:['Offer','#EC4899'],email:['Email','#2563EB'],social:['Social media','#06B6D4'],workshop:['Workshop','#F97316'],reminder:['Reminder','#475569']};
function calCard(cal,edit,post){
calStyle();
const items=(cal&&cal.items)||[];
const now=new Date(Date.now()+10*3600e3);const today=now.toISOString().slice(0,10);
const pad=n=>(n<10?'0':'')+n;
const chip=(e,ds)=>{const k=CAL_KIND[e.kind]||CAL_KIND.event;
const mark=e.status==='ready'?$('span',{class:'cal-ok',title:'Scheduled and ready'},'✓'):(e.status==='todo'?$('span',{class:'cal-no',title:'Work needed'},'✗'):null);
const el=$('div',{class:'cal-e'+(edit?' ed':'')+(calSel&&calSel.key===e.key?' sel':''),style:'border-left-color:'+k[1]+';--kc:'+k[1],title:k[0]+': '+e.title+(e.note?'. '+e.note:'')},(e.time&&ds===e.date?e.time+' ':'')+e.title,mark);
if(edit){el.addEventListener('click',()=>{calSel=(calSel&&calSel.key===e.key)?null:e;render()});if(calMov(e)){el.setAttribute('draggable','true');el.addEventListener('dragstart',ev=>{ev.dataTransfer.setData('text/plain',e.key);ev.dataTransfer.effectAllowed='move'})}}return el};
const month=(yy,mm)=>{const first=new Date(Date.UTC(yy,mm,1));const days=new Date(Date.UTC(yy,mm+1,0)).getUTCDate();const lead=(first.getUTCDay()+6)%7;const cells=[];
for(let i=0;i<lead;i++)cells.push($('div',{class:'cal-c cal-x'}));
for(let d=1;d<=days;d++){const ds=yy+'-'+pad(mm+1)+'-'+pad(d);const evs=items.filter(e=>e.date<=ds&&(e.end||e.date)>=ds);
const cc=$('div',{class:'cal-c'+(ds===today?' cal-today':'')+(ds<today?' cal-past':'')+(evs.some(e=>e.kind==='closed')?' cal-closed':'')},$('div',{class:'cal-d'},String(d)),evs.map(e=>chip(e,ds)));
if(edit){cc.addEventListener('dragover',ev=>{ev.preventDefault();cc.classList.add('cal-over')});cc.addEventListener('dragleave',()=>cc.classList.remove('cal-over'));cc.addEventListener('drop',ev=>{ev.preventDefault();cc.classList.remove('cal-over');const k=ev.dataTransfer.getData('text/plain');const it=items.find(x=>x.key===k);if(it&&it.date!==ds){calSel=null;post({action:'move',key:k,date:ds})}})}
cells.push(cc)}
const name=first.toLocaleDateString('en-AU',{month:'long',year:'numeric',timeZone:'UTC'});
return $('div',{},$('h3',{class:'cal-h'},name),$('div',{class:'cal-g'},['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(w=>$('div',{class:'cal-w'},w)),cells))};
const y=now.getUTCFullYear(),m=now.getUTCMonth();
const fmtD=ds=>new Date(ds+'T00:00:00Z').toLocaleDateString('en-AU',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'});
const list=$('div',{class:'cal-list'});let lastMo='';
for(const e of items){const mo=new Date(e.date+'T00:00:00Z').toLocaleDateString('en-AU',{month:'long',year:'numeric',timeZone:'UTC'});if(mo!==lastMo){list.append($('div',{class:'cal-mo'},mo));lastMo=mo}const k=CAL_KIND[e.kind]||CAL_KIND.event;
const li=$('div',{class:'cal-li'+(e.date<today&&(e.end||e.date)<today?' cal-past':'')},$('span',{class:'cal-bar',style:'background:'+k[1]}),$('span',{class:'dt'},fmtD(e.date)+(e.end&&e.end!==e.date?' to '+fmtD(e.end):'')),$('span',{class:'tx'},$('b',{},e.title),e.time?' · '+e.time:'',$('div',{class:'mute',style:'font-size:12px'},k[0])),e.status==='ready'?$('b',{class:'cal-ok',style:'position:static;font-size:12px'},'✓'):(e.status==='todo'?$('b',{class:'cal-no',style:'position:static;font-size:12px'},'✗'):null));
if(edit)li.addEventListener('click',()=>{calSel=(calSel&&calSel.key===e.key)?null:e;render()});list.append(li)}
const leg=$('div',{class:'cal-leg'},Object.keys(CAL_KIND).map(k=>$('span',{},$('span',{class:'cal-dot',style:'background:'+CAL_KIND[k][1]}),CAL_KIND[k][0])),$('span',{},$('b',{class:'cal-ok',style:'position:static'},'✓'),'Scheduled and ready'),$('span',{},$('b',{class:'cal-no',style:'position:static'},'✗'),'Work needed'));
const card=$('div',{class:'card wide t-meet'},$('h2',{},'Month overview'),$('div',{class:'mute',style:'font-size:13px;margin-bottom:6px'},'Events, campaigns, emails, workshops, public holidays and closures for this month and next. Not the class timetable.'),leg,
$('div',{class:'cal-wrap'},month(y,m),month(m===11?y+1:y,(m+1)%12)),list);
if(!edit)return card;
if(calSel){const e=calSel;const k=CAL_KIND[e.kind]||CAL_KIND.event;
const btn=(lab,st)=>$('button',{class:e.status===st?'':'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{post({action:'mark',key:e.key,status:st});calSel=null}},lab);
card.append($('div',{class:'cal-sel'},$('div',{style:'font-weight:600'},e.title),$('div',{class:'mute',style:'font-size:13px'},k[0]+' · '+e.date+(e.end&&e.end!==e.date?' to '+e.end:'')+(e.time?' · '+e.time:'')+(e.src?' · from '+e.src:'')),e.note?$('div',{style:'font-size:13px'},e.note):null,
$('div',{style:'display:flex;gap:6px;flex-wrap:wrap'},btn('✓ Ready','ready'),btn('✗ Work needed','todo'),btn('No mark','none'),e.key.indexOf('c:')===0?$('button',{class:'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{if(confirm('Remove this from the calendar?')){post({action:'remove',id:e.key.slice(2)});calSel=null}}},'Remove'):null),
calMov(e)?(()=>{const mv=$('input',{type:'date',value:e.date});return $('div',{style:'display:flex;gap:6px;align-items:center;flex-wrap:wrap'},$('span',{class:'mute',style:'font-size:13px'},'Move to'),mv,$('button',{class:'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{if(mv.value&&mv.value!==e.date){calSel=null;post({action:'move',key:e.key,date:mv.value})}}},'Move'),$('span',{class:'mute',style:'font-size:12px'},'or drag it to another day'))})():null,
e.wid?calWsEditor(e.wid,e.date,e.time,e.duration,post,()=>{calSel=null}):null))}
const WS=(typeof D!=='undefined'&&D&&D.grassroots&&Array.isArray(D.grassroots.workshops))?D.grassroots.workshops.filter(w=>w.date&&w.date>=today).sort((a,b)=>a.date.localeCompare(b.date)):[];const WSn=WS.length;
if(WS.length){const fmtW=ds=>new Date(ds+'T00:00:00Z').toLocaleDateString('en-AU',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'});
card.append($('div',{class:'cal-ws',id:'ws-approvals'},$('h2',{},'Workshop approvals'),$('div',{class:'mute',style:'font-size:13px;margin-bottom:4px'},'Drag a workshop to another day on the calendar to move it. Approve it here and Claude builds the email advertising it, for you to approve before it goes out.'),
(calWsAll?WS:WS.slice(0,4)).map(w=>{const ap=/approved|confirm/i.test(w.status||'')&&w.email;const em=w.email;
const head=$('div',{class:'nm'},$('div',{style:'font-weight:600'},w.name||'Workshop'),$('div',{class:'mute',style:'font-size:13px'},fmtW(w.date)+(w.time?' · '+w.time:'')+(w.duration?' · '+calLen(w.duration):'')+(w.what?' · '+w.what:'')),
calWsEditor(w.id,w.date,w.time,w.duration,post),
ap?$('div',{style:'font-size:13px;margin-top:2px'},$('b',{class:em.status==='scheduled'||em.status==='sent'?'cal-ok':'cal-no',style:'position:static;font-size:12px;margin-right:4px'},em.status==='scheduled'||em.status==='sent'?'✓':'✗'),'Approved'+(w.approvedBy?' by '+w.approvedBy:'')+'. '+(CAL_AUD[em.audience]||em.audience)+': '+(CAL_WSE[em.status]||em.status)+(em.sendAt?' ('+em.sendAt+')':'')+(em.note?'. '+em.note:'')):null);
if(ap&&em.status==='preview'){const nt=$('input',{type:'text',placeholder:'What should change?'});
return $('div',{class:'cal-wsr',style:'align-items:flex-start'},$('div',{class:'nm'},head,em.subject?$('div',{style:'font-size:13px;margin-top:6px'},'Subject: '+em.subject):null,
$('a',{href:'/api/wsimg?id='+encodeURIComponent(w.id)+'&v='+em.img,target:'_blank',rel:'noopener'},$('img',{src:'/api/wsimg?id='+encodeURIComponent(w.id)+'&v='+em.img,alt:'Email preview',style:'display:block;width:180px;max-width:100%;margin-top:8px;border:1px solid var(--line);border-radius:6px'}))),
$('div',{class:'ac',style:'flex-direction:column;align-items:stretch;min-width:200px'},$('button',{style:'padding:6px 12px;font-size:13px',onclick:()=>post({action:'emailapprove',id:w.id})},'Approve email'),nt,$('button',{class:'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{if(!nt.value.trim()){alert('Say what should change');return}post({action:'emailchanges',id:w.id,note:nt.value})}},'Ask for changes')))}
if(ap){const up=$('input',{type:'file',accept:'image/jpeg',id:'wsup-'+w.id,style:'font-size:12px;max-width:220px'}),sj=$('input',{type:'text',id:'wssub-'+w.id,placeholder:'Subject'}),sa=$('input',{type:'text',id:'wssend-'+w.id,placeholder:'Send time'});
up.addEventListener('change',async()=>{const fl=up.files&&up.files[0];if(!fl)return;const r=await fetch('/api/wspreview?id='+encodeURIComponent(w.id)+'&subject='+encodeURIComponent(sj.value)+'&sendAt='+encodeURIComponent(sa.value),{method:'POST',headers:{'content-type':'image/jpeg'},body:fl});const j=await r.json().catch(()=>({}));if(!r.ok){alert(j.error||'Upload failed');return}D.calendar=j.calendar;D.grassroots=j.grassroots;render()});
const box=['requested','changes'].includes(em.status)?$('details',{style:'font-size:12px'},$('summary',{class:'mute'},'Attach the email preview'),$('div',{style:'display:grid;gap:6px;margin-top:6px'},sj,sa,up)):null;
return $('div',{class:'cal-wsr'},head,$('div',{class:'ac',style:'flex-direction:column;align-items:flex-end'},em.changes&&em.status==='changes'?$('div',{class:'mute',style:'font-size:12px;max-width:260px'},'Asked for: '+em.changes):null,box,$('button',{class:'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{if(confirm('Undo the approval for '+(w.name||'this workshop')+'?'))post({action:'unapprove',id:w.id})}},'Undo approval')))}
const au=$('select',{'aria-label':'Who the email goes to'},$('option',{value:'everyone'},'Email everyone'),$('option',{value:'members'},'Email active members'),$('option',{value:'prospects'},'Email prospects'),$('option',{value:'former'},'Email former members'));
return $('div',{class:'cal-wsr'},head,$('div',{class:'ac'},au,$('button',{style:'padding:6px 12px;font-size:13px',onclick:()=>post({action:'approve',id:w.id,audience:au.value})},'Approve and create email')))}),WSn>4?$('button',{class:'ghost',style:'margin-top:10px;padding:5px 12px;font-size:13px',onclick:()=>{calWsAll=!calWsAll;render()}},calWsAll?'Show fewer':'Show all '+WSn+' workshops'):null))}
const f=(type,ph)=>$('input',{type:type,placeholder:ph||''});
const d1=f('date'),d2=f('date'),ti=f('text','What is it?'),tm=f('text','Time (optional)'),no=f('text','Note (optional)');
const ki=$('select',{},Object.keys(CAL_KIND).map(k=>$('option',{value:k},CAL_KIND[k][0])));
const stt=$('select',{},$('option',{value:'todo'},'✗ Work needed'),$('option',{value:'ready'},'✓ Ready'),$('option',{value:''},'No mark'));
card.append($('details',{class:'cal-form'},$('summary',{},'Add to the calendar'),$('div',{class:'r',style:'margin-top:8px'},ti,ki),$('div',{class:'r'},$('label',{class:'mute',style:'font-size:12px'},'Date',d1),$('label',{class:'mute',style:'font-size:12px'},'End date (optional)',d2),tm),$('div',{class:'r'},no,stt),
$('button',{onclick:()=>{if(!ti.value.trim()||!d1.value){alert('Add what it is and a date');return}post({action:'add',title:ti.value,date:d1.value,end:d2.value,time:tm.value,note:no.value,kind:ki.value,status:stt.value})}},'Add')));
return card}
async function postCal(b){
if(!getWho()){alert('Choose your name first (on the Staff to-do or Notice board)');return false}
const r=await fetch('/api/calendar',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});
if(!r.ok){let m='That did not save. Try again.';try{m=(await r.json()).error||m}catch(e){}alert(m);return false}
const j=await r.json();D.calendar=j.calendar;if(j.grassroots)D.grassroots=j.grassroots;render();return true;
}
/* newsletter builder */
let nlMonth='',nlDraft=null;
const NL_KINDS={workshop:1,event:1,campaign:1,closed:1,holiday:1};
function nlNextMonth(){const n=new Date(Date.now()+10*3600e3);const y=n.getUTCFullYear(),m=n.getUTCMonth()+1;return m===12?(y+1)+'-01':y+'-'+(m+1<10?'0':'')+(m+1)}
function nlThisMonth(){return new Date(Date.now()+10*3600e3).toISOString().slice(0,7)}
function nlMonthName(ym){return new Date(ym+'-01T12:00:00Z').toLocaleDateString('en-AU',{month:'long',year:'numeric',timeZone:'UTC'})}
function nlItems(ym){const its=((D.calendar&&D.calendar.items)||[]).filter(e=>NL_KINDS[e.kind]&&(e.date.slice(0,7)===ym||((e.end||e.date).slice(0,7)>=ym&&e.date.slice(0,7)<ym)));return its}
function nlLoad(ym){const saved=(D.newsletter||{})[ym];nlDraft=saved?JSON.parse(JSON.stringify(saved)):{intro:'',subject:'',items:{},extras:[],ideas:{},status:'draft'};nlDraft.items=nlDraft.items||{};nlDraft.extras=nlDraft.extras||[];nlDraft.ideas=nlDraft.ideas||{};nlMonth=ym}
function nlFmt(ds){return new Date(ds+'T12:00:00Z').toLocaleDateString('en-AU',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'})}
function nlText(e){const it=nlDraft.items[e.key];return it&&it.text?it.text:(e.note||'').replace(/Status: [A-Za-z]+/,'').replace(/Runs for [^.]+[.] ?/,'').trim()}
function nlPreview(){const ym=nlMonth,items=nlItems(ym).filter(e=>!(nlDraft.items[e.key]&&nlDraft.items[e.key].off));
const H=(t)=>$('div',{style:'font-weight:700;font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:#4A78B5;margin:22px 0 10px'},t);
const box=$('div',{style:'max-width:600px;margin:0 auto;background:#F4EFE8;color:#1E2A35;border-radius:12px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.08)'});
box.append($('div',{style:'background:#5C8CC9;color:#fff;padding:16px 22px;display:flex;justify-content:space-between;align-items:center;gap:10px'},$('b',{style:'letter-spacing:.12em;font-size:13px'},'CLUB PILATES'),$('span',{style:'font-size:12px;letter-spacing:.14em;text-transform:uppercase'},'Sippy Downs')));
const body=$('div',{style:'padding:20px 22px 24px'});
body.append($('div',{style:'font-size:12px;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:#4A78B5'},nlMonthName(ym)+' newsletter'),$('div',{style:'font-size:28px;font-weight:700;line-height:1.1;margin-top:8px'},nlDraft.subject||('What’s on in '+nlMonthName(ym).split(' ')[0])));
body.append($('div',{style:'font-size:15px;line-height:1.55;margin-top:12px;white-space:pre-wrap;'+(nlDraft.intro?'':'color:#9AA3AA;font-style:italic')},nlDraft.intro||'Your hello note goes here. Write it on the left.'));
const dated=items.slice().sort((a,b)=>a.date.localeCompare(b.date));
if(dated.length){body.append(H('Dates for your diary'));dated.forEach(e=>{const k=CAL_KIND[e.kind]||CAL_KIND.event;body.append($('div',{style:'display:flex;gap:12px;align-items:flex-start;padding:8px 0;border-bottom:1px solid #DDD3C6'},$('div',{style:'flex:none;width:92px;font-weight:700;font-size:13px;color:color-mix(in srgb,'+k[1]+' 75%,#000)'},nlFmt(e.date)),$('div',{style:'flex:1;min-width:0'},$('div',{style:'font-weight:600;font-size:14.5px'},e.title),e.time?$('div',{style:'font-size:12.5px;color:#56676E'},e.time+(e.duration?' · '+calLen(e.duration):'')):null)))})}
const ws=items.filter(e=>e.kind==='workshop');
if(ws.length){body.append(H('Workshops'));ws.forEach(e=>body.append($('div',{style:'background:#fff;border-radius:12px;padding:14px 16px;margin-bottom:8px;border-left:5px solid #F97316'},$('div',{style:'font-weight:700;font-size:17px'},e.title),$('div',{style:'font-size:13px;color:#56676E;margin-top:2px'},nlFmt(e.date)+(e.time?', '+e.time:'')+(e.duration?' · '+calLen(e.duration):'')),nlText(e)?$('div',{style:'font-size:14px;line-height:1.5;margin-top:6px'},nlText(e)):null)))}
const offers=items.filter(e=>e.kind==='campaign');
if(offers.length){body.append(H('Offers'));offers.forEach(e=>body.append($('div',{style:'background:#FDE7F1;border-radius:12px;padding:14px 16px;margin-bottom:8px'},$('div',{style:'font-weight:700;font-size:16px'},e.title),nlText(e)?$('div',{style:'font-size:14px;line-height:1.5;margin-top:4px'},nlText(e)):null)))}
const ev=items.filter(e=>e.kind==='event');
if(ev.length){body.append(H('Events'));ev.forEach(e=>body.append($('div',{style:'background:#E3F4E8;border-radius:12px;padding:14px 16px;margin-bottom:8px'},$('div',{style:'font-weight:700;font-size:16px'},e.title),$('div',{style:'font-size:13px;color:#56676E'},nlFmt(e.date)+(e.time?', '+e.time:'')),nlText(e)?$('div',{style:'font-size:14px;line-height:1.5;margin-top:4px'},nlText(e)):null)))}
const hrs=items.filter(e=>e.kind==='closed'||e.kind==='holiday');
if(hrs.length){body.append(H('Studio hours'));body.append($('div',{style:'background:#fff;border-radius:12px;padding:12px 16px'},hrs.map(e=>$('div',{style:'font-size:14px;padding:3px 0'},$('b',{},nlFmt(e.date)+': '),e.kind==='closed'?'Studio closed':e.title))))}
nlDraft.extras.forEach(x=>{if(!x.title&&!x.text)return;body.append(H(x.title||'More news'));body.append($('div',{style:'font-size:14.5px;line-height:1.55;white-space:pre-wrap'},x.text))});
const ideas=(D.nlideas||[]).filter(x=>nlDraft.ideas[x.id]);
if(ideas.length){body.append(H('From the studio'));ideas.forEach(x=>body.append($('div',{style:'font-size:14.5px;line-height:1.5;padding:4px 0'},'• '+x.text)))}
body.append($('div',{style:'margin-top:22px;background:#1E2A35;color:#fff;border-radius:14px;padding:16px 18px;font-size:14px'},$('b',{style:'font-size:17px;display:block'},'See you in the studio'),'Book in the Club Pilates app or ask at reception.'));
box.append(body);return box}
function nlView(){
if(!nlDraft||!nlMonth)nlLoad(nlNextMonth());
const pv=$('div',{});const upd=()=>pv.replaceChildren(nlPreview());upd();
const lab=(t)=>$('div',{style:'font-size:12px;font-weight:600;color:var(--mute);margin:14px 0 4px;text-transform:uppercase;letter-spacing:.06em'},t);
const ms=$('select',{},[nlThisMonth(),nlNextMonth()].filter((v,i,a)=>a.indexOf(v)===i).map(m=>$('option',{value:m},nlMonthName(m))));ms.value=nlMonth;ms.addEventListener('change',()=>{nlLoad(ms.value);render()});
const sj=$('input',{type:'text',placeholder:'Headline, e.g. What’s on in January',value:nlDraft.subject||'',style:'width:100%'});sj.addEventListener('input',()=>{nlDraft.subject=sj.value;upd()});
const it=$('textarea',{rows:'5',placeholder:'Your hello note for the month',style:'width:100%'});it.value=nlDraft.intro||'';it.addEventListener('input',()=>{nlDraft.intro=it.value;upd()});
const items=nlItems(nlMonth).sort((a,b)=>a.date.localeCompare(b.date));
const rows=items.map(e=>{const k=CAL_KIND[e.kind]||CAL_KIND.event;const st=nlDraft.items[e.key]||{};const cb=$('input',{type:'checkbox'});cb.checked=!st.off;
const ta=$('textarea',{rows:'2',placeholder:'Words for the newsletter (optional)',style:'width:100%;margin-top:4px'});ta.value=st.text||'';
const save=()=>{nlDraft.items[e.key]={off:!cb.checked,text:ta.value};upd()};cb.addEventListener('change',save);ta.addEventListener('input',save);
return $('div',{style:'border-left:5px solid '+k[1]+';background:color-mix(in srgb,'+k[1]+' 10%,var(--card));border-radius:8px;padding:8px 10px;margin-bottom:6px'},$('label',{style:'display:flex;gap:8px;align-items:center;font-weight:600'},cb,$('span',{},nlFmt(e.date)+': '+e.title),$('span',{style:'font-size:11px;font-weight:600;color:color-mix(in srgb,'+k[1]+' 75%,#000)'},k[0])),ta)});
const ideaRows=(D.nlideas||[]).map(x=>{const cb=$('input',{type:'checkbox'});cb.checked=!!nlDraft.ideas[x.id];cb.addEventListener('change',()=>{if(cb.checked)nlDraft.ideas[x.id]=true;else delete nlDraft.ideas[x.id];upd()});return $('label',{style:'display:flex;gap:8px;align-items:flex-start;font-size:14px;padding:3px 0'},cb,$('span',{},x.text))});
const exBox=$('div',{});const drawEx=()=>exBox.replaceChildren(...nlDraft.extras.map((x,i)=>{const t=$('input',{type:'text',placeholder:'Section heading',value:x.title||'',style:'width:100%'}),b=$('textarea',{rows:'3',placeholder:'Section text',style:'width:100%;margin-top:4px'});b.value=x.text||'';t.addEventListener('input',()=>{x.title=t.value;upd()});b.addEventListener('input',()=>{x.text=b.value;upd()});
return $('div',{style:'border:1px solid var(--line);border-radius:8px;padding:8px;margin-bottom:6px'},t,b,$('button',{class:'ghost',style:'padding:3px 10px;font-size:12px;margin-top:4px',onclick:()=>{nlDraft.extras.splice(i,1);drawEx();upd()}},'Remove section'))}));drawEx();
const sts=$('select',{},$('option',{value:'draft'},'Draft: still working on it'),$('option',{value:'ready'},'Ready: Claude builds the email for approval'));sts.value=nlDraft.status||'draft';sts.addEventListener('change',()=>{nlDraft.status=sts.value});
const saved=(D.newsletter||{})[nlMonth];
const saveBtn=$('button',{style:'padding:8px 16px',onclick:async()=>{const r=await fetch('/api/newsletter',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho(),action:'save',month:nlMonth},nlDraft))});const j=await r.json().catch(()=>({}));if(!r.ok){alert(j.error||'That did not save');return}D.newsletter=j.newsletter;nlLoad(nlMonth);render()}},'Save newsletter');
const ed=$('div',{style:'min-width:0'},lab('Which month'),ms,lab('Headline'),sj,lab('Hello note'),it,lab('What goes in (from the Month overview)'),rows.length?rows:$('div',{class:'mute'},'Nothing on the Month overview for '+nlMonthName(nlMonth)+' yet. Add workshops, events, offers and closures there and they appear here.'),
lab('Newsletter ideas from the team'),ideaRows.length?ideaRows:$('div',{class:'mute',style:'font-size:13px'},'No ideas yet. The team can drop them in Staff to-do.'),
lab('Extra sections'),exBox,$('button',{class:'ghost',style:'padding:4px 12px;font-size:13px',onclick:()=>{nlDraft.extras.push({id:String(Date.now()),title:'',text:''});drawEx()}},'+ Add a section'),
lab('Status'),sts,$('div',{style:'display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:14px'},saveBtn,$('span',{class:'mute',style:'font-size:12px'},saved?'Last saved '+fmtD(saved.upd)+(saved.by?' by '+saved.by:''):'Not saved yet')));
return [$('div',{class:'card wide'},$('h2',{},nlMonthName(nlMonth)+' newsletter'),$('div',{class:'mute',style:'font-size:13px'},'Built automatically from the Month overview and the team’s newsletter ideas. Change anything on the left and the preview updates. Save as you go, so it is ready well before the end of the month.'),
$('div',{style:'display:grid;gap:22px;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));margin-top:10px;align-items:start'},ed,$('div',{style:'min-width:0;position:sticky;top:10px'},lab('Preview'),pv)))]}
async function postGR(b){
if(!getWho()){alert('Choose your name first (on the Staff to-do or Notice board)');return false}
const r=await fetch('/api/grassroots',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});
if(!r.ok){alert('That did not save. Try again.');return false}
const j=await r.json();D.grassroots=j.grassroots||{};render();return true;
}
function grCard(kind){
const cfg=GR[kind],rows=((D.grassroots||{})[kind])||[];
const ins=cfg.fields.map(([k,l,t,opts])=>{let el;if(t==='select'){el=$('select',{},$('option',{value:''},l),opts.map(o=>$('option',{value:o},o)))}else{el=$('input',{type:t,placeholder:l,title:l,maxlength:'300'});if(t==='text')el.style.flex='1'}return {k,el}});
const month=new Date(Date.now()+10*3600e3).toISOString().slice(0,7);
const extra=kind==='outreach'?' · '+rows.filter(r=>(r.date||'').startsWith(month)).reduce((a,r)=>a+(+r.leads||0),0)+' leads this month':'';
const sorted=rows.slice().sort((a,b)=>String(b.date||b.checked||'').localeCompare(String(a.date||a.checked||''))||b.at-a.at);
return $('div',{class:'card t-leads',id:'gr-'+kind},$('h2',{},cfg.title+' ('+rows.length+')'+extra),
sorted.length?sorted.slice(0,60).map(r=>$('div',{class:'row',style:'flex-wrap:wrap'},
$('span',{style:'flex:1;min-width:160px'},$('div',{style:'font-weight:600'},r[cfg.main]||'(no name)'),
$('div',{class:'mute',style:'font-size:12px'},cfg.fields.filter(([k])=>k!==cfg.main&&k!=='status'&&r[k]).map(([k,l])=>(k==='leads'?r[k]+' leads':k==='checked'?'checked '+r[k]:r[k])).join(' · '))),
$('span',{style:'display:flex;gap:6px;align-items:center'},
cfg.fields.some(([k])=>k==='status')?(()=>{const opts=cfg.fields.find(([k])=>k==='status')[3];const s=$('select',{style:'font-size:12px;padding:3px 8px'},opts.map(o=>$('option',{value:o},o)));s.value=r.status||opts[0];s.addEventListener('change',()=>postGR({action:'update',kind,id:r.id,fields:{status:s.value}}));return s})():null,
kind==='partners'?$('button',{class:'ghost',style:'padding:3px 8px;font-size:12px',onclick:()=>postGR({action:'update',kind,id:r.id,fields:{checked:new Date(Date.now()+10*3600e3).toISOString().slice(0,10)}})},'Checked today'):null,
$('button',{class:'ghost',style:'padding:3px 8px;font-size:12px',onclick:()=>{if(confirm('Remove this?'))postGR({action:'delete',kind,id:r.id})}},'Remove')))):$('div',{class:'mute'},'Nothing yet.'),
$('details',{class:'mg',style:'margin-top:8px'},$('summary',{},'+ Add'),$('div',{class:'arow',style:'margin-top:6px'},ins.map(i=>i.el),
$('button',{onclick:()=>{const fields={};ins.forEach(i=>{if(i.el.value)fields[i.k]=i.el.value});if(!fields[cfg.main]){alert('Fill in '+cfg.fields.find(([k])=>k===cfg.main)[1]);return}postGR({action:'add',kind,fields})}},'Add'))));
}
/* retention */
async function postLoy(b){
if(!getWho()){alert('Choose your name first (on the Staff to-do or Notice board)');return}
const r=await fetch('/api/loyalty',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});
if(!r.ok){alert('That did not save. Try again.');return}
const j=await r.json();D.loyalty=j.loyalty;render();
}
function loyRows(list,fn,empty){return list&&list.length?list.map(fn):$('div',{class:'mute'},empty)}
function journeyCard(){
const TAG={Email:'#5C8CC9',Text:'#3E8A87',Reward:'#B9783A',Team:'#7C93AD',Survey:'#8C6BB1'};
const DAYS=[
['Day 0','Welcome','Welcome email: what to expect, book your next 3 classes. 30-day kick-start starts (12 classes in 30 days).',['Email','Text']],
['Day 2','Why Level 1','What Level 1 is teaching your body, and why everyone starts there.',['Email']],
['Day 5','Your centre','Your centre is more than your abs.',['Email']],
['Day 7','Week 1 check-in','Progress text: classes so far and the next goal.',['Text']],
['Day 9','Breathing','Audible or silent, just keep breathing.',['Email']],
['Day 14','Halfway','Halfway through the kick-start: your progress so far. Missed 2 weeks: Anna calls.',['Email','Team']],
['Day 21','The equipment','Meet the Reformer, Wunda chair and springboard.',['Email']],
['Day 30','Kick-start done','Well done email, plus the one-question NPS survey.',['Email','Survey']],
['Day 45','Level up?','Is it time to move up a level? Level Up workshop invite.',['Email']],
['Day 60','Private sessions','Why a private session changes how you move.',['Email']],
['Day 66','Habit formed','The research says this is roughly when it becomes a habit.',['Email']],
['Day 90','Check-in','NPS again. Promoters get a referral and Google review ask; low scores go to Anna.',['Survey','Team']]];
const CLASSES=[
['10','Buddy class','Free buddy class (booked into a class with space).',['Reward','Email','Team']],
['20','Private','Complimentary 30-minute private session.',['Reward','Email','Team']],
['30','Upgrade check','Upgrade offer if coming in often; CP1 and CP2 get a bonus Restore class. Mostly Level 1? Level-up prompt.',['Email','Team']],
['40','Toe socks','A pair of toe socks from the front desk.',['Reward','Email','Team']],
['60','Well done','Well done email with their class count.',['Email']],
['66','Habit','66 classes: it should feel like a habit now, not a push.',['Email']],
['80','Well done','Well done email with their class count.',['Email']],
['100','Celebration','100 classes celebration in studio (and socials if they are happy).',['Reward','Email','Team']],
['120+','Every 20','A well done email every 20 classes after 100.',['Email']]];
const tags=t=>$('div',{style:'display:flex;gap:4px;flex-wrap:wrap;margin-top:6px'},t.map(x=>$('span',{style:'font-size:11px;font-weight:600;color:#fff;background:'+TAG[x]+';border-radius:999px;padding:2px 8px'},x)));
const lane=(title,sub,items)=>$('div',{style:'margin-top:14px'},$('div',{style:'font-weight:600'},title),$('div',{class:'mute',style:'font-size:13px;margin-bottom:8px'},sub),
$('div',{style:'overflow-x:auto;padding-bottom:6px'},$('div',{style:'display:flex;min-width:max-content;position:relative'},
$('div',{style:'position:absolute;left:0;right:0;top:15px;height:2px;background:var(--line,#ddd)'}),
items.map(([k,h,d,t])=>$('div',{style:'width:170px;padding-right:12px;position:relative'},
$('div',{style:'width:32px;height:32px;border-radius:50%;background:#2F5E8E;color:#fff;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;position:relative'},k.replace('Day ','')),
$('div',{class:'mute',style:'font-size:11px;margin-top:6px;text-transform:uppercase;letter-spacing:.06em'},k.indexOf('Day')===0?k:k+' classes'),
$('div',{style:'font-weight:600;font-size:14px;margin-top:2px'},h),
$('div',{style:'font-size:12.5px;line-height:1.4;margin-top:2px'},d),tags(t))))));
return $('div',{class:'card wide t-meet'},$('h2',{},'Member journey: what each member gets, and when'),
$('div',{class:'mute',style:'font-size:14px'},'Two tracks run side by side. New members follow the days track from the day they join; everyone follows the class-count track. Existing members join the class-count track at their current count with a one-off launch email.'),
lane('By days since joining','New members, first 90 days',DAYS),
lane('By class count','Every member, every milestone',CLASSES),
$('div',{style:'display:flex;gap:10px;flex-wrap:wrap;margin-top:10px;font-size:12px'},Object.keys(TAG).map(k=>$('span',{style:'display:flex;align-items:center;gap:5px'},$('span',{style:'width:10px;height:10px;border-radius:50%;background:'+TAG[k]}),k==='Team'?'Team action':k))),
$('div',{class:'note'},'Emails and texts are planned, not sending yet: they switch on once each one is written and approved. Workshops from the Grassroots calendar are invited along the way.'));
}
function retentionView(){
const L=D.loyalty;
if(!L)return [journeyCard(),$('div',{class:'card wide t-meet'},$('h2',{},'Member retention'),$('div',{class:'mute'},'Starting up. The dashboard is about to begin counting classes for every member from ClubReady.'))];
const fmt=d=>d?new Date(d+'T00:00:00').toLocaleDateString('en-AU',{day:'numeric',month:'short',year:'numeric'}):'';
const status=$('div',{class:'card wide t-meet'},$('h2',{},'Member retention'),
L.done?$('div',{},'Class counts are live. Milestones are tracked from '+fmt(new Date(L.live+10*3600e3).toISOString().slice(0,10))+' onwards.'):$('div',{},$('div',{style:'font-weight:600'},'Counting class history: back to '+fmt(L.back)+' so far.'),$('div',{class:'mute',style:'font-size:14px'},'Milestones switch on once the full history is counted, so nobody gets a false milestone. This takes a few days and runs on its own.')),
$('div',{class:'mute',style:'font-size:13px;margin-top:6px'},L.counted+' people counted, '+L.members+' current members matched.'),
$('details',{class:'mg',style:'margin-top:8px'},$('summary',{},'Milestones and rewards'),L.milestones.map(([m,r])=>$('div',{class:'row'},$('span',{},m+' classes'),$('span',{class:'mute'},r))),$('div',{class:'row'},$('span',{},'Every 20 after 100'),$('span',{class:'mute'},'Well done message'))));
const ev=$('div',{class:'card wide t-tasks'},$('h2',{},'Milestones in the last 30 days ('+L.events.length+')'),
loyRows(L.events,e=>$('div',{class:'row',style:'flex-wrap:wrap'},$('span',{style:'flex:1;min-width:160px'},$('div',{style:'font-weight:600'},e.f+' · '+e.m+' classes'),$('div',{class:'mute',style:'font-size:12px'},fmt(e.d)+' · '+e.reward)),
e.give?(e.given?$('span',{style:'display:flex;gap:6px;align-items:center'},$('span',{class:'mute',style:'font-size:12px'},'Given by '+(e.given.by||'')),$('button',{class:'ghost',style:'padding:3px 8px;font-size:12px',onclick:()=>postLoy({action:'undo',id:e.id,m:e.m})},'Undo')):$('button',{style:'padding:4px 10px;font-size:13px',onclick:()=>postLoy({action:'given',id:e.id,m:e.m})},'Mark given')):null),
L.done?'No milestones yet this month.':'Milestones start once the class history is counted.'),
$('div',{class:'note'},'Buddy classes go into classes with space only. Toe socks and private sessions: tick Mark given once handed over or booked.'));
const soon=$('div',{class:'card t-leads'},$('h2',{},'Coming up: within 2 classes ('+L.soon.length+')'),loyRows(L.soon,p=>$('div',{class:'row'},$('span',{},p.f),$('span',{class:'mute',style:'font-size:13px'},p.n+' now · '+p.next+': '+p.reward)),'Nobody close to a milestone right now.'),$('div',{class:'note'},'Great people to cheer on at the desk this week.'));
const lvl=$('div',{class:'card t-meet'},$('h2',{},'Ready to level up ('+L.levelUp.length+')'),loyRows(L.levelUp,p=>$('div',{class:'row'},$('span',{},p.f),$('span',{class:'mute',style:'font-size:13px'},p.n+' classes · '+p.l1+'% Level 1 lately')),'Nobody stuck at Level 1.'),$('div',{class:'note'},'Over 30 classes and at least 60% of their last classes at Level 1. Invite them to a 1.5 class or the next Level Up workshop.'));
const up=$('div',{class:'card t-sales'},$('h2',{},'Upgrade conversations ('+L.upgrade.length+')'),loyRows(L.upgrade,p=>$('div',{class:'row'},$('span',{},p.f),$('span',{class:'mute',style:'font-size:13px'},p.n+' classes · '+p.pk)),'No CP1 or CP2 members ready yet.'),$('div',{class:'note'},'On CP1 or CP2, over 30 classes and coming in regularly. Offer the upgrade, or a bonus Restore class if they have not tried one.'));
const quiet=$('div',{class:'card t-tasks'},$('h2',{},'Gone quiet: 14+ days ('+L.quiet.length+')'),loyRows(L.quiet,p=>$('div',{class:'row'},$('span',{},p.f),$('span',{class:'mute',style:'font-size:13px'},p.days+' days · '+p.n+' classes')),'Everyone has been in recently.'),$('div',{class:'note'},'Loyalty first: a friendly text about their next milestone often brings people back faster than a "we miss you".'));
const order=['0-9','10-19','20-29','30-39','40-49','50-59','60-69','70-79','80-89','90-99','100+'];
const bands=$('div',{class:'card t-leads'},$('h2',{},'Current members by class count'),order.filter(b=>L.bands[b]).map(b=>$('div',{class:'row'},$('span',{},b+' classes'),$('span',{style:'font-weight:600'},String(L.bands[b])))),$('div',{class:'note'},'These groups decide which "well done, here is your class count" email each existing member gets at launch.'));
return [journeyCard(),status,ev,soon,lvl,up,quiet,bands,grCard('workshops')];
}

function marketingCard(){
const L=[['Club Pilates approvals','https://claude.ai/artifact/BhzZ3Rfof5rx6yb5s6Xuxu','Approve posts, stories and ads before they go out'],['Sales strategy','https://claude.ai/artifact/WiM4Qjb1PXZ1kqqbdYEsqd','Offers and campaign plan'],['Instagram @clubpilatessippy','https://www.instagram.com/clubpilatessippy/','Stories, comments and messages'],['Sales & Funnels','https://claude.ai/artifact/Rm5s9P78AS7Li1WedjvwkY','Weekly leads, intros and joins']];
return $('div',{class:'card wide t-meet'},$('h2',{},'Marketing'),L.map(([n,u,d])=>$('div',{class:'lk'},$('span',{},$('a',{href:u,target:'_blank',rel:'noopener'},n),$('div',{class:'nt'},d)))),
$('div',{class:'note'},'Content tasks (plan socials, milestones reel, Google profile photo) stay on the Staff to-do list.'));
}

function financeCard(){
const f=D.finance;
if(!f||!f.at)return $('div',{class:'card wide t-tasks'},$('h2',{},'Financials'),$('div',{style:'font-weight:600;margin-bottom:4px'},'Club Pilates Xero is not connected yet.'),$('div',{class:'mute',style:'font-size:14px'},'Once it is, this shows the month so far: income, expenses, net profit, cash in the bank and bills owing, refreshed every Monday morning.'),$('div',{class:'note'},'Manager view only. Instructors never see this page.'));
const m=v=>typeof v==='number'?(v<0?'-$':'$')+Math.abs(v).toLocaleString('en-AU',{maximumFractionDigits:0}):dash;
const R=[['Income',f.income],['Expenses',f.expenses],['Net profit',f.net],['Cash in the bank',f.cash],['Bills owing',f.payables],['Owed to us',f.receivables]].filter(r=>r[1]!=null);
return $('div',{class:'card wide t-tasks'},$('h2',{},'Financials'+(f.period?' · '+f.period:'')),R.map(([k,v])=>$('div',{class:'row'},$('span',{},k),$('span',{style:'font-weight:600'+(k==='Net profit'&&v<0?';color:var(--bad)':'')},m(v)))),src('Xero',f.at));
}
const SECT={newsletter:'Newsletter',calendar:'Month overview',retention:'Member retention',members:'Members',todo:'Staff to-do',checklists:'Checklists',sales:'Sales',marketing:'Marketing',grassroots:'Grassroots',finance:'Financials',studio:'Studio today',links:'Useful links',history:'To-do history',meetings:'Meetings',recurring:'Recurring tasks'};
function render(){
const main=document.getElementById('main'),h=location.hash.slice(1),d=D;
const k=SECT[h]?h:'';
document.getElementById('navDash').classList.toggle('on',!['history','meetings','recurring'].includes(k));document.getElementById('navRec').classList.toggle('on',k==='recurring');document.getElementById('navHist').classList.toggle('on',k==='history');document.getElementById('navMeet').classList.toggle('on',k==='meetings');
document.body.classList.toggle('home',!k);
if(!k){main.classList.remove('sec');main.style.removeProperty('--sec');main.replaceChildren(...[appsCard(),glanceCard(),mNoticesCard()].filter(Boolean));return}
const B=backBar(SECT[k]);const ap=APPS.find(a=>a.k===k);main.classList.add('sec');main.style.setProperty('--sec',ap?ap.c:'var(--accent)');
const V={
newsletter:()=>nlView(),
calendar:()=>[calCard(d.calendar,true,postCal)],
members:()=>[memberListCard(),membersCard(d.summary),movementCard(d.summary)],
todo:()=>[nlCard(),todoCard()],
checklists:()=>[checklistCard()],
sales:()=>[leadsCard(d.summary),stageCard(d.summary),hotLeadsCard(),lazeCard(),
blankPanel('Meta: cost per lead','The Club Pilates ad account belongs to the franchisor, so Meta spend and cost per lead appear here once the franchisor login is connected to Meta. New leads and the funnel above come straight from ClubReady.'),
blankPanel('Staff calls and emails','Not available from the ClubReady API. They come from the Lead Management activity dashboard, which needs a signed-in browser.')],
marketing:()=>[marketingCard()],
grassroots:()=>['workshops','partners','events','outreach','ideas'].map(grCard),
retention:()=>retentionView(),
finance:()=>[financeCard()],
studio:()=>[classesCard(d.classes)],
links:()=>[linksCard()],
history:()=>historyView(),
meetings:()=>meetingsView(),
recurring:()=>recurringView()};
main.replaceChildren(B,...V[k]());
}
window.addEventListener('hashchange',()=>window.scrollTo(0,0));

async function load(){
  const r=await fetch('/api/data');if(r.status===401){location.reload();return}
  D=await r.json();D.todos=D.todos||[];D.todolog=D.todolog||[];D.links=D.links||[];D.meetings=D.meetings||[];D.recurring=D.recurring||[];D.checklist=D.checklist||[];D.checks=D.checks||{};const d=D;
  const st=document.getElementById('status');
  const bits=[];bits.push(d.meta&&d.meta.lastDoneAt?'Members and leads updated '+fmtT(d.meta.lastDoneAt):'Waiting for the first refresh');
  if(d.job&&d.job.phase&&d.job.phase!=='done'){const j=d.job;bits.push('refresh in progress ('+(j.phase==='users'?'reading the member list, page '+j.page:j.phase==='status'?'checking members, '+j.idx+' of '+j.total:'finishing')+')')}
  if(d.meta&&d.meta.runStart&&!d.meta.runEnd&&Date.now()-d.meta.runStart>120000)bits.push('last run was cut off at '+fmtT(d.meta.runStart)+' (probably a Cloudflare free plan limit)');
  if(d.meta&&d.meta.lastError)bits.push('last problem: '+d.meta.lastError.message);
  if(dueCount())bits.push(dueCount()+' hot lead follow-up'+(dueCount()>1?'s':'')+' due today or overdue');
  st.textContent=bits.join(' \\u00b7 ');
  render();
}
document.getElementById('navDash').addEventListener('click',()=>{location.hash='';render()});
document.getElementById('navHist').addEventListener('click',()=>{location.hash='history';render()});
document.getElementById('navMeet').addEventListener('click',()=>{location.hash='meetings';render()});
document.getElementById('navInstr').addEventListener('click',()=>{location.href='/instructors'});
document.getElementById('navRec').addEventListener('click',()=>{location.hash='recurring';render()});
window.addEventListener('hashchange',render);
document.getElementById('refresh').addEventListener('click',async e=>{e.target.disabled=true;e.target.textContent='Refreshing...';await fetch('/api/refresh',{method:'POST'});setTimeout(async()=>{await load();e.target.disabled=false;e.target.textContent='Refresh now'},4000)});
load();
</script><a href="https://command-centre.nichola-b57.workers.dev/" target="_self" rel="noopener" title="Back to your Command Centre" onclick="window.location.assign(this.href);return false" style="position:fixed;left:16px;bottom:16px;z-index:2147483647;pointer-events:auto;background:#2B2421;color:#fff;font:500 13px Poppins,system-ui,sans-serif;padding:9px 15px;border-radius:99px;text-decoration:none;box-shadow:0 2px 8px rgba(0,0,0,.18)">&#8592; Command Centre</a></body></html>`;

// ---------- instructor dashboard ----------
// The Google Sheet is the master roster. The dashboard reads it (published or link-shared CSV),
// compares it with ClubReady's class schedule and lists every class that needs changing in ClubReady.
const INSTR_STALE_MS = 20 * 60 * 1000;
const CR_WINDOW_DAYS = 35;
const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const cleanWho = (b) => (PEOPLE.includes(b.who) ? b.who : String(b.who || '').replace(/[^A-Za-z .'-]/g, '').trim().slice(0, 30));

function csvRows(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = ''; rows.push(row); row = [];
    } else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

function sheetDate(s, now) {
  const str = String(s || '').trim();
  if (!str) return null;
  let m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/); // Australian day/month/year
  if (m) { const y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; return y + '-' + String(+m[2]).padStart(2, '0') + '-' + String(+m[1]).padStart(2, '0'); }
  m = str.match(/(\d{1,2})\s+([A-Za-z]{3,})\.?(?:\s+(\d{4}))?/);
  if (m) {
    const mon = MONTH_NUM[m[2].slice(0, 3).toLowerCase()];
    if (!mon) return null;
    const today = aestDate(now);
    let y = m[3] ? +m[3] : +today.slice(0, 4);
    let iso = y + '-' + String(mon).padStart(2, '0') + '-' + String(+m[1]).padStart(2, '0');
    if (!m[3] && iso < addDays(today, -180)) { y += 1; iso = y + '-' + String(mon).padStart(2, '0') + '-' + String(+m[1]).padStart(2, '0'); }
    return iso;
  }
  return null;
}

function timeMins(s) {
  const m = /(\d{1,2})[:.](\d{2})(?::\d{2})?\s*([AaPp])?/.exec(String(s || ''));
  if (!m) return null;
  let h = +m[1]; const ap = (m[3] || '').toLowerCase();
  if (ap === 'p' && h < 12) h += 12;
  if (ap === 'a' && h === 12) h = 0;
  return h * 60 + +m[2];
}
// A start cell may be "6:00 AM" or a range like "6:30 – 7:30 AM". Borrow am/pm from the end of a range if needed.
function startMins(cell, endCell) {
  const c = String(cell || '');
  const times = c.match(/\d{1,2}[:.]\d{2}\s*[AaPp]?/g) || [];
  if (!times.length) return null;
  let first = times[0];
  if (!/[AaPp]/.test(first)) {
    const tail = (times[1] || '') + ' ' + c + ' ' + String(endCell || '');
    const ap = /([AaPp])[Mm]/.exec(tail);
    if (ap) {
      const a = timeMins(first + ap[1]);
      const e = timeMins(times[1] ? times[1] + ap[1] : String(endCell || ''));
      return (e !== null && a > e) ? a - 720 : a;
    }
  }
  return timeMins(first);
}
const minsLabel = (t) => { const h = Math.floor(t / 60); return (h % 12 || 12) + ':' + String(t % 60).padStart(2, '0') + (h >= 12 ? 'pm' : 'am'); };
const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

function parseSheet(csv, now) {
  const rows = csvRows(csv);
  let hi = -1, cols = {};
  const find = (hdr, re, skip) => hdr.findIndex((h, i) => !skip.includes(i) && re.test(h));
  for (let r = 0; r < Math.min(rows.length, 12); r++) {
    const hdr = rows[r].map((h) => h.trim().toLowerCase());
    const used = [];
    const d = find(hdr, /^date|^day\b/, used); if (d < 0) continue; used.push(d);
    const ins = find(hdr, /instructor|teacher|coach/, used); if (ins < 0) continue; used.push(ins);
    const st = find(hdr, /^start|^time/, used); if (st < 0) continue; used.push(st);
    const sty = find(hdr, /style|class|type|format/, used); if (sty >= 0) used.push(sty);
    const en = find(hdr, /^end/, used); if (en >= 0) used.push(en);
    const cv = find(hdr, /cover/, used); if (cv >= 0) used.push(cv);
    const nt = find(hdr, /note/, used);
    hi = r; cols = { date: d, ins, start: st, style: sty, end: en, cover: cv, notes: nt }; break;
  }
  if (hi < 0) return { error: 'Could not find a header row. The sheet needs columns called Date, Start, Class style and Instructor.' };
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const date = sheetDate(r[cols.date], now);
    const sm = startMins(r[cols.start], cols.end >= 0 ? r[cols.end] : '');
    if (!date || sm === null) continue;
    const g = (i) => (i >= 0 && r[i] != null ? String(r[i]).trim() : '');
    const cover = /^(y|yes|x|true|cover|1)/i.test(g(cols.cover));
    const em = cols.end >= 0 ? timeMins(g(cols.end)) : null;
    out.push({ date, start: sm, label: minsLabel(sm), endLabel: em !== null ? minsLabel(em) : '', style: g(cols.style).slice(0, 60), instructor: g(cols.ins).slice(0, 40), cover, notes: g(cols.notes).slice(0, 200) });
  }
  out.sort((a, b) => (a.date + String(a.start).padStart(4, '0')).localeCompare(b.date + String(b.start).padStart(4, '0')));
  return { rows: out.slice(0, 600), noStyle: cols.style < 0 };
}

function normaliseSheetUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com') return null;
  const p = u.pathname;
  if (/\/spreadsheets\/d\/e\//.test(p)) {
    if (!u.searchParams.get('output')) u.searchParams.set('output', 'csv');
    return u.toString();
  }
  const m = p.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/);
  if (!m) return null;
  const gid = u.searchParams.get('gid') || (u.hash.match(/gid=(\d+)/) || [])[1] || '0';
  return 'https://docs.google.com/spreadsheets/d/' + m[1] + '/export?format=csv&gid=' + gid;
}

async function instrSync(env, force) {
  const now = Date.now();
  const ro = await loadRoster(env);
  let c = await getJSON(env, 'icr');
  if (force || !c || now - c.at > INSTR_STALE_MS) {
    c = { at: now, cr: [], crError: null, crRange: null };
    try {
      const from = aestDate(now), to = aestDate(now + (CR_WINDOW_DAYS - 1) * DAY);
      let list = [];
      for (let s = 0; s < CR_WINDOW_DAYS; s += 14) { const f = aestDate(now + s * DAY), t = aestDate(now + Math.min(CR_WINDOW_DAYS - 1, s + 13) * DAY); const part = await cr(env, '/scheduling/class-schedule', { StoreID: STORE_ID, FromDate: f, ToDate: t }); if (Array.isArray(part)) list = list.concat(part); }
      if (!list.length) throw new Error('ClubReady returned no classes for the next 5 weeks');
      c.crRange = [from, to];
      c.cr = (Array.isArray(list) ? list : []).map((x) => {
        const d = parseDate(x.Date);
        return { date: d !== null ? aestDateFromUtcDay(d) : null, start: timeMins(x.StartTime), title: String(x.Title || '').slice(0, 60), who: [x.InstructorFirstName, x.InstructorLastName].filter(Boolean).join(' ').slice(0, 40), first: String(x.InstructorFirstName || '').slice(0, 30), end: timeMins(x.EndTime), classId: Number(x.ClassId) || null, insId: Number(x.InstructorId) || null };
      }).filter((x) => x.date && x.start !== null);
    } catch (e) { c.crError = String(e.message || e).slice(0, 180); }
    await putJSON(env, 'icr', c);
    if (!c.crError && c.cr.length) await crLearn(env, c.cr, ro);
  }
  const rows = ro.rows.map(rosterOut);
  return { at: c.at, state: 'ok', rows, cr: c.cr, crRange: c.crRange, crError: c.crError, sheetError: null, noStyle: !rows.some((r) => r.style), log: (ro.log || []).slice(0, 80) };
}


// Remembers ClubReady class types (name -> ClassId) and trainers (first name -> id) seen in the schedule,
// and copies the real class name onto roster rows that match by date and start time and have no name yet.
async function crLearn(env, list, ro) {
  const map = (await getJSON(env, 'icrmap')) || { types: {}, trainers: {} };
  for (const c of list) {
    if (c.classId && c.title) map.types[c.title] = c.classId;
    if (c.insId && c.first) map.trainers[c.first.toLowerCase()] = { id: c.insId, name: c.who };
  }
  await putJSON(env, 'icrmap', map);
  const by = new Map(); for (const c of list) { const k = c.date + '|' + c.start; if (!by.has(k)) by.set(k, c); }
  let n = 0;
  for (const r of ro.rows) {
    if (r.style) continue;
    const hit = by.get(r.date + '|' + r.start);
    if (hit && hit.title) { r.style = hit.title.slice(0, 60); r.styleSrc = 'ClubReady'; n++; }
  }
  if (n) { ro.log = ro.log || []; ro.log.unshift({ at: Date.now(), who: 'ClubReady', summary: 'Copied ' + n + ' class name' + (n === 1 ? '' : 's') + ' from ClubReady' }); ro.log = ro.log.slice(0, 300); await putJSON(env, 'iroster', ro); }
}

// ClubReady classes in the window that have no roster row at the same date and time.
function crExtras(sync) {
  if (sync.crError || !sync.crRange) return [];
  const have = new Set((sync.rows || []).map((r) => r.date + '|' + r.start));
  const last = (sync.rows || []).reduce((m, r) => (r.date > m ? r.date : m), '');
  return (sync.cr || []).filter((c) => c.date <= last && !have.has(c.date + '|' + c.start)).map((c) => ({ date: c.date, start: c.start, label: minsLabel(c.start), end: c.end, title: c.title, who: c.who, first: c.first }));
}

// Creates one class in ClubReady (the API has a create door, but no cancel or change-instructor door).
async function crCreateClass(env, row, classId, trainerId) {
  if (!env.CR_API_KEY) throw new Error('CR_API_KEY is not set');
  const hh = String(Math.floor(row.start / 60)).padStart(2, '0'), mm = String(row.start % 60).padStart(2, '0');
  const when = row.date + ' ' + hh + ':' + mm + ':00';
  const params = { ApiKey: env.CR_API_KEY, StoreId: String(STORE_ID), ClassId: String(classId), ClassDateTime: when };
  if (trainerId) params.TrainerId = String(trainerId);
  if (row.altName) params.AlternateClassName = row.altName;
  const body = { StoreId: STORE_ID, ClassId: classId, ClassDateTime: when };
  if (trainerId) body.TrainerId = trainerId;
  const r = await fetch(CR_BASE + '/scheduling/class-schedule?' + new URLSearchParams(params), { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Forwarded-For': '127.0.0.1' }, body: JSON.stringify(body) });
  const txt = (await r.text()).split(env.CR_API_KEY).join('[key]').slice(0, 400);
  if (!r.ok) throw new Error('ClubReady said ' + r.status + ': ' + txt.replace(/\s+/g, ' ').slice(0, 200));
  let j = null; try { j = JSON.parse(txt); } catch (e) { /* not JSON */ }
  if (j && j.ResponseStatus && j.ResponseStatus.ErrorCode) throw new Error('ClubReady said: ' + (j.ResponseStatus.Message || j.ResponseStatus.ErrorCode));
  return txt;
}

// Daily check: compares the roster with ClubReady once a day and keeps one task for Anna up to date.
async function dailyScheduleCheck(env, now) {
  const day = aestDate(now);
  const last = (await getJSON(env, 'icheck')) || {};
  if (last.day === day) return false;
  const sync = await instrSync(env, true);
  const ticks = (await getJSON(env, 'ichanges')) || {};
  const cmp = instrCompare(sync, ticks);
  const open = cmp.changes.filter((c) => !c.done), extra = crExtras(sync);
  const check = { day, at: now, open: open.length, extra: extra.length, crError: sync.crError || null };
  await putJSON(env, 'icheck', check);
  let todos = (await getJSON(env, 'todos')) || [];
  const t = todos.find((x) => !x.done && x.rosterTag === 'daily');
  const n = open.length + extra.length;
  if (n) {
    const text = 'ClubReady schedule check: ' + n + ' difference' + (n === 1 ? '' : 's') + ' between the roster and ClubReady';
    const notes = (open.length ? open.length + ' roster class' + (open.length === 1 ? '' : 'es') + ' not right in ClubReady. ' : '') + (extra.length ? extra.length + ' ClubReady class' + (extra.length === 1 ? '' : 'es') + ' not on the roster. ' : '') + 'See the ClubReady changes tab on the instructors dashboard. Checked ' + day + '.';
    if (t) { t.text = text; t.notes = notes; t.due = day; }
    else { todos.unshift({ id: crypto.randomUUID(), text, owner: 'Anna', due: day, notes, done: false, created: now, createdBy: 'Daily check', doneAt: null, doneBy: '', rosterTag: 'daily' }); trimTodos(todos); }
    await putJSON(env, 'todos', todos);
  } else if (t) { t.done = true; t.doneAt = now; t.doneBy = 'Daily check'; t.notes += ' All matched on ' + day + '.'; await putJSON(env, 'todos', todos); }
  return true;
}

function instrCompare(sync, ticks) {
  const crBy = new Map();
  for (const c of sync.cr || []) { const k = c.date + '|' + c.start; (crBy.get(k) || crBy.set(k, []).get(k)).push(c); }
  const haveCR = !sync.crError && sync.crRange;
  const rows = [], changes = [];
  for (const s of sync.rows || []) {
    const row = Object.assign({}, s);
    const inWindow = haveCR && s.date >= sync.crRange[0] && s.date <= sync.crRange[1];
    if (s.closed) row.status = 'closed';
    else if (s.cover || !s.instructor) row.status = 'cover';
    else if (!inWindow) row.status = 'later';
    else {
      const list = crBy.get(s.date + '|' + s.start) || [];
      const ns = normName(s.style);
      const hit = list.find((c) => !ns || normName(c.title).includes(ns) || ns.includes(normName(c.title))) || list[0];
      if (!hit) row.status = 'missing';
      else {
        const insOK = normName(s.instructor.split(/\s+/)[0]) === normName(hit.first || hit.who.split(' ')[0]);
        const styOK = !ns || normName(hit.title).includes(ns) || ns.includes(normName(hit.title));
        row.crNow = { title: hit.title, who: hit.who };
        row.status = insOK && styOK ? 'ok' : (!insOK && !styOK ? 'both' : (!insOK ? 'instructor' : 'style'));
      }
    }
    if (['missing', 'both', 'instructor', 'style'].includes(row.status)) {
      const key = s.date + '|' + s.label;
      const sig = s.style + '|' + s.instructor;
      const t = ticks[key];
      row.change = { key, sig, done: !!(t && t.sig === sig), doneBy: t && t.sig === sig ? t.by : '', doneAt: t && t.sig === sig ? t.at : 0 };
      changes.push({ key, sig, date: s.date, label: s.label, want: { style: s.style, instructor: s.instructor }, now: row.crNow || null, status: row.status, done: row.change.done, doneBy: row.change.doneBy, doneAt: row.change.doneAt });
    }
    rows.push(row);
  }
  return { rows, changes };
}

async function instrData(env, force) {
  const sync = await instrSync(env, force);
  const ticks = (await getJSON(env, 'ichanges')) || {};
  const cmp = sync.state === 'nosheet' ? { rows: [], changes: [] } : instrCompare(sync, ticks);
  const keys = Object.values(ICONTENT).map((k) => k.key).concat(['i_emeet']);
  const vals = await Promise.all(keys.map((k) => getJSON(env, k)));
  const content = {}; keys.forEach((k, i) => { content[k] = Array.isArray(vals[i]) ? vals[i] : []; });
  content.i_etasks = await loadEduTasks(env);
  const todos = ((await getJSON(env, 'todos')) || []).filter((t) => t.shared);
  const names = [...new Set((sync.rows || []).flatMap((r) => [r.instructor, r.was].concat((r.offers || []).map((o) => o.name))).map((n) => String(n || '').split(/\s+/)[0]).filter((n) => n && n !== 'Anna'))].sort();
  return { rosterLog: sync.log || [], state: sync.state || 'ok', at: sync.at, sheetUrlSet: sync.state !== 'nosheet', sheetError: sync.sheetError || null, crError: sync.crError || null, noStyle: !!sync.noStyle, crRange: sync.crRange || null, rows: cmp.rows, changes: cmp.changes, todos, content, names, crExtra: sync.state === 'nosheet' ? [] : crExtras(sync), crMap: (await getJSON(env, 'icrmap')) || { types: {}, trainers: {} }, icheck: (await getJSON(env, 'icheck')) || null, calendar: await calendarView(env).catch(() => null) };
}

// Content kinds: [maxLength, required, type]
const ICONTENT = {
  edu: { key: 'i_edu', fields: { title: [120, 1], note: [600], status: [20], when: [40] } },
  plans: { key: 'i_plans', fields: { title: [120, 1], style: [60], level: [40], mins: [10], plan: [3000], link: [400, 0, 'url'] } },
  resources: { key: 'i_res', fields: { label: [100, 1], url: [400, 1, 'url'], note: [200], cat: [40] } },
  events: { key: 'i_events', fields: { title: [120, 1], date: [10, 1, 'date'], time: [40], details: [800] } },
  notices: { key: 'i_notices', fields: { title: [140, 1], details: [1000], until: [10, 0, 'date'] } },
  unavail: { key: 'i_unavail', fields: { name: [40, 1], from: [10, 1, 'date'], to: [10, 0, 'date'], when: [40], note: [200] } },
  cnotes: { key: 'i_cnotes', fields: { client: [80, 1], note: [800, 1], follow: [10, 0, 'date'] } },
  journey: { key: 'i_journey', fields: { name: [80, 1], source: [40], next: [10, 0, 'date'], note: [600] } },
};
const JOURNEY_STAGES = ['Lead', 'Intro booked', 'Intro attended', 'Offer made', 'Joined', 'Lost'];
const EDU_STATUS = ['Planned', 'Next up', 'Done'];

function cleanField(spec, v) {
  let s = String(v == null ? '' : v).trim().slice(0, spec[0]);
  if (spec[2] === 'date' && s && !/^\d{4}-\d{2}-\d{2}$/.test(s)) s = '';
  if (spec[2] === 'url' && s) {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
    try { const u = new URL(s); s = (u.protocol === 'https:' || u.protocol === 'http:') ? u.toString() : ''; } catch (e) { s = ''; }
  }
  return s;
}

// ---------- education tasks: Teacher Training and education jobs for Nichola and Simone ----------
// Shown at the top of the instructors' Education tab. Anyone who picks their name can tick steps,
// change the status and add notes. Stored in KV under i_etasks; the two seed tasks appear until the first change.
const ET_STATUS = ['To do', 'In progress', 'Waiting', 'Done'];
const ET_OWNERS = ['Nichola', 'Simone', 'Nichola and Simone', 'Anna', 'Tyson', 'Anyone'];
const EDU_TASKS_SEED = [
  { id: 'et01', title: 'Confirm the Teacher Training scholarship details', owner: 'Nichola and Simone', due: '2026-11-16', status: 'In progress', created: Date.UTC(2026, 10, 11, 22, 45), by: 'Claude',
    summary: 'Two scholarships at 50% off the course cost are announced, but nothing else is confirmed, so every post and the ad can only say "ask us how to be considered". Settle these and the ad can go live.',
    steps: [
      'Which pathways the 50% applies to: Mat + Anatomy ($1,500), Reformer + Special Populations ($3,000), Combined ($4,500), or all three',
      'Who can apply (anyone, members only, people with a movement background?)',
      'How people apply (short form, a written answer, a chat with Simone?)',
      'How the two are chosen, and who decides',
      'Closing date for applications (needs to sit before the Mat course on 15 January)',
      'Confirm the Reformer dates: 17, 29, 30, 31 January only, or also 1 February',
      'Confirm whether the 6 December and 6 January taster sessions are free',
    ].map((text) => ({ text, done: false })),
    sections: [{ title: 'A starting point to react to (draft, not decided)', text: 'Open to anyone 18+ who wants to teach Pilates, members or not; no prior qualification needed.\nApply with a short online form: why you want to teach and which pathway you would choose.\nShortlisted applicants have a 15-minute chat with Simone at the studio or by phone.\nNichola and Simone choose the two; everyone hears back by Friday 18 December.\nApplications close Sunday 13 December, a week after the first taster session, so people can come along first.\n50% off whichever pathway the successful applicant chooses.\n\nChange anything that does not suit, then tick the steps above.' }],
    notes: [] },
  { id: 'et02', title: 'Run the Teacher Training scholarship ad', owner: 'Nichola', due: '2026-11-18', status: 'Waiting', after: 'Confirm the scholarship details', created: Date.UTC(2026, 10, 11, 22, 45), by: 'Claude',
    summary: 'Feed and story creative is drafted. It needs the scholarship terms, a decision on where people land, and a budget before it is built in Ads Manager.',
    steps: [
      'Scholarship details confirmed (task above)',
      'Decide where the ad sends people: a lead form, or booking a discovery chat with Simone',
      'Agree a budget: suggested A$15 a day from launch to Sunday 13 December (about A$390 if it starts on 18 November), inside the A$2,000 month with the $99 offer running',
      'Approve the creative and copy',
      'Build it in Ads Manager under the Employment special ad category, then switch it on',
      'Simone ready to follow up enquiries within a day',
    ].map((text) => ({ text, done: false })),
    sections: [
      { title: 'Draft creative', text: 'Feed (4:5) and story (9:16), studio photos with a blue panel. Words on the image: "Teacher Training scholarships. Two places at 50% off. Learn to teach Pilates in Sippy Downs. Starts January 2027."' },
      { title: 'Draft ad copy', text: 'Primary text:\nTwo Teacher Training scholarships at Club Pilates Sippy Downs: 50% off your course cost.\n\nIf you have ever thought about teaching Pilates, our January 2027 training is a good place to start. Learn with Simone, our Master Trainer, through online study and in-person training days in a working studio.\n\nThree pathways: Mat + Anatomy, Reformer + Special Populations, or both.\n\nAsk us how to be considered.\n\nHeadline: Two scholarships, 50% off\nDescription: Pilates Teacher Training, starts January 2027\nButton: Learn more' },
      { title: 'Before it goes live', text: 'Meta treats certification courses as Employment ads: no age or gender targeting and a minimum 15km radius. No job or income promises.\nOnly confirmed wording: never "first two", no deadline until one is agreed, and do not call the taster sessions free until confirmed.' },
    ],
    notes: [] },
];
async function loadEduTasks(env) {
  const list = await getJSON(env, 'i_etasks');
  return Array.isArray(list) ? list : JSON.parse(JSON.stringify(EDU_TASKS_SEED));
}
async function handleEduTasks(body, env, now, who) {
  let list = await loadEduTasks(env);
  const ymd = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s : '');
  if (body.action === 'add') {
    const title = String(body.title || '').trim().slice(0, 160);
    if (!title) return Response.json({ error: 'Add a task first' }, { status: 400 });
    const steps = String(body.steps || '').split('\n').map((x) => x.trim().slice(0, 300)).filter(Boolean).slice(0, 15).map((text) => ({ text, done: false }));
    list.unshift({ id: crypto.randomUUID(), title, owner: ET_OWNERS.includes(body.owner) ? body.owner : 'Anyone', due: ymd(body.due), status: 'To do', summary: '', steps, sections: [], notes: [], created: now, by: who });
    list = list.slice(0, 100);
  } else if (body.action === 'delete') {
    list = list.filter((t) => t.id !== body.id);
  } else if (['status', 'step', 'note'].includes(body.action)) {
    const t = list.find((x) => x.id === body.id);
    if (!t) return Response.json({ error: 'Task not found' }, { status: 404 });
    if (body.action === 'status') {
      if (!ET_STATUS.includes(body.status)) return Response.json({ error: 'Unknown status' }, { status: 400 });
      t.status = body.status;
    } else if (body.action === 'step') {
      const i = parseInt(body.step, 10), st = Array.isArray(t.steps) ? t.steps[i] : null;
      if (!st) return Response.json({ error: 'Step not found' }, { status: 400 });
      st.done = !st.done; st.by = who; st.at = now;
    } else {
      const text = String(body.text || '').trim().slice(0, 600);
      if (!text) return Response.json({ error: 'Write a note first' }, { status: 400 });
      t.notes = (Array.isArray(t.notes) ? t.notes : []).concat({ text, by: who, at: now }).slice(-50);
    }
    t.updated = now; t.updatedBy = who;
  } else return Response.json({ error: 'Unknown action' }, { status: 400 });
  await putJSON(env, 'i_etasks', list);
  return Response.json({ key: 'i_etasks', list });
}

async function handleInstrContent(request, env) {
  const body = await request.json().catch(() => ({}));
  const now = Date.now(), who = cleanWho(body);
  if (body.kind === 'emeet') return handleEduMeeting(body, env, now, who);
  if (body.kind === 'etask') return handleEduTasks(body, env, now, who);
  const kind = ICONTENT[body.kind];
  if (!kind) return Response.json({ error: 'Unknown section' }, { status: 400 });
  if (body.kind === 'notices' && !ROSTER_MANAGERS.includes(who)) return Response.json({ error: 'Only Nichola, Tyson, Anna or Simone can post or take down notices. Choose your name first.' }, { status: 403 });
  let list = (await getJSON(env, kind.key)) || [];
  if (body.action === 'add') {
    const item = { id: crypto.randomUUID(), created: now, by: who };
    for (const [f, spec] of Object.entries(kind.fields)) {
      item[f] = cleanField(spec, body[f]);
      if (spec[1] && !item[f]) return Response.json({ error: 'Please fill in the ' + (f === 'url' ? 'web address' : f) }, { status: 400 });
    }
    if (body.kind === 'unavail' && item.to && item.to < item.from) return Response.json({ error: 'The last day cannot be before the first day' }, { status: 400 });
    if (body.kind === 'edu') item.status = EDU_STATUS.includes(body.status) ? body.status : 'Planned';
    if (body.kind === 'journey') { item.stage = 'Lead'; item.hist = [{ stage: 'Lead', at: now, by: who }]; }
    if (body.kind === 'cnotes' && body.hot === true) {
      if (!item.follow) return Response.json({ error: 'A hot lead needs a follow-up date' }, { status: 400 });
      item.hot = true;
      // Shows up in the manager dashboard's Hot leads box, owned by Anna.
      let todos = (await getJSON(env, 'todos')) || [];
      let log = (await getJSON(env, 'todolog')) || [];
      const t = { id: crypto.randomUUID(), text: item.client + ' #hotlead', owner: 'Anna', due: item.follow, notes: ('From instructor note' + (who ? ' (' + who + ')' : '') + ': ' + item.note).slice(0, 1000), done: false, created: now, createdBy: who, doneAt: null, doneBy: '' };
      todos.unshift(t); trimTodos(todos);
      log.unshift({ at: now, who, action: 'added', id: t.id, text: t.text.slice(0, 120), detail: 'Hot lead from instructor client note' });
      item.todoId = t.id;
      await putJSON(env, 'todos', todos); await putJSON(env, 'todolog', log.slice(0, 1000));
    }
    list.unshift(item);
    list = list.slice(0, 300);
  } else if (body.action === 'delete') {
    list = list.filter((x) => x.id !== body.id);
  } else if (body.action === 'stage' && body.kind === 'journey') {
    const it = list.find((x) => x.id === body.id);
    if (!it) return Response.json({ error: 'Lead not found' }, { status: 404 });
    if (!JOURNEY_STAGES.includes(body.stage)) return Response.json({ error: 'Unknown stage' }, { status: 400 });
    it.stage = body.stage;
    it.hist = (Array.isArray(it.hist) ? it.hist : []).concat({ stage: body.stage, at: now, by: who }).slice(-20);
    if (body.stage === 'Lost') it.reason = String(body.reason || '').trim().slice(0, 200);
    if (typeof body.next === 'string') it.next = cleanField([10, 0, 'date'], body.next);
  } else if (body.action === 'status' && body.kind === 'edu') {
    const it = list.find((x) => x.id === body.id);
    if (it && EDU_STATUS.includes(body.status)) it.status = body.status;
  } else return Response.json({ error: 'Unknown action' }, { status: 400 });
  await putJSON(env, kind.key, list);
  return Response.json({ key: kind.key, list });
}

async function handleEduMeeting(body, env, now, who) {
  let list = (await getJSON(env, 'i_emeet')) || [];
  if (body.action === 'delete') {
    list = list.filter((m) => m.id !== body.id);
    await putJSON(env, 'i_emeet', list);
    return Response.json({ key: 'i_emeet', list });
  }
  if (body.action !== 'add') return Response.json({ error: 'Unknown action' }, { status: 400 });
  const title = String(body.title || '').trim().slice(0, 120) || 'Education meeting';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : aestDate(now);
  const summary = String(body.summary || '').trim().slice(0, 3000);
  if (!summary) return Response.json({ error: 'Add a short summary first' }, { status: 400 });
  const id = crypto.randomUUID();
  let todos = (await getJSON(env, 'todos')) || [];
  let log = (await getJSON(env, 'todolog')) || [];
  const actions = [];
  for (const a of (Array.isArray(body.actions) ? body.actions : []).slice(0, 10)) {
    const text = String((a && a.text) || '').trim().slice(0, 300);
    if (!text) continue;
    const t = { id: crypto.randomUUID(), text, owner: OWNERS.includes(a.owner) ? a.owner : 'Anyone', due: /^\d{4}-\d{2}-\d{2}$/.test(a.due || '') ? a.due : '', notes: 'From education meeting: ' + title + ' (' + date + ')', done: false, created: now, createdBy: who, doneAt: null, doneBy: '', shared: true, meetingId: id };
    todos.unshift(t);
    log.unshift({ at: now, who, action: 'added', id: t.id, text: t.text.slice(0, 120), detail: 'From education meeting: ' + title });
    actions.push({ taskId: t.id, text, owner: t.owner, due: t.due });
  }
  trimTodos(todos);
  list.unshift({ id, date, title, summary, decisions: String(body.decisions || '').trim().slice(0, 2000), actions, created: now, by: who });
  list = list.slice(0, 100);
  await putJSON(env, 'todos', todos); await putJSON(env, 'todolog', log.slice(0, 1000)); await putJSON(env, 'i_emeet', list);
  return Response.json({ key: 'i_emeet', list, todos: todos.filter((t) => t.shared) });
}


// Read-only discovery: which ClubReady endpoints exist, and does the key work on them? Only GET requests, nothing is changed.
const PROBE_PATHS = ['/scheduling/class-schedule', '/scheduling/classes', '/scheduling/class', '/scheduling/class-types', '/scheduling/classtypes', '/scheduling/class-type',
  '/scheduling/instructors', '/scheduling/instructor', '/scheduling/class-instructor', '/scheduling/substitute-instructor', '/scheduling/substitute', '/scheduling/update-class',
  '/scheduling/class-update', '/scheduling/schedule', '/scheduling/class-roster', '/scheduling/roster', '/scheduling/bookings', '/scheduling/rooms', '/scheduling/resources',
  '/users/instructors', '/users/staff', '/users/employees', '/staff', '/store/instructors'];
async function handleProbe(env) {
  if (!env.CR_API_KEY) return Response.json({ error: 'CR_API_KEY is not set' }, { status: 400 });
  const from = aestDate(Date.now()), to = aestDate(Date.now() + 2 * DAY);
  const q = new URLSearchParams({ StoreID: STORE_ID, StoreId: STORE_ID, FromDate: from, ToDate: to, ApiKey: env.CR_API_KEY });
  const out = [];
  for (const path of PROBE_PATHS) {
    try {
      const r = await fetch(CR_BASE + path + '?' + q, { method: 'GET', headers: { Accept: 'application/json', 'X-Forwarded-For': '127.0.0.1' } });
      let note = '';
      try { note = (await r.text()).replace(env.CR_API_KEY, '').replace(/\s+/g, ' ').slice(0, 90); } catch (e) { /* ignore */ }
      out.push({ path, status: r.status, allow: r.headers.get('allow') || '', note });
    } catch (e) { out.push({ path, status: 0, allow: '', note: 'no answer' }); }
  }
  return Response.json({ at: Date.now(), results: out });
}

async function handleInstrApi(request, env, url) {
  const p = url.pathname;
  if (p === '/api/instructors/data') return Response.json(await instrData(env, url.searchParams.get('sync') === '1'));
  if (request.method !== 'POST') return Response.json({ error: 'Not found' }, { status: 404 });
  if (p === '/api/instructors/content') return handleInstrContent(request, env);
  if (p === '/api/instructors/probe') return handleProbe(env);
  const body = await request.json().catch(() => ({}));
  if (p === '/api/instructors/roster') return handleRoster(body, env);
  if (p === '/api/instructors/sheet') {
    if (!body.url || !String(body.url).trim()) { await putJSON(env, 'isheet', {}); await env.STUDIO.delete('isync'); return Response.json(await instrData(env, false)); }
    const u = normaliseSheetUrl(body.url);
    if (!u) return Response.json({ error: 'Paste the Google Sheet link (it starts with https://docs.google.com/spreadsheets).' }, { status: 400 });
    await putJSON(env, 'isheet', { url: u, set: Date.now() });
    return Response.json(await instrData(env, true));
  }
  if (p === '/api/instructors/change') {
    const ticks = (await getJSON(env, 'ichanges')) || {};
    const key = String(body.key || '').slice(0, 60), sig = String(body.sig || '').slice(0, 140);
    if (!key) return Response.json({ error: 'Missing class' }, { status: 400 });
    if (body.done === false) delete ticks[key]; else ticks[key] = { sig, by: cleanWho(body), at: Date.now() };
    const keys = Object.keys(ticks).sort();
    while (keys.length > 400) delete ticks[keys.shift()];
    await putJSON(env, 'ichanges', ticks);
    return Response.json(await instrData(env, false));
  }
  return Response.json({ error: 'Not found' }, { status: 404 });
}

// ---------- roster: the schedule now lives here, not in a Google Sheet ----------
// Nichola, Tyson and Anna can change it. Instructors can offer to take a cover, ask for
// cover on their own class and add unavailability. Every change to a class from today
// onwards becomes a "ClubReady:" task for Anna on the manager dashboard.
const ROSTER_MANAGERS = ['Nichola', 'Tyson', 'Anna', 'Simone'];
const ROSTER_SEED = [{"date":"2026-11-01","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-01","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-01","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-02","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-02","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-02","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-02","start":510,"end":570,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-02","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-02","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-02","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-02","start":990,"end":1050,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-02","start":1050,"end":1110,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":690,"end":720,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":750,"end":810,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-03","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-04","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-04","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-04","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-04","start":510,"end":570,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-04","start":570,"end":630,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-04","start":630,"end":690,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-04","start":990,"end":1050,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-04","start":1050,"end":1110,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-05","start":360,"end":420,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-05","start":420,"end":480,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-05","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-05","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-05","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-05","start":930,"end":990,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-05","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-05","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-06","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-06","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-06","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-06","start":510,"end":570,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-06","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-06","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-06","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-06","start":930,"end":990,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-06","start":990,"end":1050,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-07","start":390,"end":450,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-07","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-07","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-07","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-07","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-08","start":450,"end":510,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-08","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-08","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-08","start":630,"end":690,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-09","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-09","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-09","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-09","start":510,"end":570,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-09","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-09","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-09","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-09","start":990,"end":1050,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-09","start":1050,"end":1110,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":690,"end":720,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":750,"end":810,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-10","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-11","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-11","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-11","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-11","start":510,"end":570,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-11","start":570,"end":630,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-11","start":630,"end":690,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-11","start":990,"end":1050,"instructor":"Emily","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-11","start":1050,"end":1110,"instructor":"Emily","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-12","start":360,"end":420,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-12","start":420,"end":480,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-12","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-12","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-12","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-12","start":930,"end":990,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-12","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-12","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-12","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":750,"end":810,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":930,"end":990,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-13","start":990,"end":1050,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-14","start":390,"end":450,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-14","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-14","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-14","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-14","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-15","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-15","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-15","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-15","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-16","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-16","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-16","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-16","start":510,"end":570,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-16","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-16","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-16","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-16","start":990,"end":1050,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-16","start":1050,"end":1110,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":690,"end":720,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":750,"end":810,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-17","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-18","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-18","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-18","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-18","start":510,"end":570,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-18","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-18","start":630,"end":690,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-18","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-18","start":990,"end":1050,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-18","start":1050,"end":1110,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-19","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-19","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-19","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-19","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-19","start":630,"end":690,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-19","start":930,"end":990,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-19","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-19","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-20","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-20","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-20","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-20","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-20","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-20","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-20","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-20","start":930,"end":990,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-20","start":990,"end":1050,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-21","start":390,"end":450,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-21","start":450,"end":510,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-21","start":510,"end":570,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-21","start":570,"end":630,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-21","start":630,"end":690,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-22","start":450,"end":510,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-22","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-22","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-22","start":630,"end":690,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-23","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-23","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-23","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-23","start":510,"end":570,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-23","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-23","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-23","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-23","start":990,"end":1050,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-23","start":1050,"end":1110,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":630,"end":690,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":690,"end":720,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":750,"end":810,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-24","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-25","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-25","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-25","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-25","start":510,"end":570,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-25","start":570,"end":630,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-25","start":630,"end":690,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-25","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-25","start":990,"end":1050,"instructor":"Emily","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-25","start":1050,"end":1110,"instructor":"Emily","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-26","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-26","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-26","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-26","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-26","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-26","start":930,"end":990,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-26","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-26","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-27","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-27","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-27","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-27","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-27","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-27","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-27","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-27","start":930,"end":990,"instructor":"","style":"","cover":false,"notes":"Studio closed","closed":true},{"date":"2026-11-27","start":990,"end":1050,"instructor":"","style":"","cover":false,"notes":"Studio closed","closed":true},{"date":"2026-11-28","start":390,"end":450,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-28","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-28","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-28","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-28","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-29","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-29","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-29","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-29","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-30","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-30","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-30","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-30","start":510,"end":570,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-30","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-30","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-30","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-30","start":990,"end":1050,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-11-30","start":1050,"end":1110,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":630,"end":690,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":690,"end":720,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":750,"end":810,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-01","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-02","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-02","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-02","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-02","start":510,"end":570,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-02","start":570,"end":630,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-02","start":630,"end":690,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-02","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-02","start":990,"end":1050,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-02","start":1050,"end":1110,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":360,"end":420,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":420,"end":480,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":690,"end":720,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":930,"end":990,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-03","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-04","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-04","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-04","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-04","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-04","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-04","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-04","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-04","start":930,"end":990,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-04","start":990,"end":1050,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-05","start":390,"end":450,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-05","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-05","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-05","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-05","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-06","start":450,"end":510,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-06","start":510,"end":570,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-06","start":570,"end":630,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-06","start":630,"end":690,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-07","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-07","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-07","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-07","start":510,"end":570,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-07","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-07","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-07","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-07","start":990,"end":1050,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-07","start":1050,"end":1110,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":690,"end":720,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":750,"end":810,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-08","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-09","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-09","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-09","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-09","start":510,"end":570,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-09","start":570,"end":630,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-09","start":630,"end":690,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-09","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-09","start":990,"end":1050,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-09","start":1050,"end":1110,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":360,"end":420,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":420,"end":480,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":690,"end":720,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":930,"end":990,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-10","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-11","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-11","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-11","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-11","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-11","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-11","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-11","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-11","start":930,"end":990,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-11","start":990,"end":1050,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-12","start":390,"end":450,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-12","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-12","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-12","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-12","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-13","start":450,"end":510,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-13","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-13","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-13","start":630,"end":690,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-14","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-14","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-14","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-14","start":510,"end":570,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-14","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-14","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-14","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-14","start":990,"end":1050,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-14","start":1050,"end":1110,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":690,"end":720,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":750,"end":810,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-15","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-16","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-16","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-16","start":420,"end":480,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-16","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-16","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-16","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-16","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-16","start":990,"end":1050,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-16","start":1050,"end":1110,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-17","start":360,"end":420,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-17","start":420,"end":480,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-17","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-17","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-17","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-17","start":930,"end":990,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-17","start":990,"end":1050,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-17","start":1050,"end":1110,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-17","start":1110,"end":1170,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-18","start":300,"end":360,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-18","start":360,"end":420,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-18","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-18","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-18","start":570,"end":630,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-18","start":630,"end":690,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-18","start":690,"end":720,"instructor":"Tyson","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-18","start":930,"end":990,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-18","start":990,"end":1050,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-19","start":390,"end":450,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-19","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-19","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-19","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-19","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-20","start":450,"end":510,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-20","start":510,"end":570,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-20","start":570,"end":630,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-21","start":360,"end":420,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-21","start":420,"end":480,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-21","start":510,"end":570,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-21","start":570,"end":630,"instructor":"Nichola","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-21","start":990,"end":1050,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-21","start":1050,"end":1110,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-22","start":360,"end":420,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-22","start":420,"end":480,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-22","start":510,"end":570,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-22","start":570,"end":630,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-22","start":630,"end":690,"instructor":"Marnie","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-22","start":990,"end":1050,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-22","start":1050,"end":1110,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-23","start":360,"end":420,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-23","start":420,"end":480,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-23","start":510,"end":570,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-23","start":570,"end":630,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-23","start":630,"end":690,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-23","start":990,"end":1050,"instructor":"Emily","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-23","start":1050,"end":1110,"instructor":"Emily","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-24","start":420,"end":480,"instructor":"Emily","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-24","start":510,"end":570,"instructor":"Emily","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-24","start":570,"end":630,"instructor":"Emily","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-26","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-26","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-26","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-26","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-27","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-27","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-27","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-28","start":360,"end":420,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-28","start":420,"end":480,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-28","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-28","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-28","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-28","start":990,"end":1050,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-28","start":1050,"end":1110,"instructor":"Cathy","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-29","start":360,"end":420,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-29","start":420,"end":480,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-29","start":510,"end":570,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-29","start":570,"end":630,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-29","start":630,"end":690,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-29","start":990,"end":1050,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-29","start":1050,"end":1110,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-30","start":360,"end":420,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-30","start":420,"end":480,"instructor":"","style":"","cover":true,"notes":"","closed":false},{"date":"2026-12-30","start":510,"end":570,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-30","start":570,"end":630,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-30","start":630,"end":690,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-30","start":990,"end":1050,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-30","start":1050,"end":1110,"instructor":"Courtney","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-31","start":390,"end":450,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-31","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-31","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2026-12-31","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2027-01-02","start":390,"end":450,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2027-01-02","start":450,"end":510,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2027-01-02","start":510,"end":570,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2027-01-02","start":570,"end":630,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2027-01-02","start":630,"end":690,"instructor":"Georgia","style":"","cover":false,"notes":"","closed":false},{"date":"2027-01-03","start":450,"end":510,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2027-01-03","start":510,"end":570,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2027-01-03","start":570,"end":630,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false},{"date":"2027-01-03","start":630,"end":690,"instructor":"Simone","style":"","cover":false,"notes":"","closed":false}];
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const rosterDay = (iso) => { const d = new Date(iso + 'T12:00:00Z'); return SHORT_DAYS[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + SHORT_MONTHS[d.getUTCMonth()]; };
const rosterName = (s) => String(s || '').replace(/[^A-Za-z .'-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
const firstName = (s) => String(s || '').trim().split(/\s+/)[0].toLowerCase();
const isManager = (who) => ROSTER_MANAGERS.includes(who);
const rosterWhen = (r) => rosterDay(r.date) + ' ' + minsLabel(r.start);

async function loadRoster(env) {
  let ro = await getJSON(env, 'iroster');
  if (!ro || !Array.isArray(ro.rows)) {
    ro = { v: 1, seeded: Date.now(), rows: ROSTER_SEED.map((x) => Object.assign({ id: x.date + '-' + x.start, offers: [], was: '' }, x)), log: [] };
    await putJSON(env, 'iroster', ro);
  }
  return ro;
}

function rosterOut(r) {
  return { id: r.id, date: r.date, start: r.start, label: minsLabel(r.start), end: r.end != null ? r.end : null, endLabel: r.end != null ? minsLabel(r.end) : '', style: r.style || '', instructor: r.closed ? '' : (r.instructor || ''), cover: !r.closed && (!!r.cover || !r.instructor), closed: !!r.closed, notes: r.notes || '', was: r.was || '', offers: r.offers || [] };
}

// Adds or updates one open task for Anna per class, so a class changed twice gives one task, not two.
async function rosterTask(env, row, what, who, now, owner) {
  if (row.date < aestDate(now)) return;
  owner = owner || 'Anna';
  const tag = owner === 'Anna' ? 'cr' : 'find';
  let todos = (await getJSON(env, 'todos')) || [];
  let log = (await getJSON(env, 'todolog')) || [];
  const text = (owner === 'Anna' ? 'ClubReady: ' : 'Find cover: ') + rosterWhen(row) + ' - ' + what;
  const notes = 'From the instructor roster' + (who ? ', changed by ' + who : '') + '.';
  let t = todos.find((x) => !x.done && x.rosterId === row.id && x.rosterTag === tag);
  if (t) { t.text = text.slice(0, 300); t.notes = notes; }
  else {
    t = { id: crypto.randomUUID(), text: text.slice(0, 300), owner, due: row.date, notes, done: false, created: now, createdBy: who, doneAt: null, doneBy: '', rosterId: row.id, rosterTag: tag };
    todos.unshift(t); trimTodos(todos);
  }
  log.unshift({ at: now, who, action: 'added', id: t.id, text: t.text.slice(0, 120), detail: 'From the instructor roster' });
  await putJSON(env, 'todos', todos); await putJSON(env, 'todolog', log.slice(0, 1000));
}

// Ticks off an open "Find cover" task once the class has an instructor again.
async function rosterCloseFind(env, row, who, now) {
  const todos = (await getJSON(env, 'todos')) || [];
  const t = todos.find((x) => !x.done && x.rosterId === row.id && x.rosterTag === 'find');
  if (!t) return;
  t.done = true; t.doneAt = now; t.doneBy = who || 'Roster';
  await putJSON(env, 'todos', todos);
}

function parseHHMM(s) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); return m ? +m[1] * 60 + +m[2] : null; }

async function handleRoster(body, env) {
  const now = Date.now(), who = cleanWho(body), today = aestDate(now);
  if (!who) return Response.json({ error: 'Choose your name first' }, { status: 400 });
  const ro = await loadRoster(env);
  const row = ro.rows.find((r) => r.id === String(body.id || ''));
  const act = String(body.action || '');
  const mgr = isManager(who);
  const done = async (summary) => {
    ro.log.unshift({ at: now, who, summary: summary.slice(0, 200) });
    ro.log = ro.log.slice(0, 300);
    ro.rows.sort((a, b) => (a.date + String(a.start).padStart(4, '0')).localeCompare(b.date + String(b.start).padStart(4, '0')));
    await putJSON(env, 'iroster', ro);
    return Response.json(await instrData(env, false));
  };

  if (act === 'crcreate') {
    if (!mgr) return Response.json({ error: 'Only Nichola, Tyson, Anna or Simone can add classes to ClubReady' }, { status: 403 });
    if (!row) return Response.json({ error: 'That class is no longer on the roster. Refresh the page.' }, { status: 404 });
    if (row.date < today) return Response.json({ error: 'That class has already happened' }, { status: 400 });
    const map = (await getJSON(env, 'icrmap')) || { types: {}, trainers: {} };
    const typeName = String(body.type || row.style || '');
    const classId = map.types[typeName];
    if (!classId) return Response.json({ error: 'Choose the ClubReady class type first' }, { status: 400 });
    const tr = !body.noTrainer && row.instructor && !row.cover ? map.trainers[firstName(row.instructor)] : null;
    if (!body.noTrainer && row.instructor && !row.cover && !tr) return Response.json({ error: 'ClubReady does not know ' + row.instructor + ' as an instructor yet. Add the class in ClubReady by hand this time.' }, { status: 400 });
    const fresh = await instrSync(env, true);
    if (fresh.crError) return Response.json({ error: 'Could not read ClubReady just now, so nothing was added. Try again shortly.' }, { status: 503 });
    if ((fresh.cr || []).some((c) => c.date === row.date && c.start === row.start)) return Response.json({ error: 'ClubReady already has a class at that time, so nothing was added.' }, { status: 409 });
    try { await crCreateClass(env, row, classId, tr ? tr.id : null); }
    catch (e) { return Response.json({ error: String(e.message || e).slice(0, 240) }, { status: 502 }); }
    if (!row.style) row.style = typeName;
    const todos = (await getJSON(env, 'todos')) || [];
    const pend = todos.find((x) => !x.done && x.rosterId === row.id && x.rosterTag === 'cr');
    if (pend) { pend.done = true; pend.doneAt = now; pend.doneBy = who; pend.notes += ' Added to ClubReady from the dashboard.'; await putJSON(env, 'todos', todos); }
    await instrSync(env, true);
    return done(who + ' added ' + rosterWhen(row) + ' (' + typeName + ') to ClubReady');
  }

  if (act === 'add') {
    if (!mgr) return Response.json({ error: 'Only Nichola, Tyson, Anna or Simone can add classes' }, { status: 403 });
    const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : '';
    const start = parseHHMM(body.start), end = parseHHMM(body.end);
    if (!date || start === null) return Response.json({ error: 'Add a date and a start time' }, { status: 400 });
    const id = date + '-' + start;
    if (ro.rows.some((r) => r.id === id)) return Response.json({ error: 'There is already a class at that time. Click it to change it.' }, { status: 400 });
    const r = { id, date, start, end: end !== null && end > start ? end : start + 60, instructor: rosterName(body.name), style: String(body.style || '').trim().slice(0, 60), cover: !rosterName(body.name), notes: String(body.notes || '').trim().slice(0, 200), closed: false, offers: [], was: '' };
    ro.rows.push(r);
    await rosterTask(env, r, 'add this class' + (r.style ? ' (' + r.style + ')' : '') + (r.instructor ? ' with ' + r.instructor : ', cover needed'), who, now);
    if (!r.instructor) await rosterTask(env, r, 'new class needs an instructor', who, now, 'Nichola');
    if (body.toCR === true) {
      const map = (await getJSON(env, 'icrmap')) || { types: {}, trainers: {} };
      const classId = map.types[r.style];
      const tr = r.instructor ? map.trainers[firstName(r.instructor)] : null;
      let crMsg = '';
      if (!classId) crMsg = ' Not sent to ClubReady: choose a ClubReady class type.';
      else if (r.instructor && !tr) crMsg = ' Not sent to ClubReady: it does not know ' + r.instructor + ' yet.';
      else {
        const fresh = await instrSync(env, true);
        if (fresh.crError) crMsg = ' Not sent to ClubReady: could not read it just now; Anna has the task.';
        else if ((fresh.cr || []).some((c) => c.date === r.date && c.start === r.start)) crMsg = ' ClubReady already has a class at that time, so nothing was sent.';
        else {
          try { await crCreateClass(env, r, classId, tr ? tr.id : null); crMsg = ' Added to ClubReady.';
            const todos = (await getJSON(env, 'todos')) || []; const pend = todos.find((x) => !x.done && x.rosterId === r.id && x.rosterTag === 'cr'); if (pend) { pend.done = true; pend.doneAt = now; pend.doneBy = who; pend.notes += ' Added to ClubReady from the dashboard.'; await putJSON(env, 'todos', todos); }
            await instrSync(env, true);
          } catch (e) { crMsg = ' ClubReady did not accept it (' + String(e.message || e).slice(0, 120) + '); Anna has the task.'; }
        }
      }
      return done('Added ' + rosterWhen(r) + (r.instructor ? ' with ' + r.instructor : ' (cover needed)') + '.' + crMsg);
    }
    return done('Added ' + rosterWhen(r) + (r.instructor ? ' with ' + r.instructor : ' (cover needed)'));
  }

  if (act === 'approveall') {
    if (!mgr) return Response.json({ error: 'Only Nichola, Tyson, Anna or Simone can approve cover' }, { status: 403 });
    const list = ro.rows.filter((r) => r.date >= today && r.cover && !r.closed && (r.offers || []).length);
    if (!list.length) return Response.json({ error: 'There are no cover offers waiting' }, { status: 400 });
    const names = [];
    for (const r of list) {
      const o = r.offers.slice().sort((x, y) => (x.at || 0) - (y.at || 0))[0];
      const name = rosterName(o.name);
      if (!name) continue;
      const covering = r.was;
      r.instructor = name; r.cover = false; r.offers = [];
      await rosterTask(env, r, 'instructor now ' + name + (covering ? ' (covering ' + covering + ')' : ' (was cover)'), who, now);
      r.was = '';
      await rosterCloseFind(env, r, who, now);
      names.push(rosterWhen(r) + ' ' + name);
    }
    return done(who + ' approved ' + names.length + ' cover offer' + (names.length === 1 ? '' : 's') + ': ' + names.join(', '));
  }

  if (!row) return Response.json({ error: 'That class is no longer on the roster. Refresh the page.' }, { status: 404 });
  if (row.date < today && !mgr) return Response.json({ error: 'That class has already happened' }, { status: 400 });

  if (act === 'offer') {
    if (row.closed || (row.instructor && !row.cover)) return Response.json({ error: 'That class already has an instructor' }, { status: 400 });
    row.offers = row.offers || [];
    const i = row.offers.findIndex((o) => firstName(o.name) === firstName(who));
    if (i >= 0) { row.offers.splice(i, 1); return done(who + ' withdrew their offer for ' + rosterWhen(row)); }
    row.offers.push({ name: who, at: now });
    return done(who + ' can cover ' + rosterWhen(row));
  }

  if (act === 'needcover') {
    if (!mgr && firstName(row.instructor) !== firstName(who)) return Response.json({ error: 'You can only ask for cover on your own classes' }, { status: 403 });
    if (!row.instructor || row.cover) return Response.json({ error: 'That class is already marked as needing cover' }, { status: 400 });
    row.was = row.instructor; row.instructor = ''; row.cover = true; row.offers = [];
    if (body.note) row.notes = String(body.note).trim().slice(0, 200);
    await rosterTask(env, row, 'cover needed (' + row.was + ' can\'t teach)', who, now, 'Nichola');
    return done(who + ' asked for cover on ' + rosterWhen(row) + ' (was ' + row.was + ')');
  }

  if (!mgr) return Response.json({ error: 'Only Nichola, Tyson, Anna or Simone can change the roster' }, { status: 403 });

  if (act === 'assign' || act === 'edit') {
    const before = { instructor: row.instructor || '', cover: !row.closed && (!!row.cover || !row.instructor), closed: !!row.closed, style: row.style || '' };
    const name = rosterName(body.name);
    if (act === 'assign') { if (!name) return Response.json({ error: 'Choose who is teaching' }, { status: 400 }); row.instructor = name; row.cover = false; row.closed = false; }
    else {
      row.closed = body.closed === true;
      if (row.closed) { row.instructor = ''; row.cover = false; }
      else if (body.cover === true) { if (before.instructor) row.was = before.instructor; row.instructor = ''; row.cover = true; }
      else { row.instructor = name; row.cover = !name; }
      if (typeof body.notes === 'string') row.notes = body.notes.trim().slice(0, 200);
      if (typeof body.style === 'string') row.style = body.style.trim().slice(0, 60);
      const e = parseHHMM(body.end); if (e !== null && e > row.start) row.end = e;
    }
    const after = { instructor: row.instructor, cover: row.cover, closed: row.closed, style: row.style || '' };
    if (!after.cover) row.offers = [];
    const parts = [];
    if (after.closed && !before.closed) parts.push('studio closed, cancel this class');
    else if (!after.closed && before.closed) parts.push('class back on' + (after.instructor ? ' with ' + after.instructor : ''));
    else if (after.instructor && (after.instructor !== before.instructor || before.cover)) parts.push('instructor now ' + after.instructor + (before.instructor ? ' (was ' + before.instructor + ')' : (row.was ? ' (covering ' + row.was + ')' : ' (was cover)')));
    if (!after.closed && after.style !== before.style) parts.push('class style now ' + (after.style || 'not set'));
    if (parts.length) await rosterTask(env, row, parts.join('; '), who, now);
    if (after.cover && !before.cover && !after.closed) await rosterTask(env, row, 'cover needed', who, now, 'Nichola');
    if (!after.cover) { row.was = after.closed ? row.was : ''; await rosterCloseFind(env, row, who, now); }
    return done(who + ' updated ' + rosterWhen(row) + ': ' + (after.closed ? 'closed' : (after.instructor || 'cover needed')));
  }

  if (act === 'remove') {
    ro.rows = ro.rows.filter((r) => r.id !== row.id);
    const todos = (await getJSON(env, 'todos')) || [];
    const pending = todos.find((x) => !x.done && x.rosterId === row.id && x.rosterTag === 'cr' && /add this class/.test(x.text));
    if (pending) { pending.done = true; pending.doneAt = now; pending.doneBy = who; pending.notes += ' Class removed again before it was added, so nothing to do.'; await putJSON(env, 'todos', todos); }
    else await rosterTask(env, row, 'remove this class' + (row.instructor ? ' (was ' + row.instructor + ')' : ''), who, now);
    await rosterCloseFind(env, row, who, now);
    return done(who + ' removed ' + rosterWhen(row));
  }

  return Response.json({ error: 'Unknown action' }, { status: 400 });
}

const INSTRUCTOR_HTML = String.raw`<!doctype html><html lang="en-AU"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Instructor dashboard</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
:root{--bg:#f6f1e9;--card:#fffdf9;--line:#e3d9c8;--ink:#3b2a20;--mute:#7a6a5c;--accent:#8a6a43;--ok:#4d7a4d;--warn:#b0701f;--bad:#a33a2e;--c1:#6f8f6a;--c2:#b5703f;--c3:#5f7f95;--c4:#8a7396}
@media (prefers-color-scheme:dark){:root{--bg:#1c1713;--card:#251f1a;--line:#3a3128;--ink:#efe6d8;--mute:#a69888;--accent:#c79a63;--ok:#8fbf8f;--warn:#e0a85a;--bad:#e07b6d;--c1:#8fb48a;--c2:#d79a68;--c3:#86a9bf;--c4:#b39cc2}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:Poppins,system-ui,sans-serif;line-height:1.5}
header{padding:20px 16px 4px;max-width:1100px;margin:0 auto;display:flex;flex-wrap:wrap;gap:8px 16px;align-items:baseline;justify-content:space-between}
h1{font-size:20px;font-weight:500;margin:0}h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;font-weight:500;color:var(--mute);margin:0 0 10px}h3{font-size:15px;font-weight:500;margin:0 0 4px}
.sub{color:var(--mute);font-size:13px}main{max-width:1100px;margin:0 auto;padding:12px 16px 40px;display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(320px,1fr))}
.card{background:var(--card);border:1px solid var(--line);border-top:3px solid var(--tc,var(--line));border-radius:12px;padding:16px}.wide{grid-column:1/-1}
.mute{color:var(--mute)}.note{font-size:12px;color:var(--mute);margin-top:8px}.warn{color:var(--warn)}.bad{color:var(--bad)}.ok{color:var(--ok)}
button,select,input,textarea{font:inherit;font-size:14px}button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:8px 14px;cursor:pointer}
button.ghost{background:transparent;color:var(--mute);border:1px solid var(--line)}.tabs{display:flex;gap:8px;flex-wrap:wrap}.tabs button.on{background:var(--accent);color:#fff;border-color:var(--accent)}
input[type=text],input[type=date],input[type=url],select,textarea{padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);max-width:100%}
textarea{width:100%;min-height:70px;resize:vertical}.form{display:grid;gap:8px;margin-bottom:12px}.form .r{display:flex;gap:8px;flex-wrap:wrap}.form .r>*{flex:1;min-width:140px}
.pill{font-size:11px;padding:2px 8px;border-radius:99px;border:1px solid var(--line);color:var(--mute);white-space:nowrap;display:inline-block}
.pill.g{color:var(--ok);border-color:var(--ok)}.pill.a{color:var(--warn);border-color:var(--warn)}.pill.r{color:var(--bad);border-color:var(--bad)}
.day{margin-bottom:14px}.day h3{padding-bottom:4px;border-bottom:1px solid var(--line)}
.cls{display:grid;grid-template-columns:70px 1fr auto;gap:8px;padding:6px 0;border-bottom:1px solid var(--line);font-size:14px;align-items:center}.cls:last-child{border-bottom:0}.cls.mine{background:color-mix(in srgb,var(--accent) 10%,transparent)}
.item{padding:10px 0;border-bottom:1px solid var(--line);display:flex;gap:10px;align-items:flex-start}.item:last-child{border-bottom:0}.item .body{flex:1;min-width:0;word-break:break-word}
.item.done .t{text-decoration:line-through;color:var(--mute)}.meta{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0}
a{color:var(--accent);font-weight:500}details summary{cursor:pointer;color:var(--accent);font-weight:500}.pre{white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:6px}
.who{display:flex;gap:8px;align-items:center;margin-bottom:10px;font-size:13px;color:var(--mute)}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}.col{background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px}
.col h3{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--mute)}.ecard{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin-top:8px;font-size:14px}
.sg{border-collapse:separate;border-spacing:3px;width:100%;min-width:980px;table-layout:fixed}.sg th{font-size:12px;font-weight:500;color:#fff;background:var(--accent);border-radius:6px;padding:6px 4px;text-align:center}.sg th.today{outline:2px solid var(--ink)}.sg td{vertical-align:top;padding:0;height:46px}.sg td.t{font-size:11px;color:var(--mute);width:92px;padding:4px 4px 0 0;text-align:right;white-space:nowrap}
.gc{border-radius:6px;padding:4px 6px;font-size:12px;line-height:1.3;color:#3b2a20;height:100%;position:relative;min-height:44px}.gc b{display:block;font-weight:600;font-size:13px}.gc .nt{font-size:10px;font-style:italic;opacity:.8}.gc.cov{background:#fff200 !important;color:#000}.gc.mine{box-shadow:inset 0 0 0 2px #3b2a20}.gc.click{cursor:pointer}.gc.sel{outline:3px solid var(--accent);outline-offset:1px}.sg td.empty{cursor:pointer;border-radius:6px}.sg td.empty:hover{background:color-mix(in srgb,var(--accent) 12%,transparent)}.gc .dot{position:absolute;top:4px;right:5px;width:8px;height:8px;border-radius:50%}
.gridwrap{overflow-x:auto;padding-bottom:6px}
.gc select{display:block;width:100%;font-size:11px;padding:1px 2px;margin-top:3px;border-radius:4px;border:1px solid rgba(0,0,0,.25);background:rgba(255,255,255,.75);color:#3b2a20;max-width:100%}.gc.pend{outline:2px dashed var(--warn);outline-offset:1px}.savebar{position:sticky;top:0;z-index:5;display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;background:var(--card);border:1px solid var(--warn);border-radius:10px;padding:8px 12px;margin:8px 0}.nb .item{padding:6px 0}.stagecols{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px}.rv{border-collapse:collapse;width:100%;font-size:14px}.rv td{padding:6px 4px;border-bottom:1px solid var(--line)}.rv td.n{text-align:right;font-variant-numeric:tabular-nums;font-weight:500}
.lvt{border-collapse:collapse;width:100%;min-width:640px;font-size:13px}.lvt th,.lvt td{padding:7px 8px;border-bottom:1px solid var(--line);text-align:center}.lvt th:first-child,.lvt td:first-child{text-align:left}.lvt thead th{font-size:11px;color:var(--mute);font-weight:500;text-transform:uppercase;letter-spacing:.05em}.lvt thead th b{display:block;font-size:15px;color:var(--ink);text-transform:none;letter-spacing:0}.lvt tbody tr:last-child td{border-bottom:0}.lvt .pill{min-width:74px;font-weight:500}.lvnum{font-size:22px;font-weight:600;line-height:1.1}.col.never{border-color:var(--bad)}.col.never h3{color:var(--bad)}.col ul,.col ol{margin:6px 0 0;padding-left:18px;font-size:14px;display:grid;gap:4px}.etask{border:1px solid var(--line);border-radius:10px;padding:12px;margin-top:10px;background:var(--bg)}.etask.done{opacity:.65}.etask .hd{display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:flex-start}.etask .hd h3{flex:1 1 220px;margin:0}.step{display:flex;gap:8px;align-items:flex-start;padding:4px 0;font-size:14px;cursor:pointer}.step input{margin-top:4px}.step.ticked span{text-decoration:line-through;color:var(--mute)}.legend{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 2px}.legend span{font-size:11px;padding:2px 8px;border-radius:99px;color:#3b2a20}.wknav{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0}.wknav .lbl{font-weight:500;min-width:150px;text-align:center}
.apps{display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));gap:20px 8px}
.app{position:relative;display:flex;flex-direction:column;align-items:center;gap:7px;text-decoration:none;color:var(--ink);font-size:12.5px;font-weight:500;text-align:center;line-height:1.25;-webkit-tap-highlight-color:transparent}
.app .ic{width:60px;height:60px;border-radius:17px;display:grid;place-items:center;box-shadow:0 3px 8px rgba(30,50,80,.18);transition:transform .15s}
.app:active .ic,.app:hover .ic{transform:scale(.96)}
.ic-svg svg{width:28px;height:28px;fill:none;stroke:#fff;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;display:block}
.app .bd{position:absolute;top:-6px;left:calc(50% + 18px);background:#D93A2B;color:#fff;font-size:11px;font-weight:600;min-width:21px;height:21px;border-radius:11px;display:grid;place-items:center;padding:0 6px;box-shadow:0 0 0 2px var(--card)}
.big2{font-size:18px;font-weight:600;letter-spacing:0;text-transform:none;color:var(--ink);margin:0 0 14px}
.backbar{display:flex;align-items:center;gap:14px;padding:10px 16px}
#main.sec .card{border-top:5px solid var(--sec)!important}#main.sec .backbar{background:var(--sec);border-color:var(--sec)}#main.sec .backbar .big2{color:#fff;margin:0}#main.sec .backbar button{background:rgba(255,255,255,.18);color:#fff;border:1px solid rgba(255,255,255,.5)}#main.sec .card>h2:first-child{color:var(--sec)}
.up{display:grid;gap:10px;grid-template-columns:repeat(auto-fill,minmax(260px,1fr))}
.upc{display:flex;gap:12px;align-items:stretch;border-radius:12px;background:color-mix(in srgb,var(--kc) 14%,var(--card));border:1px solid color-mix(in srgb,var(--kc) 35%,var(--card));overflow:hidden}
.upd{flex:none;width:64px;background:var(--kc);color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:8px 4px;line-height:1.1}
.upd .w{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em}.upd .n{font-size:26px;font-weight:600}.upd .m{font-size:11px;font-weight:500}
.upb{flex:1;min-width:0;padding:9px 10px 9px 0}.upb .t{font-weight:600;font-size:15px;line-height:1.3}.upb .k{font-size:12px;font-weight:600;color:color-mix(in srgb,var(--kc) 70%,#000);margin-top:2px}.upb .x{font-size:13px;color:var(--mute);margin-top:3px}
.hlink{font-size:13px;font-weight:500}.dk .ic-svg svg{stroke:#3b2a20;stroke-width:2.2}#main.sec.dk .backbar .big2{color:#3b2a20}#main.sec.dk .card>h2:first-child{color:#7a5f00}#main.sec.dk .backbar button{color:#3b2a20;border-color:rgba(0,0,0,.35);background:rgba(255,255,255,.4)}
</style></head><body>
<div style="display:flex;flex-wrap:wrap;gap:10px 18px;align-items:center;background:#2B2421;padding:10px 16px;margin:0 0 12px;border-radius:12px;font:500 14px Poppins,system-ui,sans-serif"><a href="https://command-centre.nichola-b57.workers.dev/" target="_self" style="color:#fff;text-decoration:none">&#8592; Back to Command Centre</a></div>
<header><div><h1>Club Pilates Sippy Downs: Instructors</h1><div class="sub" id="status">Loading...</div></div>
<div class="tabs" id="tabs"></div></header>
<main id="main"></main>
<script>
const $=(t,a={},...k)=>{const e=document.createElement(t);for(const[x,v]of Object.entries(a)){if(x==='class')e.className=v;else if(x.startsWith('on'))e.addEventListener(x.slice(2),v);else e.setAttribute(x,v)}for(const c of k.flat())if(c!=null)e.append(c.nodeType?c:document.createTextNode(c));return e};
const IAPPS=[{k:'cover',n:'Availability needed',c:'#FACC15',dk:true,badge:()=>D&&D.rows?D.rows.filter(r=>r.date>=todayAEST()&&r.cover&&!r.closed).length:0},{k:'schedule',n:'Schedule',c:'#2563EB'},{k:'changes',n:'ClubReady changes',c:'#DC2626',badge:()=>D&&D.changes?D.changes.filter(c=>!c.done).length:0},{k:'tasks',n:'Tasks',c:'#F97316'},{k:'education',n:'Education',c:'#0D9488'},{k:'lead',n:'Lead instructor',c:'#DB2777'},{k:'plans',n:'Class plans',c:'#92400E'},{k:'matrix',n:'Exercise matrix',c:'#1E3A8A'},{k:'resources',n:'Resources',c:'#CA8A04'},{k:'avail',n:'Availability',c:'#0369A1'},{k:'calendar',n:'Month overview',c:'#111827'},{k:'events',n:'Events',c:'#16A34A'},{k:'clients',n:'Client notes',c:'#9F1239'},{k:'manager',n:'Manager dashboard',c:'#57534E',href:'/'}];
const IICO={cover:'<svg viewBox="0 0 24 24"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18h.01"/></svg>',schedule:'<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/></svg>',
changes:'<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 0 1 14-5l2 2M20 12a8 8 0 0 1-14 5l-2-2"/><path d="M20 4v5h-5M4 20v-5h5"/></svg>',
tasks:'<svg viewBox="0 0 24 24"><path d="M5 12l4 4 10-10"/></svg>',
education:'<svg viewBox="0 0 24 24"><path d="M3 9l9-5 9 5-9 5z"/><path d="M7 11v5c3 2 7 2 10 0v-5"/></svg>',
lead:'<svg viewBox="0 0 24 24"><path d="M12 3l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.4 6.8 19.1l1-5.8L3.5 9.2l5.9-.9z"/></svg>',
plans:'<svg viewBox="0 0 24 24"><path d="M5 4h10l4 4v12H5z"/><path d="M15 4v4h4M8 13h8M8 17h6"/></svg>',
matrix:'<svg viewBox="0 0 24 24"><rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/></svg>',
resources:'<svg viewBox="0 0 24 24"><path d="M4 5h6a2 2 0 0 1 2 2v13a2 2 0 0 0-2-2H4zM20 5h-6a2 2 0 0 0-2 2v13a2 2 0 0 1 2-2h6z"/></svg>',
avail:'<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/></svg>',
calendar:'<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4M8 14h2M14 14h2M8 17h2"/></svg>',
events:'<svg viewBox="0 0 24 24"><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/><circle cx="12" cy="12" r="3"/></svg>',
clients:'<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/></svg>',
manager:'<svg viewBox="0 0 24 24"><path d="M5 20V12M10 20V8M15 20v-5M20 20V5"/></svg>'};
const iIco=k=>{const s=document.createElement('span');s.className='ic-svg';s.innerHTML=IICO[k]||'';return s};
function iAppsCard(){return $('div',{class:'card wide',style:'border-top:5px solid #2563EB'},$('h2',{class:'big2'},'Instructor applications'),$('div',{class:'apps'},IAPPS.map(a=>{const b=a.badge?a.badge():0;
return $('a',{class:'app',href:a.href||('#'+a.k),onclick:a.href?null:(e=>{e.preventDefault();tab=a.k;location.hash=a.k;window.scrollTo(0,0);render()})},$('span',{class:'ic'+(a.dk?' dk':''),style:'background:'+a.c},iIco(a.k)),b?$('span',{class:'bd'},String(b)):null,$('span',{},a.n))})))}
function comingUpCard(){const today=todayAEST(),end=addDays(today,30);
const items=((D.calendar&&D.calendar.items)||[]).filter(e=>(e.end||e.date)>=today&&e.date<=end).slice(0,12);
const card=$('div',{class:'card wide',style:'border-top:5px solid #16A34A'},$('div',{style:'display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap'},$('h2',{class:'big2'},'Coming up in the next 30 days'),$('a',{href:'#calendar',class:'hlink',onclick:e=>{e.preventDefault();tab='calendar';location.hash='calendar';render()}},'Open the month overview')));
if(!items.length){card.append($('div',{class:'mute'},'Nothing on the calendar for the next month.'));return card}
card.append($('div',{class:'up'},items.map(e=>{const k=CAL_KIND[e.kind]||CAL_KIND.event;const d=new Date(e.date+'T12:00:00Z');
return $('div',{class:'upc',style:'--kc:'+k[1]},$('div',{class:'upd'},$('span',{class:'w'},d.toLocaleDateString('en-AU',{weekday:'short',timeZone:'UTC'})),$('span',{class:'n'},String(d.getUTCDate())),$('span',{class:'m'},d.toLocaleDateString('en-AU',{month:'short',timeZone:'UTC'}))),
$('div',{class:'upb'},$('div',{class:'t'},e.title),$('div',{class:'k'},k[0]+(e.time?' · '+e.time:'')+(e.end&&e.end!==e.date?' · until '+fmtShort(e.end):'')),e.note?$('div',{class:'x'},e.note):null))})));
return card}
const TABS=[['cover','Availability needed'],['schedule','Schedule'],['changes','ClubReady changes'],['tasks','Tasks'],['education','Education'],['lead','Lead instructor'],['plans','Class plans'],['matrix','Exercise matrix'],['resources','Resources'],['avail','Availability'],['calendar','Month overview'],['events','Events'],['clients','Client notes']];
const fmtT=ms=>ms?new Intl.DateTimeFormat('en-AU',{timeZone:'Australia/Brisbane',weekday:'short',day:'numeric',month:'short',hour:'numeric',minute:'2-digit'}).format(new Date(ms)):'';
const fmtDay=d=>d?new Intl.DateTimeFormat('en-AU',{timeZone:'UTC',weekday:'long',day:'numeric',month:'long'}).format(new Date(d+'T12:00:00Z')):'';
const fmtShort=d=>d?new Intl.DateTimeFormat('en-AU',{timeZone:'UTC',weekday:'short',day:'numeric',month:'short'}).format(new Date(d+'T12:00:00Z')):'';
const todayAEST=()=>new Date(Date.now()+10*3600e3).toISOString().slice(0,10);
let D=null,curWho='',tab='',mineOnly=false,clientFilter='',busy=false;
const getWho=()=>{if(curWho)return curWho;try{return localStorage.getItem('sdwho')||''}catch(e){return ''}};
const setWho=v=>{curWho=v;try{localStorage.setItem('sdwho',v)}catch(e){}};
const C=k=>(D&&D.content&&D.content[k])||[];
/* month calendar */
let calSel=null;
function calStyle(){if(document.getElementById('calcss'))return;const s=document.createElement('style');s.id='calcss';s.textContent=[
'.cal-wrap{display:grid;gap:22px;grid-template-columns:minmax(0,1fr)}',
'.cal-h{font-size:15px;font-weight:600;margin:0 0 8px}',
'.cal-g{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px}',
'.cal-w{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--mute);text-align:center;padding:2px 0}',
'.cal-c{min-height:84px;border:1px solid var(--line);border-radius:8px;padding:3px;display:flex;flex-direction:column;gap:2px;min-width:0;background:var(--card)}',
'.cal-x{border:0;background:transparent}',
'.cal-today{outline:2px solid var(--accent);outline-offset:-1px}',
'.cal-closed{background:color-mix(in srgb,var(--bad) 8%,var(--card))}',
'.cal-past{opacity:.55}',
'.cal-d{font-size:11px;color:var(--mute);font-weight:500}',
'.cal-e{position:relative;font-size:11.5px;line-height:1.3;color:var(--ink);border-left:3px solid;border-radius:4px;padding:2px 12px 2px 4px;border-left-width:5px;background:color-mix(in srgb,var(--kc,#999) 24%,var(--card));font-weight:600;overflow:hidden;cursor:default;overflow-wrap:break-word;hyphens:auto}',
'.cal-e.ed{cursor:pointer}.cal-e.sel{outline:2px solid var(--accent)}',
'.cal-ok,.cal-no{position:absolute;top:1px;right:2px;font-size:9px;font-weight:700;line-height:1}',
'.cal-ok{color:#2f8a4a}.cal-no{color:#c0392b}',
'.cal-leg{display:flex;flex-wrap:wrap;gap:8px 16px;font-size:13px;font-weight:500;color:var(--ink);margin:6px 0 14px}',
'.cal-leg span{display:inline-flex;align-items:center;gap:5px}',
'.cal-dot{width:14px;height:14px;border-radius:4px;display:inline-block}',
'.cal-form{display:grid;gap:8px;margin-top:14px;border-top:1px solid var(--line);padding-top:12px}',
'.cal-form .r{display:flex;gap:8px;flex-wrap:wrap}.cal-form .r>*{flex:1;min-width:130px}',
'.cal-sel{margin-top:12px;border:1px solid var(--line);border-radius:10px;padding:10px 12px;display:grid;gap:6px}',
'.cal-over{outline:2px dashed var(--accent);outline-offset:-2px}.cal-e[draggable=true]{cursor:grab}.cal-ws{margin-top:16px;border-top:1px solid var(--line);padding-top:12px}.cal-wsr{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--line)}.cal-wsr:last-child{border-bottom:0}.cal-wsr .nm{flex:1 1 220px;min-width:0}.cal-wsr .ac{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
'.cal-list{display:none}.cal-li{display:flex;gap:10px;align-items:flex-start;padding:7px 0;border-bottom:1px solid var(--line);font-size:13px}.cal-li .dt{min-width:86px;color:var(--mute);font-size:12px}.cal-li .cal-bar{flex:0 0 4px;width:4px;height:auto;align-self:stretch;border-radius:2px;margin:0}.cal-li .tx{flex:1;min-width:0}.cal-li .tx b{font-weight:500}.cal-mo{font-weight:600;font-size:14px;margin:12px 0 2px}',
'@media (max-width:640px){.cal-wrap{display:none}.cal-list{display:block}}'].join('');document.head.append(s)}
const calMov=e=>/^[cwi]:/.test(e.key);
let calWsAll=false;
const calTo24=t=>{t=String(t||'').toLowerCase().trim();if(!t)return '';const ap=t.slice(-2)==='pm'?'pm':(t.slice(-2)==='am'?'am':'');const p=t.replace('am','').replace('pm','').trim().split(':');let h=parseInt(p[0],10),m=parseInt(p[1]||'0',10);if(isNaN(h))return '';if(isNaN(m))m=0;if(ap==='pm'&&h<12)h+=12;if(ap==='am'&&h===12)h=0;return (h<10?'0':'')+h+':'+(m<10?'0':'')+m};
const calFrom24=v=>{if(!v)return '';const p=v.split(':');const h=parseInt(p[0],10),m=p[1]||'00';return ((h%12)||12)+':'+m+(h>=12?'pm':'am')};
function calWsEditor(id,date,time,dur,post,before){const lab=(t,el)=>$('label',{style:'display:flex;flex-direction:column;gap:3px;font-size:11.5px;color:var(--mute)'},t,el);
const dI=$('input',{type:'date',value:date||''}),tI=$('input',{type:'time',value:calTo24(time),step:'300'}),dS=$('select',{},$('option',{value:''},'Not set'),[30,50,90].map(n=>$('option',{value:String(n)},calLen(n))));dS.value=String(dur||'');if(dur&&!dS.value){dS.append($('option',{value:String(dur)},calLen(dur)));dS.value=String(dur)}
return $('div',{style:'display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-top:8px'},lab('Date',dI),lab('Start time',tI),lab('How long',dS),$('button',{style:'padding:6px 12px;font-size:13px',onclick:()=>{if(!dI.value){alert('Pick a date');return}if(before)before();post({action:'wsedit',id:id,date:dI.value,time:calFrom24(tI.value),duration:dS.value})}},'Save changes'))}
const calLen=d=>{const n=parseInt(d,10);if(!n)return '';const h=Math.floor(n/60),m=n%60;return (h?h+(h===1?' hr':' hrs'):'')+(h&&m?' ':'')+(m?m+' min':'')};
const CAL_WSE={requested:'Claude is building the email',preview:'Email preview ready for your approval',changes:'Changes requested, Claude is updating the email',approved:'Email approved, Claude is scheduling it',scheduled:'Email scheduled in Digital Stack',sent:'Email sent'};
const CAL_AUD={members:'Active members',prospects:'Prospects',former:'Former members',everyone:'Everyone',both:'Members and prospects'};
const CAL_KIND={closed:['Studio closed','#DC2626'],holiday:['Public holiday','#EAB308'],event:['Event','#16A34A'],campaign:['Offer','#EC4899'],email:['Email','#2563EB'],social:['Social media','#06B6D4'],workshop:['Workshop','#F97316'],reminder:['Reminder','#475569']};
function calCard(cal,edit,post){
calStyle();
const items=(cal&&cal.items)||[];
const now=new Date(Date.now()+10*3600e3);const today=now.toISOString().slice(0,10);
const pad=n=>(n<10?'0':'')+n;
const chip=(e,ds)=>{const k=CAL_KIND[e.kind]||CAL_KIND.event;
const mark=e.status==='ready'?$('span',{class:'cal-ok',title:'Scheduled and ready'},'✓'):(e.status==='todo'?$('span',{class:'cal-no',title:'Work needed'},'✗'):null);
const el=$('div',{class:'cal-e'+(edit?' ed':'')+(calSel&&calSel.key===e.key?' sel':''),style:'border-left-color:'+k[1]+';--kc:'+k[1],title:k[0]+': '+e.title+(e.note?'. '+e.note:'')},(e.time&&ds===e.date?e.time+' ':'')+e.title,mark);
if(edit){el.addEventListener('click',()=>{calSel=(calSel&&calSel.key===e.key)?null:e;render()});if(calMov(e)){el.setAttribute('draggable','true');el.addEventListener('dragstart',ev=>{ev.dataTransfer.setData('text/plain',e.key);ev.dataTransfer.effectAllowed='move'})}}return el};
const month=(yy,mm)=>{const first=new Date(Date.UTC(yy,mm,1));const days=new Date(Date.UTC(yy,mm+1,0)).getUTCDate();const lead=(first.getUTCDay()+6)%7;const cells=[];
for(let i=0;i<lead;i++)cells.push($('div',{class:'cal-c cal-x'}));
for(let d=1;d<=days;d++){const ds=yy+'-'+pad(mm+1)+'-'+pad(d);const evs=items.filter(e=>e.date<=ds&&(e.end||e.date)>=ds);
const cc=$('div',{class:'cal-c'+(ds===today?' cal-today':'')+(ds<today?' cal-past':'')+(evs.some(e=>e.kind==='closed')?' cal-closed':'')},$('div',{class:'cal-d'},String(d)),evs.map(e=>chip(e,ds)));
if(edit){cc.addEventListener('dragover',ev=>{ev.preventDefault();cc.classList.add('cal-over')});cc.addEventListener('dragleave',()=>cc.classList.remove('cal-over'));cc.addEventListener('drop',ev=>{ev.preventDefault();cc.classList.remove('cal-over');const k=ev.dataTransfer.getData('text/plain');const it=items.find(x=>x.key===k);if(it&&it.date!==ds){calSel=null;post({action:'move',key:k,date:ds})}})}
cells.push(cc)}
const name=first.toLocaleDateString('en-AU',{month:'long',year:'numeric',timeZone:'UTC'});
return $('div',{},$('h3',{class:'cal-h'},name),$('div',{class:'cal-g'},['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(w=>$('div',{class:'cal-w'},w)),cells))};
const y=now.getUTCFullYear(),m=now.getUTCMonth();
const fmtD=ds=>new Date(ds+'T00:00:00Z').toLocaleDateString('en-AU',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'});
const list=$('div',{class:'cal-list'});let lastMo='';
for(const e of items){const mo=new Date(e.date+'T00:00:00Z').toLocaleDateString('en-AU',{month:'long',year:'numeric',timeZone:'UTC'});if(mo!==lastMo){list.append($('div',{class:'cal-mo'},mo));lastMo=mo}const k=CAL_KIND[e.kind]||CAL_KIND.event;
const li=$('div',{class:'cal-li'+(e.date<today&&(e.end||e.date)<today?' cal-past':'')},$('span',{class:'cal-bar',style:'background:'+k[1]}),$('span',{class:'dt'},fmtD(e.date)+(e.end&&e.end!==e.date?' to '+fmtD(e.end):'')),$('span',{class:'tx'},$('b',{},e.title),e.time?' · '+e.time:'',$('div',{class:'mute',style:'font-size:12px'},k[0])),e.status==='ready'?$('b',{class:'cal-ok',style:'position:static;font-size:12px'},'✓'):(e.status==='todo'?$('b',{class:'cal-no',style:'position:static;font-size:12px'},'✗'):null));
if(edit)li.addEventListener('click',()=>{calSel=(calSel&&calSel.key===e.key)?null:e;render()});list.append(li)}
const leg=$('div',{class:'cal-leg'},Object.keys(CAL_KIND).map(k=>$('span',{},$('span',{class:'cal-dot',style:'background:'+CAL_KIND[k][1]}),CAL_KIND[k][0])),$('span',{},$('b',{class:'cal-ok',style:'position:static'},'✓'),'Scheduled and ready'),$('span',{},$('b',{class:'cal-no',style:'position:static'},'✗'),'Work needed'));
const card=$('div',{class:'card wide t-meet'},$('h2',{},'Month overview'),$('div',{class:'mute',style:'font-size:13px;margin-bottom:6px'},'Events, campaigns, emails, workshops, public holidays and closures for this month and next. Not the class timetable.'),leg,
$('div',{class:'cal-wrap'},month(y,m),month(m===11?y+1:y,(m+1)%12)),list);
if(!edit)return card;
if(calSel){const e=calSel;const k=CAL_KIND[e.kind]||CAL_KIND.event;
const btn=(lab,st)=>$('button',{class:e.status===st?'':'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{post({action:'mark',key:e.key,status:st});calSel=null}},lab);
card.append($('div',{class:'cal-sel'},$('div',{style:'font-weight:600'},e.title),$('div',{class:'mute',style:'font-size:13px'},k[0]+' · '+e.date+(e.end&&e.end!==e.date?' to '+e.end:'')+(e.time?' · '+e.time:'')+(e.src?' · from '+e.src:'')),e.note?$('div',{style:'font-size:13px'},e.note):null,
$('div',{style:'display:flex;gap:6px;flex-wrap:wrap'},btn('✓ Ready','ready'),btn('✗ Work needed','todo'),btn('No mark','none'),e.key.indexOf('c:')===0?$('button',{class:'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{if(confirm('Remove this from the calendar?')){post({action:'remove',id:e.key.slice(2)});calSel=null}}},'Remove'):null),
calMov(e)?(()=>{const mv=$('input',{type:'date',value:e.date});return $('div',{style:'display:flex;gap:6px;align-items:center;flex-wrap:wrap'},$('span',{class:'mute',style:'font-size:13px'},'Move to'),mv,$('button',{class:'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{if(mv.value&&mv.value!==e.date){calSel=null;post({action:'move',key:e.key,date:mv.value})}}},'Move'),$('span',{class:'mute',style:'font-size:12px'},'or drag it to another day'))})():null,
e.wid?calWsEditor(e.wid,e.date,e.time,e.duration,post,()=>{calSel=null}):null))}
const WS=(typeof D!=='undefined'&&D&&D.grassroots&&Array.isArray(D.grassroots.workshops))?D.grassroots.workshops.filter(w=>w.date&&w.date>=today).sort((a,b)=>a.date.localeCompare(b.date)):[];const WSn=WS.length;
if(WS.length){const fmtW=ds=>new Date(ds+'T00:00:00Z').toLocaleDateString('en-AU',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'});
card.append($('div',{class:'cal-ws',id:'ws-approvals'},$('h2',{},'Workshop approvals'),$('div',{class:'mute',style:'font-size:13px;margin-bottom:4px'},'Drag a workshop to another day on the calendar to move it. Approve it here and Claude builds the email advertising it, for you to approve before it goes out.'),
(calWsAll?WS:WS.slice(0,4)).map(w=>{const ap=/approved|confirm/i.test(w.status||'')&&w.email;const em=w.email;
const head=$('div',{class:'nm'},$('div',{style:'font-weight:600'},w.name||'Workshop'),$('div',{class:'mute',style:'font-size:13px'},fmtW(w.date)+(w.time?' · '+w.time:'')+(w.duration?' · '+calLen(w.duration):'')+(w.what?' · '+w.what:'')),
calWsEditor(w.id,w.date,w.time,w.duration,post),
ap?$('div',{style:'font-size:13px;margin-top:2px'},$('b',{class:em.status==='scheduled'||em.status==='sent'?'cal-ok':'cal-no',style:'position:static;font-size:12px;margin-right:4px'},em.status==='scheduled'||em.status==='sent'?'✓':'✗'),'Approved'+(w.approvedBy?' by '+w.approvedBy:'')+'. '+(CAL_AUD[em.audience]||em.audience)+': '+(CAL_WSE[em.status]||em.status)+(em.sendAt?' ('+em.sendAt+')':'')+(em.note?'. '+em.note:'')):null);
if(ap&&em.status==='preview'){const nt=$('input',{type:'text',placeholder:'What should change?'});
return $('div',{class:'cal-wsr',style:'align-items:flex-start'},$('div',{class:'nm'},head,em.subject?$('div',{style:'font-size:13px;margin-top:6px'},'Subject: '+em.subject):null,
$('a',{href:'/api/wsimg?id='+encodeURIComponent(w.id)+'&v='+em.img,target:'_blank',rel:'noopener'},$('img',{src:'/api/wsimg?id='+encodeURIComponent(w.id)+'&v='+em.img,alt:'Email preview',style:'display:block;width:180px;max-width:100%;margin-top:8px;border:1px solid var(--line);border-radius:6px'}))),
$('div',{class:'ac',style:'flex-direction:column;align-items:stretch;min-width:200px'},$('button',{style:'padding:6px 12px;font-size:13px',onclick:()=>post({action:'emailapprove',id:w.id})},'Approve email'),nt,$('button',{class:'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{if(!nt.value.trim()){alert('Say what should change');return}post({action:'emailchanges',id:w.id,note:nt.value})}},'Ask for changes')))}
if(ap){const up=$('input',{type:'file',accept:'image/jpeg',id:'wsup-'+w.id,style:'font-size:12px;max-width:220px'}),sj=$('input',{type:'text',id:'wssub-'+w.id,placeholder:'Subject'}),sa=$('input',{type:'text',id:'wssend-'+w.id,placeholder:'Send time'});
up.addEventListener('change',async()=>{const fl=up.files&&up.files[0];if(!fl)return;const r=await fetch('/api/wspreview?id='+encodeURIComponent(w.id)+'&subject='+encodeURIComponent(sj.value)+'&sendAt='+encodeURIComponent(sa.value),{method:'POST',headers:{'content-type':'image/jpeg'},body:fl});const j=await r.json().catch(()=>({}));if(!r.ok){alert(j.error||'Upload failed');return}D.calendar=j.calendar;D.grassroots=j.grassroots;render()});
const box=['requested','changes'].includes(em.status)?$('details',{style:'font-size:12px'},$('summary',{class:'mute'},'Attach the email preview'),$('div',{style:'display:grid;gap:6px;margin-top:6px'},sj,sa,up)):null;
return $('div',{class:'cal-wsr'},head,$('div',{class:'ac',style:'flex-direction:column;align-items:flex-end'},em.changes&&em.status==='changes'?$('div',{class:'mute',style:'font-size:12px;max-width:260px'},'Asked for: '+em.changes):null,box,$('button',{class:'ghost',style:'padding:4px 10px;font-size:13px',onclick:()=>{if(confirm('Undo the approval for '+(w.name||'this workshop')+'?'))post({action:'unapprove',id:w.id})}},'Undo approval')))}
const au=$('select',{'aria-label':'Who the email goes to'},$('option',{value:'everyone'},'Email everyone'),$('option',{value:'members'},'Email active members'),$('option',{value:'prospects'},'Email prospects'),$('option',{value:'former'},'Email former members'));
return $('div',{class:'cal-wsr'},head,$('div',{class:'ac'},au,$('button',{style:'padding:6px 12px;font-size:13px',onclick:()=>post({action:'approve',id:w.id,audience:au.value})},'Approve and create email')))}),WSn>4?$('button',{class:'ghost',style:'margin-top:10px;padding:5px 12px;font-size:13px',onclick:()=>{calWsAll=!calWsAll;render()}},calWsAll?'Show fewer':'Show all '+WSn+' workshops'):null))}
const f=(type,ph)=>$('input',{type:type,placeholder:ph||''});
const d1=f('date'),d2=f('date'),ti=f('text','What is it?'),tm=f('text','Time (optional)'),no=f('text','Note (optional)');
const ki=$('select',{},Object.keys(CAL_KIND).map(k=>$('option',{value:k},CAL_KIND[k][0])));
const stt=$('select',{},$('option',{value:'todo'},'✗ Work needed'),$('option',{value:'ready'},'✓ Ready'),$('option',{value:''},'No mark'));
card.append($('details',{class:'cal-form'},$('summary',{},'Add to the calendar'),$('div',{class:'r',style:'margin-top:8px'},ti,ki),$('div',{class:'r'},$('label',{class:'mute',style:'font-size:12px'},'Date',d1),$('label',{class:'mute',style:'font-size:12px'},'End date (optional)',d2),tm),$('div',{class:'r'},no,stt),
$('button',{onclick:()=>{if(!ti.value.trim()||!d1.value){alert('Add what it is and a date');return}post({action:'add',title:ti.value,date:d1.value,end:d2.value,time:tm.value,note:no.value,kind:ki.value,status:stt.value})}},'Add')));
return card}
async function api(path,b){
  const r=await fetch(path,b?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))}:undefined);
  if(r.status===401){location.reload();return null}
  const j=await r.json().catch(()=>({}));
  if(!r.ok){alert(j.error||'Something went wrong');return null}
  return j}
async function content(b){const j=await api('/api/instructors/content',b);if(j){D.content[j.key]=j.list;if(j.todos){D.todos=j.todos}render();return true}return false}
async function postTodo(b){const r=await fetch('/api/todos',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});if(r.ok){const j=await r.json();D.todos=j.todos.filter(t=>t.shared);render()}else{let m='Something went wrong';try{m=(await r.json()).error||m}catch(e){}alert(m)}}
function whoPicker(){
  const names=[...new Set(['Anna','Tyson','Nichola','Simone'].concat(D.names||[]))];
  const s=$('select',{},$('option',{value:''},'Choose your name'),names.map(n=>$('option',{value:n},n)));s.value=getWho();
  s.addEventListener('change',()=>{setWho(s.value);render()});
  return $('div',{class:'who'},$('span',{},'Who is using this screen?'),s)}
function field(ph,type,max){return $('input',{type:type||'text',placeholder:ph,maxlength:String(max||200)})}
function typePick(cur){const t=Object.keys((D.crMap&&D.crMap.types)||{}).sort();const s=$('select',{'aria-label':'Class name'},$('option',{value:''},'Class name (choose)'),t.map(n=>$('option',{value:n},n)));if(cur&&!t.includes(cur))s.append($('option',{value:cur},cur));s.value=cur||'';return s}
function area(ph,max){return $('textarea',{placeholder:ph,maxlength:String(max||1000)})}
function del(kind,id){return $('button',{class:'ghost',onclick:()=>{if(confirm('Remove this?'))content({kind,action:'delete',id})}},'Remove')}
function link(url,label){return $('a',{href:url,target:'_blank',rel:'noopener noreferrer'},label||url)}

/* ---------- schedule ---------- */
const STATUS={ok:['Matches ClubReady','g'],both:['Change style and instructor','r'],instructor:['Change instructor','a'],style:['Change style','a'],missing:['Not found in ClubReady','r'],cover:['Cover needed','a'],later:['Beyond ClubReady window','']};
const PAL={'reformer flow 1':'#eadbc8','reformer flow 1.5':'#d9bf9b','reformer flow 2':'#c4a072','restore 1':'#d5e0d2','cardio sculpt 1':'#f0d3d0','cardio sculpt 1.5':'#e3b5b0','control 1.5':'#dcd6e6','circuit 1.5':'#d0dce6','center+balance 1':'#f3e7c6','seniors':'#f8efd8','intro':'#e6e6e6'};
const shortStyle=s=>String(s||'').replace(/^CP\s+/i,'').replace(/\s*\(\d+\s*mins?\)/i,'').trim();
const styleCol=s=>PAL[shortStyle(s).toLowerCase()]||'#ece6dc';
const addDays=(iso,n)=>new Date(Date.parse(iso+'T12:00:00Z')+n*864e5).toISOString().slice(0,10);
const mondayOf=iso=>addDays(iso,-((new Date(iso+'T12:00:00Z').getUTCDay()+6)%7));
const isMine=(r,me)=>!!(me&&r.instructor&&r.instructor.split(/\s+/)[0].toLowerCase()===me.toLowerCase());
const MISMATCH={both:'Change style and instructor in ClubReady',instructor:'Change instructor in ClubReady',style:'Change style in ClubReady',missing:'Not found in ClubReady'};
let wk=null,view='week';
const MGRS=['Nichola','Tyson','Anna','Simone'];
const isMgr=()=>MGRS.includes(getWho());
const allNames=()=>[...new Set((D.names||[]).concat(['Nichola','Tyson']))].sort();
async function roster(b){if(!getWho()){alert('Choose your name first (top of the Classes box)');return false}const j=await api('/api/instructors/roster',b);if(j){D=j;render();return true}return false}
const hhmm=t=>String(Math.floor(t/60)).padStart(2,'0')+':'+String(t%60).padStart(2,'0');
const offeredBy=(r,me)=>!!(me&&(r.offers||[]).some(o=>o.name.toLowerCase()===me.toLowerCase()));
function rosterCard(){
  return $('details',{class:'card wide',style:'--tc:var(--c3)'},$('summary',{},'How the roster works'),
    $('div',{class:'pre'},'The schedule lives here now. Click any class to see it.\nInstructors: offer to take a yellow cover class, ask for cover on your own class, and add when you are away on the Availability tab.\nNichola, Tyson, Anna and Simone: use the drop-down on each class to change who teaches it, then press Save changes. Click a class for more options, or click an empty square to add one. Every change from today onwards goes to Anna as a "ClubReady:" task. New classes can go straight into ClubReady with the "Add to ClubReady" option; ClubReady does not let the dashboard cancel classes or change instructors, so those stay as tasks for Anna.'))}
function coverCard(){
  const me=getWho(),today=todayAEST(),cov=D.rows.filter(r=>r.date>=today&&r.cover);
  const card=$('div',{class:'card wide',style:'--tc:#e6c800'},$('h2',{},'Cover needed'));
  if(!cov.length){card.append($('div',{class:'ok'},'Every upcoming class has an instructor.'));return card}
  const offered=cov.filter(r=>(r.offers||[]).length);
  if(isMgr()&&offered.length)card.append($('div',{style:'margin:0 0 10px'},$('button',{onclick:()=>{if(confirm('Approve all '+offered.length+' cover offer'+(offered.length===1?'':'s')+'? Each class goes to the first person who offered, and ClubReady is updated automatically.'))roster({action:'approveall'})}},'Approve all offers ('+offered.length+')')));
  card.append($('div',{class:'warn',style:'margin-bottom:8px'},cov.length+' upcoming class'+(cov.length===1?'':'es')+' need'+(cov.length===1?'s':'')+' an instructor.'+(me&&!isMgr()?' Tap "I can do this" on any you can take.':'')));
  cov.slice(0,40).forEach(r=>{
    const mine=offeredBy(r,me);
    const offers=(r.offers||[]).map(o=>isMgr()?$('button',{class:'ghost',style:'padding:2px 10px;font-size:12px',title:'Give this class to '+o.name,onclick:()=>{if(confirm('Give '+fmtShort(r.date)+' '+r.label+' to '+o.name+'? Anna will get a ClubReady task.'))roster({action:'assign',id:r.id,name:o.name})}},'Give to '+o.name):$('span',{class:'pill g'},o.name+' can do it'));
    card.append($('div',{class:'item'},$('div',{class:'body'},
      $('div',{class:'t'},$('a',{href:'#schedule',onclick:e=>{e.preventDefault();wk=mondayOf(r.date);view='week';sel=r.id;tab='schedule';location.hash='schedule';render()}},fmtShort(r.date)+' '+r.label+(r.style?' '+shortStyle(r.style):'')),r.was?$('span',{class:'mute'},' (was '+r.was+')'):null),
      r.notes?$('div',{class:'note'},r.notes):null,
      $('div',{class:'meta'},...offers,!offers.length?$('span',{class:'pill a'},'No offers yet'):null)),
      me&&!isMgr()?$('button',{class:mine?'ghost':'',onclick:()=>roster({action:'offer',id:r.id})},mine?'Withdraw my offer':'I can do this'):null))});
  if(cov.length>40)card.append($('div',{class:'note'},'Showing the first 40.'));
  if(isMgr())card.append($('div',{class:'note'},'Giving a class to someone sends Anna a ClubReady task and ticks off your "Find cover" task.'));
  return card}
let sel=null,addAt=null,PEND={};
window.addEventListener('beforeunload',e=>{if(Object.keys(PEND).length){e.preventDefault();e.returnValue=''}});
const curName=r=>r.cover||r.closed?'':(allNames().find(n=>n.toLowerCase()===String(r.instructor||'').split(/\s+/)[0].toLowerCase())||r.instructor||'');
async function savePending(){
  const ids=Object.keys(PEND);if(!ids.length)return;
  if(!getWho()){alert('Choose your name first (top of the Classes box)');return}
  let fails=0,last=null;
  for(const id of ids){const r=D.rows.find(x=>x.id===id);if(!r){delete PEND[id];continue}const nm=PEND[id];
    const b=nm?{action:'assign',id,name:nm}:{action:'edit',id,name:'',cover:true,closed:false,style:r.style||'',notes:r.notes||''};
    const res=await fetch('/api/instructors/roster',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({who:getWho()},b))});
    if(res.status===401){location.reload();return}
    const j=await res.json().catch(()=>({}));if(res.ok){last=j;delete PEND[id]}else fails++}
  if(last)D=last;render();
  if(fails)alert(fails+' change'+(fails===1?'':'s')+' did not save. They are still marked; try Save changes again.')}
function saveBar(){const n=Object.keys(PEND).length;if(!n||!isMgr())return null;
  return $('div',{class:'savebar'},$('span',{class:'warn'},n+' unsaved change'+(n===1?'':'s')+'. Anna gets a ClubReady task for each one when you save.'),$('div',{style:'display:flex;gap:8px'},$('button',{onclick:savePending},'Save changes'),$('button',{class:'ghost',onclick:()=>{PEND={};render()}},'Discard')))}
function panel(){
  const me=getWho(),today=todayAEST();
  if(addAt){
    const nm=$('select',{},$('option',{value:''},'Cover needed (no one yet)'),allNames().map(n=>$('option',{value:n},n)));
    const d=$('input',{type:'date',value:addAt.date}),s=$('input',{type:'time',value:hhmm(addAt.start)}),e=$('input',{type:'time',value:hhmm(addAt.start+60)});
    const sty=typePick(''),nt=field('Note (optional)','text',200),tc=$('input',{type:'checkbox',checked:''});
    return $('div',{class:'card',style:'margin-top:10px;--tc:var(--c2)'},$('h3',{},'Add a class'),$('div',{class:'form'},$('div',{class:'r'},d,s,e),$('div',{class:'r'},nm,sty),nt,
      $('label',{class:'mute',style:'display:flex;gap:6px;align-items:center'},tc,'Add it to ClubReady now (members can see and book it straight away)'),
      $('div',{class:'r'},$('button',{onclick:async()=>{if(tc.checked&&!sty.value){alert('Choose the class name so ClubReady knows which class it is.');return}if(await roster({action:'add',date:d.value,start:s.value,end:e.value,name:nm.value,style:sty.value,notes:nt.value,toCR:tc.checked}))addAt=null;render()}},'Add class'),$('button',{class:'ghost',onclick:()=>{addAt=null;render()}},'Cancel'))),
      $('div',{class:'note'},'If it does not go into ClubReady, Anna gets a task to add it by hand.'))}
  const r=D.rows.find(x=>x.id===sel);if(!r)return null;
  const past=r.date<today;
  const head=$('h3',{},fmtDay(r.date)+', '+r.label+(r.endLabel?' to '+r.endLabel:''));
  const info=$('div',{class:'meta'},r.closed?$('span',{class:'pill'},'Studio closed'):r.cover?$('span',{class:'pill a'},'Cover needed'+(r.was?' (was '+r.was+')':'')):$('span',{class:'pill g'},r.instructor),r.style?$('span',{class:'pill'},shortStyle(r.style)):null,r.crNow&&r.status!=='ok'?$('span',{class:'pill r'},'ClubReady now: '+r.crNow.title+(r.crNow.who?' with '+r.crNow.who:'')):null);
  const out=$('div',{class:'card',style:'margin-top:10px;--tc:var(--c2)'},head,info,r.notes?$('div',{class:'note'},r.notes):null);
  if(r.cover&&(r.offers||[]).length)out.append($('div',{class:'note'},'Offers: '+r.offers.map(o=>o.name).join(', ')));
  if(!past&&me&&!isMgr()){
    if(r.cover)out.append($('button',{style:'margin-top:8px',class:offeredBy(r,me)?'ghost':'',onclick:()=>roster({action:'offer',id:r.id})},offeredBy(r,me)?'Withdraw my offer':'I can do this class'));
    else if(isMine(r,me)){const why=field('Note for Nichola (optional, no health details)','text',200);out.append($('div',{class:'form',style:'margin-top:8px'},why,$('button',{onclick:()=>{if(confirm('Ask for cover on this class? It turns yellow and Nichola gets a task to find someone.'))roster({action:'needcover',id:r.id,note:why.value})}},'I need cover for this class')))}
  }
  if(isMgr()){
    const nm=$('select',{},$('option',{value:''},'Cover needed (no one yet)'),allNames().map(n=>$('option',{value:n},n)));nm.value=r.instructor&&allNames().includes(r.instructor)?r.instructor:'';
    const cl=$('input',{type:'checkbox',...(r.closed?{checked:''}:{})});
    const sty=typePick(r.style||'');
    const nt=field('Note (optional)','text',200);nt.value=r.notes||'';
    const e=$('input',{type:'time',value:hhmm(r.end!=null?r.end:r.start+60)});
    out.append($('div',{class:'form',style:'margin-top:10px'},$('div',{class:'r'},nm,sty),$('div',{class:'r'},nt,$('label',{class:'mute',style:'display:flex;gap:6px;align-items:center;flex:0'},'Ends',e)),
      $('label',{class:'mute',style:'display:flex;gap:6px;align-items:center'},cl,'Studio closed / class cancelled'),
      $('div',{class:'r'},$('button',{onclick:()=>roster({action:'edit',id:r.id,name:nm.value,cover:!nm.value,closed:cl.checked,style:sty.value,notes:nt.value,end:e.value})},'Save changes'),
        r.cover&&(r.offers||[]).length?null:null,
        $('button',{class:'ghost',onclick:()=>{if(confirm('Remove this class from the roster? Anna gets a task to remove it from ClubReady.'))roster({action:'remove',id:r.id}).then(ok=>{if(ok){sel=null;render()}})}},'Remove class'),
        $('button',{class:'ghost',onclick:()=>{sel=null;render()}},'Close'))),
      r.status==='missing'&&!past?$('div',{class:'r',style:'margin-top:8px'},$('button',{onclick:()=>{const ty=sty.value||r.style;if(!ty){alert('Choose the class name first.');return}if(confirm('Add '+fmtShort(r.date)+' '+r.label+' ('+ty+(r.instructor?' with '+r.instructor:'')+') to ClubReady now? Members will be able to see and book it.'))roster({action:'crcreate',id:r.id,type:ty})}},'Add to ClubReady now')):null,
      $('div',{class:'note'},'Saving a change to a class from today onwards sends Anna a ClubReady task. Cancelling a class or changing the instructor has to be done in ClubReady by hand: ClubReady does not allow the dashboard to do it. Choosing "Cover needed" turns it yellow and gives you a Find cover task.'));
    (r.offers||[]).forEach(o=>out.append($('button',{class:'ghost',style:'margin:6px 6px 0 0',onclick:()=>roster({action:'assign',id:r.id,name:o.name})},'Give to '+o.name)));
  } else out.append($('div',{style:'margin-top:8px'},$('button',{class:'ghost',onclick:()=>{sel=null;render()}},'Close')));
  return out}
function weekGrid(){
  const me=getWho(),today=todayAEST();if(!wk)wk=mondayOf(today);
  const days=[0,1,2,3,4,5,6].map(i=>addDays(wk,i));
  const rows=D.rows.filter(r=>r.date>=days[0]&&r.date<=days[6]);
  const by={},slots={};
  D.rows.filter(r=>r.date>=addDays(wk,-14)&&r.date<=addDays(wk,20)).forEach(r=>{if(!slots[r.start])slots[r.start]=r.label+(r.endLabel?' - '+r.endLabel:'')});
  rows.forEach(r=>{(by[r.date+'|'+r.start]=by[r.date+'|'+r.start]||[]).push(r)});
  const away=C('i_unavail').filter(u=>u.from<=days[6]&&(u.to||u.from)>=days[0]);
  const awayNote=away.length?$('div',{class:'note',style:'margin:0 0 6px'},'Unavailable this week: '+away.map(u=>u.name+' ('+uRange(u)+(u.when&&!allDay(u)?', '+u.when.toLowerCase():'')+')').join('; ')):null;
  const nav=$('div',{class:'wknav'},$('button',{class:'ghost',onclick:()=>{wk=addDays(wk,-7);sel=null;render()}},'< Previous'),
    $('span',{class:'lbl'},fmtShort(days[0])+' to '+fmtShort(days[6])),$('button',{class:'ghost',onclick:()=>{wk=addDays(wk,7);sel=null;render()}},'Next >'),
    $('button',{class:'ghost',onclick:()=>{wk=mondayOf(today);sel=null;render()}},'This week'),
    isMgr()?$('button',{class:'ghost',onclick:()=>{addAt={date:days[0]>today?days[0]:today,start:360};sel=null;render()}},'+ Add a class'):null);
  const legend=$('div',{class:'legend'});
  legend.append($('span',{style:'background:#fff200;color:#000;font-weight:600'},'Cover needed'),$('span',{style:'background:#d9d4cc'},'Closed'),$('span',{style:'background:#ece6dc'},'Teaching'));
  const head=$('tr',{},$('th',{style:'background:transparent'}),...days.map(d=>$('th',{class:d===today?'today':''},fmtShort(d))));
  const body=Object.keys(slots).map(Number).sort((a,b)=>a-b).map(st=>$('tr',{},$('td',{class:'t'},slots[st]),...days.map(d=>{
    const list=by[d+'|'+st]||[];
    if(!list.length)return $('td',isMgr()&&d>=today?{class:'empty',title:'Add a class here',onclick:()=>{addAt={date:d,start:st};sel=null;render()}}:{});
    return $('td',{},...list.map(r=>{const cov=r.cover,mis=MISMATCH[r.status],n=(r.offers||[]).length;
      const tip=[shortStyle(r.style),r.closed?'Closed':(r.instructor||'Cover needed'),r.notes,r.crNow&&r.status!=='ok'?'ClubReady now: '+r.crNow.title+(r.crNow.who?' with '+r.crNow.who:''):'',mis||''].filter(Boolean).join(' | ');
      const canPick=isMgr()&&!r.closed&&r.date>=today,pv=PEND[r.id];
      return $('div',{class:'gc click'+(cov?' cov':'')+(isMine(r,me)?' mine':'')+(sel===r.id?' sel':'')+(pv!==undefined?' pend':''),style:cov?'':'background:'+(r.closed?'#d9d4cc':styleCol(r.style)),title:tip,onclick:()=>{sel=r.id;addAt=null;render()}},
        r.style?$('span',{},shortStyle(r.style)):null,$('b',{},r.closed?'Closed':cov?'COVER':r.instructor.split(/\s+/)[0]),
        cov&&n?$('span',{class:'nt'},n+' offer'+(n===1?'':'s')):(cov&&r.was?$('span',{class:'nt'},'was '+r.was):(r.notes?$('span',{class:'nt'},r.notes):null)),
        mis?$('span',{class:'dot',style:'background:'+(r.status==='missing'||r.status==='both'?'#a33a2e':'#b0701f')}):null,
        canPick?(()=>{const o=curName(r),sl=$('select',{'aria-label':'Who teaches '+fmtShort(r.date)+' '+r.label,onclick:e=>e.stopPropagation()},$('option',{value:''},'Cover needed'),[...new Set(allNames().concat(o?[o]:[]))].map(n=>$('option',{value:n},n)));sl.value=pv!==undefined?pv:o;sl.addEventListener('change',()=>{if(sl.value===o)delete PEND[r.id];else PEND[r.id]=sl.value;render()});return sl})():null)}))})));
  const wrap=$('div',{class:'gridwrap'},$('table',{class:'sg'},$('thead',{},head),$('tbody',{},...body)));
  const hasDot=rows.some(r=>MISMATCH[r.status]);
  return [saveBar(),nav,awayNote,legend,Object.keys(slots).length?wrap:$('div',{class:'mute',style:'margin:12px 0'},'No classes on the roster for this week.'),panel(),
    $('div',{class:'note'},'Click a class for details. Your own classes have a dark outline.'+(hasDot?' A red or amber dot means ClubReady does not match the roster yet (see the ClubReady changes tab).':''))].filter(Boolean)}
function dayList(){
  const me=getWho(),today=todayAEST();
  const rows=D.rows.filter(r=>r.date>=today&&(!mineOnly||isMine(r,me)));
  const days={};rows.forEach(r=>(days[r.date]=days[r.date]||[]).push(r));
  const out=[$('label',{class:'mute',style:'display:flex;gap:6px;align-items:center;font-size:13px;margin-bottom:10px'},$('input',{type:'checkbox',...(mineOnly?{checked:''}:{}),onchange:e=>{mineOnly=e.target.checked;render()}}),'Show only my classes')];
  const ds=Object.keys(days).sort().slice(0,28);
  if(!ds.length)out.push($('div',{class:'mute'},D.rows.length?'Nothing found for you on the roster.':'No classes on the roster yet.'));
  for(const d of ds){
    out.push($('div',{class:'day'},$('h3',{},fmtDay(d)),days[d].map(r=>{const st=r.closed?['Closed','']:(STATUS[r.status]||['','']);
      return $('div',{class:'cls'+(isMine(r,me)?' mine':''),style:'cursor:pointer',onclick:()=>{sel=r.id;view='week';wk=mondayOf(r.date);render()}},$('span',{class:'mute'},r.label),
        $('span',{},(r.style?r.style+' ':'')+(r.closed?'Studio closed':r.instructor?'with '+r.instructor:'cover needed'+(r.was?' (was '+r.was+')':'')),r.notes?$('span',{class:'mute'},' - '+r.notes):null),
        $('span',{class:'pill '+st[1]},st[0]))})))}
  return out}
function historyCard(){
  const log=D.rosterLog||[];
  return $('details',{class:'card wide',style:'--tc:var(--c4)'},$('summary',{},'Roster history ('+log.length+')'),
    log.length?log.slice(0,80).map(x=>$('div',{class:'item'},$('div',{class:'body'},$('div',{},x.summary),$('div',{class:'note'},fmtT(x.at))))):$('div',{class:'mute',style:'margin-top:8px'},'No changes yet.'))}
function scheduleTab(m){
  m.append(rosterCard());
  if(D.crError)m.append($('div',{class:'card wide note bad'},'ClubReady problem: '+D.crError));
  m.append(coverCard());
  const card=$('div',{class:'card wide',style:'--tc:var(--c1)'},$('h2',{},'Classes'),whoPicker(),
    $('div',{class:'tabs',style:'margin-bottom:6px'},$('button',{class:'ghost'+(view==='week'?' on':''),onclick:()=>{view='week';render()}},'Week by week'),$('button',{class:'ghost'+(view==='list'?' on':''),onclick:()=>{view='list';render()}},'Day list')));
  card.append(...(view==='week'?weekGrid():dayList()));
  m.append(card);m.append(historyCard())}

/* ---------- changes ---------- */
let PROBE=null;
const PSTAT=s=>s===0?['No answer','']:s===404?['Does not exist','']:s===405?['Exists, but only accepts changes (a write door)','g']:(s===401||s===403)?['Exists, but this key is not allowed','r']:s>=200&&s<300?['Exists and readable','a']:s===400?['Exists, wants more details','a']:['Status '+s,''];
function probeCard(){
  const card=$('div',{class:'card wide',style:'--tc:var(--c4)'},$('h2',{},'ClubReady write check'),
    $('div',{class:'note',style:'margin:0 0 8px'},'This only asks ClubReady which doors exist and whether your key may use them. It does not change anything in ClubReady.'));
  const btn=$('button',{onclick:async e=>{e.target.disabled=true;e.target.textContent='Checking...';const j=await api('/api/instructors/probe',{});if(j){PROBE=j}render()}},PROBE?'Check again':'Run the check');
  card.append(btn);
  if(PROBE&&PROBE.results){
    const hits=PROBE.results.filter(r=>r.status&&r.status!==404);
    card.append($('div',{style:'margin-top:10px',class:hits.length?'warn':'bad'},hits.length?hits.length+' of '+PROBE.results.length+' possible doors answered:':'None of the doors we tried exist.'));
    card.append(...PROBE.results.map(r=>{const t=PSTAT(r.status);return $('div',{class:'row',style:'display:flex;gap:8px;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--line);font-size:13px'},$('span',{},r.path+(r.allow?'  ['+r.allow+']':'')),$('span',{class:'pill '+t[1]},r.status+' '+t[0]))}));
    card.append($('div',{class:'note'},'Send these results to Claude. They show what is possible before anything is built.'))}
  return card}
function changesTab(m){
  const open=D.changes.filter(c=>!c.done),done=D.changes.filter(c=>c.done);
  const card=$('div',{class:'card wide',style:'--tc:var(--c2)'},$('h2',{},'Changes to make in ClubReady'),whoPicker());
  if(D.state==='nosheet')card.append($('div',{class:'mute'},'The roster is empty.'));
  else{
    card.append($('div',{class:open.length?'warn':'ok'},open.length?open.length+' class'+(open.length===1?'':'es')+' where ClubReady does not match the roster.':'ClubReady matches the roster for the next 5 weeks.'));
    card.append($('div',{style:'margin-top:10px'}),...open.map(c=>chg(c)));
    if(done.length)card.append($('details',{style:'margin-top:12px'},$('summary',{},done.length+' done'),done.map(c=>chg(c))));
    card.append($('div',{class:'note'},'This is a safety net: the roster compared with ClubReady for today and the next 5 weeks, checked automatically every morning. Roster changes also go to Anna as tasks on the manager dashboard. Make each change in ClubReady, then tick it. If the roster changes again after you tick it, it reopens.'))}
  const ex=D.crExtra||[];
  const ec=$('div',{class:'card wide',style:'--tc:var(--c3)'},$('h2',{},'In ClubReady but not on the roster'));
  ec.append($('div',{class:ex.length?'warn':'ok'},ex.length?ex.length+' ClubReady class'+(ex.length===1?' is':'es are')+' missing from the roster.':'Every ClubReady class in the next 5 weeks is on the roster.'));
  ex.forEach(c=>ec.append($('div',{class:'item'},$('div',{class:'body'},$('div',{class:'t'},fmtShort(c.date)+' '+c.label+': '+c.title+(c.who?' with '+c.who:'')),$('div',{class:'meta'},$('span',{class:'pill'},'Only in ClubReady'))),
    isMgr()?$('button',{class:'ghost',onclick:()=>roster({action:'add',date:c.date,start:hhmm(c.start),end:c.end!=null?hhmm(c.end):'',name:(allNames().find(n=>n.toLowerCase()===String(c.first||'').toLowerCase())||c.first||''),style:c.title,notes:'Copied from ClubReady'})},'Add to roster'):null)));
  const ck=D.icheck;ec.append($('div',{class:'note'},ck?'Last automatic check: '+ck.day+(ck.crError?' (ClubReady error: '+ck.crError+')':', '+ck.open+' roster difference'+(ck.open===1?'':'s')+', '+ck.extra+' only in ClubReady')+'. Anna gets one task when anything differs.':'The automatic check runs every morning from 5am.'));
  m.append(card);m.append(ec);m.append(probeCard())}
function chg(c){
  const want=(c.want.style||'class')+' with '+c.want.instructor;
  const now=c.now?c.now.title+(c.now.who?' with '+c.now.who:''):'not in ClubReady';
  return $('div',{class:'item'+(c.done?' done':'')},$('input',{type:'checkbox',...(c.done?{checked:''}:{}),onchange:async e=>{if(!getWho()){alert('Choose your name first');e.target.checked=!e.target.checked;return}const j=await api('/api/instructors/change',{key:c.key,sig:c.sig,done:e.target.checked});if(j){D=j;render()}}}),
    $('div',{class:'body'},$('div',{class:'t'},fmtShort(c.date)+' '+c.label+': set to '+want),$('div',{class:'meta'},$('span',{class:'pill'},'ClubReady now: '+now),c.done?$('span',{class:'pill g'},'done '+fmtT(c.doneAt)+(c.doneBy?' by '+c.doneBy:'')):null)))}

/* ---------- tasks ---------- */
function tasksTab(m){
  const input=field('Add a task for the instructors','text',300),owner=$('select',{},['Anyone','Anna','Tyson','Nichola','Simone'].map(o=>$('option',{value:o},o))),due=$('input',{type:'date'});
  const add=async()=>{if(!input.value.trim())return;const r=await fetch('/api/todos',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({who:getWho(),action:'add',text:input.value,owner:owner.value,due:due.value,shared:true})});if(r.ok){const j=await r.json();D.todos=j.todos.filter(t=>t.shared);render()}else alert('Something went wrong')};
  const items=D.todos.slice().sort((a,b)=>(a.done-b.done)||(a.done?0:((b.high?1:0)-(a.high?1:0)))||((a.due||'9999').localeCompare(b.due||'9999')));
  const today=todayAEST();
  m.append($('div',{class:'card wide',style:'--tc:var(--c4)'},$('h2',{},'Shared tasks'),whoPicker(),
    $('div',{class:'form'},$('div',{class:'r'},input,owner,due,$('button',{onclick:add},'Add'))),
    items.length?items.map(t=>{const od=!t.done&&t.due&&t.due<today;
      return $('div',{class:'item'+(t.done?' done':'')},$('input',{type:'checkbox',...(t.done?{checked:''}:{}),onchange:()=>{if(!getWho()){alert('Choose your name first');render();return}postTodo({action:'toggle',id:t.id})}}),
        $('div',{class:'body'},$('div',{class:'t'},t.text),$('div',{class:'meta'},t.high&&!t.done?$('span',{class:'pill r'},'High priority'):null,$('span',{class:'pill'},t.owner),t.due?$('span',{class:'pill '+(od?'r':'')},(od?'overdue, was ':'due ')+fmtShort(t.due)):null,t.done?$('span',{class:'pill g'},'completed '+fmtT(t.doneAt)+(t.doneBy?' by '+t.doneBy:'')):null),t.notes?$('div',{class:'note'},t.notes):null))}):$('div',{class:'mute'},'No shared tasks. Anna, Tyson and Nichola can share any task from the manager dashboard.'),
    $('div',{class:'note'},'Only tasks that managers have shared appear here. Tick one when it is done and your name and the time are recorded.')))}

/* ---------- noticeboard (top of every tab) ---------- */
const MX={"master":{"h":["#","Classical Exercise","Level","Pre-Pilates Regression","What Carries Over","What the Regression Removes","Single-Lever Progression (Mat)","Chair Progression","Springboard Progression","Contraindications (Avoid)","Precautions (Modify)","Class Plan Block","Spinal Plane / Pattern","Primary Intent","Equivalent in Class Plan","Key Cue"],"r":[["1","The Hundred","Beginner","Chest Lift with arm pumps, feet down, knees bent","Breath pattern (5 in / 5 out), arm pump from the shoulder, upper-trunk flexion, ribs knitting","The leg lever entirely; head can rest on a towel between sets","Chest lift + one leg in tabletop (swap every 10) > both legs tabletop > legs extended high and lowered as control allows","Supine on mat, feet on pedal (light spring): hold pedal halfway while pumping. Leg press endurance under flexion","Hundred with arm springs, head towards board. Springs give feedback on arm depression; progress to legs extended","Osteoporosis / osteopenia (loaded flexion); pregnancy 2nd/3rd trimester; acute neck pain","Flexion-sensitive disc: head down. DRAM / postnatal: watch for doming. Hypertension: no breath holding","6. Endurance","Flexion (static hold)","Trunk flexor endurance, breath rhythm, circulation","Abs Supine","Pump from the shoulders, not the wrists. Eyes to thighs, ribs heavy."],["2","Roll Up","Beginner","Supported Roll Back (seated, knees bent, hands behind thighs)","Segmental flexion, posterior pelvic tilt initiation, abdominal eccentric control","Long legs, arms overhead, and the hardest mid-range of a full roll from flat","Arms forward roll-down (short lever) > one leg bent, one long > arms overhead with both legs long","Spine Stretch on chair (seated on floor facing chair, hands on pedal). Spring assists the flexion","Roll Down with roll-down bar (assisted) > Roll Up with push-through bar from the top","Osteoporosis / osteopenia; acute disc pathology (flexion-sensitive); recent abdominal surgery; pregnancy 2nd/3rd trimester","Tight hamstrings: bend knees or sit on a wedge. Neck pain: hands behind head. DRAM: limit range","3. Spinal Articulation","Flexion (articulated)","Sequential spinal flexion, eccentric abdominal control","Roll Ups; Standing Roll Downs","Peel one vertebra at a time. Reach long through the heels."],["3","Roll Over","Intermediate","Reverse Curl (tabletop, roll pelvis off mat)","Posterior pelvic tilt initiation, lower abdominal lift, segmental lift from the tail","Inversion, load through the upper thoracic and cervical spine, long-lever legs","Reverse curl knees bent > legs straight to vertical, lift tail only > partial roll over to shoulder-blade tips","No classical chair roll over. Use Pike (standing behind chair, hands on pedal) for the same hip flexion with no spinal load","Tower (head away, feet on push-through bar). Bar supports the legs through the inversion","Osteoporosis / osteopenia; cervical pathology; glaucoma or uncontrolled hypertension (inversion); pregnancy; acute disc","Tight hamstrings: bend knees overhead. Larger bodies: keep range small to protect the neck. Hip replacement: watch flexion past 90","3. Spinal Articulation","Flexion + inversion","Lower abdominal control, articulation from the tail upward","Roll Ups (reverse direction); Bridging - Articulated","Lift from the abdominals, not momentum. Weight on the shoulder blades, never the neck."],["4","One Leg Circle","Beginner","Femur Arcs > Bent-Knee Circles (pelvis neutral)","Hip moving while the pelvis stays quiet; multi-planar hip control","Long-lever leg weight and range; the bent knee shortens the lever","Bent-knee circles > straight leg small circles, other knee bent > classical with other leg long on the mat","Pumping, one leg (standing). Hip dissociation upright against a spring","Single Leg Circles with leg spring, head towards board. Spring takes leg weight so the pelvis can be challenged","Recent hip replacement (no adduction past midline / internal rotation; flexion limits per surgeon)","SIJ dysfunction: keep circles small. Snapping hip: reduce range across the body. Pregnancy: limit supine time","2. Stabilisation (shoulder girdle & pelvis)","Neutral spine; hip circumduction","Femur dissociation from a stable pelvis","Legs in Straps - Single","Circle the leg, still the pelvis. Smaller than you think."],["5","Rolling Like a Ball","Beginner","Seated Balance (C-curve hold, hands behind thighs)","The C-curve shape, finding the balance point behind the sit bones","Rolling contact and momentum through the spine","Balance hold > one foot lifted > both feet lifted > small rock to shoulder-blade tips > full roll","No direct equivalent. Pike on chair trains the same deep flexion and control without rolling","Seated Roll Back with roll-down bar in a C-curve. Bar assists the return","Osteoporosis / osteopenia; spinal fusion or recent spinal surgery; acute disc; pregnancy","Prominent spinous processes: double-pad the mat. Neck issues: keep chin off chest. Hip replacement: avoid deep hug","3. Spinal Articulation","Flexion (dynamic)","Holding a C-curve under momentum, balance, spinal massage","Roll Ups","Keep the ball the same shape on the way back up."],["6","Single Leg Stretch","Beginner","Dead Bug / Alternating Toe Taps (head down)","Reciprocal leg movement against a still pelvis","Sustained head lift, long-lever leg extension","Head down, one leg extends while the other holds tabletop > lower the extended leg > add chest lift","Supine, one foot on pedal: single-leg press while the other holds tabletop (contemporary)","Leg springs: Walking or Bicycle (supine). Spring resists extension and assists the return","Osteoporosis / osteopenia (flexion); pregnancy 2nd/3rd trimester; acute neck","DRAM: monitor midline. Low back pain: legs higher. Knee pathology: hold the thigh, not the shin","6. Endurance","Flexion (static) + reciprocal hips","Reciprocal leg action with a stable trunk","Abs Supine; Footwork - Single","Outside hand to ankle, inside hand to knee. The pelvis doesn't rock."],["7","Double Leg Stretch","Beginner","Chest Lift with Arm Arcs (legs in tabletop or feet down)","Ribs staying down as arms travel overhead; flexion hold","Simultaneous long arm and leg levers","Arms only (legs tabletop) > legs only (arms by sides) > both together > lower the legs","Teaser prep on chair: sit on seat, feet on pedal, roll back to a C-curve while pressing (contemporary)","Arm springs supine: double leg stretch with springs (contemporary). Springs reward a controlled arm path","Osteoporosis / osteopenia; pregnancy 2nd/3rd trimester; acute neck","Shoulder impingement: limit overhead range. DRAM: keep legs high","6. Endurance","Flexion (static) + long levers","Rib and pelvic control as arms and legs reach away","Abs Supine; Hands in Straps - Double","Reach long away, circle home without the ribs popping."],["8","Spine Stretch Forward","Beginner","Seated Roll Down against a wall (knees bent) / Cat-Cow","Sequential flexion, lift through the crown before flexing","Hamstring length demand and the need to sit upright on the floor","Sit on a block, knees bent > one leg extended > both legs straight, hip-width","Spine Stretch on chair (classical): seated facing away, hands on pedal","Push Through sitting (facing board, press bar forwards and down)","Osteoporosis / osteopenia (forward flexion); acute disc","Tight hamstrings: elevate seat. Sciatica: reduce range (neural tension). Pregnancy: wide legs, small range","3. Spinal Articulation","Flexion (seated)","Sequential flexion with axial length","Standing Roll Downs; Short Box Series (round back)","Lift up before you go over."],["9","Open Leg Rocker","Intermediate","Seated Balance holding behind the knees","Balancing on the sacrum, scapular stability while holding the legs","Rolling, straight-leg hamstring demand","Balance with one leg extended > both legs > small rock > full rock","Teaser on chair","Teaser with push-through bar","Osteoporosis / osteopenia; spinal fusion; acute disc; pregnancy","Tight hamstrings: hold the calves. Coccyx pain: pad well. Shoulder: hold closer","3. Spinal Articulation","Flexion (dynamic) + balance","Balance, scapular stability, controlled rolling","Roll Ups","Rock from the abdominals, not by throwing the head."],["10","Corkscrew","Intermediate","Supine Knee Sways (knees bent, feet down > tabletop)","Rotational control between ribs and pelvis; oblique work","Long legs, the lift of the pelvis (advanced version)","Knee sways tabletop > legs straight, small circles with pelvis anchored > classical","Mermaid on chair with rotation (side sitting, hand on pedal)","Leg springs: Double-leg Circles (supine). Springs carry the legs while the pelvis stays heavy","Osteoporosis (rolled-over version); acute disc; pregnancy","SIJ or low back pain: smaller circles, keep pelvis down. Hip replacement: watch adduction","4. Planes of movement","Rotation + flexion","Oblique control, pelvis-rib dissociation","Legs in Straps - Double (circles)","Draw the circle with the pelvis still grounded on the way down."],["11","Saw","Beginner","Seated Rotation on a box (knees bent, arms in T)","Rotation around a long spine with the pelvis square","Flexion over the rotation; hamstring demand","Twist only > twist with knees bent and small saw > classical with legs straight","Seated spine twist on chair (contemporary) / Mermaid on chair","Push Through sitting with rotation","Osteoporosis / osteopenia (flexion + rotation together is the highest-risk combination); acute disc","SIJ: keep sit bones heavy. Sciatica: limit the forward saw","4. Planes of movement","Rotation + flexion (seated)","Axial rotation, then flexion over rotation","Short Box Series (twist)","Twist first, then saw off the little toe."],["12","Swan Dive","Advanced","Prone Press-Up (Cobra prep) / Dart","Thoracic extension, scapular depression, glute and hamstring engagement","Rocking momentum, lumbar end-range, the unsupported arm position","Swan prep (hands support) > Dart with one arm reaching > hands release briefly > rocking","Swan Front on chair (classical)","Swan with push-through bar (prone, facing board). Bar assists the extension","Spondylolisthesis / pars defect; facet irritation; spinal stenosis; pregnancy (prone)","Extension-intolerant LBP: thoracic only. Shoulder impingement: hands wider. Osteoporosis: extension is good but drop the rocking","5. Strength","Extension","Thoracic extension, posterior chain, controlled rocking","Long Stretch Series (Down Stretch)","Lengthen before you lift. Chest forward, not a lumbar crunch."],["13","Single Leg Kick","Beginner","Prone Hamstring Curls (forehead on hands)","Hamstrings working with the pelvis heavy and abs lifted","The sphinx position (lumbar extension) and forearm load","Forehead-on-hands kicks > one forearm down > full sphinx","Hamstring series on chair (standing, pressing pedal)","Prone leg springs: hamstring curls (contemporary)","Pregnancy (prone); acute spondylolisthesis in sphinx","Knee pathology: reduce kick range. Hamstring cramp: flex the foot. Shoulder: elbows under shoulders","5. Strength","Extension (sphinx) + knee flexion","Hamstring work with a lifted, stable trunk","4 Point Single Legs","Pubic bone heavy, abs lifted off the mat."],["14","Double Leg Kick","Intermediate","Dart with hands clasped behind the back + Prone Heel Squeezes","Back extensors with scapular retraction; glute and hamstring link","Dynamic kicking and the full extension at the end","Dart > arms lift only > legs only > combined","Swan on the Floor (prone, hands on pedal)","Prone arm springs: pull back (prone, facing board)","Spondylolisthesis; facet irritation; pregnancy (prone)","Anterior shoulder instability: hands on lower back, not clasped. Neck: keep gaze down. Knee: smaller kick","5. Strength","Extension","Posterior chain integration, chest opening","Hands in Straps - Double","Kick, kick, kick, then lengthen the whole front body."],["15","Neck Pull","Intermediate","Chest Lift with hands behind head + Supported Roll Back","Sequential articulation, abdominal eccentric control","Hands-behind-head lever and the full sit-up from flat","Arms forward roll-up > hands crossed on chest > hands behind head","Spine Stretch on chair with hands behind head (contemporary)","Roll Up with push-through bar > Roll Down bar with hands behind head","Osteoporosis / osteopenia; acute neck; acute disc; pregnancy 2nd/3rd trimester","Hands are a pillow, not a lever. DRAM: limit range. Tight hamstrings: bend knees","3. Spinal Articulation","Flexion (articulated)","Articulation with a longer lever and no arm help","Roll Ups","Elbows wide, lead with the chest."],["16","Scissors","Advanced","Bridge + Supine Toe Taps","Reciprocal hip flexion / extension against a stable pelvis","The shoulder stand and the weight through neck and wrists","Single Straight Leg Stretch (head up, not inverted) > Shoulder Bridge with leg lift > classical","Going Up Front (reciprocal hip extension upright)","Leg springs: Scissors (supine)","Osteoporosis / osteopenia; cervical pathology; glaucoma / hypertension; pregnancy","Wrist: use forearms or a box under the pelvis. Shoulder: elbows close","5. Strength","Flexion + inversion; reciprocal hips","Hip dissociation in an inverted position","Legs in Straps - Single","Hips lifted on the hands, legs split from the hip socket."],["17","Bicycle","Advanced","Bridge with Marching / Tabletop Bicycling (feet low)","Reciprocal leg pattern with stable trunk","Inversion and wrist load","Tabletop bicycle > bridge marching > bridge pedalling > classical","Mountain Climb","Leg springs: Bicycle forward and reverse (supine)","Osteoporosis / osteopenia; cervical pathology; glaucoma / hypertension; pregnancy","Wrist: forearms or box. Knee: smaller bend","5. Strength","Flexion + inversion; reciprocal hips","Coordinated hip flexion / extension with knee bend","Legs in Straps - Single","Pedal from the hip, keep the pelvis lifted and level."],["18","Shoulder Bridge","Intermediate","Pelvic Curl (articulated bridge) / Hinge Bridge","Hip extension, hamstrings and glutes, pelvic level","Single-leg load, the kicking leg and the hand support under the pelvis","Bridge > bridge marching > single leg bridge (leg straight) > kicks","Pelvic lift with feet on pedal (supine)","Bridging with feet on push-through bar (Parakeet prep) / leg springs","Acute hamstring tear; wrist / elbow injury (classical hand-support version)","Pregnancy: limit supine time. Lumbar hyperextension: ribs down. Hamstring cramp: feet closer","5. Strength","Hip extension; neutral spine","Glute / hamstring strength with pelvic stability on one leg","Bridging - Hinge; Bridging - Articulated","Hips stay level when the leg kicks."],["19","Spine Twist","Beginner","Seated Rotation on a box or chair (knees bent, arms crossed)","Rotation with the pelvis square; height through the crown","Hamstring and hip flexor demand of sitting with straight legs; long arms","Arms crossed > arms in T > classical legs straight with pulses","Seated twist on chair seat, hand on pedal (contemporary)","Standing rotation with arm springs (chop / spine twist standing)","Acute disc; recent spinal surgery","Osteoporosis: upright only, limit range, no pulsing. SIJ: sit on a block","4. Planes of movement","Rotation (upright)","Axial rotation around a long spine","Short Box Series (twist)","Grow taller as you turn."],["20","Jack Knife","Advanced","Reverse Curl + Pelvic Curl","Lower abdominal initiation and segmental control","Inversion and the vertical lift","Reverse curl > roll over > jack knife with knees soft > classical","Pike on chair","Tower (feet on push-through bar)","Osteoporosis / osteopenia; cervical pathology; glaucoma / hypertension; pregnancy; acute disc","Shoulder: arms press, not grip. Hip replacement: watch flexion. DRAM: limit range","3. Spinal Articulation","Flexion + inversion","Articulation and lift to vertical, eccentric control down","Roll Ups (reverse direction)","Up through the feet, down one vertebra at a time."],["21","Side Kick Series","Beginner","Side-lying Clam > Side-lying Leg Lifts (knees bent)","Lateral trunk stability and hip abductor work","Long-lever kicks; head can rest on the arm","Bent-knee kicks > straight leg front/back > full series with head lifted","Side Leg Press (standing side-on to chair)","Side-lying leg springs: abduction, front/back, circles","Recent hip replacement (adduction past midline / internal rotation); acute trochanteric bursitis (lying on that side)","Shoulder pain: head on arm. Neck: pillow. Great pregnancy option","4. Planes of movement","Neutral (side-lying); hip in sagittal/frontal","Lateral pelvic stability, hip dissociation","Side Split Series; Legs in Straps - Single","Kick from a still waist."],["22","Teaser","Intermediate","Teaser Prep (one foot down, one leg extended)","V-sit balance and trunk flexion control","Two long legs held against gravity","Single leg teaser > both legs, arms forward > arms overhead > Teaser 2 and 3","Teaser on chair","Teaser with push-through bar","Osteoporosis / osteopenia; acute disc; pregnancy; hip flexor strain; DRAM","Low back pain: keep knees bent. Tight hamstrings: lower legs","7. Full Body Integration","Flexion + balance","V-balance, trunk flexion strength, full-body control","Roll Ups; Short Box Series","Lift the chest to the legs, not the legs to the chest."],["23","Hip Twist","Advanced","Seated Knee Sways (hands behind, knees bent)","Pelvic rotation with a stable upper body","Leg lever and full range","Knees bent sways > one leg straight > both legs straight circles","Teaser twist on chair","Leg springs: Double-leg Circles","Osteoporosis / osteopenia; acute disc; pregnancy; DRAM","Wrist / shoulder: forearms down. Hip replacement: limit adduction","4. Planes of movement","Rotation + flexion (lean-back)","Oblique strength with a long lever and shoulder support","Legs in Straps - Double","The legs draw the circle, the chest stays lifted."],["24","Swimming","Intermediate","Prone Opposition (single arm/leg lifts) / 4-Point Bird Dog","Contralateral patterning, extensor work, pelvic stability","The unsupported prone hold and the speed","Arms only > legs only > opposite arm and leg > fast swimming","4-point opposition with hands on pedal (contemporary)","Prone swimming with arm springs (prone, facing board)","Pregnancy (prone; use 4-point instead); acute extension-intolerant LBP","Neck: gaze down. Shoulder: lower the arms. Spondylolisthesis: lower height","6. Endurance","Extension + contralateral","Extension endurance, contralateral patterning","4 Point Single Arms; 4 Point Single Legs","Length first, then height."],["25","Leg Pull Front","Intermediate","4-Point Kneeling with leg slide / Knee Plank","Plank alignment, scapular stability, neutral spine","Full plank load and the leg lift","Knee plank > full plank > plank with leg lift > classical leg pull","Push Down (front) on chair / Pike","Standing plank on push-through bar (hands on bar, lean in)","Acute wrist injury; acute shoulder instability","Pregnancy (later) / DRAM: knee plank or wall. Hypertension: short holds. Wrist: fists or forearms","5. Strength","Neutral (plank) + hip extension","Scapular and trunk stability under leg movement","Planks; Long Stretch Series","Long like a plank, the leg moves without the hips."],["26","Leg Pull (Back)","Advanced","Reverse Tabletop hold (knees bent) / Bridge","Hip extension and posterior shoulder engagement","Long-lever reverse plank and the kick","Reverse tabletop > straight legs hold > leg kick","Tricep Dips off chair seat","Bridge with feet on push-through bar (Parakeet)","Anterior shoulder instability; acute wrist injury","Elbow hyperextension: soften. Pregnancy / DRAM: bridge instead. Knee hyperextension: micro-bend","5. Strength","Hip extension (reverse plank)","Posterior chain and shoulder extension strength","Long Stretch Series (Long Back Stretch)","Hips high, chest open, kick without sinking."],["27","Side Kick Kneeling","Advanced","Side Kneeling Hold (hand down) / Side-lying Leg Lifts","Lateral trunk support and hip abductor work","Kneeling balance and the full weight on one arm","Side kneeling hold > bent-knee leg lift > straight leg circles and kicks","Side Leg Press","Kneeling side arm springs / side-lying leg springs","Recent hip replacement; acute knee pathology (kneeling)","Wrist / shoulder: forearm down. Pregnancy: lower range","4. Planes of movement","Lateral flexion + hip abduction","Lateral chain, shoulder stability, balance","Side Over; Side Split Series","Lift the waist away from the mat."],["28","Side Bend","Intermediate","Seated Mermaid / Side-lying Lateral Lift","Lateral flexion and QL / oblique control","Full body weight on one arm","Forearm side plank knees bent > hand side plank knees bent > full side bend","Mermaid / Side Stretch on chair (side sitting, hand on pedal)","Mermaid with push-through bar","Rotator cuff tear or acute shoulder instability; acute wrist injury","Osteoporosis: limit loaded lateral flexion. Pregnancy: seated mermaid. Hip replacement: knees bent","4. Planes of movement","Lateral flexion","Lateral flexion strength, shoulder stability","Side Over; Mermaid","Arc up and over, not just up."],["29","Boomerang","Advanced","Supported Roll Back + Teaser Prep","Articulation and V-balance control","Inversion, transitions and speed","Roll over and teaser taught separately > combined slowly > classical tempo","Teaser on chair","Teaser with push-through bar / Tower","Osteoporosis / osteopenia; cervical pathology; acute disc; pregnancy; glaucoma / hypertension; DRAM","Shoulder: arms behind, not clasped. Hip replacement: watch flexion","7. Full Body Integration","Flexion + inversion + balance","Integrating roll over, teaser and balance in one flow","Roll Ups","One continuous shape, no throwing."],["30","Seal","Intermediate","Seated Balance with hands under ankles / Butterfly","C-curve, balance, hip external rotation","Rolling and the clap rhythm","Balance > rock without clap > clap at the top and bottom","Frog on chair (supine, feet on pedal)","Leg springs: Frog","Osteoporosis / osteopenia; acute disc; pregnancy; recent hip replacement","Knee pathology in deep flexion: hold thighs. Neck: don't roll onto head","8. Cool down & stretch","Flexion (dynamic)","Playful control of the C-curve, hip opening","Roll Ups","Clap with the feet, not momentum."],["31","Crab","Advanced","Seated Balance cross-legged / Rolling Like a Ball","C-curve and rolling control","Forward roll onto the head and the cross-legged lever","Rolling cross-legged > crab without head contact","Pike on chair","Roll back with roll-down bar, cross-legged","Any cervical pathology (head contact); osteoporosis / osteopenia; acute disc; pregnancy; glaucoma / hypertension; hip replacement","Knee: open the cross. Keep it rare in group classes","7. Full Body Integration","Flexion (dynamic) + head contact","Advanced rolling control","Roll Ups","Rock with control, the head only kisses the mat."],["32","Rocking","Advanced","Prone Quad Stretch (single leg) / Prone Press-Up","Anterior chain lengthening with back extension","Holding both ankles and the rocking load","Single leg quad stretch > both legs hold > small rock","Swan Front on chair","Thigh stretch kneeling with push-through bar / prone swan with bar","Spondylolisthesis; facet irritation; stenosis; pregnancy; knee pathology (deep flexion)","Anterior shoulder: use a strap. Osteoporosis: hold only, no rock","5. Strength","Extension (full)","Full-body extension, quad and hip flexor length","Long Stretch Series; Knee Stretch Series","Lift the legs up and back, the chest follows."],["33","Control Balance","Advanced","Reverse Curl + Bridge with leg lift","Abdominal control with hip extension of one leg","Inversion and the single-leg balance","Roll over hold > one bent leg lifts > straight leg","Pike / Push Down on chair","Tower","Osteoporosis / osteopenia; cervical pathology; glaucoma / hypertension; pregnancy; acute disc; DRAM","Shoulder: arms long on mat. Hip replacement: limit flexion","7. Full Body Integration","Flexion + inversion","Single-leg balance in inversion","Roll Ups (reverse direction)","Reach the lifting leg long to the ceiling."],["34","Push Up","Intermediate","Standing Roll Down + Wall Push-Up / Kneeling Push-Up","Articulation and pressing with scapular control","Full plank load and the walk-out","Wall > kneeling > full push-up > single-leg push-up","Push Up on chair (hands on pedal)","Standing arm springs: chest press","Acute wrist injury; acute shoulder instability","Osteoporosis: hip hinge, not roll down. Hypertension / glaucoma: head not below heart. Pregnancy: wall","7. Full Body Integration","Flexion > neutral plank","Articulation into an upper-body press","Standing Roll Downs; Planks","Walk out long, lower as one piece."]]},"pre":{"h":["Pre-Pilates Exercise","Position","Set-Up","What It Teaches","Key Cue","Common Fault","Feeds Into (Classical)"],"r":[["Lateral Breathing","Supine","Knees bent, hands on lower ribs","Rib expansion, breath pattern for every exercise","Breathe into the sides and back of the ribs","Shoulders lift on the inhale","All; especially Hundred"],["Imprint & Release","Supine","Knees bent, feet hip-width","Pelvic tilt awareness, neutral vs imprint","Sink the low back, then return to neutral","Gripping the glutes","Hundred, Roll Up, Single/Double Leg Stretch"],["Scapular Isolations","Supine","Arms to ceiling","Elevation/depression, protraction/retraction","Slide the shoulder blades, keep the neck soft","Moving from the elbows","Swan, Push Up, Leg Pull, Side Bend"],["Chest Lift","Supine","Knees bent, hands behind head","Upper-trunk flexion with ribs knitted","Nod first, then curl","Chin poking, ribs flaring","Hundred, Single/Double Leg Stretch, Neck Pull"],["Chest Lift with Arm Arcs","Supine","Chest lift, arms reaching overhead","Rib control with moving arms","Arms move, ribs don't","Back arching as arms go overhead","Double Leg Stretch"],["Supported Roll Back","Seated","Knees bent, hands behind thighs","Sequential flexion, eccentric abdominals","Roll back to the sacrum and return","Collapsing the chest","Roll Up, Neck Pull, Boomerang"],["Reverse Curl","Supine","Tabletop legs","Lower abdominal lift, posterior tilt","Curl the tail off the mat, don't swing","Using leg momentum","Roll Over, Jack Knife, Control Balance"],["Knee Folds / Toe Taps","Supine","Neutral pelvis, knees bent","Hip flexion without pelvic shift","Float the knee, keep the pelvis still","Pelvis tipping","Single Leg Stretch, Scissors"],["Dead Bug","Supine","Arms to ceiling, tabletop legs","Contralateral control","Opposite arm and leg reach away","Low back lifting","Single Leg Stretch, Swimming"],["Femur Arcs / Bent-Knee Circles","Supine","Tabletop or feet down","Hip dissociation","Draw small circles, pelvis quiet","Pelvis rolling","One Leg Circle, Corkscrew"],["Seated Balance (C-curve)","Seated","Hands behind thighs, feet lifted","Balance point and C-curve shape","Find your balance just behind the sit bones","Falling back, chin on chest","Rolling Like a Ball, Open Leg Rocker, Seal, Crab"],["Seated Roll Down against a Wall","Seated","Back to wall, knees bent","Sequential flexion with height","Peel off the wall, rebuild up it","Hinging from the hips","Spine Stretch Forward"],["Cat-Cow","4-point","Hands under shoulders, knees under hips","Flexion and extension mobility","Move one segment at a time","Moving only the low back","Spine Stretch, Swan, Push Up"],["Supine Knee Sways","Supine","Knees bent, feet together","Rotation between ribs and pelvis","Ribs heavy as the knees travel","Opposite shoulder lifting","Corkscrew, Hip Twist"],["Seated Rotation","Seated (box or chair)","Knees bent, arms crossed or in T","Axial rotation with a square pelvis","Grow taller as you turn","Leaning back","Saw, Spine Twist"],["Seated Knee Sways","Seated, hands behind","Knees bent, lean back","Pelvic rotation with upper-body support","Chest stays open","Sinking into the shoulders","Hip Twist"],["Prone Press-Up (Cobra prep)","Prone","Hands by shoulders","Thoracic extension, scapular depression","Lengthen, then lift","Lumbar crunching","Swan Dive, Rocking"],["Dart","Prone","Arms by sides, forehead down","Back extensors with scapular retraction","Shoulder blades slide down to the hips","Neck cranking","Swan Dive, Double Leg Kick"],["Prone Hamstring Curls","Prone","Forehead on hands","Hamstrings with a heavy pelvis","Pubic bone heavy, abs lifted","Hips lifting","Single Leg Kick"],["Prone Opposition","Prone","Arms overhead, forehead down","Contralateral patterning","Reach long before lifting","Rolling the pelvis","Swimming"],["4-Point Bird Dog","4-point","Hands under shoulders, knees under hips","Contralateral stability","Keep a cup of tea on your back","Hip hiking","Swimming, Leg Pull Front"],["Knee Plank","Plank on knees","Hands under shoulders","Plank alignment","Long from crown to knees","Sagging or piking","Leg Pull Front, Push Up"],["Reverse Tabletop","Seated, hands behind","Knees bent, lift hips","Hip and shoulder extension","Hips high, chest open","Sinking into the shoulders","Leg Pull (Back)"],["Pelvic Curl","Supine","Knees bent, feet hip-width","Articulation and hip extension","Peel up, string of pearls down","Lumbar arching at the top","Shoulder Bridge, Scissors, Bicycle"],["Hinge Bridge","Supine","Knees bent","Hip extension with neutral spine","Hips lift as one piece","Ribs flaring","Shoulder Bridge"],["Side-lying Clam","Side-lying","Knees bent, hips stacked","Hip external rotation and abduction","Knee opens, pelvis doesn't roll","Rolling back","Side Kick Series"],["Side-lying Leg Lifts","Side-lying","Bottom knee bent","Lateral pelvic stability","Lift from a still waist","Hip hitching","Side Kick Series, Side Kick Kneeling"],["Side Kneeling Hold","Side kneeling","Hand under shoulder, top leg long","Lateral support and shoulder stability","Lift the waist away from the mat","Sinking into the shoulder","Side Kick Kneeling"],["Seated Mermaid","Seated (Z-sit)","One arm reaching overhead","Lateral flexion","Arc up and over","Collapsing the bottom side","Side Bend"],["Forearm Side Plank (knees bent)","Side-lying","Elbow under shoulder","Lateral chain strength","Long line, hips forward","Hips dropping back","Side Bend"],["Teaser Prep","Supine to seated","One foot down, one leg long","V-balance with half the lever","Chest lifts to the leg","Throwing the arms","Teaser, Boomerang"],["Prone Quad Stretch","Prone","Hold one ankle","Anterior chain length","Knee presses into the mat","Arching the low back","Rocking"],["Wall Push-Up","Standing","Hands on wall at shoulder height","Press with scapular control","Body moves as one piece","Head poking forward","Push Up"]]},"contra":{"h":["#","Classical Exercise","Osteoporosis / Osteopenia","Disc (flexion-sensitive)","Extension-sensitive (spondylolisthesis / stenosis / facet)","Pregnancy (2nd/3rd trimester)","Neck","Shoulder","Wrist","Hip Replacement","Knee","Inversion (glaucoma / hypertension)","DRAM / Postnatal"],"r":[["1","The Hundred","Avoid","Modify","OK","Avoid","Modify","OK","OK","OK","OK","OK","Modify"],["2","Roll Up","Avoid","Avoid","OK","Avoid","Modify","OK","OK","OK","OK","OK","Modify"],["3","Roll Over","Avoid","Avoid","OK","Avoid","Avoid","OK","OK","Modify","OK","Avoid","Modify"],["4","One Leg Circle","OK","OK","OK","Modify","OK","OK","OK","Avoid","OK","OK","OK"],["5","Rolling Like a Ball","Avoid","Avoid","OK","Avoid","Modify","OK","OK","Modify","OK","OK","Modify"],["6","Single Leg Stretch","Avoid","Modify","OK","Avoid","Modify","OK","OK","Modify","Modify","OK","Modify"],["7","Double Leg Stretch","Avoid","Modify","OK","Avoid","Modify","Modify","OK","OK","OK","OK","Modify"],["8","Spine Stretch Forward","Avoid","Modify","OK","Modify","OK","OK","OK","Modify","OK","OK","OK"],["9","Open Leg Rocker","Avoid","Avoid","OK","Avoid","Modify","Modify","OK","Modify","OK","OK","Modify"],["10","Corkscrew","Avoid","Avoid","OK","Avoid","Modify","OK","OK","Modify","OK","Modify","Modify"],["11","Saw","Avoid","Avoid","OK","Modify","OK","OK","OK","Modify","OK","OK","OK"],["12","Swan Dive","Modify","OK","Avoid","Avoid","Modify","Modify","Modify","OK","OK","OK","OK"],["13","Single Leg Kick","OK","OK","Modify","Avoid","Modify","Modify","OK","OK","Modify","OK","OK"],["14","Double Leg Kick","OK","OK","Modify","Avoid","Modify","Modify","OK","OK","Modify","OK","OK"],["15","Neck Pull","Avoid","Avoid","OK","Avoid","Avoid","OK","OK","OK","OK","OK","Modify"],["16","Scissors","Avoid","Avoid","OK","Avoid","Avoid","Modify","Modify","Modify","OK","Avoid","Modify"],["17","Bicycle","Avoid","Avoid","OK","Avoid","Avoid","Modify","Modify","Modify","OK","Avoid","Modify"],["18","Shoulder Bridge","OK","OK","Modify","Modify","OK","OK","Modify","Modify","OK","OK","OK"],["19","Spine Twist","Modify","Modify","OK","OK","OK","OK","OK","OK","OK","OK","OK"],["20","Jack Knife","Avoid","Avoid","OK","Avoid","Avoid","Modify","OK","Modify","OK","Avoid","Modify"],["21","Side Kick Series","OK","OK","OK","OK","Modify","Modify","OK","Avoid","OK","OK","OK"],["22","Teaser","Avoid","Avoid","OK","Avoid","Modify","OK","OK","Modify","OK","OK","Avoid"],["23","Hip Twist","Avoid","Avoid","OK","Avoid","OK","Modify","Modify","Modify","OK","OK","Avoid"],["24","Swimming","OK","OK","Modify","Avoid","Modify","Modify","OK","OK","OK","OK","OK"],["25","Leg Pull Front","OK","OK","Modify","Modify","OK","Modify","Modify","OK","OK","Modify","Modify"],["26","Leg Pull (Back)","OK","OK","Modify","Modify","OK","Avoid","Modify","OK","Modify","OK","Modify"],["27","Side Kick Kneeling","OK","OK","OK","Modify","OK","Modify","Modify","Avoid","Modify","OK","OK"],["28","Side Bend","Modify","OK","OK","Modify","OK","Modify","Modify","Modify","OK","OK","OK"],["29","Boomerang","Avoid","Avoid","OK","Avoid","Avoid","Modify","Modify","Modify","OK","Avoid","Avoid"],["30","Seal","Avoid","Avoid","OK","Avoid","Modify","OK","OK","Avoid","Modify","OK","Modify"],["31","Crab","Avoid","Avoid","OK","Avoid","Avoid","OK","OK","Avoid","Modify","Avoid","Modify"],["32","Rocking","Modify","OK","Avoid","Avoid","Modify","Modify","OK","OK","Avoid","OK","Modify"],["33","Control Balance","Avoid","Avoid","OK","Avoid","Avoid","Modify","OK","Modify","OK","Avoid","Avoid"],["34","Push Up","Modify","Modify","OK","Modify","OK","Modify","Modify","OK","OK","Modify","Modify"]]}};
function matrixTab(m){
  const views=[['master','Classical to pre-Pilates'],['pre','Pre-Pilates library'],['contra','Contraindications']];
  let v=window.__mxv||'master';
  const lc=x=>String(x||'').toLowerCase();
  const head=$('div',{class:'card wide',style:'--tc:var(--c2)'},$('h2',{},'Exercise matrix'),
    $('div',{class:'note'},'The classical mat repertoire with its pre-Pilates regression, progressions on mat, chair and springboard, contraindications and cues. A guide for screening only: medical clearance and your own clinical reasoning always come first.'));
  const btns=$('div',{style:'display:flex;flex-wrap:wrap;gap:6px;margin:10px 0'});
  const q=$('input',{type:'search',placeholder:'Search an exercise, condition or cue',style:'width:100%;max-width:420px'});q.value=window.__mxq||'';
  const list=$('div',{style:'grid-column:1/-1;display:grid;gap:10px;min-width:0'});
  head.append(btns,q);m.append(head,list);
  const pill=(t)=>{const c=t==='Avoid'?'#F6C9C4;color:#8A1C0E':t==='Modify'?'#FBE3A6;color:#6B4A00':t==='OK'?'#CDEBD3;color:#1F5A2C':t==='Beginner'?'#CDEBD3;color:#1F5A2C':t==='Intermediate'?'#FBE3A6;color:#6B4A00':t==='Advanced'?'#F6C9C4;color:#8A1C0E':'';return c?$('span',{style:'display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;background:'+c},t):t};
  const match=r=>{const s=lc(window.__mxq);return !s||r.some(x=>lc(x).includes(s))};
  const draw=()=>{
    btns.replaceChildren(...views.map(([k,l])=>$('button',{class:k===v?'':'ghost',onclick:()=>{v=k;window.__mxv=k;draw()}},l)));
    list.replaceChildren();
    if(v==='master'){
      const H=MX.master.h,rows=MX.master.r.filter(match);
      if(!rows.length)list.append($('div',{class:'card wide note'},'Nothing matches that search.'));
      rows.forEach(r=>{
        const d=$('details',{class:'card wide',style:'padding:10px 14px'});
        d.append($('summary',{style:'cursor:pointer;display:flex;flex-wrap:wrap;gap:8px;align-items:center'},$('b',{style:'font-size:16px'},r[0]+'. '+r[1]),pill(r[2]),$('span',{class:'note'},'Regression: '+r[3])));
        const g=$('div',{style:'display:grid;grid-template-columns:minmax(120px,200px) 1fr;gap:6px 14px;margin-top:10px;font-size:14px'});
        for(let i=3;i<H.length;i++){if(!r[i])continue;const avoid=i===9;g.append($('div',{style:'font-weight:600;color:var(--mute,#666)'},H[i]),$('div',{style:avoid?'color:#8A1C0E;font-weight:600':''},r[i]))}
        d.append(g);list.append(d)});
    } else if(v==='pre'){
      const H=MX.pre.h,rows=MX.pre.r.filter(match);
      const t=$('table',{class:'rv',style:'min-width:900px'},$('tr',{},H.map(h=>$('th',{style:'text-align:left;padding:6px 4px;border-bottom:2px solid var(--line)'},h))),rows.map(r=>$('tr',{},r.map((x,i)=>$('td',{style:'vertical-align:top'+(i===0?';font-weight:600':'')},x)))));
      list.append($('div',{class:'card wide'},rows.length?$('div',{style:'overflow-x:auto'},t):$('div',{class:'note'},'Nothing matches that search.')));
    } else {
      const H=MX.contra.h,rows=MX.contra.r.filter(match);
      const t=$('table',{class:'rv',style:'min-width:1000px'},$('tr',{},H.map((h,i)=>$('th',{style:'text-align:left;padding:6px 4px;font-size:12px;vertical-align:bottom;border-bottom:2px solid var(--line)'+(i<2?'':';min-width:70px')},h))),rows.map(r=>$('tr',{},r.map((x,i)=>$('td',{style:i<2?'font-weight:600':''},i<2?x:pill(x))))));
      list.append($('div',{class:'card wide'},$('div',{class:'note',style:'margin-bottom:8px'},'Avoid = contraindicated. Modify = use the pre-Pilates regression or the precaution on the Classical to pre-Pilates view. OK = suitable with normal screening. A guide for screening only: medical clearance and your own clinical reasoning always override it.'),rows.length?$('div',{style:'overflow-x:auto'},t):$('div',{class:'note'},'Nothing matches that search.')));
    }
  };
  q.addEventListener('input',()=>{window.__mxq=q.value;draw()});
  draw();
}
function noticeEmoji(s){
const t=' '+String(s||'').toLowerCase()+' ';
const R=[['⚠️',/\b(urgent|important|essential|must|do not|don't)\b/],['✅',/\b(complete|completed|done|confirm|confirmed|tick|check|checked)\b/],['🎁',/\b(referral|referrals|refer|gift|giveaway)\b/],['🏷️',/(\$|\b(price|prices|offer|offers|sale|discount|black friday)\b)/],['🧦',/\b(product|products|retail|merch|merchandise|socks|grip socks)\b/],['🛍️',/\b(collect|pick up|pickup)\b/],['💳',/\b(paid|payment|payments|prepaid)\b/],['📦',/\b(order|orders|delivery|arrived|received|stock)\b/],['📅',/\b(roster|schedule|shift|shifts|leave|holiday|holidays|closed|christmas|public holiday)\b/],['🧘',/\b(class|classes|reformer|chair|springboard|instructor|instructors|teach|teaching|cover)\b/],['🎉',/\b(milestone|milestones|celebrate|birthday|congratulations|welcome)\b/],['🗓️',/\b(book|booking|bookings|appointment|consult|intro)\b/],['🧽',/\b(clean|cleaning|tidy|laundry|towels|room)\b/],['📣',/\b(share|like|tag|instagram|facebook|post|social)\b/],['👤',/\b(member|members|client|clients)\b/],['👥',/\b(staff|team)\b/],['📘',/\b(training|policy|hr|waiver|education|workshop)\b/]];
for(const [e,re] of R)if(re.test(t))return e;
return '';
}
function noticeParts(n){
const strip=s=>s.replace(/^\s*(\d+[.)]|[-•*–])\s+/,'').trim();
let head=String(n.title||'').trim();
let lines=String(n.details||'').split(/\r?\n/);
const hl=head.split(/\r?\n/);head=hl[0].trim();if(hl.length>1)lines=hl.slice(1).concat(lines);
if(head.length>110){const m=head.match(/^(.+?[.!?])\s+(\S.*)$/);if(m){head=m[1];lines.unshift(m[2])}}
const out=[];
lines.forEach(l=>{
l=l.trim();if(!l)return;
l.split(/\s+(?=\d+[.)]\s)/).forEach(p=>{
p=strip(p);if(!p)return;
if(p.length>140){p.split(/(?<=[.!?](?:\*\*)?)\s+(?=[A-Z0-9"'(*])/).forEach(x=>{x=strip(x);if(x)out.push(x)})}
else out.push(p);
});
});
return {head:strip(head)||head,bullets:out};
}
function noticeText(s){
const d=$('span',{});
String(s).split(/(\*\*[^*]+\*\*)/).forEach(p=>{if(/^\*\*[^*]+\*\*$/.test(p))d.append($('strong',{},p.slice(2,-2)));else if(p)d.append(document.createTextNode(p))});
return d;
}
function noticesBoard(){
const today=todayAEST();
const list=C('i_notices').filter(n=>!n.until||n.until>=today);
const mgr=isMgr();
const box=$('div',{class:'card wide',id:'notices',style:'background:#fff;border:1px solid #D3E2F3;border-radius:14px;padding:14px 16px'});
box.style.borderTop='5px solid #DC2626';box.append($('div',{style:'font-weight:700;font-size:22px;color:#DC2626;margin-bottom:10px'},'📌 Notice board'));
const wrap=$('div',{style:'display:grid;gap:8px'});
list.forEach(n=>{
const isNew=Date.now()-n.created<3*864e5;
const p=noticeParts(n),he=noticeEmoji(p.head);
const card=$('div',{style:'background:'+(isNew?'#E1ECF8':'#F2F7FC')+';border:1px solid '+(isNew?'#BBD2EE':'#D3E2F3')+';border-left:4px solid '+(isNew?'#3F6FAE':'#87BEC3')+';border-radius:10px;padding:10px 12px;color:#2E3B42'},
$('div',{style:'display:flex;gap:8px;align-items:flex-start'},
$('div',{style:'flex:1;min-width:0;font-weight:600;font-size:15px;line-height:1.35;color:#2F4A6B'},he?he+' ':'',noticeText(p.head)),
isNew?$('span',{style:'flex:none;background:#5C8CC9;color:#fff;font-size:11px;font-weight:600;border-radius:999px;padding:2px 8px;margin-top:1px'},'New'):null),
p.bullets.length?$('div',{style:'margin-top:6px;display:grid;gap:3px'},p.bullets.map(b=>{const e=noticeEmoji(b);return $('div',{style:'display:flex;gap:4px;font-weight:500;font-size:14px;line-height:1.4'},$('span',{style:'flex:none;width:20px;text-align:center'},e||'•'),$('span',{style:'flex:1;min-width:0;overflow-wrap:anywhere'},noticeText(b)))})):null,
$('div',{style:'font-size:12px;font-weight:500;color:#56676E;margin-top:6px'},'Posted '+fmtShort(new Date(n.created+10*3600e3).toISOString().slice(0,10))+(n.by?' by '+n.by:'')+(n.until?'. Showing until '+fmtShort(n.until):'')),
mgr?$('button',{class:'ghost',style:'margin-top:6px',onclick:()=>{if(confirm('Take this notice down?'))content({kind:'notices',action:'delete',id:n.id})}},'Take down'):null);
wrap.append(card);
});
box.append(wrap);
if(!list.length)box.append($('div',{style:'font-size:14px;font-weight:500;color:#56676E'},mgr?'No notices up. Post one and every instructor sees it here, at the top of every tab.':'No notices right now.'));
if(!mgr){const sel=$('select',{style:'margin-left:6px'},$('option',{value:''},'Choose your name'),MGRS.map(n=>$('option',{value:n},n)));sel.addEventListener('change',()=>{if(sel.value){setWho(sel.value);render()}});box.append($('div',{style:'margin-top:10px;font-size:13px'},'Nichola, Tyson, Anna or Simone: to post an update, choose your name ',sel))}
if(mgr){
const ti=$('input',{type:'text',maxlength:'140',placeholder:'Headline, e.g. Studio closed Christmas Day',style:'width:100%;font-weight:700'});
const dt=$('textarea',{maxlength:'1000',rows:'2',placeholder:'Details (optional)',style:'width:100%'});
const un=$('input',{type:'date',title:'Hide after this day (optional)'});
box.append($('details',{style:'margin-top:8px'},$('summary',{style:'cursor:pointer;font-weight:700;color:#3E5F86;font-size:15px'},'+ Post an update'),
$('div',{style:'display:grid;gap:6px;margin-top:8px'},ti,dt,$('label',{style:'font-size:13px'},'Show until (optional) ',un),
$('button',{style:'background:#5C8CC9;color:#fff;font-weight:700;border:0;border-radius:8px;padding:8px 14px;justify-self:start',onclick:()=>{if(!ti.value.trim()){alert('Add a headline');return}content({kind:'notices',action:'add',title:ti.value,details:dt.value,until:un.value})}},'Post notice'))));
}
return box;
}
function noticeboard(){
  const today=todayAEST(),soon=addDays(today,14);
  const cov=D.rows.filter(r=>r.date>=today&&r.cover&&!r.closed);
  const ev=C('i_events').filter(e=>e.date>=today&&e.date<=soon).sort((a,b)=>a.date.localeCompare(b.date));
  const edu=C('i_edu').filter(x=>x.status==='Next up');
  const et=C('i_etasks').filter(t=>t.status==='In progress');
  if(!cov.length&&!ev.length&&!edu.length&&!et.length)return null;
  return $('div',{class:'card wide nb',style:'--tc:var(--accent)',id:'noticeboard'},$('h2',{},'Noticeboard'),
    cov.length?$('div',{class:'item'},$('div',{class:'body'},$('a',{href:'#schedule',onclick:e=>{e.preventDefault();tab='schedule';location.hash='schedule';render()}},'Cover needed: '+cov.length+' upcoming class'+(cov.length===1?'':'es')),$('div',{class:'note'},cov.slice(0,4).map(r=>fmtShort(r.date)+' '+r.label).join(', ')+(cov.length>4?' and more':'')))):null,
    ev.map(e=>$('div',{class:'item'},$('div',{class:'body'},$('b',{},fmtShort(e.date)+(e.time?', '+e.time:'')+': '),e.title,e.details?$('div',{class:'note'},e.details):null))),
    edu.length?$('div',{class:'item'},$('div',{class:'body'},$('b',{},'Education next up: '),edu.map(x=>x.title).join(', '))):null,
    et.length?$('div',{class:'item'},$('div',{class:'body'},$('b',{},'Education tasks in progress: '),et.map(t=>t.title+' ('+t.owner+')').join('; '))):null)}

/* ---------- lead instructor: hot leads, lead-to-sign-up journey, monthly review ---------- */
const STAGES=['Lead','Intro booked','Intro attended','Offer made','Joined','Lost'];
const ACTIVE=STAGES.slice(0,4);
const SOURCES=['Meta ad','Walk-in','Referral','Website','Google','Other'];
const PLAYBOOK={'Lead':'Draft for Nichola to rewrite. Contact within the hour by call, then SMS if no answer. Find out why they are interested and book the intro class on the call.',
 'Intro booked':'Draft for Nichola to rewrite. Confirm the day before. Tell the instructor who is coming and anything they shared (no health details on the dashboard).',
 'Intro attended':'Draft for Nichola to rewrite. Greet them by name, introduce them to the instructor, and have a short conversation after class about what they want from Pilates.',
 'Offer made':'Draft for Nichola to rewrite. Recommend the membership that fits what they told you, explain it simply, and agree a follow-up time if they want to think about it.',
 'Joined':'Draft for Nichola to rewrite. Welcome them, book their next three classes with them, and add them to the milestone list.',
 'Lost':'Draft for Nichola to rewrite. Record the honest reason. Note if they are happy to hear from us again.'};
function journey(b){if(!getWho()){alert('Choose your name first (top of the journey box)');return Promise.resolve(false)}return content(Object.assign({kind:'journey'},b))}
function leadTab(m){
  const today=todayAEST();
  // hot leads (from client notes marked as hot leads)
  const hot=C('i_cnotes').filter(x=>x.hot).sort((a,b)=>(a.follow||'9999').localeCompare(b.follow||'9999'));
  m.append($('div',{class:'card',style:'--tc:var(--bad)',id:'hot-leads'},$('h2',{},'Hot leads'),
    hot.length?hot.slice(0,30).map(x=>{const od=x.follow&&x.follow<today;return $('div',{class:'item'},$('div',{class:'body'},$('div',{class:'t'},x.client),$('div',{class:'meta'},x.follow?$('span',{class:'pill '+(od?'r':'a')},(od?'follow-up overdue, was ':'follow up ')+fmtShort(x.follow)):null,x.by?$('span',{class:'pill'},'from '+x.by):null),$('div',{class:'note'},x.note)))}):$('div',{class:'mute'},'No hot leads. Add one from the Client notes tab by ticking Hot lead.'),
    $('div',{class:'note'},'Shared with the manager dashboard: every hot lead is also a task for Anna. Full names are fine; never phone numbers, emails or health details.')));
  // journey tracker
  const all=C('i_journey');
  const nm=field('Name','text',80),src=$('select',{},$('option',{value:''},'Where from?'),SOURCES.map(s=>$('option',{value:s},s))),nx=$('input',{type:'date'}),nt=field('Note (optional)','text',600);
  const cardFor=x=>{const i=STAGES.indexOf(x.stage),nextSt=ACTIVE[i+1];const od=x.next&&x.next<today;
    return $('div',{class:'ecard'},$('div',{},$('b',{},x.name)),$('div',{class:'meta'},x.source?$('span',{class:'pill'},x.source):null,x.next?$('span',{class:'pill '+(od?'r':'')},(od?'overdue, was ':'next step ')+fmtShort(x.next)):null),x.note?$('div',{class:'note'},x.note):null,
      $('div',{class:'meta'},nextSt?$('button',{class:'ghost',style:'padding:2px 8px;font-size:12px',onclick:()=>journey({action:'stage',id:x.id,stage:nextSt})},'Move to '+nextSt):null,
        $('button',{class:'ghost',style:'padding:2px 8px;font-size:12px',onclick:()=>journey({action:'stage',id:x.id,stage:'Joined'})},'Joined'),
        $('button',{class:'ghost',style:'padding:2px 8px;font-size:12px',onclick:()=>{const why=prompt('Why did they not join? (no health details)');if(why!==null)journey({action:'stage',id:x.id,stage:'Lost',reason:why})}},'Lost'),del('journey',x.id)))};
  const month=today.slice(0,7);
  const closed=all.filter(x=>(x.stage==='Joined'||x.stage==='Lost')&&(x.hist||[]).some(h=>h.stage===x.stage&&new Date(h.at+10*3600e3).toISOString().slice(0,7)===month));
  m.append($('div',{class:'card wide',style:'--tc:var(--c1)',id:'journey'},$('h2',{},'Lead to sign-up journey'),whoPicker(),
    $('div',{class:'form'},$('div',{class:'r'},nm,src,nx),$('div',{class:'r'},nt,$('button',{onclick:()=>{if(!nm.value.trim())return;journey({action:'add',name:nm.value,source:src.value,next:nx.value,note:nt.value})}},'Add lead'))),
    $('div',{class:'stagecols'},ACTIVE.map(st=>$('div',{class:'col'},$('h3',{},st+' ('+all.filter(x=>x.stage===st).length+')'),all.filter(x=>x.stage===st).sort((a,b)=>(a.next||'9999').localeCompare(b.next||'9999')).map(cardFor)))),
    $('details',{style:'margin-top:10px'},$('summary',{},'Joined or lost this month ('+closed.length+')'),closed.map(x=>$('div',{class:'item'},$('div',{class:'body'},$('b',{},x.name),' ',$('span',{class:'pill '+(x.stage==='Joined'?'g':'r')},x.stage),x.reason?$('div',{class:'note'},'Reason: '+x.reason):null)))),
    $('div',{class:'note'},'This tracker is separate from ClubReady and does not sync with it. Update ClubReady as usual.')));
  // playbook
  m.append($('div',{class:'card',style:'--tc:var(--c3)',id:'playbook'},$('h2',{},'Journey playbook'),STAGES.map(st=>$('details',{class:'item',style:'display:block'},$('summary',{},st),$('div',{class:'pre'},PLAYBOOK[st])))));
  // monthly sign-up review
  const months=[...new Set(all.flatMap(x=>(x.hist||[]).map(h=>new Date(h.at+10*3600e3).toISOString().slice(0,7))).concat([month]))].sort().reverse().slice(0,6);
  const pick=$('select',{'aria-label':'Month'},months.map(k=>$('option',{value:k},new Intl.DateTimeFormat('en-AU',{month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(k+'-15T00:00:00Z')))));
  const body=$('div',{});
  const draw=()=>{const k=pick.value;const inM=(x,st)=>(x.hist||[]).some(h=>h.stage===st&&new Date(h.at+10*3600e3).toISOString().slice(0,7)===k);
    const leads=all.filter(x=>inM(x,'Lead')).length,att=all.filter(x=>inM(x,'Intro attended')).length,joined=all.filter(x=>inM(x,'Joined')).length,lost=all.filter(x=>inM(x,'Lost'));
    const reasons={};lost.forEach(x=>{const r=(x.reason||'No reason given').trim();reasons[r]=(reasons[r]||0)+1});
    body.replaceChildren($('table',{class:'rv'},$('tbody',{},$('tr',{},$('td',{},'New leads added'),$('td',{class:'n'},String(leads))),$('tr',{},$('td',{},'Intro classes attended'),$('td',{class:'n'},String(att))),$('tr',{},$('td',{},'Joined'),$('td',{class:'n'},String(joined))),$('tr',{},$('td',{},'Lost'),$('td',{class:'n'},String(lost.length))),$('tr',{},$('td',{},'Joined from intros attended'),$('td',{class:'n'},att?Math.round(joined/att*100)+'%':'–')))),
      lost.length?$('div',{class:'note'},'Why people did not join: '+Object.entries(reasons).sort((a,b)=>b[1]-a[1]).map(([r,n])=>r+' ('+n+')').join('; ')):null)};
  pick.addEventListener('change',draw);draw();
  m.append($('div',{class:'card',style:'--tc:var(--c4)',id:'signup-review'},$('h2',{},'Monthly sign-up review'),pick,body,$('div',{class:'note'},'Counted from this tracker only, so it is only as complete as the leads added here.')))}

/* ---------- class level rules: Bridge manual, Class Levels and Protocol, pp. 61 to 66 ---------- */
const LV_COLS=[['1.0','Foundation','Foundations and body awareness. Pre-modified so everyone is safe. Not easy: challenge with duration and variation.',''],['1.5','Progression','Balance and stability. Advanced beginners, moderate tempo, intermediate variations.','Needs Level 1 experience.'],['2.0','Evolution','Strength. Moderate to fast pace, quick transitions, more advanced use of the apparatus.','Needs Level 1.5, plus invitation or workshop.'],['2.5','Mastery','Coordination, precision and advanced choreography. Pilates, not boot camp.','3 months of Level 2, or instructor approval.']];
const LV_ROWS=[['Kneeling on Reformer','N','I','Y','Y'],['Standing on Reformer','N','N','Y','Y'],['Hand weights','N','I','Y','Y'],['Who changes springs','Instructor','Member removes one','Member OK','Member OK'],['Who adjusts footbar and gearbar','Instructor','Instructor','Instructor','Instructor'],['Single-leg footwork','N','I','Y','Y'],['EXO Chair','N','I','Y','Y'],['Standing on EXO Chair','N','N','I','Y'],['Long lever challenges','I','Minimal','Y','Y'],['Open kinetic chain','I','Minimal','Y','Y'],['Spinal extension','To neutral','Gentle','Y','Y'],['Use progressions','Always','Always','Always','Always']];
const LV_CELL={Y:['Yes','g'],N:['No','r'],I:['Intro','a'],Minimal:['Minimal','a'],'To neutral':['To neutral','a'],Gentle:['Gentle','a'],'Member removes one':['Member removes one','a'],'Member OK':['Member OK','g'],Always:['Always','g'],Instructor:['Instructor','']};
const LV_NEVER=['Anything with zero springs','Weight-loaded spinal flexion (sitting in a C-curve holding hand weights)','Stomach Massage (full choreography)','Short Spine, Long Spine, Jackknife','Front or Back Rowing series (full choreography)','Semi-Circle','Standing on the Reformer holding the straps','Handstands','Standing work on the Reformer facing the risers'];
const LV_EVERY=['Move the spine in every direction','Move the body in all planes of motion','Give a balanced, full-body workout','Use progressions; offer modifications or props as needed'];
const LV_DEMO=['Never move a member off their apparatus to demonstrate','Do not stop the whole group to watch you','Use an open station if there is one, for 1 or 2 reps only','Otherwise stand by a member doing it well and point the class to them'];
function levelRulesCard(){
  const cell=v=>{const c=LV_CELL[v]||[v,''];return $('td',{},$('span',{class:'pill '+c[1]},c[0]))};
  return $('div',{class:'card wide',style:'--tc:var(--c3)',id:'level-rules'},$('h2',{},'Class level rules'),
    $('div',{class:'sub',style:'margin-bottom:12px'},'What is allowed at each level, and what we never teach in a group class. If you have to ask whether something is right for Level 1, it probably is not.'),
    $('div',{class:'cols'},LV_COLS.map(c=>$('div',{class:'col'},$('div',{class:'lvnum'},c[0]),$('h3',{},c[1]),$('div',{style:'font-size:13px'},c[2]),c[3]?$('div',{class:'note'},c[3]):null))),
    $('h2',{style:'margin-top:16px'},'Safety at a glance'),
    $('div',{class:'gridwrap'},$('table',{class:'lvt'},$('thead',{},$('tr',{},$('th',{},'Rule'),LV_COLS.map(c=>$('th',{},$('b',{},c[0]),c[1])))),$('tbody',{},LV_ROWS.map(r=>$('tr',{},$('td',{},r[0]),r.slice(1).map(cell)))))),
    $('div',{class:'cols',style:'margin-top:12px'},
      $('div',{class:'col never'},$('h3',{},'Exercises we never do'),$('div',{class:'note',style:'margin-top:2px'},'Not wrong, just too complex or risky in a group. If a member asks, offer a private session.'),$('ul',{},LV_NEVER.map(x=>$('li',{},x))),$('div',{style:'font-size:14px;font-weight:500;margin-top:8px'},'Never change the class safety standards to suit one member.')),
      $('div',{class:'col'},$('h3',{},'At every level'),$('ul',{},LV_EVERY.map(x=>$('li',{},x)))),
      $('div',{class:'col'},$('h3',{},'Demonstrating'),$('ol',{},LV_DEMO.map(x=>$('li',{},x))))),
    $('div',{class:'note'},'From the Club Pilates Bridge Training manual, Class Levels and Protocol, pages 61 to 66.'))}

/* ---------- education tasks (Nichola, Simone and the team) ---------- */
const ET_STATUS=['To do','In progress','Waiting','Done'];
const ET_OWNERS=['Nichola','Simone','Nichola and Simone','Anna','Tyson','Anyone'];
function etask(b){if(!getWho()){alert('Choose your name first (top of this box)');render();return Promise.resolve(false)}return content(Object.assign({kind:'etask'},b))}
function eduTasksCard(){
  const today=todayAEST();
  const list=C('i_etasks').slice().sort((a,b)=>((a.status==='Done')-(b.status==='Done'))||((a.due||'9999').localeCompare(b.due||'9999')));
  const tone={'To do':'','In progress':'a','Waiting':'r','Done':'g'};
  const item=t=>{
    const od=t.status!=='Done'&&t.due&&t.due<today;
    const sel=$('select',{'aria-label':'Status'},ET_STATUS.map(o=>$('option',{value:o},o)));sel.value=t.status||'To do';
    sel.addEventListener('change',()=>etask({action:'status',id:t.id,status:sel.value}));
    const steps=(t.steps||[]).map((s,i)=>{const cb=$('input',{type:'checkbox',...(s.done?{checked:''}:{})});cb.addEventListener('change',()=>etask({action:'step',id:t.id,step:i}));return $('label',{class:'step'+(s.done?' ticked':'')},cb,$('span',{},s.text))});
    const nt=field('Add a note','text',600);
    const notes=(t.notes||[]);
    return $('div',{class:'etask'+(t.status==='Done'?' done':'')},
      $('div',{class:'hd'},$('h3',{},t.title),sel),
      $('div',{class:'meta'},$('span',{class:'pill '+(tone[t.status]||'')},t.status||'To do'),$('span',{class:'pill'},t.owner||'Anyone'),t.due?$('span',{class:'pill '+(od?'r':'')},(od?'overdue, was ':'due ')+fmtShort(t.due)):null,t.after?$('span',{class:'pill'},'after: '+t.after):null),
      t.summary?$('div',{style:'font-size:14px;margin:6px 0'},t.summary):null,
      steps.length?$('div',{},steps):null,
      (t.sections||[]).map(x=>$('details',{style:'margin-top:6px'},$('summary',{},x.title),$('div',{class:'pre'},x.text))),
      $('details',{style:'margin-top:6px'},$('summary',{},'Notes ('+notes.length+')'),notes.map(n=>$('div',{class:'note'},(n.by||'Someone')+', '+fmtT(n.at)+': '+n.text)),
        $('div',{class:'form',style:'margin:8px 0 0'},$('div',{class:'r'},nt,$('button',{onclick:()=>{if(nt.value.trim())etask({action:'note',id:t.id,text:nt.value})}},'Add note')))),
      t.updated?$('div',{class:'note'},'Last updated '+fmtT(t.updated)+(t.updatedBy?' by '+t.updatedBy:'')):null)};
  const ti=field('New education task','text',160),ow=$('select',{},ET_OWNERS.map(o=>$('option',{value:o},o))),du=$('input',{type:'date'}),stp=area('Steps, one per line (optional)',3000);
  return $('div',{class:'card wide',style:'--tc:var(--c2)',id:'education-tasks'},$('h2',{},'Education tasks'),whoPicker(),
    list.length?list.map(item):$('div',{class:'mute'},'No education tasks yet.'),
    $('details',{style:'margin-top:12px'},$('summary',{},'Add a task'),$('div',{class:'form',style:'margin-top:8px'},$('div',{class:'r'},ti,ow,du),stp,$('div',{class:'r'},$('button',{onclick:()=>{if(ti.value.trim())etask({action:'add',title:ti.value,owner:ow.value,due:du.value,steps:stp.value})}},'Add task')))),
    $('div',{class:'note'},'Teacher Training and education jobs. Choose your name, then tick steps, change the status or add a note; your name and the time are recorded.'))}

/* ---------- education ---------- */
const EDU_LIBRARY=[{label:'Classical to Pre-Pilates Master',url:'https://claude.ai/artifact/AUWF5Bw5MkjQPWi6UKn44p',note:'All 34 classical mat exercises with their pre-Pilates regression, single-lever, chair and springboard progressions, contraindications, a pre-Pilates library and a screening matrix.'}];
function educationTab(m){
  m.append(levelRulesCard(),eduTasksCard());
  m.append($('div',{class:'card wide',style:'--tc:var(--c2)'},$('h2',{},'Education library'),EDU_LIBRARY.map(r=>$('div',{class:'item'},$('div',{class:'body'},link(r.url,r.label),$('div',{class:'note'},r.note))))));
  const t=field('Education topic (for example: shoulder cueing)','text',120),nt=field('Notes (optional)','text',600),st=$('select',{},['Planned','Next up','Done'].map(o=>$('option',{value:o},o))),wh=field('When (optional, e.g. March)','text',40);
  const col=s=>$('div',{class:'col'},$('h3',{},s),C('i_edu').filter(x=>(x.status||'Planned')===s).map(x=>$('div',{class:'ecard'},$('div',{},x.title),x.when?$('div',{class:'note'},x.when):null,x.note?$('div',{class:'note'},x.note):null,
    $('div',{class:'meta'},['Planned','Next up','Done'].filter(o=>o!==s).map(o=>$('button',{class:'ghost',style:'padding:2px 8px;font-size:12px',onclick:()=>content({kind:'edu',action:'status',id:x.id,status:o})},'Move to '+o)),del('edu',x.id)))));
  m.append($('div',{class:'card wide',style:'--tc:var(--c1)'},$('h2',{},'Education column'),$('div',{class:'form'},$('div',{class:'r'},t,wh,st),$('div',{class:'r'},nt,$('button',{onclick:()=>{if(!t.value.trim())return;content({kind:'edu',action:'add',title:t.value,note:nt.value,status:st.value,when:wh.value})}},'Add topic'))),
    $('div',{class:'cols'},col('Planned'),col('Next up'),col('Done'))));
  // meeting notes
  const title=field('Meeting title','text',120),date=$('input',{type:'date'});date.value=todayAEST();
  const summary=area('Summary of what was covered',3000),dec=area('Decisions (optional)',2000);
  const ar=[];const arows=$('div',{});
  const addRow=()=>{const tx=field('Action','text',300),ow=$('select',{},['Anyone','Anna','Tyson','Nichola','Simone'].map(o=>$('option',{value:o},o))),du=$('input',{type:'date'});ar.push({tx,ow,du});arows.append($('div',{class:'r',style:'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px'},tx,ow,du))};
  addRow();
  const save=async()=>{const actions=ar.filter(a=>a.tx.value.trim()).map(a=>({text:a.tx.value,owner:a.ow.value,due:a.du.value}));await content({kind:'emeet',action:'add',title:title.value,date:date.value,summary:summary.value,decisions:dec.value,actions})};
  m.append($('div',{class:'card',style:'--tc:var(--c4)'},$('h2',{},'Add education meeting notes'),$('div',{class:'form'},title,date,summary,dec,$('div',{class:'lblx mute'},'Actions (these become shared tasks)'),arows,$('div',{class:'r'},$('button',{class:'ghost',onclick:addRow},'Add another action'),$('button',{onclick:save},'Save meeting notes')))));
  m.append($('div',{class:'card',style:'--tc:var(--c4)'},$('h2',{},'Education meeting notes'),C('i_emeet').length?C('i_emeet').map(x=>$('details',{class:'item',style:'display:block'},$('summary',{},fmtShort(x.date)+': '+x.title),$('div',{class:'pre'},x.summary),x.decisions?$('div',{class:'pre'},'Decisions: '+x.decisions):null,x.actions&&x.actions.length?$('div',{class:'note'},'Actions: '+x.actions.map(a=>a.text+' ('+a.owner+(a.due?', due '+fmtShort(a.due):'')+')').join('; ')):null,$('div',{class:'meta'},$('span',{class:'pill'},'added '+fmtT(x.created)+(x.by?' by '+x.by:'')),del('emeet',x.id)))):$('div',{class:'mute'},'No meeting notes yet.')))}

/* ---------- class plans ---------- */
function plansTab(m){
  const t=field('Plan name','text',120),sty=field('Class style (e.g. Reformer Flow)','text',60),lv=field('Level','text',40),mins=field('Minutes','text',10),lk=field('Link to full plan (optional)','url',400),pl=area('The plan: sequence, springs, cues, props...',3000);
  m.append($('div',{class:'card',style:'--tc:var(--c1)'},$('h2',{},'Add a class plan'),$('div',{class:'form'},t,$('div',{class:'r'},sty,lv,mins),pl,lk,$('button',{onclick:()=>{if(!t.value.trim())return;content({kind:'plans',action:'add',title:t.value,style:sty.value,level:lv.value,mins:mins.value,plan:pl.value,link:lk.value})}},'Save plan'))));
  const by={};C('i_plans').forEach(p=>(by[p.style||'Other']=by[p.style||'Other']||[]).push(p));
  const card=$('div',{class:'card',style:'--tc:var(--c1)'},$('h2',{},'Class plans'));
  if(!Object.keys(by).length)card.append($('div',{class:'mute'},'No plans yet.'));
  Object.keys(by).sort().forEach(s=>{card.append($('h3',{style:'margin-top:10px'},s),...by[s].map(p=>$('details',{class:'item',style:'display:block'},$('summary',{},p.title+(p.level?' ('+p.level+')':'')+(p.mins?', '+p.mins+' min':'')),p.plan?$('div',{class:'pre'},p.plan):null,p.link?$('div',{style:'margin-top:6px'},link(p.link,'Open full plan')):null,$('div',{class:'meta'},$('span',{class:'pill'},'added '+fmtT(p.created)+(p.by?' by '+p.by:'')),del('plans',p.id)))))});
  m.append(card)}

/* ---------- resources ---------- */
function resourcesTab(m){
  const lb=field('Name','text',100),url=field('Link (Google Drive, YouTube, a website...)','url',400),cat=field('Category (e.g. Anatomy, Music, Forms)','text',40),nt=field('Note (optional)','text',200);
  m.append($('div',{class:'card',style:'--tc:var(--c3)'},$('h2',{},'Share a resource'),$('div',{class:'form'},lb,url,$('div',{class:'r'},cat,nt),$('button',{onclick:()=>{if(!lb.value.trim()||!url.value.trim())return;content({kind:'resources',action:'add',label:lb.value,url:url.value,cat:cat.value,note:nt.value})}},'Add resource')),$('div',{class:'note'},'Upload the file to Google Drive first, set sharing so the team can open it, then paste the link here.')));
  const by={};C('i_res').forEach(r=>(by[r.cat||'General']=by[r.cat||'General']||[]).push(r));
  const card=$('div',{class:'card',style:'--tc:var(--c3)'},$('h2',{},'Resources'));
  if(!Object.keys(by).length)card.append($('div',{class:'mute'},'No resources yet.'));
  Object.keys(by).sort().forEach(c=>{card.append($('h3',{style:'margin-top:10px'},c),...by[c].map(r=>$('div',{class:'item'},$('div',{class:'body'},link(r.url,r.label),r.note?$('div',{class:'note'},r.note):null),del('resources',r.id))))});
  m.append(card)}

/* ---------- availability ---------- */
const first1=n=>String(n||'').split(/\s+/)[0].toLowerCase();
const uRange=u=>fmtShort(u.from)+(u.to&&u.to!==u.from?' to '+fmtShort(u.to):'');
const allDay=u=>!u.when||/all day/i.test(u.when);
function uClashes(u){return allDay(u)?D.rows.filter(r=>!r.cover&&r.instructor&&first1(r.instructor)===first1(u.name)&&r.date>=u.from&&r.date<=(u.to||u.from)):[]}
function availTab(m){
  const names=[...new Set(['Tyson','Nichola'].concat(D.names||[]))].sort();
  const nm=$('select',{},$('option',{value:''},'Your name'),names.map(n=>$('option',{value:n},n)));nm.value=names.includes(getWho())?getWho():'';
  const f=$('input',{type:'date'}),t=$('input',{type:'date',title:'Last day (leave blank for one day)'});
  const wh=$('select',{},['All day','Mornings only','Afternoons and evenings only','Certain times (add them in the note)'].map(x=>$('option',{value:x},x)));
  const nt=field('Note (optional, no health details please)','text',200);
  m.append($('div',{class:'card',style:'--tc:var(--c4)'},$('h2',{},'Add when you are unavailable'),$('div',{class:'form'},nm,
    $('div',{class:'r'},$('label',{class:'mute'},'First day',f),$('label',{class:'mute'},'Last day (if more than one)',t)),wh,nt,
    $('button',{onclick:()=>{if(!nm.value||!f.value){alert('Choose your name and the first day');return}setWho(nm.value);content({kind:'unavail',action:'add',name:nm.value,from:f.value,to:t.value,when:wh.value,note:nt.value})}},'Save')),
    $('div',{class:'note'},'Nichola uses this when she builds the roster, and any classes it clashes with are flagged below. Add anything you already know about, including holidays and appointments. You only need to say you are away, not why.')));
  const today=todayAEST(),all=C('i_unavail').slice().sort((a,b)=>a.from.localeCompare(b.from)),up=all.filter(u=>(u.to||u.from)>=today),past=all.filter(u=>(u.to||u.from)<today).reverse();
  const row=u=>{const cl=uClashes(u);return $('div',{class:'item'},$('div',{class:'body'},$('div',{class:'t'},u.name+': '+uRange(u)),$('div',{class:'meta'},$('span',{class:'pill'},u.when||'All day'),cl.length?$('span',{class:'pill r'},'Clashes with '+cl.length+' scheduled class'+(cl.length===1?'':'es')):null),u.note?$('div',{class:'note pre'},u.note):null,
    cl.length?$('div',{class:'note'},cl.slice(0,6).map(r=>fmtShort(r.date)+' '+r.label+' '+shortStyle(r.style)).join(', ')+(cl.length>6?' and more':'')):null,
    cl.length&&isMgr()?$('button',{class:'ghost',style:'margin-top:6px',onclick:async()=>{if(!confirm('Mark these '+cl.length+' classes as cover needed?'))return;for(const r of cl.filter(r=>r.date>=todayAEST())){if(!await roster({action:'needcover',id:r.id,note:'Away: '+u.name}))break}}},'Mark these as cover needed'):null),del('unavail',u.id))};
  m.append($('div',{class:'card wide',style:'--tc:var(--c4)'},$('h2',{},'Upcoming unavailability'),up.length?up.map(row):$('div',{class:'mute'},'Nobody has added anything yet.'),past.length?$('details',{style:'margin-top:10px'},$('summary',{},past.length+' past'),past.map(row)):null))}

/* ---------- events ---------- */
function eventsTab(m){
  const t=field('Event name','text',120),d=$('input',{type:'date'}),tm=field('Time (optional)','text',40),dt=area('Details',800);
  m.append($('div',{class:'card',style:'--tc:var(--c2)'},$('h2',{},'Add a studio event'),$('div',{class:'form'},t,$('div',{class:'r'},d,tm),dt,$('button',{onclick:()=>{if(!t.value.trim()||!d.value){alert('Add a name and a date');return}content({kind:'events',action:'add',title:t.value,date:d.value,time:tm.value,details:dt.value})}},'Add event'))));
  const today=todayAEST(),all=C('i_events').slice().sort((a,b)=>a.date.localeCompare(b.date)),up=all.filter(e=>e.date>=today),past=all.filter(e=>e.date<today).reverse();
  const row=e=>$('div',{class:'item'},$('div',{class:'body'},$('div',{class:'t'},fmtShort(e.date)+(e.time?', '+e.time:'')+': '+e.title),e.details?$('div',{class:'note pre'},e.details):null),del('events',e.id));
  m.append($('div',{class:'card',style:'--tc:var(--c2)'},$('h2',{},'Coming up'),up.length?up.map(row):$('div',{class:'mute'},'Nothing coming up.'),past.length?$('details',{style:'margin-top:10px'},$('summary',{},past.length+' past'),past.map(row)):null))}

/* ---------- client notes ---------- */
function clientsTab(m){
  const nm=field('Client full name','text',80),nt=area('Note (no phone numbers, emails or health details)',800),fu=$('input',{type:'date',title:'Follow-up date'});
  const hot=$('input',{type:'checkbox'});
  m.append($('div',{class:'card',style:'--tc:var(--c2)'},$('h2',{},'Add a client note'),whoPicker(),$('div',{class:'form'},nm,nt,$('div',{class:'r'},fu,$('label',{class:'mute',style:'display:flex;gap:6px;align-items:center'},hot,'Hot lead (goes to Anna)')),$('button',{onclick:()=>{if(!nm.value.trim()||!nt.value.trim())return;content({kind:'cnotes',action:'add',client:nm.value,note:nt.value,follow:fu.value,hot:hot.checked})}},'Save note')),
    $('div',{class:'note'},'Full names are fine. Please keep phone numbers, emails and health details in ClubReady. A hot lead needs a follow-up date and appears in the manager dashboard Hot leads box.')));
  const f=$('input',{type:'text',placeholder:'Search by name',value:clientFilter});f.addEventListener('input',()=>{clientFilter=f.value;list.replaceChildren(...rows())});
  const rows=()=>C('i_cnotes').filter(x=>!clientFilter||x.client.toLowerCase().includes(clientFilter.toLowerCase())).map(x=>$('div',{class:'item'},$('div',{class:'body'},$('div',{class:'t'},x.client),$('div',{class:'pre'},x.note),$('div',{class:'meta'},x.hot?$('span',{class:'pill a'},'hot lead'):null,x.follow?$('span',{class:'pill'},'follow up '+fmtShort(x.follow)):null,$('span',{class:'pill'},fmtT(x.created)+(x.by?' by '+x.by:'')))),del('cnotes',x.id)));
  const list=$('div',{});list.append(...rows());
  m.append($('div',{class:'card',style:'--tc:var(--c2)'},$('h2',{},'Client notes'),$('div',{class:'form'},f),list))}

function render(){
  const tb=document.getElementById('tabs');tb.replaceChildren($('a',{href:'/',class:'hlink'},'Manager dashboard'));
  const m=document.getElementById('main');m.replaceChildren();
  if(!D)return;
  document.getElementById('status').textContent='ClubReady checked '+fmtT(D.at);
  if(!tab){m.classList.remove('sec','dk');m.style.removeProperty('--sec');m.append(iAppsCard());const nt=noticesBoard();if(nt)m.append(nt);m.append(comingUpCard());const nb=noticeboard();if(nb)m.append(nb);return}
  const ap=IAPPS.find(a=>a.k===tab);m.classList.add('sec');m.classList.toggle('dk',!!(ap&&ap.dk));m.style.setProperty('--sec',ap?ap.c:'var(--accent)');
  m.append($('div',{class:'card wide backbar'},$('button',{onclick:()=>{tab='';history.pushState(null,'',location.pathname);window.scrollTo(0,0);render()}},'‹ Home'),$('h2',{class:'big2'},ap?ap.n:'')));
  if(tab==='schedule'){const nt=noticesBoard();if(nt)m.append(nt)}
  ({cover:m=>{m.append($('div',{class:'card wide'},$('div',{style:'font-size:15px;font-weight:500'},'Classes that still need an instructor. Choose your name, then tap "I can do this" on any you can take. Nichola, Tyson, Anna or Simone then give the class to you.'),$('div',{style:'margin-top:10px'},whoPicker())));m.append(coverCard())},schedule:scheduleTab,changes:changesTab,tasks:tasksTab,education:educationTab,lead:leadTab,avail:availTab,plans:plansTab,matrix:matrixTab,resources:resourcesTab,events:eventsTab,clients:clientsTab,calendar:m=>m.append(calCard(D.calendar,false))}[tab]||scheduleTab)(m)}
function fromHash(){const h=location.hash.slice(1);tab=TABS.some(t=>t[0]===h)?h:''}
window.addEventListener('hashchange',()=>{fromHash();render()});
(async()=>{fromHash();const j=await api('/api/instructors/data');if(j){D=j;render()}})();
</script><a href="https://command-centre.nichola-b57.workers.dev/" target="_self" rel="noopener" title="Back to your Command Centre" onclick="window.location.assign(this.href);return false" style="position:fixed;left:16px;bottom:16px;z-index:2147483647;pointer-events:auto;background:#2B2421;color:#fff;font:500 13px Poppins,system-ui,sans-serif;padding:9px 15px;border-radius:99px;text-decoration:none;box-shadow:0 2px 8px rgba(0,0,0,.18)">&#8592; Command Centre</a></body></html>`;

// ---------- email intake ----------
// The "Dashboard email tasks" scheduled task posts tasks here from labelled Gmail threads.
// Protected by the INTAKE_KEY secret (header x-intake-key), not the team passcode.
// Each {ref, text} pair is only ever added once, so re-runs never duplicate a task.
async function handleIntake(request, env) {
  const given = request.headers.get('x-intake-key') || '';
  if (!env.INTAKE_KEY || !given || !safeEqual(await hmacHex(env.INTAKE_KEY, 'intake:' + given), await hmacHex(env.INTAKE_KEY, 'intake:' + env.INTAKE_KEY))) {
    return Response.json({ error: 'Not allowed' }, { status: 403 });
  }
  const body = await request.json().catch(() => ({}));
  const items = (Array.isArray(body.tasks) ? body.tasks : []).slice(0, 40);
  let todos = (await getJSON(env, 'todos')) || [];
  let log = (await getJSON(env, 'todolog')) || [];
  let refs = (await getJSON(env, 'intakerefs')) || [];
  const now = Date.now(), added = [], skipped = [];
  for (const a of items) {
    const text = String((a && a.text) || '').trim().slice(0, 300);
    if (!text) continue;
    const ref = String(a.ref || '').trim().slice(0, 120);
    const key = ref + '|' + text.toLowerCase();
    if (ref && refs.includes(key)) { skipped.push(text); continue; }
    const t = {
      id: crypto.randomUUID(), text,
      owner: OWNERS.includes(a.owner) ? a.owner : 'Anyone',
      due: /^\d{4}-\d{2}-\d{2}$/.test(a.due || '') ? a.due : '',
      notes: ('From email. ' + String(a.notes || '').trim()).trim().slice(0, 1000),
      done: false, created: now, createdBy: 'Email', doneAt: null, doneBy: '', ref,
    };
    todos.unshift(t);
    log.unshift({ at: now, who: 'Email', action: 'added', id: t.id, text: text.slice(0, 120), detail: 'From a labelled email' });
    if (ref) refs.push(key);
    added.push(text);
  }
  if (added.length) {
    trimTodos(todos);
    await putJSON(env, 'todos', todos);
    await putJSON(env, 'todolog', log.slice(0, 1000));
    await putJSON(env, 'intakerefs', refs.slice(-2000));
  }
  return Response.json({ added, skipped });
}

// ---------- personal teaching calendar feed (read only) ----------
const CAL_TOKEN = 'c4932a16d76c2ac222931a809acaa33f';
async function handleCal(url, env) {
  const m = url.pathname.match(/^\/cal\/([a-f0-9]{32})\/([a-z]+)\.ics$/);
  if (!m || m[1] !== CAL_TOKEN) return new Response('Not found', { status: 404 });
  const who = m[2];
  const ro = await loadRoster(env);
  const pad = (n) => String(n).padStart(2, '0');
  const utc = (date, mins) => { const p = date.split('-').map(Number); const x = new Date(Date.UTC(p[0], p[1] - 1, p[2], 0, mins) - 10 * 3600000); return x.getUTCFullYear() + pad(x.getUTCMonth() + 1) + pad(x.getUTCDate()) + 'T' + pad(x.getUTCHours()) + pad(x.getUTCMinutes()) + '00Z'; };
  const esc = (s) => String(s || '').replace(/[\\;,]/g, (c) => '\\' + c).replace(/\n/g, ' ');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Club Pilates Sippy Downs//Roster//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Club Pilates teaching', 'X-WR-TIMEZONE:Australia/Brisbane', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  for (const r of ro.rows) {
    if (r.closed || firstName(r.instructor) !== who) continue;
    const end = r.end != null ? r.end : r.start + 50;
    const title = 'Teaching' + (r.style ? ': ' + r.style : '') + (r.cover ? ' (cover requested)' : '');
    lines.push('BEGIN:VEVENT', 'UID:' + r.id + '-' + who + '@cps-roster', 'DTSTAMP:' + stamp, 'DTSTART:' + utc(r.date, r.start), 'DTEND:' + utc(r.date, end), 'SUMMARY:' + esc(title), 'LOCATION:Club Pilates Sippy Downs', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return new Response(lines.join('\r\n') + '\r\n', { headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-store' } });
}

// ---------- one-off check: what can the ClubReady API key do? (read-only GETs) ----------
async function handleCrProbe(env, url) {
  const S = STORE_ID;
  const custom = (url && url.searchParams.get('p')) ? url.searchParams.get('p').split(',').map(s => s.trim()).filter(s => /^\/[A-Za-z0-9_\/{}.\-]*$/.test(s)).slice(0, 20) : null;
  const grep = url && url.searchParams.get('grep') ? url.searchParams.get('grep').toLowerCase().slice(0, 40) : '';
  const extra = {}; if (url) for (const [k, v] of url.searchParams) if (k !== 'p' && k !== 'grep' && /^[A-Za-z]+$/.test(k)) extra[k] = v.slice(0, 100);
  const paths = custom || [
    '/swagger/docs/v1', '/swagger/v1/swagger.json', '/swagger/docs/v2', '/help', '/docs',
    '/tasks', `/club/${S}/tasks`, `/club/${S}/Tasks`, '/users/tasks', '/sales/tasks',
    '/leadmanagement/tasks', '/membermanagement/tasks', `/club/${S}/prospects`,
    '/sms', '/messaging/sms', '/communications', `/club/${S}/communications`,
  ];
  const out = [];
  for (const path of paths) {
    try {
      const q = new URLSearchParams({ ApiKey: env.CR_API_KEY, StoreId: String(S), ...extra });
      const r = await fetch(`${CR_BASE}${path}?${q}`, { method: 'GET', headers: { Accept: 'application/json', 'X-Forwarded-For': '127.0.0.1' } });
      const txt = await r.text();
      let info = '';
      try {
        const j = JSON.parse(txt);
        if (j && j.paths) info = 'API map: ' + Object.keys(j.paths).join(', ');
        else if (j && j.ResponseStatus) info = 'error: ' + (j.ResponseStatus.ErrorCode || '') + ' ' + (j.ResponseStatus.Message || '');
        else info = Array.isArray(j) ? ('list of ' + j.length + ' items; fields: ' + Object.keys(j[0] || {}).join(', ')) : ('fields: ' + Object.keys(j || {}).slice(0, 30).join(', '));
      } catch (e) { info = custom ? txt.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 6000) : /<title>([^<]*)/i.test(txt) ? 'page: ' + txt.match(/<title>([^<]*)/i)[1] : txt.slice(0, 80).replace(/\s+/g, ' '); }
      if (grep) { const low = txt.toLowerCase(); const hits = []; let at = low.indexOf(grep); while (at >= 0 && hits.length < 8) { hits.push(txt.slice(Math.max(0, at - 300), at + 1500).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')); at = low.indexOf(grep, at + 1500); } info = hits.length ? hits.join(' ||| ') : 'no match for ' + grep; }
      out.push({ path, status: r.status, info: info.replace(new RegExp(env.CR_API_KEY, 'g'), '[key]').slice(0, grep ? 14000 : 6000) });
    } catch (e) { out.push({ path, status: 'error', info: String(e.message || e).slice(0, 120) }); }
  }
  return Response.json({ checked: new Date().toISOString(), results: out });
}

// ---------- ClubReady text test: find a person by name, optionally send one text ----------
async function handleCrSmsTest(env, url) {
  const first = (url.searchParams.get('first') || '').trim().slice(0, 40);
  const last = (url.searchParams.get('last') || '').trim().slice(0, 40);
  if (!first || !last) return Response.json({ error: 'Give first and last name' }, { status: 400 });
  const found = await cr(env, '/users/find', { FirstName: first, LastName: last, StoreId: String(STORE_ID) });
  const list = (found && (found.users || found.Users)) || [];
  const pick = (u, ...ks) => { for (const k of ks) if (u[k] != null && u[k] !== '') return u[k]; return ''; };
  const people = list.slice(0, 10).map((u) => {
    const phone = String(pick(u, 'CellPhone', 'cellPhone', 'MobilePhone', 'Phone', 'phone', 'HomePhone') || '');
    return {
      userId: pick(u, 'UserId', 'userId', 'Id', 'id'),
      name: pick(u, 'FirstName', 'firstName') + ' ' + String(pick(u, 'LastName', 'lastName')).slice(0, 1) + '.',
      type: pick(u, 'UserType', 'userType', 'Type', 'Status', 'status', 'MemberStatus'),
      phoneEnds: phone ? phone.replace(/\D/g, '').slice(-3) : 'none',
      fields: Object.keys(u).slice(0, 40).join(','),
    };
  });
  const send = url.searchParams.get('send') === 'yes';
  const userId = url.searchParams.get('userId') || '';
  const text = (url.searchParams.get('text') || '').slice(0, 160);
  if (!send) return Response.json({ matches: list.length, people });
  if (!people.some((p) => String(p.userId) === userId)) return Response.json({ error: 'userId is not one of the matches for that name', people }, { status: 400 });
  if (!text) return Response.json({ error: 'No text given' }, { status: 400 });
  const q = new URLSearchParams({ ApiKey: env.CR_API_KEY, StoreId: String(STORE_ID), UserId: userId });
  const r = await fetch(`${CR_BASE}/users/${encodeURIComponent(userId)}/zipwhipmessage/create?${q}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Forwarded-For': '127.0.0.1' },
    body: JSON.stringify({ UserId: Number(userId), StoreId: STORE_ID, Subject: 'Studio follow-up', Text: text }),
  });
  const body = (await r.text()).replace(new RegExp(env.CR_API_KEY, 'g'), '[key]').slice(0, 1500);
  return Response.json({ sentTo: userId, status: r.status, response: body });
}

// ---------- member retention: class counts, milestones, level-up and upgrade prompts ----------
// Counts every attended class (BookingStatusId 5) from the class rosters, one studio day per run.
// It first walks back through the studio's history, then keeps up with each new day.
// Only names and counts are kept: no phone numbers, emails or health details.
const LOY_START = '2021-01-01';      // stop walking back here (or after 120 empty days)
const LOY_MAX_CLASSES = 24;          // roster calls per run, well inside the free plan's limit
const LOY_MILESTONES = [10, 20, 30, 40, 60, 66, 80, 100];
const LOY_REWARD = {
  10: 'Free buddy class',
  20: 'Complimentary 30-minute private session',
  30: 'Upgrade check (bonus Restore class if on CP1 or CP2)',
  40: 'Pair of toe socks',
  60: 'Well done message',
  66: 'Habit celebration',
  80: 'Well done message',
  100: '100 classes celebration',
};
const LOY_GIVE = { 10: true, 20: true, 30: true, 40: true, 100: true }; // something physical to hand over or load
const loyNext = (n) => { for (const m of LOY_MILESTONES) if (m > n) return m; return Math.floor(n / 20) * 20 + 20; };
const loyReward = (m) => LOY_REWARD[m] || (m > 100 && m % 20 === 0 ? m + ' classes: well done message' : '');
const isLevel1 = (t) => /\b1\s*\(|\b1\s*$|\bLevel 1\b/i.test(t) && !/1\.5/.test(t) && !/intro/i.test(t);
const loyCounts = (t) => !/intro|teacher in training|informational|event|zumba/i.test(t || '');
const loyAddDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);

async function loyaltyDay(env, L, day, live) {
  const rows = await cr(env, '/scheduling/class-schedule', { StoreID: STORE_ID, FromDate: day, ToDate: day });
  const list = (Array.isArray(rows) ? rows : []).filter((c) => loyCounts(c.Title) && (c.MaxSpots - c.FreeSpots) > 0).slice(0, LOY_MAX_CLASSES);
  for (let i = 0; i < list.length; i += 8) {
    const batch = list.slice(i, i + 8);
    const rosters = await Promise.all(batch.map((c) => cr(env, '/scheduling/class-roster', { ClassScheduleId: c.ScheduleId, StoreID: STORE_ID }).catch(() => null)));
    rosters.forEach((j, bi) => {
      const title = batch[bi].Title || '';
      for (const x of (j && Array.isArray(j.ClassRoster) ? j.ClassRoster : [])) {
        if (x.BookingStatusId !== 5 || !x.UserId) continue;
        const id = String(x.UserId);
        const m = L.m[id] || (L.m[id] = { n: 0, f: '', first: day, last: '', r: '' });
        const nm = [x.FirstName || x.firstName || '', (x.LastName || x.lastName || '')].join(' ').trim();
        if (nm) m.f = nm.slice(0, 60);
        const before = m.n;
        m.n++;
        if (day < m.first) m.first = day;
        const lv = isLevel1(title) ? '1' : 'x';
        if (day > m.last) { m.last = day; m.r = (lv + m.r).slice(0, 20); } else if (m.r.length < 20) m.r += lv;
        // Milestones only count once the history is complete, so nobody gets a false "10 classes".
        if (live) {
          const crossed = LOY_MILESTONES.filter((ms) => before < ms && m.n >= ms);
          if (m.n > 100 && m.n % 20 === 0 && before < m.n) crossed.push(m.n);
          for (const ms of crossed) L.ev.unshift({ id, m: ms, d: day });
        }
      }
    });
  }
  L.ev = L.ev.slice(0, 400);
  return list.length;
}

async function loyaltyStep(env, now) {
  const L = (await getJSON(env, 'loyalty')) || { m: {}, ev: [], fwd: null, back: null, empty: 0, done: false, live: null };
  const yesterday = loyAddDays(aestDate(now), -1);
  let day = null, dir = '';
  if (!L.fwd) { L.fwd = yesterday; L.back = yesterday; day = yesterday; dir = 'start'; }
  else if (L.fwd < yesterday) { day = loyAddDays(L.fwd, 1); dir = 'fwd'; }
  else if (!L.done) { day = loyAddDays(L.back, -1); dir = 'back'; }
  if (!day) return 'up to date';
  const n = await loyaltyDay(env, L, day, dir === 'fwd' && L.done);
  if (dir === 'fwd') L.fwd = day;
  if (dir === 'back') {
    L.back = day;
    L.empty = n ? 0 : (L.empty || 0) + 1;
    if (day <= LOY_START || L.empty >= 120) { L.done = true; L.live = now; }
  }
  L.at = now;
  await putJSON(env, 'loyalty', L);
  return dir + ' ' + day + ' (' + n + ' classes)';
}

// What the dashboard shows: built on the server so the page only gets what it needs.
async function loyaltyView(env, memberlist) {
  const L = await getJSON(env, 'loyalty');
  if (!L) return null;
  const given = (await getJSON(env, 'loygiven')) || {};
  const today = aestDate(Date.now());
  const plans = {};
  for (const r of (memberlist && memberlist.rows) || []) plans[(r.n || '').toLowerCase()] = { pk: r.pk || '', k: r.k || '' };
  const people = Object.entries(L.m).map(([id, m]) => {
    const p = plans[(m.f || '').toLowerCase()] || null;
    return { id, f: m.f || 'Unknown', n: m.n, last: m.last, first: m.first, r: m.r, pk: p ? p.pk : '', member: !!p && p.k !== 'review' };
  });
  const active = people.filter((p) => p.member);
  const days = (d) => d ? Math.round((Date.parse(today) - Date.parse(d)) / DAY) : 999;
  const bands = {};
  for (const p of active) { const b = p.n >= 100 ? '100+' : String(Math.floor(p.n / 10) * 10) + '-' + String(Math.floor(p.n / 10) * 10 + 9); bands[b] = (bands[b] || 0) + 1; }
  const byId = Object.fromEntries(people.map((p) => [p.id, p]));
  const events = (L.ev || []).filter((e) => days(e.d) <= 30).map((e) => ({ ...e, f: (byId[e.id] || {}).f || 'Unknown', reward: loyReward(e.m), give: !!LOY_GIVE[e.m], given: given[e.id + ':' + e.m] || null }));
  const soon = active.filter((p) => days(p.last) <= 21 && loyNext(p.n) - p.n <= 2).map((p) => ({ f: p.f, n: p.n, next: loyNext(p.n), reward: loyReward(loyNext(p.n)) })).sort((a, b) => (a.next - a.n) - (b.next - b.n)).slice(0, 40);
  const levelUp = active.filter((p) => p.n >= 30 && p.r.length >= 10 && (p.r.split('1').length - 1) / p.r.length >= 0.6 && days(p.last) <= 30)
    .map((p) => ({ f: p.f, n: p.n, l1: Math.round(100 * (p.r.split('1').length - 1) / p.r.length) })).sort((a, b) => b.l1 - a.l1).slice(0, 60);
  const upgrade = active.filter((p) => /CP ?1\b|CP ?2\b|CP1|CP2/i.test(p.pk) && p.n >= 30 && days(p.last) <= 14)
    .map((p) => ({ f: p.f, n: p.n, pk: p.pk })).slice(0, 60);
  const quiet = active.filter((p) => days(p.last) >= 14 && days(p.last) < 120).map((p) => ({ f: p.f, n: p.n, days: days(p.last) })).sort((a, b) => a.days - b.days).slice(0, 60);
  return { at: L.at || null, done: !!L.done, back: L.back, fwd: L.fwd, live: L.live || null, counted: people.length, members: active.length, bands, events, soon, levelUp, upgrade, quiet, milestones: LOY_MILESTONES.map((m) => [m, LOY_REWARD[m]]) };
}

async function handleLoyalty(request, env) {
  const body = await request.json().catch(() => ({}));
  const who = cleanWho(body);
  const key = String(body.id || '').slice(0, 20) + ':' + String(+body.m || 0);
  const given = (await getJSON(env, 'loygiven')) || {};
  if (body.action === 'given') given[key] = { at: Date.now(), by: who };
  else if (body.action === 'undo') delete given[key];
  else return Response.json({ error: 'Unknown action' }, { status: 400 });
  await putJSON(env, 'loygiven', given);
  return Response.json({ ok: true, loyalty: await loyaltyView(env, await getJSON(env, 'memberlist')) });
}

const DEFAULT_WORKSHOPS = [{"id": "ws-2027-01", "at": 0, "by": "Claude", "name": "Find Your Core", "what": "Foundations: where your centre is and how to switch it on", "date": "2027-01-16", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-02", "at": 0, "by": "Claude", "name": "Pilates for a Happy Back", "what": "Back care: neutral spine, gentle strength, moving with confidence", "date": "2027-02-20", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-03", "at": 0, "by": "Claude", "name": "Level Up: Ready for 1.5?", "what": "Level up workshop: what changes at 1.5 and how to know you're ready", "date": "2027-03-20", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-04", "at": 0, "by": "Claude", "name": "Ankles and Feet", "what": "Ankle mobility, foot strength, toe alignment and grip socks", "date": "2027-04-17", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-05", "at": 0, "by": "Claude", "name": "Restore: Myofascial Release", "what": "How Restore works on the equipment and how to use it between classes", "date": "2027-05-15", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-06", "at": 0, "by": "Claude", "name": "Hips and Posture", "what": "Hip mobility and posture for desk-bound bodies", "date": "2027-06-19", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-07", "at": 0, "by": "Claude", "name": "Level Up: Ready for Level 2?", "what": "Level up workshop: Evolution skills, springs and transitions", "date": "2027-07-17", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-08", "at": 0, "by": "Claude", "name": "Shoulders and Upper Back", "what": "Shoulder stability, upper back strength and spinal extension", "date": "2027-08-21", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-09", "at": 0, "by": "Claude", "name": "Spring Tension Explained", "what": "Heavy vs light springs: when to go up, when to go down, and why", "date": "2027-09-18", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-10", "at": 0, "by": "Claude", "name": "Balance and Strength for Every Age", "what": "Standing work on the springboard and chair for balance", "date": "2027-10-16", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-11", "at": 0, "by": "Claude", "name": "Breathing and Stress", "what": "Breath, the nervous system and switching off", "date": "2027-11-20", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}, {"id": "ws-2027-12", "at": 0, "by": "Claude", "name": "Level Up: Mastery Taster", "what": "Level 2.5 skills taster plus a year-in-review member celebration", "date": "2027-12-18", "time": "12:00pm", "owner": "Nichola", "status": "Proposed"}];

// ---------- month calendar: events, campaigns, emails, workshops, holidays and closures ----------
// One overview for the team and instructors. Stored items live in KV 'calendar' ({events, marks});
// workshops and grassroots events come from 'grassroots', studio events from the instructors' 'i_events',
// and Queensland public holidays from the list below (qld.gov.au, checked 9 Dec 2026).
// marks[key] = 'ready' | 'todo' | 'none' overrides the tick or cross on any item.
const QLD_HOLIDAYS = [['2026-12-24', 'Christmas Eve (holiday from 6pm)'], ['2026-12-25', 'Christmas Day'], ['2026-12-26', 'Boxing Day'], ['2026-12-28', 'Boxing Day holiday'],
  ['2027-01-01', "New Year's Day"], ['2027-01-26', 'Australia Day'], ['2027-03-26', 'Good Friday'], ['2027-03-27', 'Day after Good Friday'], ['2027-03-28', 'Easter Sunday'], ['2027-03-29', 'Easter Monday'],
  ['2027-04-26', 'Anzac Day'], ['2027-05-03', 'Labour Day'], ['2027-10-04', "King's Birthday"], ['2027-12-24', 'Christmas Eve (holiday from 6pm)'], ['2027-12-25', 'Christmas Day'], ['2027-12-26', 'Boxing Day'], ['2027-12-27', 'Christmas Day holiday'], ['2027-12-28', 'Boxing Day holiday']];
const WS_AUD = { members: 'active members', prospects: 'prospects', former: 'former members', everyone: 'everyone (members, prospects and former members)', both: 'active members and prospects' };
const WS_EMAIL = { requested: 'approved, Claude is building the email', preview: 'preview ready for Nichola to approve', changes: 'changes requested, Claude is updating the email', approved: 'email approved, Claude is scheduling it in Digital Stack', scheduled: 'scheduled in Digital Stack', sent: 'sent' };
const wsLen = (d) => { const n = parseInt(d, 10); if (!n) return ''; const h = Math.floor(n / 60), m = n % 60; return (h ? h + (h === 1 ? ' hr' : ' hrs') : '') + (h && m ? ' ' : '') + (m ? m + ' min' : ''); };
const CAL_KINDS = ['holiday', 'closed', 'event', 'workshop', 'campaign', 'email', 'social', 'reminder'];
async function calendarView(env) {
  const C = (await getJSON(env, 'calendar')) || { events: [], marks: {} };
  const gr = (await getJSON(env, 'grassroots')) || {};
  const iev = (await getJSON(env, 'i_events')) || [];
  const today = aestDate(Date.now());
  const y = +today.slice(0, 4), m = +today.slice(5, 7);
  const from = today.slice(0, 7) + '-01';
  const to = new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
  const items = [];
  for (const [d, t] of QLD_HOLIDAYS) items.push({ key: 'h:' + d, date: d, title: t, kind: 'holiday', src: 'Queensland public holidays' });
  for (const e of C.events || []) items.push({ key: 'c:' + e.id, date: e.date, end: e.end || '', time: e.time || '', title: e.title, kind: e.kind, status: e.status || '', note: e.note || '', src: 'Calendar' });
  const ws = Array.isArray(gr.workshops) ? gr.workshops : DEFAULT_WORKSHOPS;
  for (const w of ws) if (/^\d{4}-\d{2}-\d{2}$/.test(w.date || '')) {
    const em = w.email || null;
    const ready = em ? em.status === 'scheduled' : (/done/i.test(w.status || '') || (!/approved/i.test(w.status || '') && /confirm|booked|ready|scheduled|live/i.test(w.status || '')));
    const emNote = em ? 'Email to ' + (WS_AUD[em.audience] || em.audience) + ': ' + (WS_EMAIL[em.status] || em.status) + (em.sendAt ? ' (' + em.sendAt + ')' : '') : '';
    items.push({ key: 'w:' + w.id, wid: w.id, date: w.date, time: w.time || '', duration: w.duration || '', title: (w.name || 'Workshop'), kind: 'workshop', status: ready ? 'ready' : 'todo', note: [w.duration ? 'Runs for ' + wsLen(w.duration) : '', w.what, w.status ? 'Status: ' + w.status : '', emNote].filter(Boolean).join('. '), src: 'Retention / Grassroots workshops' });
  }
  for (const g of Array.isArray(gr.events) ? gr.events : []) if (/^\d{4}-\d{2}-\d{2}$/.test(g.date || '')) items.push({ key: 'g:' + g.id, date: g.date, title: g.name || 'Grassroots event', kind: 'event', note: g.notes || '', src: 'Grassroots events' });
  for (const e of Array.isArray(iev) ? iev : []) if (/^\d{4}-\d{2}-\d{2}$/.test(e.date || '')) items.push({ key: 'i:' + e.id, date: e.date, time: e.time || '', title: e.title, kind: 'event', note: e.details || '', src: 'Instructor events' });
  const marks = C.marks || {};
  for (const it of items) { const mk = marks[it.key]; if (mk) it.status = mk === 'none' ? '' : mk; }
  return { from, to, items: items.filter((it) => (it.end || it.date) >= from && it.date <= to).sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || ''))) };
}
// Claude uploads the built email (one JPEG) for a workshop; it then waits on the Month overview for approval.
async function handleWsPreview(request, env, url) {
  const id = String(url.searchParams.get('id') || '');
  const g = (await getJSON(env, 'grassroots')) || {}; const w = (g.workshops || []).find((x) => x.id === id);
  if (!w || !w.email) return Response.json({ error: 'Approve the workshop first' }, { status: 400 });
  const buf = await request.arrayBuffer();
  if (!buf.byteLength || buf.byteLength > 8e6) return Response.json({ error: 'Image missing or too big' }, { status: 400 });
  await env.STUDIO.put('wsimg:' + id, buf);
  Object.assign(w.email, { status: 'preview', img: Date.now(), subject: String(url.searchParams.get('subject') || '').slice(0, 150), sendAt: String(url.searchParams.get('sendAt') || '').slice(0, 40), upd: Date.now() });
  delete w.email.note;
  await putJSON(env, 'grassroots', g);
  return Response.json({ ok: true, calendar: await calendarView(env), grassroots: g });
}
async function handleCalendar(request, env) {
  const body = await request.json().catch(() => ({}));
  const who = cleanWho(body);
  const C = (await getJSON(env, 'calendar')) || { events: [], marks: {} };
  C.events = C.events || []; C.marks = C.marks || {};
  const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  if (body.action === 'add') {
    const title = String(body.title || '').trim().slice(0, 140);
    if (!title || !isDate(body.date)) return Response.json({ error: 'Add what it is and a date' }, { status: 400 });
    C.events.push({ id: crypto.randomUUID(), date: body.date, end: isDate(body.end) && body.end > body.date ? body.end : '', time: String(body.time || '').trim().slice(0, 40), title, kind: CAL_KINDS.includes(body.kind) ? body.kind : 'event', status: ['ready', 'todo'].includes(body.status) ? body.status : '', note: String(body.note || '').trim().slice(0, 400), by: who || 'Someone', at: Date.now() });
  } else if (body.action === 'remove') {
    C.events = C.events.filter((e) => e.id !== String(body.id || ''));
  } else if (body.action === 'mark') {
    const key = String(body.key || '').slice(0, 80);
    if (!key || !['ready', 'todo', 'none'].includes(body.status)) return Response.json({ error: 'Unknown mark' }, { status: 400 });
    C.marks[key] = body.status;
  } else if (body.action === 'move') {
    const key = String(body.key || ''), to = String(body.date || '');
    if (!isDate(to)) return Response.json({ error: 'Pick a date' }, { status: 400 });
    const id = key.slice(2), shift = (from) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);
    const addD = (d, n) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
    if (key.indexOf('c:') === 0) {
      const e = C.events.find((x) => x.id === id); if (!e) return Response.json({ error: 'Not found' }, { status: 404 });
      const n = shift(e.date); if (e.end) e.end = addD(e.end, n); e.date = to; e.movedBy = who; e.movedAt = Date.now();
    } else if (key.indexOf('w:') === 0) {
      const g = (await getJSON(env, 'grassroots')) || {}; if (!Array.isArray(g.workshops)) g.workshops = DEFAULT_WORKSHOPS.slice();
      const w = g.workshops.find((x) => x.id === id); if (!w) return Response.json({ error: 'Not found' }, { status: 404 });
      if (w.email && ['preview', 'scheduled', 'sent'].includes(w.email.status)) w.email.note = 'Date changed from ' + w.date + ' to ' + to + ' after the email was built: the email needs updating';
      w.date = to; w.upd = Date.now(); w.updBy = who;
      await putJSON(env, 'grassroots', g);
    } else if (key.indexOf('i:') === 0) {
      const list = (await getJSON(env, 'i_events')) || []; const e = list.find((x) => x.id === id); if (!e) return Response.json({ error: 'Not found' }, { status: 404 });
      e.date = to; await putJSON(env, 'i_events', list);
    } else return Response.json({ error: 'That one can\'t be moved' }, { status: 400 });
  } else if (body.action === 'wsedit') {
    const g = (await getJSON(env, 'grassroots')) || {}; if (!Array.isArray(g.workshops)) g.workshops = DEFAULT_WORKSHOPS.slice();
    const w = g.workshops.find((x) => x.id === String(body.id || '')); if (!w) return Response.json({ error: 'Not found' }, { status: 404 });
    const time = String(body.time || '').trim().slice(0, 40), dur = String(parseInt(body.duration, 10) || '').slice(0, 4);
    const date = isDate(body.date) ? body.date : w.date;
    const changed = date !== w.date || time !== (w.time || '') || dur !== String(w.duration || '');
    if (changed && w.email && ['preview', 'approved', 'scheduled', 'sent'].includes(w.email.status)) w.email.note = 'Date, time or length changed after the email was built: the email needs updating';
    w.date = date; w.time = time; if (dur) w.duration = dur; else delete w.duration; w.upd = Date.now(); w.updBy = who;
    await putJSON(env, 'grassroots', g);
  } else if (body.action === 'approve' || body.action === 'unapprove') {
    const g = (await getJSON(env, 'grassroots')) || {}; if (!Array.isArray(g.workshops)) g.workshops = DEFAULT_WORKSHOPS.slice();
    const w = g.workshops.find((x) => x.id === String(body.id || '')); if (!w) return Response.json({ error: 'Not found' }, { status: 404 });
    if (body.action === 'approve') {
      const aud = WS_AUD[body.audience] ? body.audience : 'members';
      w.status = 'Approved'; w.approvedBy = who; w.approvedAt = Date.now();
      await wsNewsletterNotice(env, w, who);
      w.email = { audience: aud, status: 'requested', at: Date.now(), by: who };
      const todos = (await getJSON(env, 'todos')) || [];
      if (!todos.some((t) => t.wsEmail === w.id && !t.done)) todos.unshift({ id: crypto.randomUUID(), text: 'Workshop email: ' + (w.name || 'workshop') + ' on ' + w.date + ' to ' + WS_AUD[aud] + '. Claude builds it, Nichola approves the preview', owner: 'Nichola', due: aestDate(Date.now() + 2 * DAY), notes: 'Created when the workshop was approved on the Month overview.', done: false, created: Date.now(), createdBy: who, doneAt: null, doneBy: '', shared: false, high: false, wsEmail: w.id });
      await putJSON(env, 'todos', todos);
    } else { w.status = 'Proposed'; delete w.email; delete w.approvedBy; delete w.approvedAt; }
    w.upd = Date.now(); w.updBy = who;
    await putJSON(env, 'grassroots', g);
  } else if (body.action === 'emailapprove' || body.action === 'emailchanges') {
    const g = (await getJSON(env, 'grassroots')) || {}; const w = (g.workshops || []).find((x) => x.id === String(body.id || ''));
    if (!w || !w.email || w.email.status !== 'preview') return Response.json({ error: 'There is no email preview waiting for that workshop' }, { status: 400 });
    if (body.action === 'emailapprove') { w.email.status = 'approved'; w.email.approvedBy = who; w.email.approvedAt = Date.now(); }
    else { w.email.status = 'changes'; w.email.changes = String(body.note || '').trim().slice(0, 600); w.email.changesBy = who; }
    w.email.upd = Date.now();
    await putJSON(env, 'grassroots', g);
  } else if (body.action === 'emailstatus') {
    const g = (await getJSON(env, 'grassroots')) || {}; const w = (g.workshops || []).find((x) => x.id === String(body.id || ''));
    if (!w || !w.email || !WS_EMAIL[body.status]) return Response.json({ error: 'Not found' }, { status: 404 });
    w.email.status = body.status; w.email.upd = Date.now(); if (body.sendAt) w.email.sendAt = String(body.sendAt).slice(0, 40); delete w.email.note;
    await putJSON(env, 'grassroots', g);
  } else return Response.json({ error: 'Unknown action' }, { status: 400 });
  C.events = C.events.filter((e) => (e.end || e.date) >= aestDate(Date.now() - 400 * DAY)).slice(-500);
  await putJSON(env, 'calendar', C);
  return Response.json({ ok: true, calendar: await calendarView(env), grassroots: (await getJSON(env, 'grassroots')) || {} });
}

// ---------- routes ----------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!env.DASH_PASSCODE || !env.STUDIO) {
      return new Response(pageShell('Setup needed', '<h2>Setup not finished</h2><p>The passcode or storage has not been added in Cloudflare yet.</p>'), { status: 503, headers: { 'content-type': 'text/html;charset=utf-8' } });
    }
    if (url.pathname === '/api/intake' && request.method === 'POST') return handleIntake(request, env);
    if (url.pathname.startsWith('/cal/') && request.method === 'GET') return handleCal(url, env);
    if (url.pathname === '/login' && request.method === 'POST') {
      const form = await request.formData().catch(() => null);
      const given = form ? String(form.get('passcode') || '') : '';
      const ok = safeEqual(await hmacHex(env.DASH_PASSCODE, 'login:' + given), await hmacHex(env.DASH_PASSCODE, 'login:' + env.DASH_PASSCODE));
      if (!ok) return new Response(loginPage('That passcode did not work.'), { status: 401, headers: { 'content-type': 'text/html;charset=utf-8' } });
      const token = await hmacHex(env.DASH_PASSCODE, 'studio-dashboard-v1');
      return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': `sd=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` } });
    }
    if (!(await isSignedIn(request, env))) {
      if (url.pathname.startsWith('/api/')) return Response.json({ error: 'Sign in first' }, { status: 401 });
      return new Response(loginPage(), { status: 200, headers: { 'content-type': 'text/html;charset=utf-8' } });
    }
    if (request.method === 'POST') {
      const origin = request.headers.get('Origin');
      if (origin && new URL(origin).host !== url.host) return Response.json({ error: 'Blocked' }, { status: 403 });
    }
    if (url.pathname === '/api/cr-probe') return handleCrProbe(env, url);
    if (url.pathname === '/api/cr-smstest') return handleCrSmsTest(env, url);
    if (url.pathname === '/instructors' || url.pathname === '/instructors/') {
      return new Response(INSTRUCTOR_HTML, { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } });
    }
    if (url.pathname.startsWith('/api/instructors/')) return handleInstrApi(request, env, url);
    if (url.pathname === '/api/data') {
      const [summary, classes, todos, meta, job, todolog, laze, links, meetings, recurring, checklist, checks, snaps] = await Promise.all(['summary', 'classes', 'todos', 'meta', 'job', 'todolog', 'laze', 'links', 'meetings', 'recurring', 'checklist', 'checks', 'snaps'].map((k) => getJSON(env, k)));
      if (summary) { const mt = movementMtd(snaps, Date.now()); if (mt) { summary.movement = summary.movement || {}; summary.movement.mtd = mt; } }
      const [memberlist, grassroots, mnotices, finance] = await Promise.all(['memberlist', 'grassroots', 'mnotices', 'finance'].map((k) => getJSON(env, k)));
const gr = grassroots || {}; if (!Array.isArray(gr.workshops)) gr.workshops = DEFAULT_WORKSHOPS;
      const loyalty = await loyaltyView(env, memberlist).catch(() => null);
return Response.json({ calendar: await calendarView(env).catch(() => null), newsletter: (await getJSON(env, 'newsletter')) || {}, nlideas: (await getJSON(env, 'nlideas')) || [], loyalty, memberlist, grassroots: gr, mnotices: Array.isArray(mnotices) ? mnotices : [], finance, summary, classes, todos: todos || [], todolog: todolog || [], laze: laze || null, meetings: Array.isArray(meetings) ? meetings : [], recurring: Array.isArray(recurring) ? recurring : [], checklist: await loadChecklist(env), checks: checks || {}, links: Array.isArray(links) ? links : DEFAULT_LINKS, meta: meta || {}, job: job ? { phase: job.phase, page: job.page, idx: job.idx, total: job.cands ? job.cands.length : 0, errors: job.errors || 0 } : null }, { headers: { 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/api/tidy' && request.method === 'POST') return handleTidy(request, env)
    if (url.pathname === '/api/todos' && request.method === 'POST') return handleTodos(request, env);
    if (url.pathname === '/api/nlideas' && request.method === 'POST') return handleNlIdeas(request, env);
if (url.pathname === '/api/grassroots' && request.method === 'POST') return handleGrassroots(request, env);
if (url.pathname === '/api/loyalty' && request.method === 'POST') return handleLoyalty(request, env);
if (url.pathname === '/api/mnotices' && request.method === 'POST') return handleMNotices(request, env);
if (url.pathname === '/api/calendar' && request.method === 'POST') return handleCalendar(request, env);
if (url.pathname === '/api/newsletter' && request.method === 'POST') return handleNewsletter(request, env);
if (url.pathname === '/api/wspreview' && request.method === 'POST') return handleWsPreview(request, env, url);
if (url.pathname === '/api/wsimg' && request.method === 'GET') { const b = await env.STUDIO.get('wsimg:' + (url.searchParams.get('id') || ''), 'arrayBuffer'); return b ? new Response(b, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=60' } }) : new Response('Not found', { status: 404 }); }
    if (url.pathname === '/api/links' && request.method === 'POST') return handleLinks(request, env);
    if (url.pathname === '/api/meetings' && request.method === 'POST') return handleMeetings(request, env);
    if (url.pathname === '/api/recurring' && request.method === 'POST') return handleRecurring(request, env);
    if (url.pathname === '/api/checklist' && request.method === 'POST') return handleChecklist(request, env);
    if (url.pathname === '/api/refresh' && request.method === 'POST') {
      const meta = (await getJSON(env, 'meta')) || {};
      if (meta.lastForce && Date.now() - meta.lastForce < 5 * 60 * 1000) return Response.json({ ok: true, note: 'Already refreshed in the last 5 minutes' });
      meta.lastForce = Date.now();
      await putJSON(env, 'meta', meta);
      ctx.waitUntil(runRefresh(env, { force: true }));
      return Response.json({ ok: true });
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(DASHBOARD_HTML, { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } });
    }
    return new Response('Not found', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => { const now = Date.now(); const h = new Date(now + AEST_OFFSET_MS).getUTCHours(); if (h >= 5) { try { if (await dailyScheduleCheck(env, now)) return; } catch (e) { /* fall through to the normal refresh */ } } try { await runRecurring(env); } catch (e) { /* never block the refresh */ } await runRefresh(env); })());
  },
};

// Exported for the local tests only.
export { loadChecklist, handleInstrApi, instrCompare, parseSheet, normaliseSheetUrl, csvRows, sheetDate, startMins, handleTodos, INSTRUCTOR_HTML, DASHBOARD_HTML, runRefresh, classifyMember, sourceGroup, parseDate, maybeLaze, occurrence, runRecurring, DEFAULT_CHECKLIST, DEFAULT_RECURRING };


