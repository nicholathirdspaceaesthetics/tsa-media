// Third Space Aesthetics dashboard. One Cloudflare Worker, one passcode, storage in KV (binding: STUDIO).
// Secrets needed: DASH_PASSCODE (staff login) and SNAPSHOT_TOKEN (lets the daily Claude update post numbers in).

const PEOPLE = ['Nichola', 'Fernanda', 'Dhara'];
const OWNERS = ['Nichola', 'Fernanda', 'Dhara', 'Team'];
const AEST_MS = 10 * 60 * 60 * 1000; // Queensland: UTC+10, no daylight saving
const SNAP_KINDS = ['money', 'leads', 'members'];

async function getJSON(env, key) {
  const v = await env.STUDIO.get(key);
  if (!v) return null;
  try { return JSON.parse(v); } catch (e) { return null; }
}
async function putJSON(env, key, value) { await env.STUDIO.put(key, JSON.stringify(value)); }
const dateKey = (ms) => new Date((ms === undefined ? Date.now() : ms) + AEST_MS).toISOString().slice(0, 10);
const bad = (msg, status) => Response.json({ error: msg }, { status: status || 400 });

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
  const m = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)ts=([a-f0-9]+)/);
  if (!m || !env.DASH_PASSCODE) return false;
  return safeEqual(m[1], await hmacHex(env.DASH_PASSCODE, 'tsa-dashboard-v1'));
}
const pageShell = (title, body) => `<!doctype html><html lang="en-AU"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>body{font-family:Poppins,system-ui,sans-serif;background:#f5efe4;color:#3a2a22;display:grid;place-items:center;min-height:100vh;margin:0}
.box{background:#fffaf2;border:1px solid #e4d8c4;border-radius:10px;padding:32px;max-width:340px;width:calc(100% - 32px)}
h2{font-weight:500;letter-spacing:.02em;margin:0 0 4px}
input,button{font:inherit;padding:11px 12px;border-radius:6px;border:1px solid #d6c6aa;width:100%;box-sizing:border-box;margin-top:12px}
button{background:#a07a4f;color:#fff;border-color:#a07a4f;cursor:pointer}p{color:#7d6a5a;font-size:14px;margin:0}</style></head>
<body><div class="box">${body}</div></body></html>`;
const loginPage = (msg) => pageShell('Third Space dashboard', `<h2>Third Space</h2><p>Team dashboard</p>${msg ? `<p style="color:#a33;margin-top:10px">${msg}</p>` : ''}
<form method="post" action="/login"><input type="password" name="passcode" placeholder="Passcode" autofocus autocomplete="current-password">
<button type="submit">Open</button></form>`);

// ---------- one-off actions ----------
// ---------- onboarding progress ----------
async function handleOnboard(request, env) {
  const b = await request.json().catch(() => ({}));
  const done = (await getJSON(env, 'onboard')) || {};
  const who = PEOPLE.includes(b.who) ? b.who : '';
  if (b.action === 'get') return Response.json({ done });
  if (!who) return bad('Pick your name first');
  if (b.action === 'tick') {
    const id = String(b.id || '').slice(0, 40); if (!id || id[0] === '_') return bad('Unknown item');
    done[who] = done[who] || {};
    if (done[who][id]) delete done[who][id]; else done[who][id] = Date.now();
  } else if (b.action === 'signoff') {
    if (who !== 'Fernanda') return bad('Only Fernanda can sign off clinical training');
    if (!PEOPLE.includes(b.person)) return bad('Unknown person');
    done._signoff = done._signoff || {};
    done._signoff[b.person] = { by: who, at: Date.now() };
  } else return bad('Unknown action');
  await putJSON(env, 'onboard', done);
  return Response.json({ done });
}

async function handleNlIdeas(request, env) {
  const b = await request.json().catch(() => ({}));
  const who = PEOPLE.includes(b.who) ? b.who : '';
  if (!who) return bad('Pick your name at the top right first');
  let list = (await getJSON(env, 'nlideas')) || [];
  if (b.action === 'add') {
    const text = String(b.text || '').trim().slice(0, 600);
    if (!text) return bad('Type the idea first');
    list.unshift({ id: crypto.randomUUID(), text, by: who, at: Date.now() });
    list = list.slice(0, 100);
  } else if (b.action === 'delete') {
    list = list.filter((x) => x.id !== b.id);
  } else return bad('Unknown action');
  await putJSON(env, 'nlideas', list);
  return Response.json({ nlideas: list });
}

async function handleTodos(request, env) {
  const b = await request.json().catch(() => ({}));
  let list = (await getJSON(env, 'todos')) || [];
  let log = (await getJSON(env, 'todolog')) || [];
  const now = Date.now();
  const who = PEOPLE.includes(b.who) ? b.who : '';
  const note = (action, t, extra) => log.unshift({ at: now, who, action, text: String(t.text || '').slice(0, 120), ...(extra ? { detail: String(extra).slice(0, 300) } : {}) });
  const find = () => list.find((x) => x.id === b.id);
  if (b.action === 'add') {
    const text = String(b.text || '').trim().slice(0, 300);
    if (!text) return bad('Add some text first');
    const t = { id: crypto.randomUUID(), text, owner: OWNERS.includes(b.owner) ? b.owner : 'Team', due: /^\d{4}-\d{2}-\d{2}$/.test(b.due || '') ? b.due : '', notes: String(b.notes || '').trim().slice(0, 1000), done: false, created: now, createdBy: who, doneAt: null, doneBy: '', urgent: !!b.urgent };
    list.unshift(t);
    note('added', t, t.notes ? 'Notes: ' + t.notes : '');
  } else if (b.action === 'donemany') {
    const ids = Array.isArray(b.ids) ? b.ids.slice(0, 200) : []; let n = 0;
    for (const id of ids) { const t = list.find((x) => x.id === id); if (!t || t.done) continue; t.done = true; t.doneAt = now; t.doneBy = who; note('completed', t); n++; }
    if (!n) return bad('Nothing to complete');
  } else if (b.action === 'toggle') {
    const t = find(); if (!t) return bad('Task not found', 404);
    t.done = !t.done; t.doneAt = t.done ? now : null; t.doneBy = t.done ? who : '';
    note(t.done ? 'completed' : 'reopened', t);
  } else if (b.action === 'delete') {
    const t = find(); if (!t) return bad('Task not found', 404);
    list = list.filter((x) => x.id !== b.id); note('removed', t);
  } else if (b.action === 'owner') {
    const t = find();
    if (t && OWNERS.includes(b.owner)) { t.owner = b.owner; note('reassigned', t, 'Now with ' + b.owner); }
  } else if (b.action === 'urgent') {
    const t = find(); if (!t) return bad('Task not found', 404);
    t.urgent = !t.urgent; note(t.urgent ? 'marked urgent' : 'unmarked urgent', t);
  } else if (b.action === 'notes') {
    const t = find(); if (!t) return bad('Task not found', 404);
    t.notes = String(b.notes || '').trim().slice(0, 1000); note('notes updated', t, t.notes);
  } else return bad('Unknown action');
  // keep the done list from growing forever: newest 60 done, all open
  const open = list.filter((x) => !x.done), done = list.filter((x) => x.done).slice(0, 60);
  list = [...open, ...done].sort((a, c) => c.created - a.created);
  log = log.slice(0, 500);
  await putJSON(env, 'todos', list); await putJSON(env, 'todolog', log);
  return Response.json({ todos: list, log });
}

// ---------- member list ----------
async function handleMemberList(request, env) {
  const b = await request.json().catch(() => ({}));
  const now = Date.now();
  const who = PEOPLE.includes(b.who) ? b.who : '';
  const L = (await getJSON(env, 'memberlist')) || {};
  L.members = L.members || []; L.cancels = L.cancels || [];
  if (b.action === 'get') return Response.json({ mlist: L });
  if (!who) return bad('Pick your name at the top right first');
  const TIERS = ['Foundation', 'Renew', 'Elevate', 'Annual'];
  const clean = (v, n) => String(v || '').trim().slice(0, n);
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const tierOf = (v) => TIERS.find((t) => t.toLowerCase() === String(v || '').trim().toLowerCase()) || '';
  const CATS = ['Offer', 'Free', 'Family and friends', 'Black Friday', 'Other'];
  const catOf = (v) => CATS.find((c) => c.toLowerCase() === String(v || '').trim().toLowerCase()) || '';
  const today = new Date(now + 36e6).toISOString().slice(0, 10);
  if (b.action === 'add') {
    const name = clean(b.name, 120), tier = tierOf(b.tier);
    if (!name || !tier) return bad('Add a name and membership');
    if (L.members.some((x) => x.name.toLowerCase() === name.toLowerCase())) return bad(name + ' is already on the list');
    L.members.push({ id: crypto.randomUUID(), name, tier, start: isDate(b.start) ? b.start : today, note: clean(b.note, 200), cat: catOf(b.cat), by: who, at: now });
  } else if (b.action === 'bulk') {
    const lines = String(b.text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 400);
    let added = 0;
    for (const l of lines) {
      const bits = l.split(',').map((s) => s.trim());
      const name = clean(bits[0], 120), tier = tierOf(bits[1]), d = bits[2] || '';
      if (!name || !tier || L.members.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
      let start = '';
      const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(d);
      if (m) start = m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0'); else if (isDate(d)) start = d;
      L.members.push({ id: crypto.randomUUID(), name, tier, start, note: '', by: who, at: now }); added++;
    }
    if (!added) return bad('No new members found. Use: Name, Membership, Start date');
  } else if (b.action === 'cancel') {
    const x = L.members.find((y) => y.id === b.id); if (!x) return bad('Member not found', 404);
    L.members = L.members.filter((y) => y.id !== b.id);
    L.cancels.unshift({ id: x.id, name: x.name, tier: x.tier, start: x.start || '', note: x.note || '', cat: x.cat || '', date: isDate(b.date) ? b.date : today, reason: clean(b.reason, 200), by: who, at: now });
  } else if (b.action === 'addcancel') {
    const name = clean(b.name, 120), tier = tierOf(b.tier);
    if (!name || !tier) return bad('Add a name and membership');
    const x = L.members.find((y) => y.name.toLowerCase() === name.toLowerCase());
    if (x) L.members = L.members.filter((y) => y.id !== x.id);
    L.cancels.unshift({ id: crypto.randomUUID(), name, tier, start: x ? x.start : '', note: '', date: isDate(b.date) ? b.date : today, reason: clean(b.reason, 200), by: who, at: now });
  } else if (b.action === 'undo') {
    const x = L.cancels.find((y) => y.id === b.id); if (!x) return bad('Not found', 404);
    L.cancels = L.cancels.filter((y) => y.id !== b.id);
    L.members.push({ id: x.id, name: x.name, tier: x.tier, start: x.start || '', note: x.note || '', cat: x.cat || '', by: who, at: now });
  } else if (b.action === 'settier') {
    const x = L.members.find((y) => y.id === b.id); if (!x) return bad('Member not found', 404);
    const t = tierOf(b.tier); if (!t) return bad('Pick a membership');
    x.tier = t; if (isDate(b.start)) x.start = b.start;
  } else if (b.action === 'setcat') {
    const x = L.members.find((y) => y.id === b.id); if (!x) return bad('Member not found', 404);
    x.cat = catOf(b.cat);
  } else if (b.action === 'delete') {
    L.members = L.members.filter((y) => y.id !== b.id);
  } else return bad('Unknown action');
  L.cancels = L.cancels.slice(0, 1000);
  await putJSON(env, 'memberlist', L);
  return Response.json({ mlist: L });
}

// ---------- updates page ----------
const SPOT_SVC = ['led', 'needling', 'skin_consult', 'aesthetic_consult', 'glassifier'];
async function handleSpots(request, env) {
  const b = await request.json().catch(() => ({}));
  let list = (await getJSON(env, 'spots')) || [];
  if (b.action === 'get') return Response.json({ spots: list.slice(0, 40), today: dateKey() });
  const now = Date.now();
  const clean = (v, n) => String(v || '').trim().slice(0, n);
  if (b.action === 'mark') {
    const o = list.find((x) => x.id === b.id);
    if (!o) return bad('Spot not found');
    if (!['posted', 'expired', 'failed'].includes(b.status)) return bad('Unknown status');
    if (b.kind === 'taken') { o.taken = b.status; o.takenDetail = clean(b.detail, 300); o.takenDoneAt = now; }
    else { o.status = b.status; o.detail = clean(b.detail, 300); o.doneAt = now; }
  } else {
    const who = PEOPLE.includes(b.who) ? b.who : '';
    if (!who) return bad('Pick your name at the top right first');
    if (b.action === 'add') {
      if (!SPOT_SVC.includes(b.service)) return bad('Choose the appointment type');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return bad('Choose the day');
      if (b.date < dateKey()) return bad('That day has already passed');
      if (!/^\d{2}:\d{2}$/.test(b.time || '')) return bad('Choose the time');
      list.unshift({ id: crypto.randomUUID().slice(0, 8), service: b.service, date: b.date, time: b.time, note: clean(b.note, 200), status: 'queued', by: who, at: now });
      list = list.slice(0, 60);
    } else if (b.action === 'taken') {
      const o = list.find((x) => x.id === b.id);
      if (!o) return bad('Spot not found');
      if (o.status === 'queued') { o.status = 'cancelled'; o.detail = 'Booked before the story went out'; o.cancelledBy = who; o.doneAt = now; }
      else if (o.status === 'posted' && !o.taken) { o.taken = 'queued'; o.takenBy = who; o.takenAt = now; }
      else return bad('This spot has already been updated');
    } else if (b.action === 'cancel') {
      const o = list.find((x) => x.id === b.id);
      if (!o) return bad('Spot not found');
      if (o.status !== 'queued') return bad('That story has already gone out');
      o.status = 'cancelled'; o.cancelledBy = who; o.doneAt = now;
    } else return bad('Unknown action');
  }
  await putJSON(env, 'spots', list);
  return Response.json({ spots: list.slice(0, 40), today: dateKey() });
}

const STOCK_SEED = ['UltraCleanse', 'BioCleanse', 'MicroPolish', 'Vitamin B', 'Effica C', 'Hyalavive', 'PressPause', 'Ultimate A', 'HydroLock', 'ReClaim', 'ÜberZinc', 'A-Z Kit'];
function stkNorm(s) { return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); }
async function stockSync(env, force) {
  const S0 = await getJSON(env, 'stock');
  if (!S0 || !S0.items) return { ok: false, error: 'No stock list yet' };
  const now = Date.now();
  if (!force && S0.syncAt && now - S0.syncAt < 50 * 60000) return { ok: true, skipped: true };
  const ds = (ms) => new Date(ms + 36e6).toISOString().slice(0, 10);
  const lines = [], errs = [];
  for (const day of [ds(now - 86400000), ds(now)]) {
    const rep = await eodFromReport(env, day, !!force && day === ds(now)).catch((e) => ({ ok: false, error: String(e) }));
    if (!rep || !rep.ok) { errs.push(day + ': ' + String((rep && rep.error) || 'failed').slice(0, 120)); continue; }
    rep.lines.forEach((l) => { if (l.kind === 'retail') lines.push(l); });
  }
  const S = (await getJSON(env, 'stock')) || S0;
  S.seen = S.seen || []; S.unmatched = S.unmatched || {}; S.log = S.log || [];
  if (!S.syncFrom) S.syncFrom = now;
  let n = 0;
  for (const l of lines) {
    if (l.at < S.syncFrom) continue;
    const key = [l.at, stkNorm(l.client), stkNorm(l.item), l.qty, l.amount].join('|');
    if (S.seen.includes(key)) continue;
    S.seen.push(key);
    const nm = stkNorm(l.item); let best = null;
    for (const it of S.items) { const sn = stkNorm(it.name); if (sn && nm && (nm.includes(sn) || sn.includes(nm)) && (!best || sn.length > stkNorm(best.name).length)) best = it; }
    if (!best) { S.unmatched[l.item] = (S.unmatched[l.item] || 0) + (l.qty || 1); continue; }
    if (best.qty == null || (best.countedTs && l.at < best.countedTs)) continue;
    best.qty = Math.max(0, best.qty - (l.qty || 1)); n++;
    S.log.unshift({ at: now, who: 'Momence', text: best.name + ' sold in Momence x' + (l.qty || 1) + (l.client ? ' (' + l.client + ')' : '') + ' = ' + best.qty });
  }
  S.seen = S.seen.slice(-800); S.log = S.log.slice(0, 300); S.syncAt = now; S.syncErr = errs.join('; ');
  await putJSON(env, 'stock', S);
  return { ok: true, n, errs };
}
// ---------- online store orders -> dashboard task + Synergie order ----------
// Momence lists online-store purchases as product sales with no "sold by" staff member.
async function onlineOrders(env, force) {
  const st = (await getJSON(env, 'online_orders')) || {};
  const now = Date.now();
  if (!st.from) { st.from = now; st.seen = []; st.at = now; await putJSON(env, 'online_orders', st); return { ok: true, started: true }; }
  if (!force && st.at && now - st.at < 15 * 60000) return { ok: true, skipped: true };
  const ds = (ms) => new Date(ms + 36e6).toISOString().slice(0, 10);
  const lines = [], errs = [];
  for (const day of [ds(now - 86400000), ds(now)]) {
    const rep = await eodFromReport(env, day, false).catch((e) => ({ ok: false, error: String(e) }));
    if (!rep || !rep.ok) { errs.push(day + ': ' + String((rep && rep.error) || 'failed').slice(0, 120)); continue; }
    rep.lines.forEach((l) => { if (l.kind === 'retail' && !String(l.soldBy || '').trim() && l.at >= st.from && !/fail|refund|cancel/i.test(l.status || '')) lines.push(l); });
  }
  st.seen = st.seen || [];
  const fresh = lines.filter((l) => !st.seen.includes([l.at, stkNorm(l.client), stkNorm(l.item), l.qty, l.amount].join('|')));
  if (fresh.length) {
    let todos = (await getJSON(env, 'todos')) || [], log = (await getJSON(env, 'todolog')) || [], syn = (await getJSON(env, 'synergie')) || [];
    const stock = (await getJSON(env, 'stock')) || { items: [] };
    for (const l of fresh) {
      st.seen.push([l.at, stkNorm(l.client), stkNorm(l.item), l.qty, l.amount].join('|'));
      const item = String(l.item || '').trim() || 'Online purchase', qty = l.qty || 1, client = String(l.client || 'Unknown client').trim();
      const service = /\bled\b|month of|session|consult|voucher|gift card/i.test(item) && !/kit|pack/i.test(item);
      const nm = stkNorm(item); let best = null;
      for (const it of (stock.items || [])) { const sn = stkNorm(it.name); if (sn && nm && (nm.includes(sn) || sn.includes(nm)) && (!best || sn.length > stkNorm(best.name).length)) best = it; }
      const shelf = best ? (best.qty == null ? 'Shelf count not set for ' + best.name + '.' : best.name + ': ' + best.qty + ' on the shelf after this sale.') : 'Not on the Synergie stock list.';
      const text = (service ? 'Online purchase: ' : 'Online order: ') + item + (qty > 1 ? ' x' + qty : '') + ' for ' + client + (service ? '. Set it up for them' : '. Check stock or order it');
      const notes = 'Bought in the online store on ' + new Date(l.at + 36e6).toISOString().slice(0, 10) + ' for ' + money2s(l.amount) + ', paid by ' + (l.method || 'card') + '. ' +
        (service ? 'This one is a service or gift, not stock: make sure it is set up in Momence and the client (or gift recipient) knows how to book.' :
          shelf + ' If it is on the shelf, put it aside with their name and tick Collected in Synergie orders when they pick it up. If not, order it, tick Ordered, add the date received when it lands and let them know. Pre-orders usually take 3 to 4 business days.');
      const t = { id: crypto.randomUUID(), text: text.slice(0, 300), owner: 'Team', due: dateKey(), notes: notes.slice(0, 1000), done: false, created: now, createdBy: 'Online store', doneAt: null, doneBy: '', urgent: false };
      todos.unshift(t);
      log.unshift({ at: now, who: 'Online store', action: 'added', text: t.text.slice(0, 120), detail: ('Notes: ' + t.notes).slice(0, 300) });
      if (!service) syn.unshift({ id: crypto.randomUUID(), staff: 'Online store', client, product: item + (qty > 1 ? ' x' + qty : ''), paid: true, ordered: '', src: 'online', collected: '', received: '', at: now, by: 'Online store' });
    }
    await putJSON(env, 'todos', todos); await putJSON(env, 'todolog', log.slice(0, 500)); await putJSON(env, 'synergie', syn.slice(0, 500));
  }
  st.seen = st.seen.slice(-500); st.at = now; st.err = errs.join('; '); st.last = fresh.length;
  await putJSON(env, 'online_orders', st);
  return { ok: true, n: fresh.length, errs };
}
function money2s(n) { return '$' + (Number(n) || 0).toFixed(2); }

async function handleStock(request, env) {
  const b = await request.json().catch(() => ({}));
  const S = (await getJSON(env, 'stock')) || { items: STOCK_SEED.map((n) => ({ id: crypto.randomUUID(), name: n, qty: null, min: 1 })), log: [] };
  S.items = S.items || []; S.log = S.log || [];
  if (b.action && b.action !== 'get') {
    const who = PEOPLE.includes(b.who) ? b.who : '';
    if (!who) return bad('Pick your name at the top right first');
    const num = (v) => { if (v === '' || v == null) return null; const n = Math.round(Number(v)); return isFinite(n) && n >= 0 ? n : null; };
    const now = Date.now(), today = new Date(now + 36e6).toISOString().slice(0, 10);
    const log = (t) => S.log.unshift({ at: now, who, text: t });
    const it = S.items.find((x) => x.id === b.id);
    if (b.action === 'sync') { if (!(await getJSON(env, 'stock'))) await putJSON(env, 'stock', S); await stockSync(env, true); await onlineOrders(env, true).catch(() => null); return Response.json({ stock: await getJSON(env, 'stock') }); }
    if (b.action === 'clearun') { if (S.unmatched) delete S.unmatched[b.name]; await putJSON(env, 'stock', S); return Response.json({ stock: S }); }
    if (b.action === 'add') {
      const name = String(b.name || '').trim().slice(0, 80);
      if (!name) return bad('Add a product name');
      if (S.items.some((x) => x.name.toLowerCase() === name.toLowerCase())) return bad(name + ' is already on the list');
      S.items.push({ id: crypto.randomUUID(), name, qty: num(b.qty), min: 1, countedTs: now }); log('Added ' + name);
    } else if (b.action === 'orderall') {
      (Array.isArray(b.items) ? b.items : []).forEach((o) => { const x = S.items.find((y) => y.id === o.id); if (x) { x.orderedAt = today; x.orderedBy = who; x.orderQty = Math.max(1, num(o.n) || 1); log(x.name + ' ordered x' + x.orderQty); } });
    } else if (!it) return bad('Product not found', 404);
    else if (b.action === 'set') { it.qty = num(b.qty); it.countedAt = today; it.countedTs = now; log(it.name + ' counted: ' + it.qty); }
    else if (b.action === 'adj') { const d = Math.round(Number(b.delta)) || 0; it.qty = Math.max(0, (it.qty || 0) + d); log(it.name + ' ' + (d > 0 ? '+' : '') + d + ' = ' + it.qty); }
    else if (b.action === 'min') { it.min = Math.max(1, num(b.min) || 1); }
    else if (b.action === 'received') { const n = num(b.n) == null ? (it.orderQty || 0) : num(b.n); it.qty = (it.qty || 0) + n; it.orderedAt = ''; log(it.name + ' received x' + n + ' = ' + it.qty); }
    else if (b.action === 'del') { S.items = S.items.filter((x) => x.id !== b.id); log('Removed ' + it.name); }
    else return bad('Unknown action');
    S.log = S.log.slice(0, 300);
    await putJSON(env, 'stock', S);
  }
  return Response.json({ stock: S });
}
async function handleSynergie(request, env) {
  const b = await request.json().catch(() => ({}));
  let list = (await getJSON(env, 'synergie')) || [];
  if (b.action === 'get') return Response.json({ orders: list });
  const who = PEOPLE.includes(b.who) ? b.who : '';
  if (!who) return bad('Pick your name at the top right first');
  const clean = (v, n) => String(v || '').trim().slice(0, n);
  const isD = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const now = Date.now();
  if (b.action === 'add') {
    const o = { id: crypto.randomUUID(), staff: PEOPLE.includes(b.staff) ? b.staff : who, client: clean(b.client, 120), product: clean(b.product, 200), paid: !!b.paid, ordered: b.pending ? '' : isD(b.ordered) ? b.ordered : dateKey(), src: b.pending ? 'member' : '', collected: '', received: isD(b.received) ? b.received : '', by: who, at: now };
    if (!o.client || !o.product) return bad('Add the client name and the product');
    list.unshift(o); list = list.slice(0, 500);
  } else if (b.action === 'update') {
    const o = list.find((x) => x.id === b.id);
    if (!o) return bad('Order not found');
    if ('paid' in b) o.paid = !!b.paid;
    if ('received' in b) o.received = isD(b.received) ? b.received : '';
    if ('collected' in b) o.collected = isD(b.collected) ? b.collected : '';
    if ('ordered' in b && isD(b.ordered)) o.ordered = b.ordered;
    o.updatedBy = who; o.updatedAt = now;
  } else if (b.action === 'orderedmany') {
    const ids = Array.isArray(b.ids) ? b.ids : [];
    const d = isD(b.ordered) ? b.ordered : dateKey();
    list.forEach((x) => { if (ids.includes(x.id) && !x.ordered) { x.ordered = d; x.updatedBy = who; x.updatedAt = now; } });
  } else if (b.action === 'delete') {
    list = list.filter((x) => x.id !== b.id);
  } else return bad('Unknown action');
  await putJSON(env, 'synergie', list);
  return Response.json({ orders: list });
}

// ---------- Month overview: events, campaigns, closures and reminders (offers live in 'updates') ----------
async function handleTsaCalendar(request, env) {
  const b = await request.json().catch(() => ({}));
  const who = PEOPLE.includes(b.who) ? b.who : '';
  if (!who) return bad('Pick your name at the top right first');
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const clean = (v, n) => String(v || '').trim().slice(0, n);
  const KINDS = ['event', 'campaign', 'closed', 'reminder'];
  let L = (await getJSON(env, 'tsa_calendar')) || [];
  if (b.action === 'add' || b.action === 'edit') {
    const title = clean(b.title, 140);
    if (!title || !isDate(b.date)) return bad('Add what it is and a date');
    const f = { date: b.date, end: isDate(b.end) && b.end > b.date ? b.end : '', time: clean(b.time, 40), title, kind: KINDS.includes(b.kind) ? b.kind : 'event', note: clean(b.note, 400) };
    if (b.action === 'add') L.push(Object.assign({ id: crypto.randomUUID(), by: who, at: Date.now() }, f));
    else { const e = L.find((x) => x.id === String(b.id || '')); if (!e) return bad('Not found', 404); Object.assign(e, f, { editedBy: who, editedAt: Date.now() }); }
  } else if (b.action === 'remove') {
    L = L.filter((x) => x.id !== String(b.id || ''));
  } else return bad('Unknown action');
  L = L.filter((e) => (e.end || e.date) >= dateKey(Date.now() - 400 * 864e5)).sort((a, c) => a.date.localeCompare(c.date)).slice(-500);
  await putJSON(env, 'tsa_calendar', L);
  return Response.json({ ok: true, cal: L });
}

async function handleUpdates(request, env) {
  const b = await request.json().catch(() => ({}));
  const now = Date.now();
  const who = PEOPLE.includes(b.who) ? b.who : '';
  const u = (await getJSON(env, 'updates')) || {};
  u.news = u.news || []; u.staff = u.staff || []; u.links = u.links || []; u.sale = u.sale || null; u.offers = u.offers || []; u.notes = u.notes || []; u.referrals = u.referrals || []; u.log = u.log || [];
  if (b.action === 'get') return Response.json({ updates: u });
  if (!who) return bad('Pick your name at the top right first');
  const clean = (v, n) => String(v || '').trim().slice(0, n);
  const LISTS = ['news', 'staff', 'links', 'offers', 'notes', 'referrals'];
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const findAny = (id) => { for (const k of LISTS) { const x = u[k].find((y) => y.id === id); if (x) return [k, x]; } return [null, null]; };
  const log = (action, text) => { u.log.unshift({ at: now, who, action, text: String(text || '').slice(0, 120) }); u.log = u.log.slice(0, 300); };
  if (b.action === 'add') {
    const key = LISTS.includes(b.list) ? b.list : '';
    if (!key) return bad('Unknown list');
    const item = { id: crypto.randomUUID(), text: clean(b.text, 600), by: who, at: now };
    if (key === 'links') {
      item.url = clean(b.url, 500);
      if (!/^https?:\/\//i.test(item.url)) return bad('Links must start with https://');
      if (!item.text) item.text = item.url;
    } else if (!item.text) return bad('Add some text first');
    if (key === 'referrals') { item.member = clean(b.member || b.text, 120); item.text = item.member; item.refs = [clean(b.r1, 120), clean(b.r2, 120), clean(b.r3, 120)]; }
    if (key === 'offers' || key === 'notes' || key === 'links') item.until = isDate(b.until) ? b.until : '';
    if (key === 'offers' && isDate(b.from)) item.from = b.from;
    if (key === 'notes') { item.needAck = !!b.needAck; item.pinned = !!b.pinned; item.acks = {}; }
    u[key].unshift(item); u[key] = u[key].slice(0, 100);
    if (key === 'notes' || key === 'offers') log('posted ' + (key === 'notes' ? 'a notice' : 'an offer'), item.text);
  } else if (b.action === 'delete') {
    const [, x] = findAny(b.id); if (x && (x.text)) log('removed', x.text);
    LISTS.forEach((k) => { u[k] = u[k].filter((y) => y.id !== b.id); });
  } else if (b.action === 'edit') {
    const [k, x] = findAny(b.id); if (!x) return bad('Not found', 404);
    const text = clean(b.text, 600); if (!text) return bad('Add some text first');
    x.text = text; if (k === 'offers' || k === 'notes' || k === 'links') x.until = isDate(b.until) ? b.until : '';
    if (k === 'offers' && 'from' in b) { if (isDate(b.from)) x.from = b.from; else delete x.from; }
    if (k === 'notes' && 'needAck' in b) x.needAck = !!b.needAck;
    x.editedBy = who; x.editedAt = now; log('edited', text);
  } else if (b.action === 'pin' || b.action === 'archive') {
    const [k, x] = findAny(b.id); if (!x || k !== 'notes') return bad('Not found', 404);
    const f = b.action === 'pin' ? 'pinned' : 'archived'; x[f] = !x[f]; x[f + 'By'] = who; x[f + 'At'] = now;
    log((x[f] ? '' : 'un') + (b.action === 'pin' ? 'pinned' : 'archived'), x.text);
  } else if (b.action === 'ack') {
    const [k, x] = findAny(b.id); if (!x || k !== 'notes') return bad('Not found', 404);
    x.acks = x.acks || {}; if (!x.acks[who]) { x.acks[who] = now; log('acknowledged', x.text); }
  } else if (b.action === 'refs') {
    const r = u.referrals.find((x) => x.id === b.id);
    if (!r) return bad('Referral not found');
    r.refs = [clean(b.r1, 120), clean(b.r2, 120), clean(b.r3, 120)]; r.updatedBy = who; r.updatedAt = now;
  } else if (b.action === 'sale') {
    const title = clean(b.title, 200);
    u.sale = title ? { title, details: clean(b.details, 800), until: isDate(b.until) ? b.until : '', by: who, at: now } : null;
    log(title ? 'set the current offer' : 'cleared the current offer', title);
  } else return bad('Unknown action');
  await putJSON(env, 'updates', u);
  return Response.json({ updates: u });
}

// ---------- repeating checklist ----------
// item: { id, text, owner, freq: 'weekly'|'monthly', days: [0-6, 0=Sun], dom: 1-31, note }
function dueOn(item, dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  if (item.freq === 'monthly') return d.getUTCDate() === item.dom;
  return (item.days || []).includes(d.getUTCDay());
}
async function handleChecklist(request, env) {
  const b = await request.json().catch(() => ({}));
  let list = (await getJSON(env, 'checklist')) || [];
  let checks = (await getJSON(env, 'checks')) || {};
  let log = (await getJSON(env, 'checklog')) || [];
  const now = Date.now();
  const who = PEOPLE.includes(b.who) ? b.who : '';
  if (b.action === 'add' || b.action === 'update') {
    const text = String(b.text || '').trim().slice(0, 200);
    if (!text) return bad('Add some text first');
    const item = {
      id: b.action === 'add' ? crypto.randomUUID() : String(b.id || ''), text,
      owner: OWNERS.includes(b.owner) ? b.owner : 'Team',
      freq: b.freq === 'monthly' ? 'monthly' : 'weekly',
      days: [...new Set((Array.isArray(b.days) ? b.days : []).map(Number).filter((n) => n >= 0 && n <= 6))].sort(),
      dom: Math.min(31, Math.max(1, parseInt(b.dom, 10) || 1)),
      note: String(b.note || '').trim().slice(0, 500),
    };
    if (item.freq === 'weekly' && !item.days.length) return bad('Pick at least one day');
    if (b.action === 'add') list.push(item);
    else { const i = list.findIndex((x) => x.id === item.id); if (i < 0) return bad('Item not found', 404); list[i] = item; }
    log.unshift({ at: now, who, action: b.action === 'add' ? 'added to checklist' : 'checklist item edited', text: text.slice(0, 120) });
  } else if (b.action === 'delete') {
    const it = list.find((x) => x.id === b.id); if (!it) return bad('Item not found', 404);
    list = list.filter((x) => x.id !== b.id);
    log.unshift({ at: now, who, action: 'removed from checklist', text: it.text.slice(0, 120) });
  } else if (b.action === 'note') {
    const it = list.find((x) => x.id === b.id);
    if (!it || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return bad('Item not found', 404);
    checks[b.date] = checks[b.date] || {};
    const ntext = String(b.text || '').trim().slice(0, 300);
    if (ntext) checks[b.date]['_n_' + it.id] = { text: ntext, by: who, at: now }; else delete checks[b.date]['_n_' + it.id];
    log.unshift({ at: now, who, action: ntext ? 'note added' : 'note removed', text: it.text.slice(0, 120) + (ntext ? ': ' + ntext : '') });
  } else if (b.action === 'tickmany') {
    const items = Array.isArray(b.items) ? b.items.slice(0, 200) : []; let n = 0;
    for (const x of items) {
      const it = list.find((y) => y.id === x.id);
      if (!it || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(x.date || '')) continue;
      checks[x.date] = checks[x.date] || {};
      if (checks[x.date][it.id]) continue;
      checks[x.date][it.id] = { by: who, at: now }; log.unshift({ at: now, who, action: 'ticked', text: it.text.slice(0, 120) }); n++;
    }
    if (!n) return bad('Nothing to tick');
  } else if (b.action === 'tick') {
    const it = list.find((x) => x.id === b.id);
    if (!it || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return bad('Item not found', 404);
    checks[b.date] = checks[b.date] || {};
    if (checks[b.date][it.id]) { delete checks[b.date][it.id]; log.unshift({ at: now, who, action: 'unticked', text: it.text.slice(0, 120) }); }
    else { checks[b.date][it.id] = { by: who, at: now }; log.unshift({ at: now, who, action: 'ticked', text: it.text.slice(0, 120) }); }
    const keep = Object.keys(checks).sort().slice(-60);
    checks = Object.fromEntries(keep.map((k) => [k, checks[k]]));
  } else return bad('Unknown action');
  log = log.slice(0, 500);
  await putJSON(env, 'checklist', list); await putJSON(env, 'checks', checks); await putJSON(env, 'checklog', log);
  return Response.json({ checklist: list, checks, checklog: log });
}

// ---------- numbers pushed in by the daily Claude update ----------
const TASK_PATHS = ['/api/spots', '/api/website', '/api/snapshot-task']; async function taskAllowed(request, env, url) { const k = String(request.headers.get('x-task-key') || ''); if (!env.TASK_KEY || !k || request.method !== 'POST' || !TASK_PATHS.includes(url.pathname)) return false; return safeEqual(await hmacHex(env.DASH_PASSCODE, 'task:' + k), await hmacHex(env.DASH_PASSCODE, 'task:' + env.TASK_KEY)); } async function handleSnapshot(request, env) {
  const auth = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!env.SNAPSHOT_TOKEN || !auth || !safeEqual(auth, env.SNAPSHOT_TOKEN)) return bad('Not allowed', 401);
  const text = await request.text();
  if (text.length > 30000) return bad('Too large', 413);
  let b; try { b = JSON.parse(text); } catch (e) { return bad('Bad JSON'); }
  if (!SNAP_KINDS.includes(b.kind) || typeof b.data !== 'object' || !b.data) return bad('Unknown kind');
  await putJSON(env, 'snap_' + b.kind, { ...b.data, updated: Date.now() });
  return Response.json({ ok: true, kind: b.kind });
}

// ---------- Meta ads (hourly) ----------
// Needs a read-only Meta access key saved as the secret META_TOKEN. Without it this does nothing.
async function refreshMeta(env) {
  if (!env.META_TOKEN) return;
  const acct = env.META_AD_ACCOUNT || '4522815954661585';
  const ver = env.META_API_VERSION || 'v23.0';
  const base = 'https://graph.facebook.com/' + ver + '/act_' + acct;
  const hdr = { headers: { Authorization: 'Bearer ' + env.META_TOKEN } };
  try {
    const r = await fetch(base + '/insights?level=campaign&date_preset=last_7d&limit=50&fields=campaign_id,campaign_name,spend,actions', hdr);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) {
      await putJSON(env, 'meta_err', { at: Date.now(), status: r.status, msg: String((j.error && j.error.message) || 'Meta request failed').slice(0, 300) });
      return;
    }
    const statuses = {};
    const s = await fetch(base + '/campaigns?limit=100&fields=id,effective_status', hdr).then((x) => x.json()).catch(() => ({}));
    (s.data || []).forEach((c) => { statuses[c.id] = c.effective_status; });
    const leadsOf = (acts) => {
      const a = acts || [];
      const pick = (t) => { const f = a.find((x) => x.action_type === t); return f ? Number(f.value) || 0 : null; };
      const v = pick('lead');
      return v !== null ? v : (pick('onsite_conversion.lead_grouped') || 0);
    };
    let spend = 0, leads = 0;
    const campaigns = (j.data || []).map((c) => {
      const sp = Number(c.spend) || 0, ld = leadsOf(c.actions);
      spend += sp; leads += ld;
      return { name: c.campaign_name, status: statuses[c.campaign_id] || '', spend: Math.round(sp * 100) / 100, leads: ld, cpl: ld ? Math.round((sp / ld) * 100) / 100 : null };
    }).sort((a, b) => b.spend - a.spend);
    await putJSON(env, 'snap_leads', {
      spend: Math.round(spend * 100) / 100, leads, cpl: leads ? Math.round((spend / leads) * 100) / 100 : null,
      windowLabel: 'last 7 days', campaigns, source: 'Meta (hourly)', updated: Date.now()
    });
    await putJSON(env, 'meta_err', null);
  } catch (e) {
    await putJSON(env, 'meta_err', { at: Date.now(), status: 0, msg: String(e && e.message || e).slice(0, 300) });
  }
}

// ---------- the page ----------
const DASHBOARD_HTML = String.raw`<!doctype html><html lang="en-AU"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Third Space dashboard</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Poppins:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
:root{--cream:#f5efe4;--card:#fffaf2;--choc:#3a2a22;--bronze:#694927;--brand:#694927;--line:#e4d8c4;--mute:#7d6a5a;--good:#5d7a4a;--warn:#b07a2a;--bad:#a64a3a}
*{box-sizing:border-box}body{margin:0;font-family:Poppins,system-ui,sans-serif;background:var(--cream);color:var(--choc);font-size:14px;line-height:1.5}
header{padding:14px 20px 0;max-width:1240px;margin:0 auto}
h1{font-size:20px;font-weight:500;letter-spacing:.04em;margin:0}
.sub{color:var(--mute);font-size:12px;margin-top:2px}
.bar{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:14px;border-bottom:1px solid var(--line);padding-bottom:0}
.tab{background:none;border:0;border-bottom:2px solid transparent;padding:8px 12px;font:inherit;color:var(--mute);cursor:pointer}
.tab.on{color:var(--choc);border-bottom-color:var(--bronze);font-weight:500}
.who{margin-left:auto;font-size:12px;color:var(--mute)}
.who select{font:inherit;padding:4px 6px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--choc)}
main{max-width:1240px;margin:0 auto;padding:14px 20px 120px}
.grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(280px,1fr))}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px}
.card h2{font-size:12px;font-weight:500;letter-spacing:.1em;text-transform:uppercase;color:var(--bronze);margin:0 0 10px}
.big{font-size:28px;font-weight:300}.big.blank{color:#c9bba4}
.note{color:var(--mute);font-size:12px;margin-top:6px}
.row{display:flex;gap:10px;align-items:flex-start;padding:7px 0;border-top:1px solid var(--line)}
.row:first-of-type{border-top:0}
.row input[type=checkbox]{margin-top:4px;accent-color:var(--bronze);width:16px;height:16px;flex:none}
.row .t{flex:1}.row .t small{display:block;color:var(--mute);font-size:12px}
.done .t span{text-decoration:line-through;color:#a99985}
.pill{font-size:11px;border:1px solid var(--line);border-radius:20px;padding:1px 8px;color:var(--mute);white-space:nowrap}
.pill.late{border-color:var(--bad);color:var(--bad)}
.kv{display:flex;justify-content:space-between;padding:5px 0;border-top:1px solid var(--line)}.kv:first-of-type{border-top:0}
.kv b{font-weight:500}
a.btn{display:inline-block;text-decoration:none;margin-top:8px}
.btn{font:inherit;padding:8px 14px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;cursor:pointer}
.g{color:var(--good)}.a{color:var(--warn)}.r{color:var(--bad)}
form.add{display:grid;gap:8px;grid-template-columns:1fr}
@media(min-width:640px){form.add.wide{grid-template-columns:2fr 1fr 1fr}}
input[type=text],input[type=date],input[type=number],select,textarea{font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:#fff;color:var(--choc);width:100%}
button.b{font:inherit;padding:8px 14px;border-radius:6px;border:1px solid var(--bronze);background:var(--bronze);color:#fff;cursor:pointer}
button.b.ghost{background:none;color:var(--bronze)}button.b.sm{padding:3px 9px;font-size:12px}
.days label{margin-right:10px;font-size:13px;white-space:nowrap}
.prog{height:4px;background:var(--line);border-radius:3px;margin:6px 0 2px}.prog i{display:block;height:4px;background:var(--bronze);border-radius:3px}
.empty{color:var(--mute);font-size:13px;padding:6px 0}
.hide{display:none}
.mhd,.mrow{display:grid;grid-template-columns:1.5fr 1fr 1fr .9fr;gap:6px;padding:6px 0;border-top:1px solid var(--line);align-items:baseline}
.mhd{font-size:11px;color:var(--mute);text-transform:uppercase;letter-spacing:.06em;border-top:0}
.mrow b{font-weight:500}.pv{color:var(--mute)}.ch{text-align:right;font-size:12px;color:var(--mute)}.ch.g{color:var(--good)}.ch.r{color:var(--bad)}
.mhd span:nth-child(n+2){text-align:left}.mhd span:last-child{text-align:right}
.mepick{display:flex;gap:8px;align-items:center;margin-bottom:14px;flex-wrap:wrap}.mepick select{width:auto;min-width:190px}.mepick .btn{padding:7px 12px}.mepick .btn[disabled]{opacity:.4;cursor:default}
.m360{border-collapse:collapse;min-width:930px;width:100%;font-size:13px}.m360 th,.m360 td{padding:5px 5px;border-top:1px solid var(--line);white-space:nowrap;text-align:right}
.m360 th{font-size:11px;color:var(--mute);text-transform:uppercase;letter-spacing:.06em;font-weight:500;border-top:0;position:sticky;top:0;background:var(--card)}
.m360 th:first-child,.m360 td:first-child{text-align:left;position:sticky;left:0;background:var(--card);min-width:178px;max-width:178px;white-space:normal;z-index:1}
.m360 td.src{text-align:left;color:var(--mute);font-size:11px;min-width:84px}.m360 th.src{text-align:left}
.m360 tr.sec td{background:#efe5d3;color:var(--bronze);font-weight:500;letter-spacing:.1em;font-size:11px;text-transform:uppercase;border-top:1px solid var(--line)}
.m360 td.tot,.m360 th.tot{background:#f6efe2;font-weight:500}.m360 td.g{color:var(--good);font-weight:500}.m360 td.r{color:var(--bad);font-weight:500}.m360 td.na{color:#c9bba4}
.m360 input.mi{width:74px;font:inherit;text-align:right;padding:3px 6px;border:1px solid var(--line);border-radius:5px;background:#fff;color:#1f5fbf}.m360 input.mi:focus{outline:2px solid #1f5fbf55}
.m360 td.cur{box-shadow:inset 0 0 0 1px var(--bronze)}
.tw{overflow-x:auto}.trend{border-collapse:collapse;width:100%;min-width:540px}.trend th,.trend td{padding:6px 10px;text-align:right;border-top:1px solid var(--line);white-space:nowrap}
.trend th{font-size:11px;color:var(--mute);text-transform:uppercase;letter-spacing:.06em;font-weight:400;border-top:0}.trend th:first-child,.trend td:first-child{text-align:left;position:sticky;left:0;background:var(--card)}
.trend td.g{color:var(--good);font-weight:500}.trend td.r{color:var(--bad);font-weight:500}.trend td.sel{background:rgba(160,122,79,.10)}.trend td.na{color:#c9bba4}

.hd{display:flex;align-items:flex-end;justify-content:space-between;gap:10px 16px;flex-wrap:wrap}
.cc{display:inline-block;color:var(--brand);text-decoration:none;font-size:13px;font-weight:500;margin-bottom:8px}
.wm{font-size:20px;font-weight:600;letter-spacing:.16em;color:var(--brand);line-height:1}.wm small{display:block;font-size:10px;font-weight:400;letter-spacing:.55em;margin-top:4px}
.hsub{font-size:13px;color:var(--mute);margin-top:6px}.hsub b{color:var(--choc);font-weight:500}
.hright{display:flex;gap:10px;align-items:center;font-size:12px;color:var(--mute)}.hright select{font:inherit;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--choc);min-height:36px}
.crumb{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:12px;border-bottom:1px solid var(--line)}
.crumb .home{font:inherit;font-weight:500;color:var(--brand);background:none;border:0;padding:8px 10px 8px 0;cursor:pointer}
.hs{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px 20px;margin-bottom:16px;box-shadow:0 1px 2px rgba(60,40,20,.04),0 6px 18px -12px rgba(60,40,20,.18)}
.sh{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px}.sh h3{font-size:19px;font-weight:600;margin:0;color:var(--choc)}
.lnk{color:var(--brand);font-size:13px;font-weight:500;text-decoration:none}.lnk:hover{text-decoration:underline}
.meta{font-size:12px;color:var(--mute)}
.eyebrow{font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--brand);font-weight:500;margin-bottom:6px}
.updgrid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
.offer{background:#f3e9da;border-radius:12px;padding:14px 16px}.otitle{font-size:24px;font-weight:600;line-height:1.2;color:var(--brand)}.odet{margin-top:6px;white-space:pre-wrap}
.ublock.wide{grid-column:span 2}@media(max-width:700px){.ublock.wide{grid-column:auto}}
.uitem{padding:8px 0;border-top:1px solid var(--line)}.uitem:first-of-type{border-top:0}.uitem .ut{white-space:pre-wrap}.uitem.new .ut{font-weight:500}.uitem .b{margin-top:6px}
.tag{display:inline-block;font-size:10px;letter-spacing:.08em;text-transform:uppercase;border:1px solid var(--line);border-radius:20px;padding:0 7px;margin-right:6px;color:var(--mute);vertical-align:1px}.tag.new{border-color:var(--brand);color:var(--brand)}
.count{font-size:13px;font-weight:500}.count.r{color:var(--bad)}
.allclear{color:var(--good);font-weight:500;padding:4px 0}
.urglist{display:grid;gap:8px}.urgmore{display:grid;gap:8px}.urgmore[open]>summary{margin-bottom:8px}.urg{display:flex;gap:12px;align-items:flex-start;padding:10px 12px;border:1px solid #ecd3c9;background:#fbf1ec;border-radius:12px}
.urg input,.row input[type=checkbox]{width:22px;height:22px;margin-top:2px;accent-color:var(--brand);flex:none}
.urg .t{flex:1}.urg .t small{display:block;color:var(--mute);font-size:12px}.urg .t small b{color:var(--choc);font-weight:500}.urg .nt{margin-top:2px}
.tprog{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:12px}.ring{width:56px;height:56px;flex:none}.tbig{font-size:20px;font-weight:600}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}.chip{font:inherit;font-size:13px;padding:6px 12px;border-radius:999px;border:1px solid var(--line);background:none;color:var(--choc);cursor:pointer;min-height:34px}.chip.on{background:var(--brand);border-color:var(--brand);color:#fff}
.tgrid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(250px,1fr))}
.tcard{border-radius:14px}.tch{display:flex;justify-content:space-between;align-items:baseline}.tcard h2{margin:0}
.tcard .t>a,.urg .t>a{display:block;width:fit-content}.hright{white-space:nowrap}#status{display:none}.tcard details{margin-top:6px}.tcard summary{cursor:pointer;font-size:13px;color:var(--mute);padding:6px 0}
.tiles{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:10px}
.tile{background:#faf4ea;border-radius:12px;padding:12px 14px}.tv{font-size:30px;font-weight:300;line-height:1.1;color:var(--choc)}.tv.blank{color:#c9bba4}.tv.r{color:var(--bad)}.tl{font-size:13px;font-weight:500;margin-top:4px}.ts{font-size:12px;color:var(--mute)}
.apps{display:grid;gap:18px 10px;grid-template-columns:repeat(auto-fill,minmax(84px,1fr))}
.app{display:flex;flex-direction:column;align-items:center;gap:7px;text-decoration:none;color:var(--choc);font-size:12.5px;text-align:center}
.app .ic{position:relative;width:60px;height:60px;border-radius:15px;display:grid;place-items:center;box-shadow:0 1px 2px rgba(0,0,0,.08),0 6px 14px -8px rgba(60,40,20,.5)}
.app .ic svg{width:30px;height:30px;fill:none;stroke:#fffaf2;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.app:focus-visible .ic,.app:hover .ic{outline:2px solid var(--brand);outline-offset:2px}
.bdg{position:absolute;top:-6px;right:-6px;min-width:20px;height:20px;border-radius:10px;background:#b3352b;color:#fff;font-size:11px;font-weight:600;display:grid;place-items:center;padding:0 5px;border:2px solid var(--card)}
@media(max-width:600px){main{padding:10px 12px 120px}header{padding:10px 12px 0}.hs{padding:14px 14px;border-radius:14px}.otitle{font-size:21px}.chips{margin-left:0}.apps{grid-template-columns:repeat(4,minmax(0,1fr))}.app .ic{width:54px;height:54px;border-radius:13px}}
.uf{white-space:normal}.uf .uh{font-weight:600;color:#3E2B18;font-size:15px;line-height:1.35}.uf ul{margin:6px 0 0;padding:0;list-style:none}.uf li{display:flex;gap:8px;align-items:flex-start;font-weight:500;color:#4A3424;font-size:14px;line-height:1.4;padding:2px 0}.uf li .ue{flex:0 0 20px;text-align:center}.ublock.wide .uitem{background:#FBF5EC;border:1px solid #EADBC6;border-left:4px solid #A97A4A;border-radius:10px;padding:10px 12px;margin-top:8px}.ublock.wide .uitem.new{border-left-color:#694927;background:#F6EAD8}.uitem .tag.new{background:#694927;color:#FBF8F3;border-color:#694927}.uitem .meta{font-weight:500}</style></head><body>
<header><a class="cc" href="https://command-centre.nichola-b57.workers.dev/" target="_self">&#8592; Command Centre</a>
<div class="hd"><div><div class="wm">THIRD SPACE<small>AESTHETICS</small></div><div class="hsub"><b>Team Operations Dashboard</b> &middot; <span id="hdate"></span> &middot; Team view</div><div class="sub" id="status"></div></div><div class="hright" id="whobox"></div></div>
<div id="bar"></div></header>
<main id="view"></main>
<script>
var $=function(t,a){var e=document.createElement(t);a=a||{};Object.keys(a).forEach(function(n){var v=a[n];if(n==='class')e.className=v;else if(n.slice(0,2)==='on')e.addEventListener(n.slice(2),v);else if(v!==false&&v!=null)e.setAttribute(n,v)});for(var i=2;i<arguments.length;i++){var c=arguments[i];(Array.isArray(c)?c:[c]).forEach(function(x){if(x==null||x===false)return;e.appendChild(x&&x.nodeType?x:document.createTextNode(String(x)))})}return e};
var PEOPLE=['Nichola','Fernanda','Dhara'],OWNERS=PEOPLE.concat(['Team']),DAYN=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
var D={checklist:[],checks:{},todos:[],todolog:[],checklog:[],snaps:{}};
var WHO='';try{WHO=localStorage.getItem('ts_who')||''}catch(e){}
var TABS=[['home','Team home'],['today','Today'],['eod','End of day'],['sales','Daily sales'],['profit','Profit'],['breakeven','Breakeven'],['web','Website & social'],['actions','Actions'],['numbers','Numbers'],['monthend','Month end'],['lists','Checklists'],['mlist','Member list'],['member','Member actions'],['stock','Synergie stock'],['updates','Updates'],['month','Month overview'],['templates','Templates'],['roster','Staff schedule'],['hr','HR'],['ob','Welcome'],['obteam','Meet the team'],['obexp','Expectations'],['obled','MediLUX LED training'],['obedu','Ongoing education'],['history','History']];
function tab(){var h=(location.hash||'').replace('#','');if(h==='today')return 'home';return TABS.some(function(t){return t[0]===h})?h:'home'}
function aestToday(){return new Date(Date.now()+36000000).toISOString().slice(0,10)}
function nice(ds){return new Date(ds+'T00:00:00Z').toLocaleDateString('en-AU',{weekday:'long',day:'numeric',month:'long',timeZone:'UTC'})}
function fmtT(ms){return new Date(ms).toLocaleString('en-AU',{day:'numeric',month:'short',hour:'numeric',minute:'2-digit',timeZone:'Australia/Brisbane'})}
function money(n){return n==null||isNaN(n)?'-':new Intl.NumberFormat('en-AU',{style:'currency',currency:'AUD',maximumFractionDigits:0}).format(n)}
function money2(n){return n==null||isNaN(n)?'-':new Intl.NumberFormat('en-AU',{style:'currency',currency:'AUD',minimumFractionDigits:2,maximumFractionDigits:2}).format(n)}
function num(n){return n==null||isNaN(n)?'-':new Intl.NumberFormat('en-AU').format(n)}
function dueOn(it,ds){var d=new Date(ds+'T00:00:00Z');if(it.freq==='monthly')return d.getUTCDate()===it.dom;return (it.days||[]).indexOf(d.getUTCDay())>-1}
function post(url,body){body.who=WHO;return fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(j){if(!r.ok)alert(j.error||'Something went wrong');return j})})}
function needWho(){if(WHO)return true;alert('Pick your name at the top right first.');return false}

function bar(){var b=document.getElementById('bar');b.textContent='';var t=tab();
 var hd=document.getElementById('hdate');if(hd)hd.textContent=nice(aestToday());
 var wb=document.getElementById('whobox');if(wb){wb.textContent='';wb.appendChild($('span',{},'You are'));wb.appendChild($('select',{'aria-label':'Who are you',onchange:function(e){WHO=e.target.value;try{localStorage.setItem('ts_who',WHO)}catch(x){}render()}},$('option',{value:''},'Pick your name'),PEOPLE.map(function(p){return $('option',{value:p,selected:p===WHO?'selected':false},p)})))}
 if(t==='home')return;var a=appOf(t),c=$('div',{class:'crumb'});
 c.appendChild($('button',{class:'home',onclick:function(){location.hash='home'}},'← Team home'));
 (a?a.tabs:[t]).forEach(function(k){c.appendChild($('button',{class:'tab'+(t===k?' on':''),onclick:function(){location.hash=k}},TNAME[k]||k))});
 b.appendChild(c)}

// ----- Today -----
function noteLink(i,ds,ck){var n=ck['_n_'+i.id];return $('a',{href:'#',style:'font-size:12px;color:var(--bronze)',onclick:function(e){e.preventDefault();if(!needWho())return;var v=prompt('Note for: '+i.text,n?n.text:'');if(v===null)return;post('/api/checklist',{action:'note',id:i.id,date:ds,text:v}).then(function(j){if(j.checks){D.checks=j.checks;D.checklog=j.checklog;render()}})}},n?'Edit note':'Add a note')}
function noteText(i,ck){var n=ck['_n_'+i.id];return n?$('small',{style:'color:var(--choc)'},'Note: '+n.text+(n.by?' ('+n.by+')':'')):null}
function unfinishedCard(){var today=aestToday(),out=[];for(var k=1;k<=7;k++){var ds=new Date(Date.parse(today+'T00:00:00Z')-k*864e5).toISOString().slice(0,10),ck=D.checks[ds]||{};D.checklist.forEach(function(i){if(dueOn(i,ds)&&!ck[i.id])out.push([i,ds,ck])})}
 if(!out.length)return null;var c=$('div',{class:'card',style:'margin-top:14px'},$('h2',{},'Not finished (last 7 days)'));
 out.slice(0,25).forEach(function(x){var i=x[0],ds=x[1],ck=x[2];c.appendChild($('div',{class:'row'},$('input',{type:'checkbox',checked:msHas('c|'+i.id+'|'+ds)?'checked':false,onchange:function(e){if(D.multi){msPick({k:'c',id:i.id,date:ds,done:false},e);return}if(!needWho()){e.target.checked=false;return}post('/api/checklist',{action:'tick',id:i.id,date:ds}).then(function(j){if(j.checks){D.checks=j.checks;D.checklog=j.checklog;render()}})}}),$('div',{class:'t'},$('span',{},i.text),$('small',{},i.owner+' - '+nice(ds)),noteText(i,ck),noteLink(i,ds,ck))))});
 if(out.length>25)c.appendChild($('div',{class:'note'},'And '+(out.length-25)+' more.'));return c}
function msHas(k){return !!(D.multi&&D.sel&&D.sel[k])}
function msKey(o){return o.k==='c'?'c|'+o.id+'|'+o.date:'t|'+o.id}
function msPick(o,e){if(o.done){e.target.checked=!e.target.checked;return}D.sel=D.sel||{};var k=msKey(o);if(e.target.checked)D.sel[k]=o;else delete D.sel[k];msBar()}
function msBar(){var b=document.getElementById('msbar');if(!b){b=document.createElement('div');b.id='msbar';b.style.cssText='position:fixed;left:12px;bottom:22px;z-index:50;display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:center;background:#FBF8F3;color:#3E2B18;border:1px solid #E2D6C6;border-radius:999px;padding:8px 10px;box-shadow:0 6px 24px rgba(62,43,24,.18);font-size:14px;max-width:calc(100% - 104px)';document.body.appendChild(b);window.addEventListener('hashchange',msBar)}
 var tb=tab();if((tb!=='home'&&tb!=='actions')||(tb==='home'&&!D.multi)){b.style.display='none';return}b.style.display='flex';b.innerHTML='';
 var n=Object.keys(D.sel||{}).length;
 if(!D.multi){b.appendChild($('button',{class:'b',onclick:function(){D.multi=1;D.sel={};render()}},'Tick several'));return}
 b.appendChild($('span',{style:'padding:0 6px'},n?n+' selected':'Tap the tasks you have finished'));
 var go=$('button',{class:'b',onclick:function(){msDone()}},n?'Complete '+n:'Complete');go.disabled=!n;b.appendChild(go);
 b.appendChild($('button',{class:'b ghost',onclick:function(){D.multi=0;D.sel={};render()}},'Cancel'))}
function msDone(){if(!needWho())return;var all=Object.keys(D.sel||{}).map(function(k){return D.sel[k]});var c=all.filter(function(o){return o.k==='c'}).map(function(o){return {id:o.id,date:o.date}}),t=all.filter(function(o){return o.k==='t'}).map(function(o){return o.id});var ps=[];
 if(c.length)ps.push(post('/api/checklist',{action:'tickmany',items:c}).then(function(j){if(j.checks){D.checks=j.checks;D.checklog=j.checklog}}));
 if(t.length)ps.push(post('/api/todos',{action:'donemany',ids:t}).then(function(j){if(j.todos){D.todos=j.todos;D.todolog=j.log}}));
 Promise.all(ps).then(function(){D.multi=0;D.sel={};render()})}
function rsView(){var K=D.rs||(D.rs={wk:null,res:null,loading:0,err:''});var w=$('div',{});
 var DN=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'],DK=['mon','tue','wed','thu','fri','sat','sun'],TYPES=['Annual leave','Sick leave','Personal leave','Training','Other'];
 function addD(d,n){return new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10)}
 function dl(d){var x=new Date(d+'T00:00:00Z');return x.getUTCDate()+'/'+(x.getUTCMonth()+1)}
 function hm(t){var h=+t.slice(0,2),m=t.slice(3);return (h%12||12)+(m==='00'?'':':'+m)+(h<12?'am':'pm')}
 function load(b){K.loading=1;K.err='';post('/api/roster',Object.assign({week:K.wk},b||{action:'get'})).then(function(j){K.loading=0;if(j.error){K.err=j.error}else{K.res=j;K.wk=j.week}render()}).catch(function(){K.loading=0;K.err='Could not load the schedule.';render()})}
 function act(b){if(!needWho())return;load(b)}
 if(!K.res&&!K.loading&&!K.err)load();
 if(!document.getElementById('rscss')){var st=document.createElement('style');st.id='rscss';st.textContent='.rsw{overflow-x:auto}.rsw table{width:100%;border-collapse:collapse;font-size:13px;min-width:760px}.rsw th,.rsw td{text-align:left;padding:8px 7px;border-bottom:1px solid #E2D6C6;vertical-align:top}.rsw th{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#7A6650;font-weight:500}.rsw td.nm{font-weight:500;white-space:nowrap}.rsw tr.td td.dc{background:rgba(160,122,78,.08)}.rs-off{color:#9A8670}.rs-lv{display:inline-block;padding:2px 8px;border-radius:999px;background:#E3EDDF;color:#3F6B45;font-size:12px}.rs-bk{display:block;font-size:12px;color:#5C4630;margin-top:3px}.rs-bad{display:block;font-size:12px;color:#8E3B2E;font-weight:500;margin-top:3px}.rs-f{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;align-items:end}.rs-f label{display:flex;flex-direction:column;gap:3px;font-size:12px;color:#7A6650}.rs-h input{width:92px}';document.head.appendChild(st)}
 var nav=$('div',{style:'display:flex;flex-wrap:wrap;gap:8px;margin-top:10px'},$('button',{class:'b ghost sm',onclick:function(){K.wk=addD(K.wk,-7);load()}},'Previous week'),$('button',{class:'b ghost sm',onclick:function(){K.wk=null;load()}},'This week'),$('button',{class:'b ghost sm',onclick:function(){K.wk=addD(K.wk,7);load()}},'Next week'));
 var R=K.res;
 w.appendChild($('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Staff schedule'+(R?', week of '+dl(R.week):'')),$('div',{class:'note'},"Usual hours and leave for the team, checked against the bookings in Momence. Momence doesn't share staff availability with the dashboard, so when you add leave here, block the same days in Momence too."),nav,K.loading?$('div',{class:'note',style:'margin-top:8px'},'Loading...'):null,K.err?$('div',{class:'note',style:'margin-top:8px;color:#8E3B2E'},K.err):null));
 if(!R)return w;
 var days=[0,1,2,3,4,5,6].map(function(i){return addD(R.week,i)}),pat=R.roster.pattern||{},leave=R.roster.leave||[],bk=(R.bookings&&R.bookings.by)||{};
 function k3(s){return String(s||'').toLowerCase().slice(0,3)}
 var staff=PEOPLE.slice(),tmap={};Object.keys(bk).forEach(function(t){var m=staff.filter(function(p){return k3(p)===k3(t)})[0];if(m)tmap[t]=m;else{staff.push(t);tmap[t]=t}});
 function leaveOn(p,d){return leave.filter(function(l){return l.person===p&&l.from<=d&&l.to>=d})[0]}
 function bkOn(p,d){var r=null;Object.keys(bk).forEach(function(t){var o=tmap[t]===p&&bk[t][d];if(o)r=r?{n:r.n+o.n,s:o.s<r.s?o.s:r.s,e:o.e>r.e?o.e:r.e}:{n:o.n,s:o.s,e:o.e}});return r}
 var issues=[],th=$('tr',{},$('th',{},'Staff'));days.forEach(function(d,i){th.appendChild($('th',{},DN[i]+' '+dl(d)))});
 var tb=$('tbody',{});staff.forEach(function(p){var tr=$('tr',{},$('td',{class:'nm'},p));days.forEach(function(d,i){var lv=leaveOn(p,d),sh=(pat[p]||{})[DK[i]],b=bkOn(p,d),c=$('td',{class:'dc',style:d===R.today?'background:rgba(160,122,78,.10)':''});
   if(lv)c.appendChild($('span',{class:'rs-lv'},lv.type));else if(sh)c.appendChild($('span',{},hm(sh.s)+'-'+hm(sh.e)));else c.appendChild($('span',{class:'rs-off'},'Off'));
   if(b){c.appendChild($('span',{class:'rs-bk'},b.n+' booked, '+hm(b.s)+'-'+hm(b.e)));var msg='';if(lv)msg='Booked during '+lv.type.toLowerCase();else if(!sh&&PEOPLE.indexOf(p)>-1)msg='Booked on a day off';else if(sh&&(b.s<sh.s||b.e>sh.e))msg='Outside usual hours';if(msg){c.appendChild($('span',{class:'rs-bad'},msg));issues.push(p+', '+DN[i]+' '+dl(d)+': '+msg.toLowerCase()+' ('+b.n+' in Momence, '+hm(b.s)+'-'+hm(b.e)+')')}}
   tr.appendChild(c)});tb.appendChild(tr)});
 w.appendChild($('div',{class:'card',style:'margin-bottom:14px'},$('div',{class:'rsw'},$('table',{},$('thead',{},th),tb)),$('div',{class:'note',style:'margin-top:8px'},R.bookings&&R.bookings.err?'Momence bookings could not be loaded: '+R.bookings.err:'Momence bookings checked '+(R.bookings&&R.bookings.at?fmtT(R.bookings.at):'')+'. Refreshes every hour.')));
 var ic=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Clashes with Momence this week ('+issues.length+')'));if(!issues.length)ic.appendChild($('div',{class:'empty'},'No clashes. Bookings fit the roster and leave.'));issues.forEach(function(s){ic.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},s))))});w.appendChild(ic);
 var fp=$('select',{},PEOPLE.map(function(p){return $('option',{value:p},p)})),ft=$('select',{},TYPES.map(function(t){return $('option',{value:t},t)})),ff=$('input',{type:'date'}),fto=$('input',{type:'date'}),fn=$('input',{type:'text',placeholder:'Note (optional)'});
 var lc=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Leave'),$('div',{class:'rs-f'},$('label',{},'Who',fp),$('label',{},'Type',ft),$('label',{},'From',ff),$('label',{},'To (blank = one day)',fto),$('label',{},'Note',fn),$('div',{},$('button',{class:'b',onclick:function(){if(!ff.value){K.err='Pick a start date for the leave.';render();return}act({action:'addleave',person:fp.value,type:ft.value,from:ff.value,to:fto.value,note:fn.value})}},'Add leave'))));
 var up=leave.filter(function(l){return l.to>=R.today});if(!up.length)lc.appendChild($('div',{class:'empty'},'No upcoming leave.'));
 up.forEach(function(l){lc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},l.person+': '+l.type),$('small',{},dl(l.from)+(l.to!==l.from?' to '+dl(l.to):'')+(l.note?' - '+l.note:'')+' (added by '+l.by+')')),$('button',{class:'b ghost sm',onclick:function(){if(confirm('Remove this leave?'))act({action:'delleave',id:l.id})}},'Remove')))});
 w.appendChild(lc);
 var ht=$('tbody',{});PEOPLE.forEach(function(p){var tr=$('tr',{},$('td',{class:'nm'},p));DK.forEach(function(dk){var sh=(pat[p]||{})[dk]||{},a=$('input',{type:'time',value:sh.s||''}),z=$('input',{type:'time',value:sh.e||''});function sv(){if((a.value&&z.value)||(!a.value&&!z.value))act({action:'pattern',person:p,day:dk,s:a.value,e:z.value})}a.onchange=sv;z.onchange=sv;tr.appendChild($('td',{class:'rs-h'},a,$('div',{style:'height:4px'}),z))});ht.appendChild(tr)});
 var hh=$('tr',{},$('th',{},'Staff'));DN.forEach(function(d){hh.appendChild($('th',{},d))});
 w.appendChild($('div',{class:'card'},$('h2',{},'Usual hours'),$('div',{class:'note',style:'margin-bottom:8px'},'Set each person\'s normal start and finish for each day. Leave both blank for a day off. Changes save as soon as both times are filled in or both are cleared.'),$('div',{class:'rsw'},$('table',{},$('thead',{},hh),ht))));
 return w}
var HR_POLICY={id:'staff-comp-v1',title:'Staff Complimentary Treatment Policy',sub:'Staff complimentary and discounted treatments',version:'1.0 (Draft)',meta:[['Effective date',''],['Policy owner',''],['Review date','']],
foot:'This policy is an internal HR document. It is not legal, medical or tax advice; confirm prescribing, workplace and tax specifics with the relevant qualified professionals.',
sections:[
 {h:'1. Purpose',p:['Third Space provides complimentary and discounted treatments to eligible staff as a benefit of employment. This helps our team experience our treatments first-hand, understand the client journey, and confidently recommend services. This policy sets out what is included, who is eligible, and the conditions that apply.']},
 {h:'2. Eligibility',li:['Available to all staff (full-time, part-time and casual) who have completed [their probation period / 3 months of employment].','Some entitlements differ by employment type (see the toxin allowance in Section 3).','Benefits are for the staff member only. They are not transferable and cannot be gifted, shared, or used by family or friends.','Benefits have no cash value and cannot be redeemed for cash, products, or account credit.']},
 {h:'3. Complimentary and discounted treatments',table:[['Treatment','Staff entitlement','Frequency / conditions'],['LED','Complimentary',"Unlimited. Must be booked outside the staff member's own rostered working hours: after business hours, or during business hours only when it does not take priority over paying clients or members. Members always take priority for the room and device."],['Skin needling','Complimentary','Once per month'],['Toxin (anti-wrinkle), full-time','Up to 40 units complimentary','Every 3 months'],['Toxin (anti-wrinkle), part-time and casual','Up to [30] units complimentary','Every 3 months'],['Additional toxin units (beyond the complimentary allowance)','Retail unit price, [less 40% staff discount: confirm]','As clinically appropriate'],['Retail products','40% staff discount (all staff)','Ongoing']],
  confirm:['Part-time and casual toxin allowance is set to a placeholder of 30 units. Adjust it if you want a different figure, or want casuals matched to full-time.','Confirm whether the 40% discount also applies to additional toxin units, or whether those are charged at full retail.']},
 {h:'4. Clinical governance (applies to all staff treatments)',p:['Staff receiving treatment are treated as clients from a clinical standpoint. The following always apply:'],li:['A consultation and suitability assessment must be completed. Complimentary status does not override clinical judgement: a treatment may be declined if it is not clinically appropriate.','Toxin is a prescription-only (S4) medicine. Complimentary units are subject to a valid consultation, prescriber approval, and a lawful prescription for that individual. There is no automatic entitlement to toxin regardless of clinical suitability.','Consent forms, contraindication checks, before and after photos, and treatment records must be completed to the same standard as for paying clients.',"Treatments must be performed by an appropriately qualified team member (and, for toxin, by an authorised injector under the clinic's usual medical governance).",'Staff must not treat themselves; another qualified team member performs the treatment.']},
 {h:'5. Booking and scheduling',li:['Staff treatments are subject to availability. Paying clients and members always take priority for appointments, rooms and devices.',"Staff should not receive treatments in a way that disrupts their rostered duties; LED specifically must be outside the staff member's own working hours (see Section 3).",'Staff treatments must be recorded in the booking system like any other appointment (marked as a staff or complimentary booking) for accurate record-keeping and stock control.','Cancellations and no-shows: staff are expected to give the same notice as clients. Repeated late cancellations or no-shows may result in the benefit being paused.']},
 {h:'6. Frequency, fair use and product/stock',li:['Entitlements are maximums, not guarantees, and are capped at the frequencies in Section 3.','Consumables and product used are tracked against clinic stock.','Benefits do not accrue or roll over. Unused entitlements in one period are not carried into the next.']},
 {h:'7. Conduct and withdrawal',p:["This benefit is a privilege and depends on responsible use. Misuse (for example attempting to transfer benefits, booking under a client's name, or pressuring staff to perform inappropriate treatments) may result in the benefit being withdrawn and/or disciplinary action.",'Third Space may amend, pause or withdraw this policy at any time.']},
 {h:'8. Leaving Third Space',p:['All complimentary and discounted entitlements cease on the last day of employment. Any treatment already booked beyond that date will be cancelled or charged at full price.']},
 {h:'9. Tax note',p:['Complimentary and discounted staff treatments may have Fringe Benefits Tax (FBT) implications. Third Space will confirm treatment of these benefits with its accountant. (This is a note only, not tax advice.)']}
]};
function hrView(){var w=$('div',{}),P=HR_POLICY;
 if(!D.hr&&!D.hrLoading){D.hrLoading=1;post('/api/hr',{action:'get'}).then(function(j){D.hr=j.hr||{acks:[]};D.hrLoading=0;render()}).catch(function(){D.hrLoading=0})}
 var acks=((D.hr&&D.hr.acks)||[]).filter(function(a){return a.policy===P.id});
 w.appendChild($('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'HR policies'),$('div',{class:'note'},'Read each policy, then record that you have read and agree to it. Your name and the date are saved.')));
 var c=$('div',{class:'card',style:'margin-bottom:14px;max-width:860px'});
 c.appendChild($('div',{style:'font-size:12px;letter-spacing:.2em;text-transform:uppercase;color:#8A6A45'},'Third Space · Policy'));
 c.appendChild($('h2',{style:'margin:6px 0 2px'},P.title));
 c.appendChild($('div',{class:'note'},P.sub+' · Version '+P.version));
 if(/Draft/.test(P.version))c.appendChild($('div',{style:'margin:12px 0;padding:10px 14px;border-radius:10px;background:#F4E6CC;color:#8A5A12;font-size:14px'},'Draft. Items in [square brackets], the effective date, the policy owner and the review date still need confirming before staff sign.'));
 var meta=$('div',{style:'display:flex;flex-wrap:wrap;gap:8px 24px;font-size:14px;margin:8px 0 4px'});P.meta.forEach(function(m){meta.appendChild($('div',{},$('span',{style:'color:#7A6650'},m[0]+': '),m[1]||'To be set'))});c.appendChild(meta);
 P.sections.forEach(function(s){c.appendChild($('h3',{style:'margin:22px 0 6px;font-size:16px;font-weight:500'},s.h));
  (s.p||[]).forEach(function(t){c.appendChild($('p',{style:'margin:0 0 8px;font-size:14px;line-height:1.6'},t))});
  if(s.table){var tb=$('tbody',{});s.table.slice(1).forEach(function(r){tb.appendChild($('tr',{},r.map(function(x,i){return $('td',{style:'padding:8px 7px;border-bottom:1px solid #E2D6C6;vertical-align:top;font-size:14px;line-height:1.5'+(i===0?';font-weight:500':'')},x)})))});
   c.appendChild($('div',{style:'overflow-x:auto'},$('table',{style:'width:100%;border-collapse:collapse;min-width:520px'},$('thead',{},$('tr',{},s.table[0].map(function(x){return $('th',{style:'text-align:left;padding:8px 7px;border-bottom:1.5px solid #E2D6C6;font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#7A6650;font-weight:500'},x)}))),tb)))}
  if(s.li){var ul=$('ul',{style:'margin:0 0 8px;padding-left:20px;font-size:14px;line-height:1.6'});s.li.forEach(function(t){ul.appendChild($('li',{style:'margin-bottom:4px'},t))});c.appendChild(ul)}
  if(s.confirm){var cf=$('div',{style:'margin:10px 0;padding:10px 14px;border-radius:10px;background:#F4E6CC;color:#8A5A12;font-size:14px;line-height:1.5'},$('div',{style:'font-weight:500;margin-bottom:4px'},'To confirm'));s.confirm.forEach(function(t,i){cf.appendChild($('div',{},(i+1)+'. '+t))});c.appendChild(cf)}
 });
 c.appendChild($('p',{class:'note',style:'margin-top:16px'},P.foot));
 var ac=$('div',{style:'margin-top:20px;border-top:1px solid #E2D6C6;padding-top:14px'},$('h3',{style:'margin:0 0 6px;font-size:16px;font-weight:500'},'Staff acknowledgement'),$('p',{style:'margin:0 0 10px;font-size:14px'},'I confirm I have read and understood the Staff Complimentary Treatment Policy and agree to the conditions above.'));
 PEOPLE.forEach(function(p){var a=acks.filter(function(x){return x.who===p})[0];ac.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},p),$('small',{},a?'Agreed '+fmtT(a.at):'Not yet'))))});
 var me=WHO&&acks.some(function(x){return x.who===WHO});
 ac.appendChild($('div',{style:'margin-top:10px'},me?$('div',{class:'note'},'You have agreed to this policy.'):$('button',{class:'b',onclick:function(){if(!needWho())return;if(!confirm('Record that you, '+WHO+', have read and agree to this policy?'))return;post('/api/hr',{action:'ack',policy:P.id}).then(function(j){if(j.hr){D.hr=j.hr;render()}})}},'I have read and agree')));
 c.appendChild(ac);w.appendChild(c);return w}
function mlNorm(s){return String(s||'').toLowerCase().normalize('NFD').replace(/[^a-z ]/g,' ').replace(/ +/g,' ').trim()}
function mlBase(t){return /foundation/i.test(t)?'Foundation':/renew/i.test(t)?'Renew':/elevate/i.test(t)?'Elevate':/annual/i.test(t)?'Annual':String(t||'')}
function mlLev(a,b){var d=[],i,j;for(j=0;j<=b.length;j++)d[j]=j;for(i=1;i<=a.length;i++){var p=d[0];d[0]=i;for(j=1;j<=b.length;j++){var t=d[j];d[j]=Math.min(d[j]+1,d[j-1]+1,p+(a[i-1]===b[j-1]?0:1));p=t}}return d[b.length]}
function mlSim(a,b){a=mlNorm(a).split(' ');b=mlNorm(b).split(' ');var r=function(x,y){return 1-mlLev(x,y)/Math.max(x.length,y.length,1)};var best=0;a.forEach(function(x){b.forEach(function(y){if(x.length<3||y.length<3)return;var s=r(x,y);if(s>best)best=s})});var f=r(a[0],b[0]),l=r(a[a.length-1],b[b.length-1]);return Math.max(best*0.6+Math.max(f,l)*0.4,(f+l)/2)}
function mlMatch(members,live){if(!live)return null;var key=function(s){return mlNorm(s).replace(/ /g,'')};var by={},used={},res={byId:{},extra:[]};
 live.forEach(function(x,i){var k=key(x.name);(by[k]=by[k]||[]).push(i)});
 var left=[];members.forEach(function(m){var ix=by[key(m.name)];if(ix){ix.forEach(function(i){used[i]=1});res.byId[m.id]=ix.map(function(i){return live[i]})}else left.push(m)});
 left.forEach(function(m){var bi=-1,bs=0;live.forEach(function(x,i){if(used[i])return;var s=mlSim(m.name,x.name);if(s>bs){bs=s;bi=i}});if(bs>=0.7){used[bi]=1;res.byId[m.id]=[live[bi]]}else res.byId[m.id]=[]});
 live.forEach(function(x,i){if(!used[i])res.extra.push(x)});
 res.flag=function(m){var l=res.byId[m.id]||[];if(!l.length)return 'Not active in Momence';var t={};l.forEach(function(x){t[mlBase(x.tier)]=1});var ts=Object.keys(t);if(ts.length>1)return 'Momence has '+l.length+' memberships: '+l.map(function(x){return x.tier}).join(' + ');if(ts[0]!==m.tier)return 'Momence says '+l[0].tier;return ''};
 res.fix=function(m){var l=res.byId[m.id]||[];return l.length===1&&mlBase(l[0].tier)!==m.tier?mlBase(l[0].tier):''};
 return res}
function memberListView(){var wrap=$('div',{});
 if(!D.mlist){wrap.appendChild($('div',{class:'empty'},'Loading...'));fetch('/api/memberlist',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'get'})}).then(function(r){return r.json()}).then(function(j){D.mlist=j.mlist||{members:[],cancels:[]};render()});return wrap}
 var L=D.mlist,TIERS=['Foundation','Renew','Elevate','Annual'],MC=['Offer','Free','Family and friends','Black Friday','Other'],ops=(D.snaps||{}).ops||null;
 function save(b){return post('/api/memberlist',b).then(function(j){if(j.mlist){D.mlist=j.mlist;render()}})}
 var mc=ops&&ops.memberCount!=null?ops.memberCount:null,ours=L.members.length,diff=mc==null?null:ours-mc;
 var m=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Does our list match Momence?'));
 m.appendChild($('div',{class:'big '+(diff===0?'g':(diff==null?'':'r'))},diff==null?ours+' on our list':(diff===0?'Yes - '+ours+' members':ours+' on our list, '+mc+' in Momence')));
 if(diff!=null&&diff!==0)m.appendChild($('div',{class:'note'},diff>0?'Our list has '+diff+' more than Momence. Look for a cancellation not yet recorded here, or a new sale not yet set up in Momence.':'Momence has '+(-diff)+' more than our list. Look for a new sale not yet added here.'));
 var mt=(ops&&ops.tier)||{};
 TIERS.forEach(function(t){var o=L.members.filter(function(x){return x.tier===t}).length,k=Object.keys(mt).filter(function(n){return n.toLowerCase().indexOf(t.toLowerCase())>-1})[0],v=k?mt[k]:null;if(!o&&v==null)return;m.appendChild(kv(t,o+(v!=null?'  (Momence '+v+')':''),v!=null&&v!==o?'r':''))});
 m.appendChild($('div',{class:'note'},'Momence count '+(ops&&ops.updated?'last updated '+fmtT(ops.updated):'not loaded yet - open Numbers and press Refresh')+'.'));
 wrap.appendChild(m);
 if(!D.mlive&&!D.mliveLoading){D.mliveLoading=1;post('/api/members-live',{action:'get'}).then(function(j){D.mlive=j||{};render()}).catch(function(){D.mliveLoading=0})}
 var MM=mlMatch(L.members,(D.mlive&&D.mlive.list)||null);
 function mmFlag(x){var f=MM&&MM.flag(x);return f?$('small',{style:'color:#8E3B2E;font-weight:500'},f):null}
 function tierSel(x){var s=$('select',{class:'sm',style:'margin-right:6px',title:'Edit membership',onchange:function(e){var v=e.target.value;if(!needWho()){e.target.value=x.tier;return}if(!confirm('Change '+x.name+' from '+x.tier+' to '+v+'?')){e.target.value=x.tier;return}save({action:'settier',id:x.id,tier:v})}},TIERS.map(function(t){return $('option',{value:t},t)}));s.value=x.tier;return s}
 if(MM){var badL=L.members.filter(function(x){return MM.flag(x)}).sort(function(a,b){return a.name.localeCompare(b.name)});
  var mmc=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},"Doesn't match Momence ("+(badL.length+MM.extra.length)+')'),$('div',{class:'note',style:'margin-bottom:8px'},'Checked against Momence every hour'+(D.mlive.at?', last at '+fmtT(D.mlive.at):'')+'. Names spelt slightly differently are matched up automatically.'));
  if(!badL.length&&!MM.extra.length)mmc.appendChild($('div',{class:'empty'},'Everything matches.'));
  badL.forEach(function(x){var fx=MM.fix(x);mmc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},x.name),$('small',{},'Our list: '+x.tier+' - '+MM.flag(x))),fx?$('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;save({action:'settier',id:x.id,tier:fx})}},'Change to '+fx):null))});
  MM.extra.forEach(function(x){var t=mlBase(x.tier);mmc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},x.name),$('small',{},'In Momence ('+x.tier+(x.start?', from '+x.start:'')+'), not on our list')),TIERS.indexOf(t)>-1?$('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;save({action:'add',name:x.name,tier:t,start:x.start||''})}},'Add'):null))});
  wrap.appendChild(mmc)}
 var nm=$('input',{type:'text',placeholder:'Member name'}),tr=$('select',{},TIERS.map(function(t){return $('option',{value:t},t)})),sd=$('input',{type:'date',value:aestToday()}),nt=$('input',{type:'text',placeholder:'Note (optional). No phone, email or health details.'});
 function mcOpts(){return [['','Paying']].concat(MC.map(function(c){return [c,'$0: '+c]})).map(function(o){return $('option',{value:o[0]},o[1])})}
 var ct=$('select',{title:'Paying, or a $0 membership'},mcOpts());
 function catSel(x){var s=$('select',{class:'sm',style:'margin-right:6px;max-width:190px',title:'Paying, or a $0 membership',onchange:function(e){if(!needWho()){e.target.value=x.cat||'';return}save({action:'setcat',id:x.id,cat:e.target.value})}},mcOpts());s.value=x.cat||'';return s}
 var add=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'New sale'),$('form',{class:'add wide',onsubmit:function(e){e.preventDefault();if(!needWho())return;save({action:'add',name:nm.value,tier:tr.value,start:sd.value,note:nt.value,cat:ct.value})}},nm,tr,sd,ct,$('div',{style:'grid-column:1/-1'},nt),$('div',{},$('button',{class:'b',type:'submit'},'Add member'))));
 var bulk=$('textarea',{rows:'4',placeholder:'Jane Smith, Renew, 03/11/2026'});
 add.appendChild($('details',{style:'margin-top:10px'},$('summary',{style:'cursor:pointer;color:var(--bronze)'},'Add many at once'),$('div',{class:'note'},'Paste one member per line: Name, Membership, Start date. Anyone already on the list is skipped.'),bulk,$('div',{style:'margin-top:8px'},$('button',{class:'b',type:'button',onclick:function(){if(!needWho())return;save({action:'bulk',text:bulk.value})}},'Add list'))));
 wrap.appendChild(add);
 var q=(window._mq||'').toLowerCase(),srch=$('input',{type:'text',id:'mq',placeholder:'Search names',value:window._mq||'',oninput:function(e){window._mq=e.target.value;var p=e.target.selectionStart;render();var s=document.getElementById('mq');if(s){s.focus();s.setSelectionRange(p,p)}}});
 var mcard=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Active members ('+ours+')'),srch);
 var zc={},zn=0;L.members.forEach(function(x){if(x.cat){zn++;zc[x.cat]=(zc[x.cat]||0)+1}});mcard.insertBefore($('div',{class:'note',style:'margin-bottom:8px'},'Paying '+(ours-zn)+(zn?' · $0 memberships '+zn+' ('+MC.filter(function(c){return zc[c]}).map(function(c){return c+' '+zc[c]}).join(', ')+')':' · No $0 memberships marked yet')),srch);
 var list=L.members.filter(function(x){return !q||x.name.toLowerCase().indexOf(q)>-1}).sort(function(a,b){return a.name.localeCompare(b.name)});
 if(!list.length)mcard.appendChild($('div',{class:'empty'},ours?'No match.':'No members yet. Add them above.'));
 list.forEach(function(x){mcard.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},x.name),mmFlag(x),$('small',{},x.tier+(x.start?' - since '+x.start:'')+(x.note?' - '+x.note:''))),tierSel(x),catSel(x),mlProd(x),$('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;var r=prompt('Cancel '+x.name+'? Reason (optional):','');if(r===null)return;var d=prompt('Cancellation date (yyyy-mm-dd)',aestToday());if(d===null)return;save({action:'cancel',id:x.id,reason:r,date:d})}},'Cancel'),$('button',{class:'b ghost sm',style:'margin-left:6px',onclick:function(){if(!needWho())return;if(confirm('Remove '+x.name+' from the list? Only for mistakes - use Cancel for real cancellations.'))save({action:'delete',id:x.id})}},'Remove')))});
 wrap.appendChild(mcard);
 var thisM=aestToday().slice(0,7),cm=L.cancels.filter(function(x){return (x.date||'').slice(0,7)===thisM}).length;
 var cc=$('div',{class:'card'},$('h2',{},'Cancellations ('+L.cancels.length+')'),$('div',{class:'note'},cm+' this month'));
 var cn=$('input',{type:'text',placeholder:'Name'}),ct=$('select',{},TIERS.map(function(t){return $('option',{value:t},t)})),cd=$('input',{type:'date',value:aestToday()}),cr=$('input',{type:'text',placeholder:'Reason (optional)'});
 cc.appendChild($('details',{style:'margin:8px 0'},$('summary',{style:'cursor:pointer;color:var(--bronze)'},'Add a cancellation for someone not on the list'),$('form',{class:'add wide',style:'margin-top:8px',onsubmit:function(e){e.preventDefault();if(!needWho())return;save({action:'addcancel',name:cn.value,tier:ct.value,date:cd.value,reason:cr.value})}},cn,ct,cd,$('div',{style:'grid-column:1/-1'},cr),$('div',{},$('button',{class:'b',type:'submit'},'Add cancellation')))));
 if(!L.cancels.length)cc.appendChild($('div',{class:'empty'},'No cancellations recorded.'));
 L.cancels.slice().sort(function(a,b){return (b.date||'')<(a.date||'')?-1:1}).forEach(function(x){cc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},x.name),$('small',{},x.tier+' - cancelled '+(x.date||'')+(x.reason?' - '+x.reason:'')+' - recorded by '+x.by)),$('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;if(confirm('Undo this cancellation and put '+x.name+' back on the active list?'))save({action:'undo',id:x.id})}},'Undo')))});
 wrap.appendChild(cc);return wrap}
function referralCard(){
 if(!D.updates){var w=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Member referrals'));if(!D._updLoading){D._updLoading=1;fetch('/api/updates',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'get'})}).then(function(r){return r.json()}).then(function(j){D.updates=j.updates||{};D._updLoading=0;render()}).catch(function(){D._updLoading=0})}w.appendChild($('div',{class:'empty'},'Loading...'));return w}
 var U=D.updates;U.referrals=U.referrals||[];
 function save(body){return post('/api/updates',body).then(function(j){if(j.updates){D.updates=j.updates;render()}})}
 function del(id){return $('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;if(confirm('Remove this?'))save({action:'delete',id:id})}},'Remove')}
 var rc=$('div',{class:'card'},$('h2',{},'Member referrals'),$('div',{class:'note'},'Add the member, then up to three people they referred. Names can be added later as referrals come in.')),rm=$('input',{type:'text',placeholder:'Member name'}),ra=$('input',{type:'text',placeholder:'Referred 1'}),rb=$('input',{type:'text',placeholder:'Referred 2'}),rd=$('input',{type:'text',placeholder:'Referred 3'});
 rc.appendChild($('form',{class:'add',onsubmit:function(e){e.preventDefault();if(!needWho())return;save({action:'add',list:'referrals',text:rm.value,member:rm.value,r1:ra.value,r2:rb.value,r3:rd.value})}},rm,ra,rb,rd,$('div',{},$('button',{class:'b',type:'submit'},'Add referral'))));
 if(!U.referrals.length)rc.appendChild($('div',{class:'empty'},'No referrals yet.'));
 U.referrals.forEach(function(x){var refs=(x.refs||[]).slice(0,3);while(refs.length<3)refs.push('');var ins=refs.map(function(v,i){return $('input',{type:'text',value:v,placeholder:'Referred '+(i+1),style:'display:block;width:100%;margin-top:6px'})});var n=refs.filter(function(v){return v}).length;rc.appendChild($('div',{class:'row',style:'align-items:flex-start'},$('div',{class:'t',style:'flex:1'},$('span',{style:'font-weight:600'},x.member||x.text),$('small',{},n+' of 3 referred - added by '+x.by+', '+fmtT(x.at)),ins[0],ins[1],ins[2],$('div',{style:'margin-top:6px'},$('button',{class:'b sm',type:'button',onclick:function(){if(!needWho())return;save({action:'refs',id:x.id,r1:ins[0].value,r2:ins[1].value,r3:ins[2].value})}},'Save names'))),del(x.id)))});
 rc.style.marginBottom='14px';return rc}
function memberActionsView(){var w=$('div',{});w.appendChild(synergieCard());w.appendChild(referralCard());return w}
function syDone(o){return o.paid&&(o.collected||(!('collected' in o)&&o.received))}
function stockView(){var w=$('div',{});w.appendChild(stockCard());return w}
function synLoad(){if(!D.syn&&!D._synL){D._synL=1;post('/api/synergie',{action:'get'}).then(function(j){D.syn=j.orders||[];D._synL=0;render()}).catch(function(){D._synL=0})}}
function mlProd(x){synLoad();var mine=(D.syn||[]).filter(function(o){return o.src==='member'&&!o.collected&&o.client===x.name});
 return $('span',{style:'display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap;margin-right:6px'},mine.map(function(o){return $('small',{style:'background:#F4E6CC;border-radius:999px;padding:2px 8px;color:#694927'},o.product+(o.ordered?' (ordered)':' (to order)'))}),$('button',{class:'b ghost sm',style:'white-space:nowrap',title:'Add a Synergie product this client needs',onclick:function(){if(!needWho())return;var p=prompt('Which Synergie product does '+x.name+' need?','');if(!p||!p.trim())return;post('/api/synergie',{action:'add',pending:true,staff:WHO,client:x.name,product:p.trim()}).then(function(j){if(j.orders)D.syn=j.orders;render()})}},'+ Product'))}
function stockCard(){var c=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Synergie stock to order'),$('div',{class:'note'},'Products added for a client in the Member list show here until they are marked ordered or collected. Shelf stock below its reorder level is added too. Sales through Momence come off the shelf count automatically every hour, so only tap minus for stock used in the clinic or given away, and plus when a delivery arrives.'));
 if(!document.getElementById('stkcss')){var s=document.createElement('style');s.id='stkcss';s.textContent='.stk th,.stk td{text-align:left;padding:8px 6px;border-bottom:1px solid #E2D6C6;vertical-align:middle}.stk th{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#7A6650;font-weight:500}';document.head.appendChild(s)}
 synLoad();
 if(!D.stock){if(!D._stL){D._stL=1;post('/api/stock',{action:'get'}).then(function(j){D.stock=j.stock;D._stL=0;render()}).catch(function(){D._stL=0})}c.appendChild($('div',{class:'empty'},'Loading...'));return c}
 function save(b){if(!needWho())return;return post('/api/stock',b).then(function(j){if(j.stock){D.stock=j.stock}else if(j.error){D.stErr=j.error}render()})}
 function sv(b){if(!needWho())return;return post('/api/synergie',b).then(function(j){if(j.orders){D.syn=j.orders}else if(j.error){D.stErr=j.error}render()})}
 var S=D.stock,items=S.items.slice().sort(function(a,b){return a.name.localeCompare(b.name)});
 var sb=$('div',{class:'note',style:'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0'},$('span',{},S.syncAt?'Shelf counts update from Momence sales every hour. Last checked '+fmtT(S.syncAt)+'.':'Shelf counts will update from Momence sales every hour.'),$('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;D.stMsg='Checking Momence, this can take a few seconds...';render();save({action:'sync'})}},'Check Momence now'));c.appendChild(sb);
 if(S.syncErr)c.appendChild($('div',{class:'note',style:'color:#8E3B2E'},'Last Momence check had a problem: '+S.syncErr));
 var un=Object.keys(S.unmatched||{});if(un.length){var uc=$('div',{style:'border:1px solid #E2D6C6;border-radius:12px;padding:10px 14px;margin:8px 0;background:#FBF8F3'},$('div',{style:'font-weight:500;margin-bottom:4px'},'Sold in Momence but not on the stock list ('+un.length+')'),$('div',{class:'note'},'Add it if it is a Synergie product so future sales come off its count, or ignore it if it is not stock we track.'));un.forEach(function(k){uc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},k),$('small',{},'Sold '+S.unmatched[k]+' since sync started')),$('button',{class:'b ghost sm',onclick:function(){save({action:'add',name:k,qty:''}).then(function(){save({action:'clearun',name:k})})}},'Add to list'),$('button',{class:'b ghost sm',style:'margin-left:6px',onclick:function(){save({action:'clearun',name:k})}},'Ignore')))});c.appendChild(uc)}
 var low=items.filter(function(x){return x.qty!=null&&x.qty<(x.min||1)&&!x.orderedAt}),onord=items.filter(function(x){return x.orderedAt});
 var SY=D.syn||[],cl=SY.filter(function(o){return o.src==='member'&&!o.ordered&&!o.collected}),cw=SY.filter(function(o){return o.src==='member'&&o.ordered&&!o.collected});
 var n=low.length+cl.length,oc=$('div',{style:'border:1px solid #E2D6C6;border-radius:12px;padding:12px 14px;margin:10px 0;background:'+(n?'#F4E6CC':'#FBF8F3')});
 oc.appendChild($('div',{style:'font-weight:500;margin-bottom:6px'},n?'To order ('+n+')':'Nothing to order right now'));
 if(cl.length){oc.appendChild($('div',{style:'font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#7A6650;margin:6px 0 2px'},'For clients'));cl.forEach(function(o){oc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},o.product),$('small',{},'For '+o.client+(o.staff?' - added by '+o.staff:''))),$('button',{class:'b sm'+(o.paid?' ghost':''),title:'Tap to change',onclick:function(){sv({action:'update',id:o.id,paid:!o.paid})}},o.paid?'Paid':'Not paid'),$('button',{class:'b ghost sm',style:'margin-left:6px',onclick:function(){sv({action:'update',id:o.id,ordered:aestToday()})}},'Ordered'),$('button',{class:'b ghost sm',style:'margin-left:6px',onclick:function(){if(!o.paid&&!confirm(o.client+' has not paid yet. Mark as collected anyway?'))return;sv({action:'update',id:o.id,collected:aestToday()})}},'Collected'),$('button',{class:'b ghost sm',style:'margin-left:6px',onclick:function(){if(confirm('Remove '+o.product+' for '+o.client+'?'))sv({action:'delete',id:o.id})}},'Remove')))})}
 if(low.length){oc.appendChild($('div',{style:'font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#7A6650;margin:10px 0 2px'},'Shelf stock'));low.forEach(function(x){var q=$('input',{type:'number',min:'1',step:'1',value:String(x.orderQty||2),style:'width:64px'});x._q=q;oc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},x.name),$('small',{},'In stock: '+x.qty+' (reorder below '+(x.min||1)+')')),$('label',{style:'font-size:12px;color:#7A6650;display:flex;gap:6px;align-items:center'},'Order',q)))})}
 if(n)oc.appendChild($('div',{style:'display:flex;gap:8px;flex-wrap:wrap;margin-top:8px'},$('button',{class:'b ghost sm',onclick:function(){var t='Synergie order, '+aestToday()+'\n'+cl.map(function(o){return '- '+o.product+' x 1 (for '+o.client+')'}).concat(low.map(function(x){return '- '+x.name+' x '+x._q.value})).join('\n');try{navigator.clipboard.writeText(t);D.stMsg='Order list copied, ready to paste into your Synergie order.'}catch(e){D.stMsg=t}render()}},'Copy order list'),$('button',{class:'b sm',onclick:function(){if(!needWho())return;var p=Promise.resolve();if(low.length)p=p.then(function(){return save({action:'orderall',items:low.map(function(x){return {id:x.id,n:x._q.value}})})});if(cl.length)p=p.then(function(){return sv({action:'orderedmany',ids:cl.map(function(o){return o.id}),ordered:aestToday()})})}},'Mark all as ordered')));
 if(D.stMsg){oc.appendChild($('div',{class:'note',style:'margin-top:6px;white-space:pre-line'},D.stMsg));D.stMsg=''}
 if(cw.length||onord.length)oc.appendChild($('div',{style:'font-weight:500;margin:12px 0 6px'},'On order ('+(cw.length+onord.length)+')'));
 cw.forEach(function(o){oc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},o.product),$('small',{},'For '+o.client+' - ordered '+nice(o.ordered))),$('button',{class:'b sm'+(o.paid?' ghost':''),title:'Tap to change',onclick:function(){sv({action:'update',id:o.id,paid:!o.paid})}},o.paid?'Paid':'Not paid'),$('button',{class:'b ghost sm',style:'margin-left:6px',onclick:function(){if(!o.paid&&!confirm(o.client+' has not paid yet. Mark as collected anyway?'))return;sv({action:'update',id:o.id,collected:aestToday()})}},'Collected')))});
 onord.forEach(function(x){var q=$('input',{type:'number',min:'0',step:'1',value:String(x.orderQty||1),style:'width:64px'});oc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},x.name),$('small',{},'Shelf stock x'+(x.orderQty||1)+' ordered '+x.orderedAt+(x.orderedBy?' by '+x.orderedBy:''))),q,$('button',{class:'b ghost sm',style:'margin-left:6px',onclick:function(){save({action:'received',id:x.id,n:q.value})}},'Received')))});
 c.appendChild(oc);
 if(D.stErr){c.appendChild($('div',{class:'note',style:'color:#8E3B2E;margin-bottom:6px'},D.stErr));D.stErr=''}
 var tb=$('tbody',{});items.forEach(function(x){var qi=$('input',{type:'number',min:'0',step:'1',value:x.qty==null?'':String(x.qty),placeholder:'Count',style:'width:70px',onchange:function(e){save({action:'set',id:x.id,qty:e.target.value})}});var mi=$('input',{type:'number',min:'1',step:'1',value:String(x.min||1),style:'width:56px',onchange:function(e){save({action:'min',id:x.id,min:e.target.value})}});var st=x.orderedAt?'On order':x.qty==null?'Count needed':x.qty<(x.min||1)?'Order':'OK';
  tb.appendChild($('tr',{},$('td',{style:'font-weight:500'},x.name),$('td',{},$('div',{style:'display:flex;gap:6px;align-items:center'},$('button',{class:'b ghost sm','aria-label':'One less',onclick:function(){save({action:'adj',id:x.id,delta:-1})}},'-'),qi,$('button',{class:'b ghost sm','aria-label':'One more',onclick:function(){save({action:'adj',id:x.id,delta:1})}},'+'))),$('td',{},mi),$('td',{style:'font-weight:500;color:'+(st==='Order'?'#8E3B2E':st==='OK'?'#3F6B45':'#7A6650')},st),$('td',{},$('button',{class:'b ghost sm',onclick:function(){if(confirm('Remove '+x.name+' from the stock list?'))save({action:'del',id:x.id})}},'Remove'))))});
 c.appendChild($('h2',{style:'margin-top:18px'},'Shelf stock'));
 c.appendChild($('div',{style:'overflow-x:auto'},$('table',{class:'stk',style:'width:100%;border-collapse:collapse;font-size:14px;min-width:540px'},$('thead',{},$('tr',{},$('th',{},'Product'),$('th',{},'In stock'),$('th',{},'Reorder below'),$('th',{},'Status'),$('th',{}))),tb)));
 var nn=$('input',{type:'text',placeholder:'Add a product'}),nq=$('input',{type:'number',min:'0',step:'1',placeholder:'In stock',style:'width:90px'});
 c.appendChild($('div',{style:'display:flex;gap:8px;flex-wrap:wrap;margin-top:10px'},nn,nq,$('button',{class:'b sm',onclick:function(){save({action:'add',name:nn.value,qty:nq.value})}},'Add product')));
 return c}

var SPOTL={led:'LED session',needling:'Skin needling',skin_consult:'Skin consultation',aesthetic_consult:'Aesthetic consultation',glassifier:'Glassifier'};
function spotsCard(){var c=$('div',{class:'card',style:'margin-bottom:14px;border-left:4px solid var(--bronze)'},$('h2',{},'Spot opened up'),$('div',{class:'note'},'Log a cancellation or free appointment here and an Instagram story goes out within the hour: "Just opened up", the day and time, and "Book through the link in our bio".'));
 if(!D.spots){if(!D._spL){D._spL=1;post('/api/spots',{action:'get'}).then(function(j){D.spots=j.spots||[];D._spL=0;render()}).catch(function(){D._spL=0})}c.appendChild($('div',{class:'empty'},'Loading...'));return c}
 function save(b){return post('/api/spots',b).then(function(j){if(j.spots){D.spots=j.spots;render()}})}
 var tm=new Date(Date.now()+36e6+864e5).toISOString().slice(0,10);
 var sv=$('select',{},Object.keys(SPOTL).map(function(k){return $('option',{value:k},SPOTL[k])})),dy=$('input',{type:'date',value:tm,min:aestToday()}),ti=$('input',{type:'time',step:'900',value:'10:00'});
 c.appendChild($('form',{class:'add',onsubmit:function(e){e.preventDefault();if(!needWho())return;if(!confirm('Post an Instagram story for '+SPOTL[sv.value]+', '+nice(dy.value)+' at '+ti.value+'?'))return;save({action:'add',service:sv.value,date:dy.value,time:ti.value})}},$('div',{},$('div',{class:'note'},'Appointment'),sv),$('div',{},$('div',{class:'note'},'Day'),dy),$('div',{},$('div',{class:'note'},'Time'),ti),$('div',{},$('button',{class:'b',type:'submit'},'Post spot story'))));
 var ST={queued:['Queued, goes out within the hour',''],posted:['Story posted',''],cancelled:['Cancelled',''],expired:['Time passed, not posted','late'],failed:['Story failed, check with Claude','late']};
 D.spots.slice(0,8).forEach(function(s){var t=ST[s.status]||[s.status,''];c.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},SPOTL[s.service]+' · '+nice(s.date)+', '+s.time),$('small',{},'Added by '+s.by+', '+fmtT(s.at)+(s.detail?' · '+s.detail:''))),$('span',{class:'pill'+(t[1]?' '+t[1]:'')},t[0]),s.taken?$('span',{class:'pill',style:'margin-left:6px'},{queued:'Taken story queued',posted:'Taken story posted',failed:'Taken story failed'}[s.taken]||s.taken):null,(s.status==='queued'||(s.status==='posted'&&!s.taken))?$('button',{class:'b sm',style:'margin-left:6px',onclick:function(){if(!needWho())return;if(confirm(s.status==='queued'?'Mark as taken? The opening story has not gone out yet, so it will be cancelled.':'Mark as taken and post a \'That spot has been booked\' story?'))save({action:'taken',id:s.id})}},'Taken'):null,s.status==='queued'?$('button',{class:'b ghost sm',style:'margin-left:6px',onclick:function(){if(!needWho())return;if(confirm('Cancel this story?'))save({action:'cancel',id:s.id})}},'Cancel'):null))});
 return c}
function synergieCard(){var c=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Synergie orders'),$('div',{class:'note'},'Fill in the top row and press Add. Tap Paid when the client pays (prepaid counts), add the date received when the stock arrives so you can let them know it is in, then tap Collected when they pick it up. An order moves to Completed once it is both paid and collected.'));
 if(!D.syn){if(!D._synL){D._synL=1;post('/api/synergie',{action:'get'}).then(function(j){D.syn=j.orders||[];D._synL=0;render()}).catch(function(){D._synL=0})}c.appendChild($('div',{class:'empty'},'Loading...'));return c}
 function save(b){return post('/api/synergie',b).then(function(j){if(j.orders){D.syn=j.orders;render()}})}
 var IS='width:100%;min-width:0;box-sizing:border-box';
 function td(x){return $('td',{style:'padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:middle'},x)}
 function head(t){t.appendChild($('tr',{},['Staff','Client name','Product','Paid','Collected','Date ordered','Date received',''].map(function(h){return $('th',{style:'text-align:left;padding:8px 6px;border-bottom:2px solid var(--line);font-weight:500;font-size:11px;text-transform:uppercase;letter-spacing:.08em;white-space:nowrap'},h)})))}
 function row(t,o){var rc=$('input',{type:'date',value:o.received||'',style:IS,onchange:function(e){if(!needWho()){e.target.value=o.received||'';return}save({action:'update',id:o.id,received:e.target.value})}});var pb=$('button',{class:'b sm'+(o.paid?' ghost':''),type:'button',title:'Tap to change',onclick:function(){if(!needWho())return;save({action:'update',id:o.id,paid:!o.paid})}},o.paid?'Paid':'Not paid');
  t.appendChild($('tr',{},td(o.staff||''),td(o.client),td(o.product),td(pb),td($('button',{class:'b sm'+(o.collected?' ghost':''),type:'button',title:'Tap to change',onclick:function(){if(!needWho())return;save({action:'update',id:o.id,collected:o.collected?'':aestToday()})}},o.collected?'Collected':'Not collected')),td(o.ordered?nice(o.ordered):'To order'),td(rc),td($('button',{class:'b ghost sm',type:'button',onclick:function(){if(!needWho())return;if(confirm('Remove this order?'))save({action:'delete',id:o.id})}},'Remove'))))}
 var t=$('table',{style:'width:100%;border-collapse:collapse;font-size:14px;min-width:900px'});head(t);
 var st=$('select',{style:IS},PEOPLE.map(function(p){return $('option',{value:p,selected:p===WHO?'selected':false},p)})),cl=$('input',{type:'text',placeholder:'Client name',style:IS}),pr=$('input',{type:'text',placeholder:'Product',style:IS}),pd=$('select',{style:IS+';min-width:135px'},$('option',{value:''},'Not paid'),$('option',{value:'1'},'Paid')),od=$('input',{type:'date',value:aestToday(),style:IS}),rv=$('input',{type:'date',style:IS});
 t.appendChild($('tr',{style:'background:var(--bg)'},td(st),td(cl),td(pr),td(pd),td(''),td(od),td(rv),td($('button',{class:'b sm',type:'button',onclick:function(){if(!needWho())return;save({action:'add',staff:st.value,client:cl.value,product:pr.value,paid:!!pd.value,ordered:od.value,received:rv.value})}},'Add'))));
 var open=D.syn.filter(function(o){return !syDone(o)}),done=D.syn.filter(function(o){return syDone(o)}).slice(0,20);
 if(!open.length)t.appendChild($('tr',{},$('td',{colspan:'8',style:'padding:12px 6px;color:var(--muted)'},'No open orders yet.')));open.forEach(function(o){row(t,o)});
 c.appendChild($('div',{style:'overflow-x:auto;margin-top:12px'},t));
 if(done.length){var t2=$('table',{style:'width:100%;border-collapse:collapse;font-size:14px;min-width:900px'});head(t2);done.forEach(function(o){row(t2,o)});var dt=$('details',{style:'margin-top:12px'},$('summary',{style:'cursor:pointer;font-size:14px'},'Completed: paid and collected ('+done.length+')'),$('div',{style:'overflow-x:auto'},t2));c.appendChild(dt)}
 return c}
function noticeBoard(){var c=$('div',{class:'card',style:'margin-bottom:14px;border-left:4px solid var(--bronze)'});
 c.appendChild($('div',{style:'display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap'},$('h2',{style:'margin:0'},'Take note'),$('a',{href:'#updates',style:'color:var(--bronze);font-size:13px'},'Edit on the Updates page')));
 if(!D.updates){if(!D._updLoading){D._updLoading=1;fetch('/api/updates',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'get'})}).then(function(r){return r.json()}).then(function(j){D.updates=j.updates||{};D._updLoading=0;render()}).catch(function(){D._updLoading=0})}c.appendChild($('div',{class:'empty'},'Loading...'));return c}
 var U=D.updates,d=new Date(),td=d.getFullYear()+'-'+('0'+(d.getMonth()+1)).slice(-2)+'-'+('0'+d.getDate()).slice(-2),any=0;
 function live(x){return !x.until||x.until>=td}
 function sec(t){return $('div',{style:'margin-top:12px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--bronze)'},t)}
 var s=U.sale;if(s&&s.title&&live(s)){any=1;c.appendChild(sec('Sale of the month'));c.appendChild($('div',{style:'font-weight:600;margin-top:4px'},s.title));if(s.details)c.appendChild($('div',{style:'white-space:pre-wrap;margin-top:2px'},s.details));if(s.until)c.appendChild($('div',{class:'note'},'Until '+nice(s.until)))}
 var of=(U.offers||[]).filter(live);if(of.length){any=1;c.appendChild(sec('Current offers'));of.forEach(function(x){c.appendChild($('div',{style:'margin-top:4px;white-space:pre-wrap'},'• '+x.text+(x.until?'  (until '+nice(x.until)+')':'')))})}
 var nt=(U.notes||[]).slice(0,8);if(nt.length){any=1;c.appendChild(sec('Notices'));nt.forEach(function(x){c.appendChild($('div',{style:'margin-top:4px'},updFmt(x.text),$('small',{class:'note',style:'margin-left:6px'},x.by+', '+fmtT(x.at))))})}
 if(!any)c.appendChild($('div',{class:'empty'},'Nothing to note yet. Add offers and notices on the Updates page.'));
 return c}
function noticeManager(){var U=D.updates,c=$('div',{class:'card'},$('h2',{},'Team notices (front page)'),$('div',{class:'note'},'Shows first on the team home. Pin to keep it at the top; ask for acknowledgement and each person taps Got it.'));
 var tx=$('textarea',{rows:'2',placeholder:'Anything every staff member needs to know'}),un=$('input',{type:'date'}),ak=$('input',{type:'checkbox'}),pn=$('input',{type:'checkbox'});
 c.appendChild($('form',{class:'add',onsubmit:function(e){e.preventDefault();if(!needWho())return;updSave({action:'add',list:'notes',text:tx.value,until:un.value,needAck:ak.checked,pinned:pn.checked})}},tx,$('div',{class:'note'},'Remove from the front page on (optional)'),un,$('label',{style:'font-size:13px'},ak,' Ask the team to acknowledge'),$('label',{style:'font-size:13px'},pn,' Pin to the top'),$('div',{},$('button',{class:'b',type:'submit'},'Post notice'))));
 var td=aestToday(),cur=U.notes.filter(function(x){return liveNote(x,td)}),old=U.notes.filter(function(x){return !liveNote(x,td)});
 function item(x){var acks=Object.keys(x.acks||{});return $('div',{class:'row'},$('div',{class:'t'},$('span',{style:'white-space:pre-wrap'},(x.pinned?'[Pinned] ':'')+x.text),$('small',{},x.by+', '+fmtT(x.at)+(x.until?' · until '+nice(x.until):'')+(x.editedBy?' · edited by '+x.editedBy+' '+fmtT(x.editedAt):'')+(x.archived?' · archived':'')),x.needAck?$('small',{},acks.length?'Acknowledged by '+acks.map(function(k){return k+' ('+fmtT(x.acks[k])+')'}).join(', '):'Waiting for acknowledgement'):null),
  $('div',{style:'display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end'},
   $('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;var v=prompt('Edit notice',x.text);if(v===null)return;var d=prompt('Remove from the front page on (YYYY-MM-DD, blank for never)',x.until||'');if(d===null)return;updSave({action:'edit',id:x.id,text:v,until:d.trim()})}},'Edit'),
   $('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;updSave({action:'pin',id:x.id})}},x.pinned?'Unpin':'Pin'),
   $('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;updSave({action:'archive',id:x.id})}},x.archived?'Restore':'Archive'),
   $('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;if(confirm('Delete this notice for good?'))updSave({action:'delete',id:x.id})}},'Delete')))}
 if(!cur.length)c.appendChild($('div',{class:'empty'},'No current notices.'));cur.forEach(function(x){c.appendChild(item(x))});
 if(old.length){var d=$('details',{style:'margin-top:8px'},$('summary',{style:'cursor:pointer;color:var(--mute);font-size:13px'},'Archived and expired ('+old.length+')'));old.forEach(function(x){d.appendChild(item(x))});c.appendChild(d)}
 return c}
function updatesView(){var wrap=$('div',{});
 if(!D.updates){wrap.appendChild($('div',{class:'empty'},'Loading...'));fetch('/api/updates',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'get'})}).then(function(r){return r.json()}).then(function(j){D.updates=j.updates||{news:[],staff:[],links:[],sale:null};render()});return wrap}
 var U=D.updates;U.offers=U.offers||[];U.notes=U.notes||[];U.referrals=U.referrals||[];
 function save(body){return post('/api/updates',body).then(function(j){if(j.updates){D.updates=j.updates;render()}})}
 function del(id){return $('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;if(confirm('Remove this?'))save({action:'delete',id:id})}},'Remove')}
 var s=U.sale,sc=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Sale of the month'));
 if(s){sc.appendChild($('div',{class:'big'},s.title));if(s.details)sc.appendChild($('div',{style:'margin-top:6px;white-space:pre-wrap'},s.details));sc.appendChild($('div',{class:'note'},(s.until?'Runs until '+nice(s.until)+'. ':'')+'Updated by '+s.by+', '+fmtT(s.at)))}else sc.appendChild($('div',{class:'empty'},'No sale set yet.'));
 var st=$('input',{type:'text',placeholder:'Sale title',value:s?s.title:''}),sd=$('textarea',{rows:'2',placeholder:'Details the team needs to know'},s?(s.details||''):''),su=$('input',{type:'date',value:s&&s.until?s.until:''});
 sc.appendChild($('details',{style:'margin-top:10px'},$('summary',{style:'cursor:pointer;color:var(--bronze)'},s?'Change the sale':'Set the sale'),$('form',{class:'add',style:'margin-top:8px',onsubmit:function(e){e.preventDefault();if(!needWho())return;save({action:'sale',title:st.value,details:sd.value,until:su.value})}},st,sd,$('div',{class:'note'},'Ends on (optional)'),su,$('div',{},$('button',{class:'b',type:'submit'},'Save sale'),s?$('button',{class:'b ghost',type:'button',style:'margin-left:8px',onclick:function(){if(!needWho())return;if(confirm('Clear the sale?'))save({action:'sale',title:''})}},'Clear'):null))));
 wrap.appendChild(sc);
 var grid=$('div',{class:'grid'});
 function listCard(key,title,ph,empty){var c=$('div',{class:'card'},$('h2',{},title)),inp=$('textarea',{rows:'2',placeholder:ph});
  c.appendChild($('form',{class:'add',onsubmit:function(e){e.preventDefault();if(!needWho())return;save({action:'add',list:key,text:inp.value})}},inp,$('div',{},$('button',{class:'b',type:'submit'},'Post'))));
  if(!U[key].length)c.appendChild($('div',{class:'empty'},empty));
  U[key].forEach(function(x){c.appendChild($('div',{class:'row'},$('div',{class:'t'},updFmt(x.text),$('small',{},x.by+', '+fmtT(x.at))),del(x.id)))});return c}
 var oc=$('div',{class:'card'},$('h2',{},'Current offers'),$('div',{class:'note'},'Shows under Important updates on the team home and drops off after the end date.')),ot=$('textarea',{rows:'2',placeholder:'e.g. 20% off LED packs with any skin consult'}),ou=$('input',{type:'date'});
 oc.appendChild($('form',{class:'add',onsubmit:function(e){e.preventDefault();if(!needWho())return;save({action:'add',list:'offers',text:ot.value,until:ou.value})}},ot,$('div',{class:'note'},'Ends on (optional)'),ou,$('div',{},$('button',{class:'b',type:'submit'},'Add offer'))));
 if(!U.offers.length)oc.appendChild($('div',{class:'empty'},'No offers running.'));
 U.offers.forEach(function(x){oc.appendChild($('div',{class:'row'},$('div',{class:'t'},updFmt(x.text),$('small',{},(x.until?'Until '+nice(x.until)+' · ':'')+x.by+', '+fmtT(x.at))),del(x.id)))});
 grid.appendChild(oc);
  grid.appendChild(noticeManager());
 grid.appendChild(listCard('news','What is going on','Events, changes and reminders for the team','Nothing posted yet.'));
 grid.appendChild(listCard('staff','Staff updates','Leave, rosters, training and wins','No staff updates yet.'));
 var lc=$('div',{class:'card'},$('h2',{},'Useful links')),lt=$('input',{type:'text',placeholder:'Name of the link'}),lu=$('input',{type:'text',placeholder:'https://'});
 lc.appendChild($('form',{class:'add',onsubmit:function(e){e.preventDefault();if(!needWho())return;save({action:'add',list:'links',text:lt.value,url:lu.value})}},lt,lu,$('div',{},$('button',{class:'b',type:'submit'},'Add link'))));
 if(!U.links.length)lc.appendChild($('div',{class:'empty'},'No links yet.'));
 U.links.forEach(function(x){lc.appendChild($('div',{class:'row'},$('div',{class:'t'},$('a',{href:x.url,target:'_blank',rel:'noopener',style:'color:var(--choc);font-weight:500'},x.text),$('small',{},'Added by '+x.by)),del(x.id)))});
 grid.appendChild(lc);wrap.appendChild(grid);return wrap}
function todayView(){var ds=aestToday(),ck=D.checks[ds]||{},due=D.checklist.filter(function(i){return dueOn(i,ds)});
 var done=due.filter(function(i){return ck[i.id]}).length,wrap=$('div',{});
 wrap.appendChild($('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},nice(ds)),$('div',{class:'big'},done+' of '+due.length+' done'),$('div',{class:'prog'},$('i',{style:'width:'+(due.length?Math.round(done*100/due.length):0)+'%'}))));
 if(!due.length){wrap.appendChild($('div',{class:'card'},$('div',{class:'empty'},D.checklist.length?'Nothing scheduled for today.':'No checklist items yet. Add them under Checklists.')));}
 var grid=$('div',{class:'grid'});
 OWNERS.forEach(function(o){var items=due.filter(function(i){return i.owner===o});if(!items.length)return;
  var c=$('div',{class:'card'},$('h2',{},o));
  items.forEach(function(i){var t=ck[i.id];c.appendChild($('div',{class:'row'+(t?' done':'')},$('input',{type:'checkbox',checked:(t||msHas('c|'+i.id+'|'+ds))?'checked':false,onchange:function(e){if(D.multi){msPick({k:'c',id:i.id,date:ds,done:!!t},e);return}if(!needWho()){e.target.checked=!e.target.checked;return}post('/api/checklist',{action:'tick',id:i.id,date:ds}).then(function(j){if(j.checks){D.checks=j.checks;D.checklog=j.checklog;render()}})}}),$('div',{class:'t'},$('span',{},i.text),i.note?$('small',{},i.note):null,t&&t.by?$('small',{},'Done by '+t.by+' at '+fmtT(t.at)):null,noteText(i,ck),noteLink(i,ds,ck))))});
  grid.appendChild(c)});
 wrap.appendChild(grid);var uf=unfinishedCard();if(uf)wrap.appendChild(uf);
 var open=D.todos.filter(function(t){return !t.done&&t.due&&t.due<=ds});
 if(open.length){var c=$('div',{class:'card',style:'margin-top:14px'},$('h2',{},'Actions due or overdue'));open.forEach(function(t){c.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},t.text),$('small',{},t.owner+' - due '+t.due)),$('span',{class:'pill'+(t.due<ds?' late':'')},t.due<ds?'overdue':'today')))});wrap.appendChild(c)}
 return wrap}

// ----- Actions -----
function nlCard(){var c=$('div',{class:'card',id:'nlideas',style:'margin-bottom:14px;border-left:4px solid var(--bronze)'},$('h2',{},'Newsletter ideas'),$('div',{class:'note',style:'margin:0 0 10px'},'Drop ideas and information for the next newsletter here as they come up, so nothing gets forgotten. Remove them once they have gone into a newsletter.'));
 var txt=$('input',{type:'text',placeholder:'Drop a newsletter idea or a bit of information',maxlength:'600'});
 function send(b){if(!needWho())return;post('/api/nlideas',b).then(function(j){if(j.nlideas){D.nlideas=j.nlideas;render()}})}
 c.appendChild($('form',{class:'add',style:'grid-template-columns:1fr auto;margin-bottom:6px',onsubmit:function(e){e.preventDefault();if(!txt.value.trim())return;send({action:'add',text:txt.value})}},txt,$('button',{class:'b',type:'submit'},'Add idea')));
 var list=D.nlideas||[];if(!list.length)c.appendChild($('div',{class:'empty'},'Nothing here yet.'));
 list.forEach(function(x){c.appendChild($('div',{class:'row',style:'align-items:center'},$('div',{style:'flex:1'},x.text,$('span',{style:'color:var(--mute);font-size:12px;margin-left:8px'},(x.by||'')+', '+fmtT(x.at))),$('button',{class:'b ghost sm',onclick:function(){send({action:'delete',id:x.id})}},'Remove')))});
 return c}
function actionsView(){var wrap=$('div',{}),ds=aestToday();wrap.appendChild(nlCard());wrap.appendChild(spotsCard());
 var txt=$('input',{type:'text',placeholder:'New action'}),own=$('select',{},OWNERS.map(function(o){return $('option',{value:o},o)})),due=$('input',{type:'date'}),urg=$('input',{type:'checkbox'}),notes=$('textarea',{rows:'2',placeholder:'Notes (optional). No phone numbers, emails or health details.'});
 var f=$('form',{class:'add wide',onsubmit:function(e){e.preventDefault();if(!needWho())return;post('/api/todos',{action:'add',text:txt.value,owner:own.value,due:due.value,notes:notes.value,urgent:urg.checked}).then(function(j){if(j.todos){D.todos=j.todos;D.todolog=j.log;render()}})}},txt,own,due,$('div',{style:'grid-column:1/-1'},notes),$('label',{style:'font-size:13px'},urg,' Urgent (shows under Urgent actions on the team home)'),$('div',{},$('button',{class:'b',type:'submit'},'Add action')));
 wrap.appendChild($('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Add an action'),f));
 function card(title,list,isDone){var c=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},title));if(!list.length)c.appendChild($('div',{class:'empty'},isDone?'Nothing completed yet.':'No open actions.'));
  list.forEach(function(t){var r=$('div',{class:'row'+(t.done?' done':'')},$('input',{type:'checkbox',checked:(t.done||msHas('t|'+t.id))?'checked':false,onchange:function(e){if(D.multi){msPick({k:'t',id:t.id,done:!!t.done},e);return}if(!needWho()){e.target.checked=!e.target.checked;return}post('/api/todos',{action:'toggle',id:t.id}).then(function(j){if(j.todos){D.todos=j.todos;D.todolog=j.log;render()}})}}),
   $('div',{class:'t'},$('span',{},t.text),$('small',{},t.owner+(t.due?' - due '+t.due:'')+(t.done&&t.doneBy?' - done by '+t.doneBy:'')),t.notes?$('small',{},t.notes):null),
   t.due&&!t.done&&t.due<ds?$('span',{class:'pill late'},'overdue'):null,
   t.done?null:$('button',{class:'b ghost sm',style:'margin-right:6px',onclick:function(){if(!needWho())return;post('/api/todos',{action:'urgent',id:t.id}).then(function(j){if(j.todos){D.todos=j.todos;D.todolog=j.log;render()}})}},t.urgent?'Not urgent':'Urgent'),
   $('button',{class:'b ghost sm',style:'margin-right:6px',onclick:function(){if(!needWho())return;var v=prompt('Add a note to this action');if(!v||!v.trim())return;var d=new Date(Date.now()+36e6).toISOString().slice(0,10);post('/api/todos',{action:'notes',id:t.id,notes:(t.notes?t.notes+' | ':'')+d+' '+WHO+': '+v.trim()}).then(function(j){if(j.todos){D.todos=j.todos;D.todolog=j.log;render()}})}},'Add note'),$('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;if(confirm('Remove this action?'))post('/api/todos',{action:'delete',id:t.id}).then(function(j){if(j.todos){D.todos=j.todos;D.todolog=j.log;render()}})}},'Remove'));c.appendChild(r)});return c}
 var open=D.todos.filter(function(t){return !t.done}).sort(function(a,b){return (a.due||'9999')<(b.due||'9999')?-1:1});
 if(!open.length)wrap.appendChild(card('Open',[],false));OWNERS.forEach(function(o){var l=open.filter(function(t){return (t.owner||'Team')===o});if(l.length)wrap.appendChild(card(o+' ('+l.length+' open)',l,false))});wrap.appendChild(card('Done',D.todos.filter(function(t){return t.done}).slice(0,15),true));return wrap}

// ----- Numbers -----
function stale(s){return s&&s.updated?'Updated '+fmtT(s.updated)+(s.source?' - '+s.source:''):'No data yet. This fills in once the daily update is switched on.'}
function kv(k,v,cls){return $('div',{class:'kv'},$('span',{},k),$('b',{class:cls||''},v))}
function moneyCard(s){var c=$('div',{class:'card'},$('h2',{},'Money'));
 if(!s){c.appendChild($('div',{class:'big blank'},'-'));c.appendChild($('div',{class:'note'},stale(s)));return c}
 c.appendChild($('div',{class:'big'},money(s.monthRevenue)));c.appendChild($('div',{class:'note'},'Revenue '+(s.monthLabel||'this month')));
 if(s.weekRevenue!=null)c.appendChild(kv('This week',money(s.weekRevenue)));
 if(s.expenses!=null)c.appendChild(kv('Expenses',money(s.expenses)));
 if(s.profit!=null)c.appendChild(kv('Profit',money(s.profit),s.profit>=0?'g':'r'));
 if(s.recurringRevenue!=null)c.appendChild(kv('Membership revenue',money(s.recurringRevenue)));
 if(s.treatmentRevenue!=null)c.appendChild(kv('Treatment revenue',money(s.treatmentRevenue)));
 (s.byCategory||[]).forEach(function(x){c.appendChild(kv(x.name,money(x.amount)))});
 c.appendChild($('div',{class:'note'},stale(s)));return c}
function leadsCard(s){var c=$('div',{class:'card'},$('h2',{},'Leads and ads'));
 if(!s){c.appendChild($('div',{class:'big blank'},'-'));c.appendChild($('div',{class:'note'},stale(s)));return c}
 var cls=s.cpl==null?'':(s.cpl<=20?'g':(s.cpl<=30?'a':'r'));
 c.appendChild($('div',{class:'big '+cls},s.cpl==null?'-':money2(s.cpl)));c.appendChild($('div',{class:'note'},'Cost per lead, '+(s.windowLabel||'last 7 days')+' (target: under $20)'));
 c.appendChild(kv('Ad spend',money2(s.spend)));c.appendChild(kv('Leads',num(s.leads)));
 if(s.newClients!=null)c.appendChild(kv('New clients in Momence',num(s.newClients)));
 (s.campaigns||[]).forEach(function(x){c.appendChild(kv(x.name+(x.status?' ('+x.status.toLowerCase()+')':''),x.leads?num(x.leads)+' leads, '+money2(x.cpl):money2(x.spend)+' spent'))});
 c.appendChild($('div',{class:'note'},stale(s)));return c}
function membersCard(s){var c=$('div',{class:'card'},$('h2',{},'Members'));
 if(!s){c.appendChild($('div',{class:'big blank'},'-'));c.appendChild($('div',{class:'note'},stale(s)));return c}
 c.appendChild($('div',{class:'big'},num(s.total)));c.appendChild($('div',{class:'note'},'Active members'+(s.target?' (target '+num(s.target)+')':'')));
 (s.byTier||[]).forEach(function(x){c.appendChild(kv(x.name,num(x.count)))});
 if(s.joinedMonth!=null)c.appendChild(kv('Joined this month',num(s.joinedMonth)));
 if(s.lostMonth!=null)c.appendChild(kv('Lost this month',num(s.lostMonth)));
 if(s.pctTreatments!=null)c.appendChild(kv('Members taking treatments',s.pctTreatments+'%'));
 c.appendChild($('div',{class:'note'},stale(s)));return c}
function pct(a,b){return b?Math.round(a/b*100)+'%':'-'}
function mom(a,b){if(!b)return '';var d=Math.round((a-b)/b*100);return ' ('+(d>=0?'+':'')+d+'% vs last month)'}
function lastFull(s){var now=new Date(Date.now()+36e6).toISOString().slice(0,7),ms=s.months.filter(function(m){return m.month<now&&m.total>0});return [ms[ms.length-1],ms[ms.length-2]]}
function opsCard(s){var c=$('div',{class:'card'},$('h2',{},'Appointments'));
 if(!s){c.appendChild($('div',{class:'big blank'},'-'));c.appendChild($('div',{class:'note'},'Press Refresh to pull from Momence.'));return c}
 var x=lastFull(s),cur=x[0],prev=x[1];
 if(!cur){c.appendChild($('div',{class:'note'},'No appointments yet.'));return c}
 c.appendChild($('div',{class:'big'},num(cur.attended)));c.appendChild($('div',{class:'note'},'Attended in '+cur.month+' (last full month)'+mom(cur.attended,prev&&prev.attended)));
 c.appendChild(kv('LED (members)',num(cur.led)));c.appendChild(kv('Skin needling',num(cur.skin)));c.appendChild(kv('Medical aesthetics',num(cur.aesth)));c.appendChild(kv('Reviews',num(cur.review)));c.appendChild(kv('Complimentary (leads)',num(cur.comp)));
 c.appendChild(kv('No-shows',num(cur.noShow),cur.noShow?'r':''));c.appendChild(kv('Late cancels',num(cur.lateCancel),cur.lateCancel?'a':''));
 if(cur.avgValue!=null)c.appendChild(kv('Average appointment value',money2(cur.avgValue)));
 c.appendChild($('div',{class:'note'},stale(s)));return c}
function funnelCard(s){var c=$('div',{class:'card'},$('h2',{},'Lead to sale'));
 if(!s)return c;var x=lastFull(s),cur=x[0],prev=x[1];if(!cur)return c;
 c.appendChild($('div',{class:'big'},pct(cur.compConverted,cur.compAttended)));c.appendChild($('div',{class:'note'},'Complimentary visits that became a sale, '+cur.month+(prev?'. Last month '+pct(prev.compConverted,prev.compAttended):'')));
 c.appendChild(kv('New clients in Momence',num(cur.newClients)+mom(cur.newClients,prev&&prev.newClients)));
 c.appendChild(kv('Complimentary booked',num(cur.compBooked)));c.appendChild(kv('Attended',num(cur.compAttended)));c.appendChild(kv('Became a sale',num(cur.compConverted)));
 c.appendChild($('div',{class:'note'},'A sale is a paid treatment or a members-only LED booking after the complimentary visit. Recent months may still catch up.'));return c}
function ledCard(s){var c=$('div',{class:'card'},$('h2',{},'LED bed and members'));
 if(!s){c.appendChild($('div',{class:'big blank'},'-'));return c}
 var x=lastFull(s),cur=x[0],prev=x[1];if(!cur)return c;var mc=s.memberCount||0;
 c.appendChild($('div',{class:'big'},pct(cur.ledBooked,cur.ledCapacity)));c.appendChild($('div',{class:'note'},'LED booked vs capacity, '+cur.month+' ('+cur.ledBooked+' of '+cur.ledCapacity+' slots)'+(prev?'. Last month '+pct(prev.ledBooked,prev.ledCapacity):'')));
 if(mc){c.appendChild(kv('Active members',num(mc)));Object.keys(s.tier||{}).forEach(function(k){c.appendChild(kv('  '+k,num(s.tier[k])))});
  c.appendChild(kv('Members who used LED',num(cur.ledPeople)+' ('+pct(cur.ledPeople,mc)+')'));
  c.appendChild(kv('Visits per member',(cur.ledAttended/mc).toFixed(1)+' this month'));
  if(cur.ledPeople)c.appendChild(kv('Visits per LED user',(cur.ledAttended/cur.ledPeople).toFixed(1)+' this month'));
  c.appendChild(kv('Members not using LED',num(Math.max(0,mc-cur.ledPeople))))}
 c.appendChild(kv('Skin needling clients',num(cur.skinPeople)));c.appendChild(kv('Aesthetics clients',num(cur.aesthPeople)));
 c.appendChild($('div',{class:'note'},'LED figures use Members Only bookings, so complimentary trials are kept out. Member count: '+(s.memberSrc||'not set')+'. Capacity: 1 bed, Mon-Fri 9-6 in 30 min slots, plus alternate Saturdays 8-12.'));return c}
function refreshBtn(){return $('button',{class:'btn',onclick:function(e){e.target.textContent='Refreshing...';fetch('/api/momence-refresh').then(function(r){return r.json()}).then(function(j){load()}).catch(function(){load()})}},'Refresh Momence numbers')}
function plRow(c,a,b){if(!a)return;c.appendChild(kv('Income',money(a.income)+(b&&b.income?mom(a.income,b.income).replace(' vs last month',''):'')));c.appendChild(kv('Expenses',money(a.expenses)));c.appendChild(kv('Profit',money(a.profit),a.profit>=0?'g':'r'))}
function xeroOrgCard(o,s){var c=$('div',{class:'card'},$('h2',{},o.name));
 if(!o.month){c.appendChild($('div',{class:'note'},'Xero did not return a profit and loss for this organisation.'));return c}
 c.appendChild($('div',{class:'big'},money(o.month.income)));c.appendChild($('div',{class:'note'},'Income, '+o.month.label+' so far'+(o.prev?mom(o.month.income,o.prev.income):'')));
 plRow(c,o.month,o.prev);
 if(o.prev)c.appendChild($('div',{class:'note'},'Last month ('+o.prev.label+'): income '+money(o.prev.income)+', profit '+money(o.prev.profit)));
 (o.month.lines||[]).forEach(function(x){c.appendChild(kv(x.name,money(x.amount)))});
 c.appendChild($('div',{class:'note'},stale(s)));return c}
function overdueCard(o,s){var c=$('div',{class:'card'},$('h2',{},'Overdue accounts - '+o.name));
 if(!o.overdue){c.appendChild($('div',{class:'note'},'Could not read invoices for this organisation.'));return c}
 c.appendChild($('div',{class:'big '+(o.overdue.total?'r':'g')},money(o.overdue.total)));c.appendChild($('div',{class:'note'},num(o.overdue.count)+' overdue invoice'+(o.overdue.count===1?'':'s')));
 o.overdue.items.forEach(function(x){c.appendChild(kv(x.name+' ('+x.days+' days)',money2(x.amount)))});
 return c}
function xeroCards(g,s,connect){var x=s.xero;
 if(!x){var c=$('div',{class:'card'},$('h2',{},'Money'),$('div',{class:'big blank'},'-'));if(connect)c.appendChild($('a',{href:'/xero/connect',class:'btn'},'Connect Xero'));else c.appendChild($('div',{class:'note'},'Xero is not set up yet.'));g.appendChild(c);return}
 x.orgs.forEach(function(o){g.appendChild(xeroOrgCard(o,x))});g.appendChild($('div',{class:'card'},$('h2',{},'Overdue accounts'),$('div',{class:'big blank'},'-'),$('div',{class:'note'},'Failed payments live in Momence. This fills in once Momence opens up payment access for the dashboard.')))}
function numbersView(){var g=$('div',{class:'grid'}),s=D.snaps||{};if(D.xeroErr)g.appendChild($('div',{class:'card'},$('h2',{},'Xero disconnected'),$('div',{class:'note'},'The Xero connection stopped working ('+D.xeroErr.status+'). Sign in again to fix it.'),$('a',{href:'/xero/connect',class:'btn'},'Reconnect Xero')));if(D.momErr)g.appendChild($('div',{class:'card'},$('h2',{},'Momence disconnected'),$('div',{class:'note'},'The Momence connection stopped working ('+D.momErr.status+'). Numbers below are the last good ones. Sign in again to fix it.'),$('a',{href:'/momence/connect',class:'btn'},'Reconnect Momence')));g.appendChild(opsCard(s.ops));g.appendChild(ledCard(s.ops));g.appendChild(funnelCard(s.ops));if(!s.ops||Date.now()-s.ops.updated>216e5){if(!window._rf){window._rf=1;fetch('/api/momence-refresh').then(function(){load()})}}xeroCards(g,s,D.xeroReady);g.appendChild(leadsCard(s.leads));g.appendChild(membersCard(s.members));g.appendChild($('div',{class:'card'},refreshBtn()));return g}

// ----- Month end -----
function monthName(m){return new Date(m+'-01T00:00:00Z').toLocaleDateString('en-AU',{month:'long',year:'numeric',timeZone:'UTC'})}
function monthShort(m){return new Date(m+'-01T00:00:00Z').toLocaleDateString('en-AU',{month:'short',timeZone:'UTC'})}
function prevMonthKey(m){var d=new Date(m+'-01T00:00:00Z');d.setUTCMonth(d.getUTCMonth()-1);return d.toISOString().slice(0,7)}
function dirWord(a,b){if(!b)return '';var d=Math.round((a-b)/b*100);return d===0?'level with':Math.abs(d)+'% '+(d>0?'up':'down')+' on'}
function chg(a,b,lowerBetter,asPts){
 if(a==null||b==null||isNaN(a)||isNaN(b))return $('span',{class:'ch'},'-');
 var d,txt;
 if(asPts){d=Math.round(a-b);txt=(d>=0?'+':'')+d+' pts'}
 else{if(!b)return $('span',{class:'ch'},a?'new':'-');d=Math.round((a-b)/b*100);txt=(d>=0?'+':'')+d+'%'}
 if(d===0)txt='same';
 var cls=d===0?'':(((d>0)!==!!lowerBetter)?'g':'r');
 return $('span',{class:'ch '+cls},txt)}
function mrow(label,a,b,fmt,lowerBetter,asPts){return $('div',{class:'mrow'},$('span',{},label),$('b',{},a==null?'-':fmt(a)),$('span',{class:'pv'},b==null?'-':fmt(b)),chg(a,b,lowerBetter,asPts))}
function mhead(a,b){return $('div',{class:'mhd'},$('span',{},''),$('span',{},a),$('span',{},b),$('span',{},'Change'))}
function pctN(a,b){return b?Math.round(a/b*100):null}
function xeroFor(o,label){var l=[o.month,o.prev,o.prev2];for(var i=0;i<l.length;i++){if(l[i]&&l[i].label===label)return l[i]}return null}
function xHist(org,key){if(org.hist&&org.hist[key])return org.hist[key];var lab=monthName(key),l=[org.month,org.prev,org.prev2];for(var i=0;i<l.length;i++){if(l[i]&&l[i].label===lab)return l[i]}return null}
var ME_COLS=['2026-05','2026-06','2026-07','2026-08','2026-09','2026-10','2026-11','2026-12'];
function mcell(k,key,val){return $('input',{type:'number',step:'any',class:'mi',value:val==null?'':val,onchange:function(e){var el=e.target;if(!needWho()){el.value=val==null?'':val;return}var v=el.value===''?null:Number(el.value),d={};d[key]=v;post('/api/month-extra',{month:k,data:d}).then(function(j){if(j&&j.ok){D.monthExtra=D.monthExtra||{};D.monthExtra[k]=j.data;render()}})}})}
function monthEndView(){var s=D.snaps||{},o=s.ops,ex=D.monthExtra||{},nowK=new Date(Date.now()+36e6).toISOString().slice(0,7),byM={},wrap=$('div',{});
 if(o)o.months.forEach(function(m){byM[m.month]=m});
 var org=s.xero&&s.xero.orgs&&s.xero.orgs[0]||null;
 var done=function(k){return k<nowK};
 var X=function(k){return done(k)&&org?xHist(org,k):null};
 var M=function(k,f){var m=byM[k];return done(k)&&m&&m.total>0?f(m):null};
 var E=function(k,key){var v=(ex[k]||{})[key];return v==null?null:v};
 var R={},V=function(key,k){return R[key]?R[key].get(k):null};
 var money1=function(v){return money(v)},n1=function(v){return (Math.round(v*10)/10).toString()},pc=function(v){return Math.round(v)+'%'};
 var rows=[];
 var sec=function(t){rows.push({sec:t})};
 var add=function(key,label,src,kind,get,fmt,agg,dir,pts){var r={key:key,label:label,src:src,kind:kind,get:get,fmt:fmt||num,agg:agg||'sum',dir:dir||null,pts:!!pts};R[key]=r;rows.push(r)};
 var man=function(key,label,fmt,agg,dir){add(key,label,'Manual','manual',function(k){return E(k,key)},fmt,agg,dir)};
 var sum=function(){var a=arguments;return function(k){var t=0,any=false;for(var i=0;i<a.length;i++){var v=V(a[i],k);if(v!=null){t+=v;any=true}}return any?t:null}};
 sec('Sales taken (Momence, ex GST)');
 man('treatRev','Treatment sales',money1,'sum','up');R.treatRev.src='Momence';
 man('discounts','Discounts given',money1,'sum','down');R.discounts.src='Momence';
 man('retailRev','Retail sales',money1,'sum','up');R.retailRev.src='Momence';
 man('memFoundation','Membership sales - Foundation',money1,'sum','up');R.memFoundation.src='Momence';
 man('memRenew','Membership sales - Renew',money1,'sum','up');R.memRenew.src='Momence';
 man('memElevate','Membership sales - Elevate',money1,'sum','up');R.memElevate.src='Momence';
 add('memTotal','Total membership sales','Calculated','calc',sum('memFoundation','memRenew','memElevate'),money1,'sum','up');
 add('momTotal','TOTAL SALES TAKEN (Momence)','Calculated','calc',function(k){var p=[V('treatRev',k),V('retailRev',k),V('memTotal',k)];if(p.every(function(x){return x==null}))return null;return p.reduce(function(a,x){return a+(x||0)},0)},money1,'sum','up');
 add('revPerMember','Avg sales per active member','Calculated','calc',function(k){var r=V('momTotal',k),m=V('totalMembers',k);return r!=null&&m?r/m:null},money1,'avg','up');
 man('avgSale','Avg sale per invoice (inc GST)',money2,'avg','up');R.avgSale.src='Momence';
 sec('Profit and loss (Xero)');
 add('totalRev','Income received (Xero)','Xero','auto',function(k){var x=X(k);return x?x.income:null},money1,'sum','up');
 add('running','Running costs','Xero','auto',function(k){var x=X(k);return x?x.expenses:null},money1,'sum','down');
 add('profit','PROFIT','Xero','auto',function(k){var x=X(k);return x?x.profit:null},money1,'sum','up');
 man('breakeven','Breakeven',money1,'avg');
 add('mxGap','Momence sales minus Xero income','Calculated','calc',function(k){var m=V('momTotal',k),x=V('totalRev',k);return m!=null&&x!=null?m-x:null},money1,'sum');
 sec('Memberships');
 man('actFoundation','Foundation - active members',num,'last','up');
 man('actRenew','Renew - active members',num,'last','up');
 man('actElevate','Elevate - active members',num,'last','up');
 man('actAnnual','Annual - active members',num,'last','up');
 add('totalMembers','Total active members','Calculated','calc',sum('actFoundation','actRenew','actElevate','actAnnual'),num,'last','up');
 man('newMembers','New members (enrolments)',num,'sum','up');
 man('cancelled','Cancelled members',num,'sum','down');
 add('netGrowth','Net member growth','Calculated','calc',function(k){var n=V('newMembers',k),c=V('cancelled',k);return n!=null?n-(c||0):null},num,'sum','up');
 add('attrition','Attrition %','Calculated','calc',function(k){var c=V('cancelled',k),b=V('totalMembers',prevMonthKey(k))||V('totalMembers',k);return c!=null&&b?c/b*100:null},function(v){return v.toFixed(1)+'%'},'avg','down',true);
 add('retention','Retention %','Calculated','calc',function(k){var a=V('attrition',k);return a!=null?100-a:null},function(v){return v.toFixed(1)+'%'},'avg','up',true);
 sec('LED therapy');
 add('ledBooked','LED sessions booked','Momence','auto',function(k){return M(k,function(m){return m.ledBooked})},num,'sum','up');
 add('ledPeople','Members who booked LED','Momence','auto',function(k){return M(k,function(m){return m.ledPeople})},num,'avg','up');
 add('ledPct','% of members using LED','Calculated','calc',function(k){var p=V('ledPeople',k),m=V('totalMembers',k);return p!=null&&m?p/m*100:null},pc,'avg','up',true);
 add('ledAvg','Avg LED sessions per active member','Calculated','calc',function(k){var b=V('ledBooked',k),m=V('totalMembers',k);return b!=null&&m?b/m:null},n1,'avg','up');
 add('util','Utilisation % (LED bed)','Momence','auto',function(k){return M(k,function(m){return pctN(m.ledBooked,m.ledCapacity)})},pc,'avg','up',true);
 sec('Skin needling');
 add('skin','Skin needling sessions','Momence','auto',function(k){return M(k,function(m){return m.skin})},num,'sum','up');
 sec('Marketing and leads');
 man('mktSpend','Marketing spend',money1,'sum');
 man('metaSpend','Meta spend',money1,'sum');
 man('leads','Leads generated',num,'sum','up');
 add('cpl','Cost per lead','Calculated','calc',function(k){var sp=V('metaSpend',k),l=V('leads',k);return sp!=null&&l?sp/l:null},money2,'avg','down');
 sec('LASER funnel (consultations)');
 add('fLeads','Leads','Calculated','calc',function(k){return V('leads',k)},num,'sum','up');
 add('appts','Consultations booked','Momence','auto',function(k){return M(k,function(m){return m.compBooked})},num,'sum','up');
 add('shows','Consultations attended','Momence','auto',function(k){return M(k,function(m){return m.compAttended})},num,'sum','up');
 add('noShows','Consultation no shows','Momence','auto',function(k){return M(k,function(m){return m.compNoShow})},num,'sum','down');
 add('compJoined','Consultations that joined','Momence','auto',function(k){return M(k,function(m){return m.compJoined})},num,'sum','up');
 add('visitSale','Consultation to member rate','Calculated','auto',function(k){return M(k,function(m){return pctN(m.compJoined,m.compAttended)})},pc,'avg','up',true);
 add('enrol','Enrolments (all new members)','Calculated','calc',function(k){return V('newMembers',k)},num,'sum','up');
 man('referrals','Referrals',num,'sum','up');
 sec('All clinic appointments');
 add('allAppts','All appointments booked','Momence','auto',function(k){return M(k,function(m){return m.total})},num,'sum','up');
 add('allShows','All appointments attended','Momence','auto',function(k){return M(k,function(m){return m.attended})},num,'sum','up');
 add('allNoShows','All no shows','Momence','auto',function(k){return M(k,function(m){return m.noShow})},num,'sum','down');
 sec('Social media');
 man('igFollowers','Followers - Insta',num,'last','up');
 man('fbFollowers','Followers - Facebook',num,'last','up');
 man('reach','Reach',num,'sum','up');
 man('profileVisits','Profile visits',num,'sum','up');
 man('webClicks','Website clicks',num,'sum','up');
 man('dmEnq','DM enquiries',num,'sum','up');
 man('consultBookings','Consultation bookings',num,'sum','up');
 man('saves','Saves',num,'sum','up');
 man('shares','Shares',num,'sum','up');
 man('googleReviews','Google reviews gained',num,'sum','up');
 var hd=$('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Third Space - month-end performance dashboard'),$('div',{class:'big'},'Financial year 2026'),
  $('div',{class:'note'},'Blue figures are typed in each month (pick your name at the top right first). Black figures fill themselves. The Source column says where each figure comes from.'),
  $('div',{class:'note'},'Green or red means the figure moved 15% or more from the month before (5 points for percentages). Green is better, red is worse. Months that have not finished yet stay blank.'));
 wrap.appendChild(hd);
 var thead=$('tr',{},$('th',{},'KPI'),$('th',{class:'src'},'Source'));
 ME_COLS.forEach(function(k){thead.appendChild($('th',{},monthShort(k)))});thead.appendChild($('th',{class:'tot'},'YTD / Avg'));
 var tb=$('tbody',{}),lastDone=null;ME_COLS.forEach(function(k){if(done(k))lastDone=k});
 rows.forEach(function(r){
  if(r.sec){tb.appendChild($('tr',{class:'sec'},$('td',{},r.sec),$('td',{colspan:String(ME_COLS.length+2)},'')));return}
  var big=/^[A-Z ]+$/.test(r.label),tr=$('tr',{},$('td',{},big?$('b',{},r.label):r.label),$('td',{class:'src'},r.src)),vals=[];
  ME_COLS.forEach(function(k){var v=r.get(k),cls='';
   if(r.kind==='manual'){tr.appendChild($('td',{class:k===lastDone?'cur':''},mcell(k,r.key,v)));if(v!=null)vals.push(v);return}
   if(v==null||isNaN(v))cls='na';
   else{var pv=r.get(prevMonthKey(k));if(pv!=null&&!isNaN(pv)&&r.dir){var bg=r.pts?Math.abs(v-pv)>=5:(pv?Math.abs((v-pv)/pv)>=0.15:v>0),up=v>pv;if(bg)cls=(up!==(r.dir==='down'))?'g':'r'}vals.push(v)}
   if(k===lastDone)cls+=' cur';
   tr.appendChild($('td',{class:cls},v==null||isNaN(v)?'-':r.fmt(v)))});
  var ag='-';if(vals.length){var t=0;vals.forEach(function(x){t+=x});ag=r.fmt(r.agg==='sum'?t:(r.agg==='last'?vals[vals.length-1]:t/vals.length))}
  tr.appendChild($('td',{class:'tot'},ag));tb.appendChild(tr)});
 var tw=$('div',{class:'tw'},$('table',{class:'m360'},$('thead',{},thead),tb));
 wrap.appendChild($('div',{class:'card'},tw));
 var li=thead.children[2+ME_COLS.indexOf(lastDone||ME_COLS[0])];setTimeout(function(){if(li&&tw.scrollWidth>tw.clientWidth)tw.scrollLeft=Math.max(0,li.offsetLeft+li.offsetWidth-tw.clientWidth+110)},0);
 wrap.appendChild($('div',{class:'note',style:'margin-top:14px'},'The Sales section is what was taken in Momence, with GST taken out (May to August came from the old CRM, Juvae). The Profit and loss section is from Xero, which records money when it lands in the bank, so the two will differ by payout timing and card fees. The gap row shows by how much. Appointment figures come from Momence bookings. Member and revenue splits are typed in until Momence shares them with the dashboard.'));
 return wrap}

// ----- Checklists (manage) -----
function itemForm(it,done){var isNew=!it;it=it||{text:'',owner:'Team',freq:'weekly',days:[1,2,3,4,5],dom:1,note:''};
 var txt=$('input',{type:'text',value:it.text,placeholder:'Task'}),own=$('select',{},OWNERS.map(function(o){return $('option',{value:o,selected:o===it.owner?'selected':false},o)})),
 fr=$('select',{onchange:function(){dayBox.className='days'+(fr.value==='weekly'?'':' hide');domIn.className=fr.value==='monthly'?'':'hide'}},$('option',{value:'weekly',selected:it.freq==='weekly'?'selected':false},'Weekly (choose days)'),$('option',{value:'monthly',selected:it.freq==='monthly'?'selected':false},'Monthly (day of month)')),
 boxes=[1,2,3,4,5,6,0].map(function(d){return $('input',{type:'checkbox',value:d,checked:(it.days||[]).indexOf(d)>-1?'checked':false})}),
 dayBox=$('div',{class:'days'+(it.freq==='weekly'?'':' hide')},[1,2,3,4,5,6,0].map(function(d,i){return $('label',{},boxes[i],' '+DAYN[d])})),
 domIn=$('input',{type:'number',min:'1',max:'31',value:it.dom,class:it.freq==='monthly'?'':'hide',placeholder:'Day of month'}),
 note=$('input',{type:'text',value:it.note||'',placeholder:'Note (optional)'});
 return $('form',{class:'add',onsubmit:function(e){e.preventDefault();if(!needWho())return;var days=boxes.filter(function(b){return b.checked}).map(function(b){return +b.value});
  post('/api/checklist',{action:isNew?'add':'update',id:it.id,text:txt.value,owner:own.value,freq:fr.value,days:days,dom:+domIn.value||1,note:note.value}).then(function(j){if(j.checklist){D.checklist=j.checklist;D.checklog=j.checklog;D.checks=j.checks;done();render()}})}},
  txt,$('div',{style:'display:flex;gap:8px'},own,fr),dayBox,domIn,note,$('div',{},$('button',{class:'b',type:'submit'},isNew?'Add to checklist':'Save'),' ',isNew?null:$('button',{class:'b ghost',type:'button',onclick:function(){done();render()}},'Cancel')))}
var EDIT=null;
function listsView(){var wrap=$('div',{});
 wrap.appendChild($('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Add a repeating task'),itemForm(null,function(){})));
 var grid=$('div',{class:'grid'});
 OWNERS.forEach(function(o){var items=D.checklist.filter(function(i){return i.owner===o});if(!items.length)return;var c=$('div',{class:'card'},$('h2',{},o));
  items.forEach(function(i){if(EDIT===i.id){c.appendChild(itemForm(i,function(){EDIT=null}));return}
   var when=i.freq==='monthly'?'Monthly, day '+i.dom:(i.days.length===5&&[1,2,3,4,5].every(function(d){return i.days.indexOf(d)>-1})?'Every weekday':[1,2,3,4,5,6,0].filter(function(d){return i.days.indexOf(d)>-1}).map(function(d){return DAYN[d]}).join(', '));
   c.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},i.text),$('small',{},when+(i.note?' - '+i.note:''))),$('button',{class:'b ghost sm',onclick:function(){EDIT=i.id;render()}},'Edit'),$('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;if(confirm('Remove this task from the checklist?'))post('/api/checklist',{action:'delete',id:i.id}).then(function(j){if(j.checklist){D.checklist=j.checklist;D.checklog=j.checklog;render()}})}},'Remove')))});
  grid.appendChild(c)});
 if(!D.checklist.length)wrap.appendChild($('div',{class:'card'},$('div',{class:'empty'},'Nothing here yet. Add your first repeating task above.')));
 wrap.appendChild(grid);return wrap}

// ----- History -----
function historyView(){loadUpdates();var all=D.todolog.map(function(x){return x}).concat(D.checklog).concat((D.updates&&D.updates.log)||[]).sort(function(a,b){return b.at-a.at}).slice(0,150),c=$('div',{class:'card'},$('h2',{},'Recent activity'));
 if(!all.length)c.appendChild($('div',{class:'empty'},'Nothing yet.'));
 all.forEach(function(x){c.appendChild($('div',{class:'row'},$('div',{class:'t'},$('span',{},(x.who||'Someone')+' '+x.action+': '+x.text),x.detail?$('small',{},x.detail):null),$('span',{class:'pill'},fmtT(x.at))))});return c}

function tplCopyBtn(label,txt){var b=$('button',{class:'b sm',onclick:function(){var done=function(){b.textContent='Copied';setTimeout(function(){b.textContent=label},1500)};var fb=function(){var ta=document.createElement('textarea');ta.value=txt;document.body.appendChild(ta);ta.select();try{document.execCommand('copy')}catch(e){}ta.remove();done()};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(txt).then(done,fb)}else{fb()}}},label);return b}
function templatesView(){var NL=String.fromCharCode(10);
var T=[
{title:'SMS: New client form',when:'Send by text when a new client books a skin consultation or LED appointment',body:["We're looking forward to welcoming you to Third Space Aesthetics.","","Before your appointment, please set aside approximately 10 minutes to complete your client consultation form. This helps us understand your skin, lifestyle, medical history and individual needs, allowing us to make the most of your time with us.","","We've combined your consultation questions and LED treatment consent into one simple form, so there's no need to complete multiple documents.","","Complete your client consultation form: https://thirdspaceaesthetics.com.au/client-form","","Your information is treated with the utmost care and confidentiality and is only accessible to authorised members of our team.","","We look forward to seeing you in clinic.","The Third Space Aesthetics Team"]},
{title:'SMS 1: Gentle reminder',when:'1 to 3 days after a failed payment',body:["Hi [first name], it's Third Space. Your payment of $[amount] on [date] didn't go through. You can update your card in the Momence app, or reply and we'll help. Thank you."]},
{title:'SMS 2: Follow-up',when:'About 7 days after the failed payment, if still unpaid',body:["Hi [first name], a quick follow-up from Third Space. Your payment of $[amount] from [date] is still outstanding. Please update your card in the Momence app or call us on [phone] and we'll sort it together."]},
{title:'SMS 3: Final text',when:'About 14 days after the failed payment, if still unpaid',body:["Hi [first name], your Third Space account still has $[amount] outstanding from [date]. Please settle this by [due date]. If something has changed for you, reply or call [phone] and we can talk it through."]},
{title:'Email: Overdue account still unpaid',when:'After SMS 3, if the balance is still unpaid',subject:'Outstanding balance on your Third Space account',body:['Dear [first name],','',"We're writing about an outstanding balance on your Third Space Aesthetics account.",'','Amount outstanding: $[amount]','Payment due: [date(s) of the failed payment]','Membership: [membership name]','',"We've tried to collect this payment and contacted you by text on [dates], but it remains unpaid.",'','As set out in your membership terms and conditions, membership payments are collected weekly, and keeping your payment details up to date is the member\u2019s responsibility. Please arrange payment by [due date]. You can:','','- update your card details in the Momence app so we can retry the payment, or','- call us on [phone] to pay over the phone.','',"If payment isn't received by [due date], [next step under your terms and conditions].",'',"If your circumstances have changed, please let us know. We'd much rather talk it through with you.",'','Kind regards,','Nichola and Fernanda','Third Space Aesthetics','[phone] | hello@thirdspaceaesthetics.com']},
{title:'Email: Terms and conditions reminder',when:'Any time a member needs a reminder of their membership terms',subject:'A reminder about your membership terms',body:['Dear [first name],','','A quick reminder of a few key points from your Third Space membership terms and conditions.','','Payments: your membership is billed weekly to the card saved in Momence. Please keep your details up to date so payments go through.','','Minimum term: [Foundation membership has a 12-week minimum term and then continues weekly / your membership minimum term].','',"Failed payments: if a payment doesn't go through, we'll let you know and ask you to update your details. [What happens if a balance stays unpaid].",'','Cancelling: [notice period and how to cancel].','','Appointments: [late cancellation and no-show policy].','','You can read the full terms and conditions here: [link].','',"If you have any questions, just reply to this email. We're always happy to help.",'','Warmly,','Nichola and Fernanda','Third Space Aesthetics']}
];
var wrap=$('div',{});
wrap.appendChild($('div',{class:'card',style:'margin-bottom:14px'},[$('h2',{},'Templates'),$('div',{},'Copy a template, then replace everything in [square brackets] before you send it. Overdue accounts show in Momence as failed payments.')]));
var g=$('div',{class:'grid'});
T.forEach(function(t){var text=t.body.join(NL);var c=$('div',{class:'card'},[$('h2',{},t.title),$('div',{class:'note',style:'margin:0 0 10px'},'When: '+t.when)]);
if(t.subject)c.appendChild($('div',{style:'margin-bottom:8px'},[$('strong',{},'Subject: '),t.subject]));
c.appendChild($('div',{style:'white-space:pre-wrap;background:#fff;border:1px solid var(--line);border-radius:8px;padding:12px 14px;font-size:14px;line-height:1.55'},text));
var bt=$('div',{style:'display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;align-items:center'});
bt.appendChild(tplCopyBtn(t.subject?'Copy email':'Copy text',text));
if(t.subject)bt.appendChild(tplCopyBtn('Copy subject',t.subject));else bt.appendChild($('span',{class:'pill'},text.length+' characters'));
c.appendChild(bt);g.appendChild(c)});
wrap.appendChild(g);return wrap}


function pfM(n){return n==null||isNaN(n)?'-':new Intl.NumberFormat('en-AU',{style:'currency',currency:'AUD',maximumFractionDigits:0}).format(Math.round(n))}
function pfPc(a,b){return b?Math.round(a/b*100)+'%':'-'}
function pfGroup(n){n=String(n).toLowerCase();if(/consult/.test(n))return 'consult';if(/tox|anti.?wrinkle|wrinkle|frown|crow|forehead|masseter|botox|dysport|letybo/.test(n))return 'tox';if(/filler|lip|cheek|chin|jaw|tear|dermal|profhilo|skin booster|hyal/.test(n))return 'filler';if(/needl|microneedl|collagen induction|pen/.test(n))return 'needling';if(/led|light/.test(n))return 'led';if(/peel|facial|hydra|dermaplan|cleanse/.test(n))return 'facial';return 'other'}
function pfKind(n){n=String(n).toLowerCase();if(/botox|dysport|xeomin|letybo|relatox|botulinum|daxxify|\btox/.test(n))return 'tox';if(/juvederm|restylane|belotero|teosyal|stylage|filler|profhilo|revanesse|saypha|hyal|neauvia|sculptra|radiesse/.test(n))return 'filler';if(/synergie|skincare|serum|cream|spf|cleanser/.test(n))return 'retail';return 'other'}
function pfCsv(t){var rows=[],row=[],f='',q=false;for(var i=0;i<t.length;i++){var ch=t[i];if(q){if(ch=='"'){if(t[i+1]=='"'){f+='"';i++}else q=false}else f+=ch}else{if(ch=='"')q=true;else if(ch==','){row.push(f);f=''}else if(ch=='\n'||ch=='\r'){if(ch=='\r'&&t[i+1]=='\n')i++;row.push(f);f='';if(row.some(function(x){return x.trim()}))rows.push(row);row=[]}else f+=ch}}row.push(f);if(row.some(function(x){return x.trim()}))rows.push(row);return rows}
function pfNum(v){var n=Number(String(v==null?'':v).replace(/[^0-9.\-]/g,''));return isNaN(n)?0:n}
function profitView(){
 var P=D.pf||(D.pf={month:new Date(Date.now()+36000000).toISOString().slice(0,7),res:null,loading:0,edit:null,stock:null,msg:''});
 var w=$('div',{});
 if(!document.getElementById('pfcss')){var st=document.createElement('style');st.id='pfcss';st.textContent='.pft{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:12px 0}.pft .card{margin:0}.pft .lab{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted,#7A6650)}.pft .card.dark{background:var(--choc,#694927);color:#FBF8F3}.pft .card.dark .lab,.pft .card.dark .note{color:#EADBC6}.pfw{overflow-x:auto}.pfw table{width:100%;border-collapse:collapse;font-size:14px}.pfw th,.pfw td{text-align:left;padding:8px 7px;border-bottom:1px solid var(--line,#E2D6C6);vertical-align:middle}.pfw th{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted,#7A6650);font-weight:500}.pfw .n{text-align:right;white-space:nowrap}.pfw input{width:74px;padding:6px 7px}.pfw select{padding:6px}.pfw tr.tot td{font-weight:600;border-bottom:0}.pfw tr.sub td{color:var(--muted,#7A6650);font-size:13px}.pfa li{margin:0 0 10px;line-height:1.5}.pfa b{font-weight:600}.pfok{padding:10px 14px;border-radius:10px;margin:10px 0;font-size:14px}.pfok.g{background:#E3EDDF;color:#3F6B45}.pfok.a{background:#F4E6CC;color:#8A5A12}.pfbad{color:#9A3B2A;font-weight:600}.pfgood{color:#3F6B45;font-weight:600}';document.head.appendChild(st)}
 if(['Nichola','Fernanda'].indexOf(WHO)<0){w.appendChild($('div',{class:'card'},$('h2',{},'Profit'),$('div',{class:'note'},'This tab shows wages and margins, so it is for Nichola and Fernanda. Pick your name at the top right.')));return w}
 function load(action,extra){P.loading=action||'get';render();var body={action:action||'get',month:P.month};Object.keys(extra||{}).forEach(function(k){body[k]=extra[k]});post('/api/profit',body).then(function(j){P.loading=0;if(j&&j.ok){P.res=j;P.edit=null;P.stock=null;P.msg=action&&action!=='get'&&action!=='momence'?'Saved.':''}else{P.msg=(j&&j.error)||'Something went wrong'}render()}).catch(function(){P.loading=0;P.msg='Could not reach the dashboard';render()})}
 if(!P.res&&!P.loading){load('get')}
 var head=$('div',{class:'card'},$('h2',{},'Profit'),$('div',{class:'note'},'Our real monthly profit. Sales and treatments come from Momence, bills and wages from Xero, stock from Juvae. Costs per treatment are ours to set below.'));
 var mp=$('input',{type:'month',value:P.month,onchange:function(e){P.month=e.target.value||P.month;P.res=null;render()}});
 head.appendChild($('div',{style:'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px'},mp,$('button',{class:'b ghost sm',onclick:function(){load('momence',{force:true})}},P.loading==='momence'?'Pulling from Momence...':'Refresh Momence'),$('button',{class:'b ghost sm',onclick:function(){load('xerorefresh')}},P.loading==='xerorefresh'?'Checking Xero...':'Refresh Xero')));
 if(P.msg)head.appendChild($('div',{class:'pfok '+(P.msg==='Saved.'?'g':'a')},P.msg));
 w.appendChild(head);
 var R=P.res;
 if(!R){w.appendChild($('div',{class:'card'},$('div',{class:'empty'},P.loading?'Pulling the month from Momence. This can take up to a minute the first time...':'Loading...')));return w}
 var S=P.edit||(P.edit=JSON.parse(JSON.stringify(R.settings||{items:{}})));S.items=S.items||{};
 var MO=R.momence||{sales:{},kinds:{},bookings:{}},X=(R.data&&R.data.xero)||null,G=S.gstIncl===false?1:1.1;
 // sources
 var src=$('div',{class:'note',style:'margin-top:8px'});
 src.appendChild(document.createTextNode('Momence: '+(MO.pulledAt?'pulled '+fmtT(MO.pulledAt):'not yet')+(MO.salesError?' ('+MO.salesError+')':'')+'. Xero: '+(X?(X.source==='xero'?'live':'added by Claude from Xero')+', '+fmtT(X.at):'not in yet')+'. Juvae: '+(R.data&&R.data.juvae?R.data.juvae.file+' ('+R.data.juvae.rows+' rows)':'no file uploaded')+'. End of day: '+R.eod.days+' days closed.'));
 head.appendChild(src);
 // ---- revenue (ex GST)
 var K=MO.kinds||{},rev={treat:(K.treatment||0)/G,mem:(K.membership||0)/G,retail:(K.retail||0)/G,other:(K.other||0)/G};rev.total=rev.treat+rev.mem+rev.retail+rev.other;
 // ---- stock
 var stock=P.stock||(P.stock=JSON.parse(JSON.stringify((R.data&&R.data.stock)||{})));
 if(!Object.keys(stock).length&&R.prevStock){Object.keys(R.prevStock).forEach(function(k){var p=R.prevStock[k];var c=(p.opening||0)+(p.bought||0)-(p.used||0);if(c>0)stock[k]={kind:p.kind,opening:c,bought:0,used:0,unitCost:p.unitCost,boughtCost:0}})}
 var SK=Object.keys(stock),used={tox:0,filler:0,retail:0,other:0},bought=0,openV=0,closeV=0,juvaeUsed=false;
 SK.forEach(function(k){var s=stock[k],uc=Number(s.unitCost)||0;if(Number(s.used)>0)juvaeUsed=true;used[s.kind||'other']+=(Number(s.used)||0)*uc;bought+=Number(s.boughtCost)||(Number(s.bought)||0)*uc;openV+=(Number(s.opening)||0)*uc;closeV+=((Number(s.opening)||0)+(Number(s.bought)||0)-(Number(s.used)||0))*uc});
 var prodSrc='Juvae dispensing';
 if(!juvaeUsed||!(used.tox+used.filler)){used.tox=(R.eod.xeomin||0)*(Number(S.xeominUnitCost)||0)+(R.eod.dysport||0)*(Number(S.dysportUnitCost)||0)+R.eod.tox*(Number(S.toxUnitCost)||0);used.filler=R.eod.filler*(Number(S.fillerUnitCost)||0);prodSrc='end of day units ('+(R.eod.xeomin||0)+' Xeomin, '+(R.eod.dysport||0)+' Dysport, '+R.eod.filler+' filler)'}
 // ---- Xero split
 var xi=X?X.income||{}:{},xe=X?X.expenses||{}:{},isStock=function(n){return /cogs|cost of goods|consumable/i.test(n)},over=0,wages=0,xStock=0,xCons=0,xRetail=0,xInc=0,xExp=0;
 Object.keys(xi).forEach(function(k){xInc+=xi[k]});
 Object.keys(xe).forEach(function(k){var v=xe[k];xExp+=v;if(isStock(k)){xStock+=v;if(/consumable/i.test(k))xCons+=v;if(/retail/i.test(k))xRetail+=v}else{over+=v;if(/wage|salar|super/i.test(k))wages+=v}});
 // ---- treatments
 var B=MO.bookings||{},SA=MO.sales||{},names={};
 Object.keys(B).forEach(function(k){names[k]=1});Object.keys(SA).forEach(function(k){if(SA[k].kind==='treatment')names[k]=1});
 var rows=Object.keys(names).map(function(k){var b=B[k]||{},s=SA[k]&&SA[k].kind==='treatment'?SA[k]:null,it=S.items[k]||{};var sessions=b.count||(s?s.count:0);var g=it.group||pfGroup(k);var mins=it.minutes||(b.count?Math.round(b.minutes/b.count):0);return {name:k,group:g,sessions:sessions,revenue:s?s.amount/G:0,it:it,mins:mins,set:!!(S.items[k]&&(S.items[k].consumables||S.items[k].script||S.items[k].minutes))}}).filter(function(r){return r.sessions||r.revenue}).sort(function(a,b){return b.revenue-a.revenue||b.sessions-a.sessions});
 var gs={};rows.forEach(function(r){gs[r.group]=(gs[r.group]||0)+r.sessions});
 var consEst=0,scriptEst=0,anySet=false;
 rows.forEach(function(r){var it=r.it;r.cons=Number(it.consumables)||0;r.script=Number(it.script)||0;r.labour=(Number(S.nurseRate)||0)*r.mins/60;r.product=(r.group==='tox'||r.group==='filler')&&gs[r.group]?used[r.group]/gs[r.group]:0;r.cost=r.cons+r.script+r.labour+r.product;r.price=r.sessions?r.revenue/r.sessions:0;r.margin=r.price-r.cost;consEst+=r.cons*r.sessions;scriptEst+=r.script*r.sessions;if(r.set)anySet=true});
 var consUse=anySet&&consEst?consEst:xCons,consLab=anySet&&consEst?'from our costs per treatment':'Xero purchases (set costs per treatment for a truer figure)';
 var retailCost=used.retail||(Number(S.retailCostPct)?rev.retail*S.retailCostPct/100:xRetail),retailLab=used.retail?'Juvae/stock used':Number(S.retailCostPct)?S.retailCostPct+'% of retail sales':'Xero purchases';
 var direct=used.tox+used.filler+used.other+retailCost+consUse;
 var gross=rev.total-direct,real=gross-over,book=xInc-xExp;
 // ---- tiles
 function tile(lab,val,sub,dark){return $('div',{class:'card'+(dark?' dark':'')},$('div',{class:'lab'},lab),$('div',{class:'big'},val),sub?$('div',{class:'note'},sub):null)}
 var T=$('div',{class:'pft'});
 T.appendChild(tile('Real profit',pfM(real),pfPc(real,rev.total)+' of sales',1));
 T.appendChild(tile('Sales (ex GST)',pfM(rev.total),'Momence'));
 T.appendChild(tile('Treatment costs',pfM(direct),'Product, retail stock, consumables'));
 T.appendChild(tile('Gross margin',pfPc(gross,rev.total),pfM(gross)+' kept before overheads'));
 T.appendChild(tile('Overheads',pfM(over),'Rent, wages, ads and the rest'));
 T.appendChild(tile('Xero says',X?pfM(book):'-',X?'Difference is mostly stock timing':'Xero not in yet'));
 w.appendChild(T);
 // ---- advice
 var adv=[];
 if(!MO.pulledAt||MO.salesError)adv.push(['Momence sales are missing for this month','Hit Refresh Momence. Without sales the margins below are not real.']);
 if(!X)adv.push(['Xero is not in for this month','Ask Claude to add the Xero figures, or add the Xero client secret in Cloudflare so it refreshes by itself.']);
 var unset=rows.filter(function(r){return !r.set&&r.group!=='consult'});
 if(unset.length)adv.push(['Costs not set for '+unset.length+' treatment'+(unset.length>1?'s':''),'Add consumables, script fee and minutes for '+unset.slice(0,4).map(function(r){return r.name}).join(', ')+(unset.length>4?' and others':'')+'. Until then their margins look better than they are.']);
 rows.filter(function(r){return r.set&&r.revenue&&r.price&&r.margin/r.price<0.5}).slice(0,3).forEach(function(r){adv.push([r.name+' keeps only '+pfPc(r.margin,r.price),'Costs '+money2(r.cost)+' to deliver against an average price of '+money2(r.price)+'. Worth reviewing the price, the time it takes, or what goes into the kit.'])});
 if(rev.mem){var led=rows.filter(function(r){return r.group==='led'});var ledCost=led.reduce(function(s,r){return s+(r.cons+r.labour)*r.sessions},0),ledN=led.reduce(function(s,r){return s+r.sessions},0);if(ledN&&ledCost)adv.push(['Memberships: '+pfM(rev.mem)+' in, '+ledN+' LED sessions delivered','Those sessions cost about '+pfM(ledCost)+' in consumables and nurse time, so memberships keep '+pfPc(rev.mem-ledCost,rev.mem)+'.'])}
 if(X&&xStock&&direct&&xStock>direct*1.4)adv.push(['We bought '+pfM(xStock)+' of stock but used about '+pfM(direct),'The difference is cash sitting on the shelf. Fine if it was a planned bulk order, worth watching if it keeps happening.']);
 if(SK.length&&used.tox+used.filler>0&&closeV>2*(used.tox+used.filler+used.other))adv.push(['Stock on hand is '+pfM(closeV),'That is more than two months of use. Order closer to what we need and keep the cash.']);
 if(anySet&&xCons&&consEst&&Math.abs(xCons-consEst)/consEst>0.3)adv.push(['Consumables: we estimate '+pfM(consEst)+', Xero shows '+pfM(xCons)+' bought','A big gap means either the kit costs are off or we bought ahead. Check the costs per treatment.']);
 var avgM=0,cnt=0;rows.forEach(function(r){if(r.set&&r.revenue){avgM+=r.margin*r.sessions;cnt+=r.sessions}});
 if(cnt&&over){var per=avgM/cnt;if(per>0)adv.push(['Break-even is about '+Math.ceil((over-rev.mem)/per)+' paid treatments a month','Overheads of '+pfM(over)+', less membership income, divided by an average margin of '+money2(per)+' per treatment. We delivered '+cnt+' this month.'])}
 if(MO.pulledAt&&X&&xInc&&Math.abs(xInc-rev.total)/xInc>0.1)adv.push(['Momence and Xero income differ by '+pfM(Math.abs(xInc-rev.total)),'Momence shows '+pfM(rev.total)+' ex GST, Xero '+pfM(xInc)+'. Usually timing of payouts or card fees, but worth reconciling.']);
 var ac=$('div',{class:'card'},$('h2',{},'What I’d look at'));
 if(!adv.length)ac.appendChild($('div',{class:'note'},'Nothing stands out this month.'));else{var ul=$('ul',{class:'pfa'});adv.forEach(function(a){ul.appendChild($('li',{},$('b',{},a[0]),$('div',{class:'note'},a[1])))});ac.appendChild(ul)}
 w.appendChild(ac);
 // ---- real P&L
 function line(l,v,cls,sub){return $('tr',{class:cls||''},$('td',{},l,sub?$('div',{class:'note'},sub):null),$('td',{class:'n'},pfM(v)))}
 var pb=$('tbody',{});
 pb.appendChild(line('Treatments',rev.treat,'',null));pb.appendChild(line('Memberships',rev.mem));pb.appendChild(line('Retail',rev.retail));if(rev.other)pb.appendChild(line('Other (script fees and the like)',rev.other));
 pb.appendChild(line('Sales',rev.total,'tot',G>1?'Momence, GST taken out':'Momence'));
 pb.appendChild(line('Tox used',-used.tox,'sub',prodSrc));pb.appendChild(line('Filler used',-used.filler,'sub',prodSrc));if(used.other)pb.appendChild(line('Other product used',-used.other,'sub'));
 pb.appendChild(line('Retail stock sold',-retailCost,'sub',retailLab));pb.appendChild(line('Consumables',-consUse,'sub',consLab));
 pb.appendChild(line('Gross profit',gross,'tot',pfPc(gross,rev.total)+' margin'));
 Object.keys(xe).filter(function(k){return !isStock(k)}).sort(function(a,b){return xe[b]-xe[a]}).forEach(function(k){pb.appendChild(line(k,-xe[k],'sub','Xero'))});
 pb.appendChild(line('Real profit',real,'tot',pfPc(real,rev.total)+' of sales'));
 w.appendChild($('div',{class:'card'},$('h2',{},'Real profit and loss'),$('div',{class:'note'},'Stock is counted when we use it, not when we buy it. That is the difference from Xero.'),$('div',{class:'pfw'},$('table',{},pb))));
 // ---- treatments table
 var tc=$('div',{class:'card'},$('h2',{},'Cost and margin per treatment'),$('div',{class:'note'},'Sessions and times come from Momence bookings. Type what goes into each one: consumables (needles, gauze, cleanser, gloves), script fee, minutes. Product for tox and filler is added from stock used.'));
 var tb=$('tbody',{});
 var GRP=['tox','filler','needling','led','facial','consult','other'];
 rows.forEach(function(r){var it=S.items[r.name]||(S.items[r.name]={});
  function inp(f,ph){return $('input',{type:'number',min:'0',step:'any',inputmode:'decimal',placeholder:ph,value:it[f]==null||it[f]===0?'':it[f],oninput:function(e){it[f]=e.target.value},onchange:function(){render()}})}
  var sel=$('select',{onchange:function(e){it.group=e.target.value;render()}});GRP.forEach(function(g){var o=$('option',{value:g},g);if(g===r.group)o.selected=true;sel.appendChild(o)});
  var mp=r.price?r.margin/r.price:0;
  tb.appendChild($('tr',{},$('td',{},$('b',{},r.name)),$('td',{},sel),$('td',{class:'n'},String(r.sessions)),$('td',{class:'n'},r.price?money2(r.price):'Member'),$('td',{},inp('consumables','$')),$('td',{},inp('script','$')),$('td',{},inp('minutes',String(r.mins||''))),$('td',{class:'n'},money2(r.cost)),$('td',{class:'n'},r.price?$('span',{class:r.set?(mp<0.5?'pfbad':'pfgood'):''},money2(r.margin)):'-'),$('td',{class:'n'},r.price&&r.set?pfPc(r.margin,r.price):(r.set?'-':'Not set'))))});
 if(!rows.length)tb.appendChild($('tr',{},$('td',{colspan:'10'},$('div',{class:'empty'},'No treatments in Momence for this month yet.'))));
 tc.appendChild($('div',{class:'pfw'},$('table',{style:'min-width:900px'},$('thead',{},$('tr',{},$('th',{},'Treatment'),$('th',{},'Type'),$('th',{class:'n'},'Sessions'),$('th',{class:'n'},'Avg price'),$('th',{},'Consumables'),$('th',{},'Script'),$('th',{},'Minutes'),$('th',{class:'n'},'Cost each'),$('th',{class:'n'},'Margin each'),$('th',{class:'n'},'Margin'))),tb)));
 // settings inside the same card
 function sinp(f,lab,ph){return $('label',{class:'note',style:'display:flex;flex-direction:column;gap:4px'},lab,$('input',{type:'number',min:'0',step:'any',inputmode:'decimal',placeholder:ph||'',value:S[f]?S[f]:'',style:'width:120px',oninput:function(e){S[f]=e.target.value},onchange:function(){render()}}))}
 var gst=$('input',{type:'checkbox',onchange:function(e){S.gstIncl=e.target.checked;render()}});gst.checked=S.gstIncl!==false;
 tc.appendChild($('div',{style:'display:flex;flex-wrap:wrap;gap:16px;align-items:flex-end;margin-top:14px'},sinp('nurseRate','Nurse cost per hour (incl super)','$'),sinp('xeominUnitCost','Xeomin cost per unit','$'),sinp('dysportUnitCost','Dysport cost per unit','$'),sinp('fillerUnitCost','Filler cost per syringe/ml','$'),sinp('retailCostPct','Retail cost as % of price','%'),$('label',{class:'note',style:'display:flex;gap:6px;align-items:center'},gst,'Momence prices include GST')));
 tc.appendChild($('div',{style:'margin-top:12px'},$('button',{class:'b',onclick:function(){load('settings',{settings:S})}},P.loading==='settings'?'Saving...':'Save costs')));
 w.appendChild(tc);
 // ---- stock
 var sc=$('div',{class:'card'},$('h2',{},'Stock on hand'),$('div',{class:'note'},'Upload the Juvae order history and dispensing export each month, or type it in. Opening stock carries over from last month.'));
 var ftype=$('select',{},$('option',{value:'purchases'},'Juvae orders (stock bought)'),$('option',{value:'dispensing'},'Juvae dispensing (stock used)'));
 var file=$('input',{type:'file',accept:'.csv,text/csv',onchange:function(e){var f=e.target.files[0];if(!f)return;var rd=new FileReader();rd.onload=function(){var rs=pfCsv(String(rd.result||''));if(rs.length<2){P.msg='That file has no rows I can read. Export it as CSV.';render();return}
   var h=rs[0].map(function(x){return x.toLowerCase().trim()}),fi=function(re,not){for(var i=0;i<h.length;i++){if(re.test(h[i])&&!(not&&not.test(h[i])))return i}return -1};
   var ip=fi(/product|medicine|drug|item|description/,/patient|client|customer|code|id$/);var iq=fi(/qty|quantity|units|dispensed|amount used/);var iu=fi(/unit (cost|price)|cost per|wholesale|^price|^cost/);var it2=fi(/total|subtotal|line amount/);
   if(ip<0||iq<0){P.msg='I could not find the product and quantity columns. Columns found: '+rs[0].join(', ')+'. Send the file to Claude and it will map it.';render();return}
   var n=0;rs.slice(1).forEach(function(r){var name=String(r[ip]||'').trim();if(!name)return;var q=pfNum(r[iq]);if(!q)return;var s=stock[name]||(stock[name]={kind:pfKind(name),opening:0,bought:0,used:0,unitCost:0,boughtCost:0});var uc=iu>=0?pfNum(r[iu]):0,tot=it2>=0?pfNum(r[it2]):0;if(!uc&&tot)uc=tot/q;
    if(ftype.value==='purchases'){s.bought=(Number(s.bought)||0)+q;s.boughtCost=(Number(s.boughtCost)||0)+(tot||uc*q);if(uc)s.unitCost=Math.round(uc*100)/100}else{s.used=(Number(s.used)||0)+q;if(uc&&!s.unitCost)s.unitCost=Math.round(uc*100)/100}n++});
   P.juvae={file:f.name,type:ftype.value,rows:n};P.msg='Read '+n+' lines from '+f.name+'. Check the table, then Save stock.';render()};rd.readAsText(f)}});
 sc.appendChild($('div',{style:'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:10px 0'},ftype,file));
 var sb=$('tbody',{}),tv=0;
 SK=Object.keys(stock).sort();
 SK.forEach(function(k){var s=stock[k];function si(f){return $('input',{type:'number',step:'any',inputmode:'decimal',value:s[f]?s[f]:'',oninput:function(e){s[f]=e.target.value},onchange:function(){render()}})}
  var ksel=$('select',{onchange:function(e){s.kind=e.target.value;render()}});['tox','filler','retail','other'].forEach(function(g){var o=$('option',{value:g},g);if(g===s.kind)o.selected=true;ksel.appendChild(o)});
  var cl=(Number(s.opening)||0)+(Number(s.bought)||0)-(Number(s.used)||0),v=cl*(Number(s.unitCost)||0);tv+=v;
  sb.appendChild($('tr',{},$('td',{},$('b',{},k)),$('td',{},ksel),$('td',{},si('unitCost')),$('td',{},si('opening')),$('td',{},si('bought')),$('td',{},si('used')),$('td',{class:'n'},String(Math.round(cl*100)/100)),$('td',{class:'n'},money2(v)),$('td',{},$('button',{class:'b ghost sm',onclick:function(){delete stock[k];render()}},'Remove'))))});
 var nn=$('input',{type:'text',placeholder:'Add a product, e.g. Letybo 50u',style:'width:220px'});
 sb.appendChild($('tr',{},$('td',{colspan:'9'},$('div',{style:'display:flex;gap:8px'},nn,$('button',{class:'b ghost sm',onclick:function(){var v=nn.value.trim();if(v&&!stock[v]){stock[v]={kind:pfKind(v),opening:0,bought:0,used:0,unitCost:0,boughtCost:0};render()}}},'Add')))));
 sb.appendChild($('tr',{class:'tot'},$('td',{},'Stock value'),$('td',{}),$('td',{}),$('td',{}),$('td',{}),$('td',{}),$('td',{}),$('td',{class:'n'},money2(tv)),$('td',{})));
 sc.appendChild($('div',{class:'pfw'},$('table',{style:'min-width:900px'},$('thead',{},$('tr',{},$('th',{},'Product'),$('th',{},'Type'),$('th',{},'Cost each'),$('th',{},'Opening'),$('th',{},'Bought'),$('th',{},'Used'),$('th',{class:'n'},'On hand'),$('th',{class:'n'},'Value'),$('th',{}))),sb)));
 sc.appendChild($('div',{style:'margin-top:12px'},$('button',{class:'b',onclick:function(){load('stock',{stock:stock,juvae:P.juvae||null})}},P.loading==='stock'?'Saving...':'Save stock')));
 w.appendChild(sc);
 // ---- Xero detail
 var xc=$('div',{class:'card'},$('h2',{},'Xero this month'));
 if(!X)xc.appendChild($('div',{class:'empty'},'Not in yet.'));else{var xb=$('tbody',{});Object.keys(xi).forEach(function(k){xb.appendChild(line(k,xi[k]))});xb.appendChild(line('Income',xInc,'tot'));Object.keys(xe).sort(function(a,b){return xe[b]-xe[a]}).forEach(function(k){xb.appendChild(line(k,-xe[k],'sub',isStock(k)?'Stock bought':null))});xb.appendChild(line('Xero profit',book,'tot'));xc.appendChild($('div',{class:'pfw'},$('table',{},xb)))}
 w.appendChild(xc);
 return w}


var BE_FREQ={week:1,fortnight:0.5,month:12/52,quarter:4/52,year:1/52};
var BE_FL={week:'Weekly',fortnight:'Fortnightly',month:'Monthly',quarter:'Quarterly',year:'Yearly'};
var BE_GROUPS=['Premises','Team','Marketing','Software and phone','Admin, insurance and finance','Running the clinic','Owner and loans'];
function beStock(n){return /cogs|cost of goods|consumable|script|opening stock|closing stock/i.test(n)}
function beGroup(n){n=String(n);if(/rent|power|light|cleaning|repair|outgoing/i.test(n))return 'Premises';if(/wage|salar|super|staff/i.test(n))return 'Team';if(/advert|marketing|promot/i.test(n))return 'Marketing';if(/subscri|telephone|internet|software/i.test(n))return 'Software and phone';if(/insur|account|consult|filing|licen|bank|stripe|interest|legal|fee/i.test(n))return 'Admin, insurance and finance';return 'Running the clinic'}
function beTeamRow(t,S){var rate=Number(t.rate)||0,h=Number(t.hrs)||0,tr=(Number(t.treat)||0)/100,sup=(Number(S.superPct)||0)/100,wy=Number(S.weeksYear)||50;
 var paidWeeks=(t.type==='casual'||t.type==='owner')?wy:52,workWeeks=t.type==='casual'?wy:(t.type==='owner'?wy:44);
 var year=rate*h*paidWeeks*(t.type==='owner'?1:1+sup);
 var paid=h*paidWeeks,treat=h*workWeeks*tr;
 return {year:year,week:year/52,perPaid:paid?year/paid:0,perTreat:treat?year/treat:0,paid:paid,treat:treat}}
function beView(){
 var B=D.be||(D.be={res:null,S:null,loading:0,msg:''});
 var w=$('div',{});
 if(!document.getElementById('becss')){var st=document.createElement('style');st.id='becss';st.textContent='.bew{overflow-x:auto}.bew table{width:100%;border-collapse:collapse;font-size:14px}.bew th,.bew td{text-align:left;padding:7px 6px;border-bottom:1px solid var(--line,#E2D6C6);vertical-align:middle}.bew th{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted,#7A6650);font-weight:500}.bew .n{text-align:right;white-space:nowrap}.bew input{padding:6px 7px}.bew input.num{width:90px}.bew select{padding:6px}.bew tr.g td{background:rgba(160,122,78,.10);font-weight:600}.bew tr.tot td{font-weight:600;border-bottom:0}.betot{background:var(--choc,#694927);color:#FBF8F3;border-radius:14px;padding:18px 20px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px;align-items:flex-end;margin-top:14px}.betot .lab{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#EADBC6}.betot .bigb{font-size:30px;font-weight:600}.betot .side{text-align:right;font-size:14px;line-height:1.6;color:#EADBC6}.befl{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-end;margin:10px 0}.befl label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--muted,#7A6650)}.beok{padding:10px 14px;border-radius:10px;margin:10px 0;font-size:14px}.beok.g{background:#E3EDDF;color:#3F6B45}.beok.a{background:#F4E6CC;color:#8A5A12}.besum{font-size:15px;line-height:1.6;margin-top:12px}';document.head.appendChild(st)}
 if(['Nichola','Fernanda'].indexOf(WHO)<0){w.appendChild($('div',{class:'card'},$('h2',{},'Breakeven'),$('div',{class:'note'},'This tab shows costs and wages, so it is for Nichola and Fernanda. Pick your name at the top right.')));return w}
 function load(action,data){B.loading=action||'get';render();post('/api/breakeven',{action:action||'get',data:data}).then(function(j){B.loading=0;if(j&&j.ok){B.res=j;B.S=null;B.msg=action==='save'?'Saved.':''}else B.msg=(j&&j.error)||'Something went wrong';render()}).catch(function(){B.loading=0;B.msg='Could not reach the dashboard';render()})}
 if(!B.res&&!B.loading){load('get')}
 var head=$('div',{class:'card'},$('h2',{},'Breakeven'),$('div',{class:'note'},'What it costs to keep the doors open each week, what our team really costs, and how far we are from breakeven and our goal. Costs start from our Xero averages. Change any line to match reality, then save.'));
 if(B.msg)head.appendChild($('div',{class:'beok '+(B.msg==='Saved.'?'g':'a')},B.msg));
 w.appendChild(head);
 var R=B.res;if(!R){w.appendChild($('div',{class:'card'},$('div',{class:'empty'},'Loading...')));return w}
 // ---- months with Xero, complete only, from June (May was set-up)
 var xm=Object.keys(R.xero||{}).filter(function(m){return m<R.now&&m>='2026-06'}).sort().slice(-6);
 function fromXero(S){var acc={},inc=0,stock=0;xm.forEach(function(m){var x=R.xero[m];Object.keys(x.income).forEach(function(k){inc+=x.income[k]});Object.keys(x.expenses).forEach(function(k){var v=x.expenses[k];if(beStock(k)){stock+=v;return}acc[k]=(acc[k]||0)+v})});
  S.lines=Object.keys(acc).filter(function(k){return Math.abs(acc[k])>=1}).sort(function(a,b){return acc[b]-acc[a]}).map(function(k){return {g:beGroup(k),name:k,amt:Math.round(acc[k]/xm.length*100)/100,freq:'month'}});
  var memX=0;xm.forEach(function(m){if(R.mom&&R.mom[m])memX+=(R.mom[m].membership||0)/1.1});var nonMem=inc-memX;
  S.stockPct=nonMem>0?Math.round(stock/nonMem*1000)/10:0}
 var S=B.S;
 if(!S){S=B.S=JSON.parse(JSON.stringify(R.saved||{}));if(!S.lines||!S.lines.length){fromXero(S)}
  if(!S.team||!S.team.length)S.team=[{name:'Nurse (Fernanda)',type:'owner',rate:60,hrs:0,treat:85}];
  if(S.superPct==null||S.superPct===0&&!R.saved)S.superPct=12;if(!S.hoursWeek)S.hoursWeek=43.5;if(!S.daysWeek)S.daysWeek=6;if(!S.weeksYear)S.weeksYear=50}
 // actual monthly takings: Momence ex GST, last 3 complete months
 var mm=Object.keys(R.mom||{}).filter(function(m){return m<R.now&&(R.mom[m].membership||0)>0}).sort().slice(-3),momAvg=0;mm.forEach(function(m){var k=R.mom[m];momAvg+=((k.treatment||0)+(k.membership||0)+(k.retail||0)+(k.other||0))/1.1});momAvg=mm.length?momAvg/mm.length:0;
 // ---- totals
 var team=S.team.map(function(t){return beTeamRow(t,S)}),teamWeek=team.reduce(function(a,t){return a+t.week},0);
 var groups={};S.lines.forEach(function(l){if(S.useTeam&&l.g==='Team')return;groups[l.g]=(groups[l.g]||0)+(Number(l.amt)||0)*(BE_FREQ[l.freq]||0)});
 if(S.useTeam)groups.Team=teamWeek;
 var fixedWeek=Object.keys(groups).reduce(function(a,k){return a+groups[k]},0);
 var sp=Math.min(90,Number(S.stockPct)||0)/100;
 // memberships cover costs; treatments are profit (after stock)
 var memM=0,trM=0;mm.forEach(function(m){var k=R.mom[m];memM+=(k.membership||0)/1.1;trM+=((k.treatment||0)+(k.retail||0)+(k.other||0))/1.1});
 memM=mm.length?memM/mm.length:0;trM=mm.length?trM/mm.length:0;
 var memWeek=memM*12/52,trWeek=trM*12/52,members=mm.length?(R.mom[mm[mm.length-1]].members||0):0,perMember=members?memWeek/members:0;
 var shortfall=Math.max(0,fixedWeek-memWeek),trProfitWeek=trWeek*(1-sp)-shortfall;
 var beWeek=memWeek>=fixedWeek?fixedWeek:memWeek+shortfall/(1-sp);
 var wy=Number(S.weeksYear)||50,hw=Number(S.hoursWeek)||1,dw=Number(S.daysWeek)||1;
 var beYear=beWeek*52,beTrade=beYear/wy;
 // ---- 0. memberships cover the costs
 var cov=fixedWeek?memWeek/fixedWeek:0,need=perMember?Math.ceil(fixedWeek/perMember):0;
 var c0=$('div',{class:'card'},$('h2',{},'Memberships pay the bills, treatments are profit'),$('div',{class:'note'},'Our rule: membership income should cover every running cost, so every treatment is profit. Figures are weekly, from Momence (average of the last '+mm.length+' full months, GST taken out).'));
 function bt(lab,val,sub,dark){return $('div',{class:'card'+(dark?' dark':''),style:'margin:0'+(dark?';background:var(--choc,#694927);color:#FBF8F3':'')},$('div',{class:'note',style:'text-transform:uppercase;letter-spacing:.1em;font-size:12px'+(dark?';color:#EADBC6':'')},lab),$('div',{class:'big'},val),sub?$('div',{class:'note',style:dark?'color:#EADBC6':''},sub):null)}
 var tg=$('div',{style:'display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:12px 0'});
 tg.appendChild(bt('Costs covered by memberships',Math.round(cov*100)+'%',cov>=1?'Every treatment is profit':money2(shortfall)+' a week still to cover',1));
 tg.appendChild(bt('Membership income',money2(memWeek)+' a week',members?members+' paying members, '+money2(perMember)+' each a week':''));
 tg.appendChild(bt('Running costs',money2(fixedWeek)+' a week','From the list below'));
 tg.appendChild(bt('Members needed to cover costs',need?String(need):'-',need&&members?(need>members?(need-members)+' more than today':'We have '+(members-need)+' spare'):''));
 tg.appendChild(bt('Treatment profit',money2(trProfitWeek)+' a week',money2(trWeek)+' of treatment and retail sales, less '+Math.round(sp*100)+'% stock'+(shortfall?' and the cost gap':'')));
 c0.appendChild(tg);
 c0.appendChild($('div',{class:'besum'},cov>=1?'Memberships cover all our running costs, with '+money2(memWeek-fixedWeek)+' a week to spare. Every treatment sale is profit after stock.':'Memberships cover '+Math.round(cov*100)+'% of our running costs. Until we have '+(need||'-')+' members at today’s average, treatments are paying '+money2(shortfall)+' a week of the bills before they make any profit.'));
 w.appendChild(c0);
 // ---- 1. weekly breakeven
 var c1=$('div',{class:'card'},$('h2',{},'1. Weekly breakeven'),$('div',{class:'note'},'Every cost that runs through the clinic. Type each one once, with how often it is paid. Stock and consumables are not in this list, because they rise and fall with sales. They come off as a percentage below.'));
 c1.appendChild($('div',{class:'befl'},$('button',{class:'b ghost sm',onclick:function(){fromXero(S);render()}},'Refill from Xero averages ('+xm.length+' months)'),$('label',{},'Stock and consumables, % of treatment sales',$('input',{class:'num',type:'number',step:'any',value:S.stockPct||'',oninput:function(e){S.stockPct=e.target.value},onchange:function(){render()}}))));
 var tb=$('tbody',{});
 BE_GROUPS.forEach(function(g){var L=S.lines.filter(function(l){return l.g===g});if(!L.length&&!(g==='Team'&&S.useTeam))return;
  tb.appendChild($('tr',{class:'g'},$('td',{colspan:'3'},g),$('td',{class:'n'},money2(groups[g]||0)+' a week'),$('td',{})));
  if(g==='Team'&&S.useTeam){tb.appendChild($('tr',{},$('td',{colspan:'3',class:'note'},'From the team cost calculator below'),$('td',{class:'n'},money2(teamWeek)),$('td',{})));return}
  L.forEach(function(l){var sel=$('select',{onchange:function(e){l.freq=e.target.value;render()}});Object.keys(BE_FL).forEach(function(f){var o=$('option',{value:f},BE_FL[f]);if(f===l.freq)o.selected=true;sel.appendChild(o)});
   var gsel=$('select',{onchange:function(e){l.g=e.target.value;render()}});BE_GROUPS.forEach(function(x){var o=$('option',{value:x},x);if(x===l.g)o.selected=true;gsel.appendChild(o)});
   tb.appendChild($('tr',{},$('td',{},$('input',{type:'text',value:l.name,style:'width:200px',oninput:function(e){l.name=e.target.value}})),$('td',{},$('input',{class:'num',type:'number',step:'any',value:l.amt,oninput:function(e){l.amt=e.target.value},onchange:function(){render()}})),$('td',{},sel,' ',gsel),$('td',{class:'n'},money2((Number(l.amt)||0)*(BE_FREQ[l.freq]||0))),$('td',{},$('button',{class:'b ghost sm',onclick:function(){S.lines.splice(S.lines.indexOf(l),1);render()}},'Remove'))))})});
 tb.appendChild($('tr',{},$('td',{colspan:'5'},$('button',{class:'b ghost sm',onclick:function(){S.lines.push({g:'Running the clinic',name:'New cost',amt:0,freq:'month'});render()}},'Add a cost'))));
 c1.appendChild($('div',{class:'bew'},$('table',{style:'min-width:760px'},$('thead',{},$('tr',{},$('th',{},'Cost'),$('th',{},'Amount'),$('th',{},'How often / group'),$('th',{class:'n'},'Per week'),$('th',{}))),tb)));
 c1.appendChild($('div',{class:'betot'},$('div',{},$('div',{class:'lab'},'Sales needed each week to break even'),$('div',{class:'bigb'},money2(beWeek)),$('div',{class:'lab',style:'margin-top:6px'},'Costs '+money2(fixedWeek)+' a week, with '+Math.round(sp*100)+'% stock on treatment sales')),$('div',{class:'side'},money2(beTrade)+' per trading week',$('br',{}),money2(beYear/12)+' a month',$('br',{}),money2(beYear/4)+' a quarter',$('br',{}),money2(beYear)+' a year')));
 w.appendChild(c1);
 // ---- 2. team cost
 var c2=$('div',{class:'card'},$('h2',{},'2. What our team really costs'),$('div',{class:'note'},'One row per person. Owners are costed at a fair rate for the work, so the numbers hold up when we hire. Employees include super and paid leave; casuals use their casual rate. Treating % is the share of their hours spent with clients.'));
 c2.appendChild($('div',{class:'befl'},$('label',{},'Super %',$('input',{class:'num',type:'number',step:'any',value:S.superPct,oninput:function(e){S.superPct=e.target.value},onchange:function(){render()}})),$('label',{style:'flex-direction:row;align-items:center;gap:8px'},(function(){var c=$('input',{type:'checkbox',onchange:function(e){S.useTeam=e.target.checked;render()}});c.checked=!!S.useTeam;return c})(),'Use this instead of Xero wages in the breakeven')));
 var t2=$('tbody',{}),T={year:0,week:0,paid:0,treat:0};
 S.team.forEach(function(t,i){var r=team[i];T.year+=r.year;T.week+=r.week;T.paid+=r.paid;T.treat+=r.treat;
  function ti(f,wd){return $('input',{class:'num',type:'number',step:'any',style:wd?'width:'+wd:'',value:t[f]||'',oninput:function(e){t[f]=e.target.value},onchange:function(){render()}})}
  var ty=$('select',{onchange:function(e){t.type=e.target.value;render()}});[['full','Full-time'],['part','Part-time'],['casual','Casual'],['owner','Owner']].forEach(function(x){var o=$('option',{value:x[0]},x[1]);if(x[0]===t.type)o.selected=true;ty.appendChild(o)});
  t2.appendChild($('tr',{},$('td',{},$('input',{type:'text',value:t.name,style:'width:150px',oninput:function(e){t.name=e.target.value}})),$('td',{},ty),$('td',{},ti('rate')),$('td',{},ti('hrs','70px')),$('td',{},ti('treat','70px')),$('td',{class:'n'},money2(r.year)),$('td',{class:'n'},money2(r.week)),$('td',{class:'n'},money2(r.perPaid)),$('td',{class:'n'},money2(r.perTreat)),$('td',{},$('button',{class:'b ghost sm',onclick:function(){S.team.splice(i,1);render()}},'Remove'))))});
 t2.appendChild($('tr',{},$('td',{colspan:'10'},$('button',{class:'b ghost sm',onclick:function(){S.team.push({name:'Team member',type:'part',rate:0,hrs:0,treat:80});render()}},'Add a person'))));
 t2.appendChild($('tr',{class:'tot'},$('td',{},'Whole team'),$('td',{}),$('td',{}),$('td',{}),$('td',{}),$('td',{class:'n'},money2(T.year)),$('td',{class:'n'},money2(T.week)),$('td',{class:'n'},T.paid?money2(T.year/T.paid):'-'),$('td',{class:'n'},T.treat?money2(T.year/T.treat):'-'),$('td',{})));
 c2.appendChild($('div',{class:'bew'},$('table',{style:'min-width:860px'},$('thead',{},$('tr',{},$('th',{},'Person'),$('th',{},'Type'),$('th',{},'Hourly rate'),$('th',{},'Hrs a week'),$('th',{},'Treating %'),$('th',{class:'n'},'Per year'),$('th',{class:'n'},'Per week'),$('th',{class:'n'},'Per paid hour'),$('th',{class:'n'},'Per treating hour'),$('th',{}))),t2)));
 w.appendChild(c2);
 // ---- 3. gap finder
 var actual=Number(S.actualMonth)||Math.round(momAvg);
 var goalYear=Number(S.goalYear)||(S.profitWeek?(fixedWeek+Number(S.profitWeek))/(1-sp)*52:0);
 var c3=$('div',{class:'card'},$('h2',{},'3. The gap: where we are vs where we are going'),$('div',{class:'note'},'Our sales today come from Momence (average of the last '+mm.length+' full months, GST taken out). Set a goal either as profit we want each week, or as a yearly sales goal.'));
 function gi(f,lab,ph){return $('label',{},lab,$('input',{class:'num',type:'number',step:'any',placeholder:ph||'',value:S[f]||'',style:'width:130px',oninput:function(e){S[f]=e.target.value},onchange:function(){render()}}))}
 c3.appendChild($('div',{class:'befl'},gi('profitWeek','Profit we want each week','$'),gi('goalYear','Or a yearly sales goal',goalYear?String(Math.round(goalYear)):'$'),gi('actualMonth','Sales in a normal month',String(Math.round(momAvg))),gi('hoursWeek','Open hours a week'),gi('daysWeek','Days open a week'),gi('weeksYear','Weeks open a year')));
 var ay=actual*12,rows=[['Monthly',12],['Per trading week',wy],['Per trading day',dw*wy],['Per trading hour',hw*wy]];
 var t3=$('tbody',{});rows.forEach(function(r){var d=r[1];t3.appendChild($('tr',{},$('td',{},r[0]),$('td',{class:'n'},money2(beYear/d)),$('td',{class:'n'},goalYear?money2(goalYear/d):'-'),$('td',{class:'n'},money2(ay/d)),$('td',{class:'n'},money2(Math.max(0,(beYear-ay)/d))),$('td',{class:'n'},goalYear?money2(Math.max(0,(goalYear-ay)/d)):'-')))});
 c3.appendChild($('div',{class:'bew'},$('table',{style:'min-width:640px'},$('thead',{},$('tr',{},$('th',{},''),$('th',{class:'n'},'Breakeven'),$('th',{class:'n'},'Goal'),$('th',{class:'n'},'Actual'),$('th',{class:'n'},'Gap to breakeven'),$('th',{class:'n'},'Gap to goal'))),t3)));
 var diff=ay-beYear,gross=1-sp;
 var sum=diff>=0?'We are about '+money2(diff*gross)+' a year ahead of breakeven, after stock. ':'We are about '+money2(-diff*gross)+' a year short of breakeven, after stock. We need another '+money2(-diff/wy)+' in sales each trading week just to break even. ';
 if(goalYear)sum+=ay>=goalYear?'We are at or above our goal.':'To reach our goal we need another '+money2((goalYear-ay)/wy)+' each trading week, about '+money2((goalYear-ay)/(hw*wy))+' for every hour we are open.';
 c3.appendChild($('div',{class:'besum'},sum));
 w.appendChild(c3);
 w.appendChild($('div',{class:'card'},$('button',{class:'b',onclick:function(){load('save',S)}},B.loading==='save'?'Saving...':'Save all'),$('div',{class:'note',style:'margin-top:8px'},R.saved&&R.saved.at?'Last saved by '+R.saved.by+' '+fmtT(R.saved.at)+'.':'Not saved yet. These are starting figures from Xero.')));
 return w}

function mkN(v){return v==null||v===''?'-':Number(v).toLocaleString('en-AU')}
function mkCh(a,b){if(a==null||b==null||!b)return '';var p=Math.round((a-b)/b*100);return (p>0?'+':'')+p+'% on last week'}
function dsView(){
 var K=D.ds||(D.ds={res:null,loading:0,range:'30',measure:'all',auto:0});
 var w=$('div',{});
 if(!document.getElementById('dscss')){var st=document.createElement('style');st.id='dscss';st.textContent='.dst{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:12px 0}.dst .card{margin:0}.dst .lab{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted,#7A6650)}.dsw{overflow-x:auto}.dsw table{width:100%;border-collapse:collapse;font-size:14px}.dsw th,.dsw td{text-align:left;padding:7px;border-bottom:1px solid var(--line,#E2D6C6)}.dsw th{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted,#7A6650);font-weight:500}.dsw .n{text-align:right;white-space:nowrap}.dsbar{height:8px;border-radius:4px;background:#A07A4E;min-width:2px}.dsbtn{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}.dsbtn .on{background:#694927;color:#FBF8F3}';document.head.appendChild(st)}
 function load(a){K.loading=a||'get';render();post('/api/sales',{action:a||'get'}).then(function(j){K.loading=0;K.res=j;render();if(a==='sync'&&j&&!j.done&&j.ok!==false&&K.auto<15){K.auto++;load('sync')}}).catch(function(){K.loading=0;render()})}
 if(!K.res&&!K.loading)load('get');
 function btn(lab,on,fn){return $('button',{class:'b ghost sm'+(on?' on':''),onclick:fn},lab)}
 w.appendChild($('div',{class:'card'},$('h2',{},'Daily sales'),$('div',{class:'note'},'Everything sold through Momence, day by day, from 1 May 2026. A trading day is a day with at least one treatment or retail sale, so days with only automatic membership payments are left out of the averages. Refunds are not taken off. Updates every hour.'),
  $('div',{class:'dsbtn'},btn('Last 30 days',K.range==='30',function(){K.range='30';render()}),btn('This month',K.range==='m',function(){K.range='m';render()}),btn('Last month',K.range==='pm',function(){K.range='pm';render()}),btn('Since opening',K.range==='all',function(){K.range='all';render()})),
  $('div',{class:'dsbtn'},btn('All sales',K.measure==='all',function(){K.measure='all';render()}),btn('Treatments and retail only',K.measure==='tr',function(){K.measure='tr';render()}),btn(K.loading==='sync'?'Updating...':'Update now',false,function(){K.auto=0;load('sync')}))));
 var R=K.res;if(!R){w.appendChild($('div',{class:'card'},$('div',{class:'empty'},'Loading...')));return w}
 var days=R.days||{};
 function addD(d,n){return new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10)}
 function dl(d){var x=new Date(d+'T00:00:00Z');return DAYN[x.getUTCDay()]+' '+x.getUTCDate()+'/'+(x.getUTCMonth()+1)}
 function val(o){if(!o)return 0;return K.measure==='all'?(o.tr||0)+(o.ret||0)+(o.mem||0)+(o.oth||0):(o.tr||0)+(o.ret||0)}
 function trading(o){return o&&((o.tr||0)+(o.ret||0))>0}
 var yest=addD(R.today,-1),from,to=yest;
 if(K.range==='30')from=addD(yest,-29);
 else if(K.range==='m'){from=R.today.slice(0,8)+'01';if(from>to)to=from}
 else if(K.range==='pm'){var f1=R.today.slice(0,8)+'01';to=addD(f1,-1);from=to.slice(0,8)+'01'}
 else from='2026-05-01';
 if(from<'2026-05-01')from='2026-05-01';
 var list=[];for(var d=from;d<=to;d=addD(d,1))list.push(d);
 var tot=0,td=0,best=null,max=0,wk=[];for(var i=0;i<7;i++)wk.push({n:0,s:0,b:0});
 list.forEach(function(d){var o=days[d],v=val(o);tot+=v;if(trading(o)){td++;var a=wk[new Date(d+'T00:00:00Z').getUTCDay()];a.n++;a.s+=v;if(v>a.b)a.b=v}if(!best||v>best.v)best={d:d,v:v};if(v>max)max=v});
 if(!R.done)w.appendChild($('div',{class:'card'},$('div',{class:'note'},'Still loading the earlier months from Momence. Press Update now to carry on.')));
 if(R.err)w.appendChild($('div',{class:'card'},$('div',{class:'note'},'The last update had a problem: '+R.err)));
 function tile(l,v,s){return $('div',{class:'card'},$('div',{class:'lab'},l),$('div',{class:'big'},v),s?$('div',{class:'note'},s):null)}
 var tg=$('div',{class:'dst'});
 tg.appendChild(tile('Best day',best&&best.v?money2(best.v):'-',best&&best.v?dl(best.d)+'/'+best.d.slice(0,4):''));
 tg.appendChild(tile('Average per trading day',td?money2(tot/td):'-',td+' trading days'));
 tg.appendChild(tile('Total for the period',money2(tot),dl(from)+' to '+dl(to)));
 tg.appendChild(tile('Today so far',money2(val(days[R.today])),R.at?'Updated '+fmtT(R.at):''));
 w.appendChild(tg);
 var tb=$('tbody',{});[1,2,3,4,5,6,0].forEach(function(x){var a=wk[x];tb.appendChild($('tr',{},$('td',{},DAYN[x]),$('td',{class:'n'},String(a.n)),$('td',{class:'n'},a.n?money2(a.s/a.n):'-'),$('td',{class:'n'},a.n?money2(a.b):'-')))});
 var c1=$('div',{class:'card'},$('h2',{},'By day of the week'),$('div',{class:'dsw'},$('table',{},$('thead',{},$('tr',{},$('th',{},'Day'),$('th',{class:'n'},'Trading days'),$('th',{class:'n'},'Average'),$('th',{class:'n'},'Best'))),tb)));
 var top=list.filter(function(d){return val(days[d])>0}).sort(function(a,b){return val(days[b])-val(days[a])}).slice(0,5),tb2=$('tbody',{});
 top.forEach(function(d,i){tb2.appendChild($('tr',{},$('td',{},String(i+1)),$('td',{},dl(d)+'/'+d.slice(0,4)),$('td',{class:'n'},money2(val(days[d])))))});
 var c2=$('div',{class:'card'},$('h2',{},'Top 5 days'),$('div',{class:'dsw'},$('table',{},tb2)));
 var g=$('div',{class:'grid'});g.appendChild(c1);g.appendChild(c2);w.appendChild(g);
 var tb3=$('tbody',{});list.slice().reverse().slice(0,62).forEach(function(d){var o=days[d]||{},v=val(o);tb3.appendChild($('tr',{},$('td',{style:'white-space:nowrap'},dl(d)),$('td',{class:'n'},money2(o.tr||0)),$('td',{class:'n'},money2(o.ret||0)),$('td',{class:'n'},money2(o.mem||0)),$('td',{class:'n'},money2(v)),$('td',{style:'width:30%'},$('div',{class:'dsbar',style:'width:'+(max?Math.round(v/max*100):0)+'%'}))))});
 w.appendChild($('div',{class:'card'},$('h2',{},'Day by day'),$('div',{class:'note'},list.length>62?'Showing the latest 62 days.':''),$('div',{class:'dsw'},$('table',{style:'min-width:560px'},$('thead',{},$('tr',{},$('th',{},'Date'),$('th',{class:'n'},'Treatments'),$('th',{class:'n'},'Retail'),$('th',{class:'n'},'Memberships'),$('th',{class:'n'},K.measure==='all'?'Total':'Treatments and retail'),$('th',{},''))),tb3))));
 return w}
function mkView(){
 var K=D.mk||(D.mk={res:null,loading:0});
 var w=$('div',{});
 if(!document.getElementById('mkcss')){var st=document.createElement('style');st.id='mkcss';st.textContent='.mkt{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:12px 0}.mkt .card{margin:0}.mkt .lab{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted,#7A6650)}.mkw{overflow-x:auto}.mkw table{width:100%;border-collapse:collapse;font-size:14px}.mkw th,.mkw td{text-align:left;padding:8px 7px;border-bottom:1px solid var(--line,#E2D6C6);vertical-align:top}.mkw th{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted,#7A6650);font-weight:500}.mkw .n{text-align:right;white-space:nowrap}.mkw tr.cur td{background:rgba(160,122,78,.10)}.mkok{padding:10px 14px;border-radius:10px;margin:10px 0;font-size:14px;background:#F4E6CC;color:#8A5A12}.mk2{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}';document.head.appendChild(st)}
 function load(a){K.loading=a||'get';render();post('/api/marketing',{action:a||'get'}).then(function(j){K.loading=0;K.res=j;render()}).catch(function(){K.loading=0;render()})}
 if(!K.res&&!K.loading)load('get');
 var head=$('div',{class:'card'},$('h2',{},'Website and social'),$('div',{class:'note'},'Weekly numbers for thirdspaceaesthetics.com.au, Instagram and Facebook. Weeks run Monday to Sunday. This updates by itself every few hours.'),$('div',{style:'margin-top:10px'},$('button',{class:'b ghost sm',onclick:function(){load('refresh')}},K.loading==='refresh'?'Refreshing...':'Refresh now')));
 w.appendChild(head);
 var R=K.res;if(!R){w.appendChild($('div',{class:'card'},$('div',{class:'empty'},'Loading...')));return w}
 var weeks=[];for(var i=0;i<8;i++){var d=new Date(Date.parse(R.thisWeek+'T00:00:00Z')-i*7*86400000);weeks.push(d.toISOString().slice(0,10))}
 function wl(ws){var d=new Date(ws+'T00:00:00Z');return d.getUTCDate()+'/'+(d.getUTCMonth()+1)}
 function tile(lab,val,sub){return $('div',{class:'card'},$('div',{class:'lab'},lab),$('div',{class:'big'},val),sub?$('div',{class:'note'},sub):null)}
 // ---- website
 var wc=$('div',{class:'card'},$('h2',{},'Website'));
 if(!R.ready.web){wc.appendChild($('div',{class:'mkok'},'Not connected yet. It needs a read-only Cloudflare key from the hello@ Cloudflare account (where the website lives). Claude will walk you through it.'))}
 else{var W=R.web||{daily:{}},wk={};Object.keys(W.daily||{}).forEach(function(day){var t=Date.parse(day+'T00:00:00Z'),ws=null;weeks.forEach(function(x){var s=Date.parse(x+'T00:00:00Z');if(t>=s&&t<s+7*86400000)ws=x});if(!ws)return;var o=W.daily[day],a=wk[ws]||(wk[ws]={vis:0,pv:0,uq:0});a.vis+=o.visits||0;a.pv+=(W.rum?o.views:o.pageViews)||0;a.uq+=o.uniques||0});
  if(W.err)wc.appendChild($('div',{class:'mkok'},W.err));
  var c=wk[weeks[1]]||{},p=wk[weeks[2]]||{},cw=wk[weeks[0]]||{},vis=function(x){return W.rum?x.vis:x.uq};
  var tg=$('div',{class:'mkt'});tg.appendChild(tile(W.rum?'Visitors last week':'Unique visitors last week',mkN(vis(c)),mkCh(vis(c),vis(p)).replace('last week','the week before')));tg.appendChild(tile('Page views last week',mkN(c.pv),mkCh(c.pv,p.pv).replace('last week','the week before')));tg.appendChild(tile('Visitors so far this week',mkN(vis(cw)),''));wc.appendChild(tg);
  var tb=$('tbody',{});weeks.forEach(function(x,i){var a=wk[x]||{};tb.appendChild($('tr',{class:i===0?'cur':''},$('td',{},(i===0?'This week (from ':'Week of ')+wl(x)+(i===0?')':'')),$('td',{class:'n'},mkN(vis(a))),$('td',{class:'n'},mkN(a.pv))))});
  wc.appendChild($('div',{class:'mkw'},$('table',{},$('thead',{},$('tr',{},$('th',{},'Week'),$('th',{class:'n'},'Visitors'),$('th',{class:'n'},'Page views'))),tb)));
  if(W.rum){var g2=$('div',{class:'mk2',style:'margin-top:14px'});
   var t1=$('tbody',{});(W.top||[]).forEach(function(x){t1.appendChild($('tr',{},$('td',{},x.path),$('td',{class:'n'},mkN(x.n))))});
   var t2=$('tbody',{});(W.refs||[]).forEach(function(x){t2.appendChild($('tr',{},$('td',{},x.host),$('td',{class:'n'},mkN(x.n))))});
   g2.appendChild($('div',{},$('div',{class:'note'},'Most viewed pages, last 7 days'),$('div',{class:'mkw'},$('table',{},t1))));g2.appendChild($('div',{},$('div',{class:'note'},'Where visitors came from, last 7 days'),$('div',{class:'mkw'},$('table',{},t2))));wc.appendChild(g2)}
  else wc.appendChild($('div',{class:'note',style:'margin-top:8px'},'Turn on Cloudflare Web Analytics for the site to also see top pages and where visitors came from, and to filter out bots.'));
  wc.appendChild($('div',{class:'note',style:'margin-top:8px'},W.at?'Updated '+fmtT(W.at):''))}
 w.appendChild(wc);
 // ---- social
 var sc=$('div',{class:'card'},$('h2',{},'Instagram and Facebook'));
 if(!R.ready.meta){sc.appendChild($('div',{class:'mkok'},'Not connected yet. It needs a read-only Meta key from Business Settings. Claude will walk you through it.'))}
 else{var S=R.social||{weeks:{},followers:{}};if(S.err)sc.appendChild($('div',{class:'mkok'},S.err));
  var fk=Object.keys(S.followers||{}).sort(),fAt=function(day){var v=null;fk.forEach(function(k){if(k<=day)v=S.followers[k]});return v};
  var endOf=function(ws){return new Date(Date.parse(ws+'T00:00:00Z')+6*86400000).toISOString().slice(0,10)};
  var fNow=fk.length?S.followers[fk[fk.length-1]]:{},fPrev=fAt(endOf(weeks[1]))||{};
  var iw=(S.weeks[weeks[1]]||{}).ig||{},ip=(S.weeks[weeks[2]]||{}).ig||{},fw=(S.weeks[weeks[0]]||{}).fb||{};var mkB=function(a,b){return mkCh(a,b).replace('last week','the week before')};
  var tg2=$('div',{class:'mkt'});
  tg2.appendChild(tile('Instagram followers',mkN(fNow.ig),fPrev.ig!=null&&fNow.ig!=null?((fNow.ig-fPrev.ig>=0?'+':'')+(fNow.ig-fPrev.ig)+' since last week'):(S.ig?'@'+S.ig:'')));
  tg2.appendChild(tile('Facebook followers',mkN(fNow.fb),fPrev.fb!=null&&fNow.fb!=null?((fNow.fb-fPrev.fb>=0?'+':'')+(fNow.fb-fPrev.fb)+' since last week'):''));
  tg2.appendChild(tile('Instagram reach last week',mkN(iw.reach),mkB(iw.reach,ip.reach)));
  tg2.appendChild(tile('Profile visits last week',mkN(iw.profile_views),mkB(iw.profile_views,ip.profile_views)));
  tg2.appendChild(tile('Website clicks last week',mkN(iw.website_clicks),mkB(iw.website_clicks,ip.website_clicks)));
  tg2.appendChild(tile('Facebook reach (last 7 days)',mkN(fw.page_impressions_unique),S.fbErr?'Not available from Meta':''));
  sc.appendChild(tg2);
  var tb2=$('tbody',{});weeks.forEach(function(x,i){var o=(S.weeks[x]||{}).ig||{},f=fAt(endOf(x))||{};tb2.appendChild($('tr',{class:i===0?'cur':''},$('td',{},(i===0?'This week (from ':'Week of ')+wl(x)+(i===0?')':'')),$('td',{class:'n'},mkN(f.ig)),$('td',{class:'n'},mkN(o.reach)),$('td',{class:'n'},mkN(o.views)),$('td',{class:'n'},mkN(o.profile_views)),$('td',{class:'n'},mkN(o.website_clicks)),$('td',{class:'n'},mkN(o.accounts_engaged)),$('td',{class:'n'},mkN(o.total_interactions))))});
  sc.appendChild($('div',{class:'mkw'},$('table',{style:'min-width:720px'},$('thead',{},$('tr',{},$('th',{},'Week'),$('th',{class:'n'},'IG followers'),$('th',{class:'n'},'Reach'),$('th',{class:'n'},'Views'),$('th',{class:'n'},'Profile visits'),$('th',{class:'n'},'Website clicks'),$('th',{class:'n'},'Accounts engaged'),$('th',{class:'n'},'Interactions'))),tb2)));
  sc.appendChild($('div',{class:'note',style:'margin-top:6px'},'Follower history builds from the day this was connected; Instagram does not give past follower counts.'));
  var P=S.posts||[];var pc=$('div',{style:'margin-top:14px'},$('div',{class:'note'},'Posts in the last 7 days, best reach first'));
  if(!P.length)pc.appendChild($('div',{class:'empty'},'No posts in the last 7 days.'));else{var t3=$('tbody',{});P.forEach(function(x){t3.appendChild($('tr',{},$('td',{},$('a',{href:x.link,target:'_blank',rel:'noopener'},x.caption||x.type)),$('td',{},x.type),$('td',{class:'n'},mkN(x.reach)),$('td',{class:'n'},mkN(x.likes)),$('td',{class:'n'},mkN(x.comments)),$('td',{class:'n'},mkN(x.saves)),$('td',{class:'n'},mkN(x.shares))))});pc.appendChild($('div',{class:'mkw'},$('table',{style:'min-width:640px'},$('thead',{},$('tr',{},$('th',{},'Post'),$('th',{},'Type'),$('th',{class:'n'},'Reach'),$('th',{class:'n'},'Likes'),$('th',{class:'n'},'Comments'),$('th',{class:'n'},'Saves'),$('th',{class:'n'},'Shares'))),t3)))}
  sc.appendChild(pc);sc.appendChild($('div',{class:'note',style:'margin-top:8px'},S.at?'Updated '+fmtT(S.at):''))}
 w.appendChild(sc);
 return w}

function eodToday(){return new Date(Date.now()+36000000).toISOString().slice(0,10)}
function eodView(){
 var E=D.eod||(D.eod={date:eodToday(),pull:null,loading:0,units:{},retailAdj:{},newMembers:null,notes:'',closes:null});
 var w=$('div',{});
 if(!document.getElementById('eodcss')){var st=document.createElement('style');st.id='eodcss';st.textContent='.eodt{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin:12px 0}.eodt .card{margin:0}.eodt .lab{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted,#7A6650)}.eodt .card.dark{background:var(--choc,#694927);color:#FBF8F3}.eodt .card.dark .lab{color:#EADBC6}.eodw{overflow-x:auto}.eodw table{width:100%;min-width:720px;border-collapse:collapse;font-size:14px}.eodw th,.eodw td{text-align:left;padding:9px 8px;border-bottom:1px solid var(--line,#E2D6C6);vertical-align:top}.eodw th{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted,#7A6650);font-weight:500}.eodw td.n,.eodw th.n{text-align:right;white-space:nowrap}.eodw input{width:70px;padding:6px 8px}.eodw tr.tot td{font-weight:600;border-bottom:0}.eodw .rt{background:rgba(160,122,78,.10)}.eodok{padding:10px 14px;border-radius:10px;margin:10px 0;font-size:14px}.eodok.g{background:#E3EDDF;color:#3F6B45}.eodok.a{background:#F4E6CC;color:#8A5A12}';document.head.appendChild(st)}
 function pull(f){E.loading=1;render();post('/api/eod',{action:'pull',date:E.date,force:!!f}).then(function(j){E.loading=0;E.pull=j;render()}).catch(function(){E.loading=0;E.pull={ok:false,error:'Could not reach the dashboard',lines:[]};render()})}
 if(!E.closes&&!E._cl){E._cl=1;post('/api/eod',{action:'list'}).then(function(j){E.closes=j.closes||{};render()}).catch(function(){E._cl=0})}
 if(!E.pull&&!E.loading){pull()}
 var head=$('div',{class:'card'},$('h2',{},'End of day'),$('div',{class:'note'},'Sales, clients and payment types come straight from Momence. Add Xeomin, Dysport and filler units against each client, check the totals, then close the day.'));
 var dp=$('input',{type:'date',value:E.date,onchange:function(e){E.date=e.target.value||eodToday();E.pull=null;E.units={};E.newMembers=null;E.notes='';render()}});
 head.appendChild($('div',{style:'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px'},dp,$('button',{class:'b ghost sm',onclick:function(){pull(true)}},E.loading?'Pulling from Momence...':'Refresh from Momence')));
 w.appendChild(head);
 var P=E.pull;
 if(!P){w.appendChild($('div',{class:'card'},$('div',{class:'empty'},'Pulling today from Momence...')));w.appendChild(eodHistory(E));return w}
 if(!P.ok){w.appendChild($('div',{class:'eodok a'},'Momence did not send the sales for this day ('+(P.error||'no reply')+'). If it says not connected, the Momence sign-in details need adding in Cloudflare. If it says 403, Momence needs to switch on sales access for our account.'))}
 if(P.source==='bookings'){w.appendChild($('div',{class:'eodok a'},'Showing today\u2019s bookings from Momence. Payment types (Square, bank, card, cash) and retail will appear once Momence switches on sales access for our account. Until then, check takings against Square and the bank app.'))}
 var L=P.lines||[];
 // group by client
 var C={},order=[];
 L.forEach(function(l){var k=l.client;if(!C[k]){C[k]={name:k,treat:[],paid:0,retail:0,mem:0,methods:{},member:false,firstAt:l.at};order.push(k)}var c=C[k];
  if(l.kind==='treatment'){if(c.treat.indexOf(l.item)<0)c.treat.push(l.item)}
  else if(l.kind==='retail'){c.retail+=l.amount;c.treat.push(l.item+(l.qty>1?' x'+l.qty:''))}
  else if(l.kind==='membership'){c.member=true;c.mem+=l.amount;if(c.treat.indexOf(l.item)<0)c.treat.push(l.item)}
  else{c.treat.push(l.item)}
  c.paid+=l.amount;if(l.pays){var ps=l.pays.reduce(function(s,p){return s+p.amt},0)||1;l.pays.forEach(function(p){c.methods[p.m]=(c.methods[p.m]||0)+l.amount*p.amt/ps})}else{c.methods[l.method]=(c.methods[l.method]||0)+l.amount}});
 var inClinic=order.filter(function(k){return C[k].treat.length&&L.some(function(l){return l.client===k&&l.kind!=='membership'})});
 var autoOnly=order.filter(function(k){return inClinic.indexOf(k)<0});
 // totals
 var M={},total=0,retail=0;
 L.forEach(function(l){total+=l.amount;if(l.kind==='retail')retail+=l.amount;
  if(l.pays){l.pays.forEach(function(p){var share=l.amount*(p.amt/(l.pays.reduce(function(s,x){return s+x.amt},0)||1));M[p.m]=(M[p.m]||0)+share})}else{M[l.method]=(M[l.method]||0)+l.amount}});
 var xeo=0,dys=0,fil=0,rad=0,sun=0;inClinic.forEach(function(k){var u=E.units[k]||{};xeo+=Number(u.xeomin)||0;dys+=Number(u.dysport)||0;fil+=Number(u.filler)||0;rad+=Number(u.radiesse)||0;sun+=Number(u.sunekos)||0});
 var guessNew=P.newMemberNames?P.newMemberNames.length:inClinic.filter(function(k){return C[k].member}).length;
 var nm=E.newMembers==null?guessNew:E.newMembers;
 function tile(lab,val,sub,dark){return $('div',{class:'card'+(dark?' dark':'')},$('div',{class:'lab'},lab),$('div',{class:'big'},val),sub?$('div',{class:'note'},sub):null)}
 var tiles=$('div',{class:'eodt'});
 tiles.appendChild(tile(P.source==='bookings'?'Booked value':'Total sales',money2(total),L.length+(P.source==='bookings'?' appointments':' sale lines'),1));
 (P.source==='bookings'?[]:['Square','Bank','Card','Cash']).concat(Object.keys(M).filter(function(k){return ['Square','Bank','Card','Cash'].indexOf(k)<0})).forEach(function(k){if(P.source!=='bookings'&&(k==='Card'||k==='Square'||k==='Bank')||M[k])tiles.appendChild(tile(k==='Card'?'Card (members)':k,money2(M[k]||0),total?Math.round((M[k]||0)/total*100)+'%':''))});
 tiles.appendChild(tile('Retail',money2(retail),''));
 tiles.appendChild(tile('Xeomin units',String(xeo),''));tiles.appendChild(tile('Dysport units',String(dys),''));tiles.appendChild(tile('Filler',String(fil),''));
 tiles.appendChild(tile('New members',String(nm),E.newMembers==null?(P.newMemberNames?(P.newMemberNames.length?'Joined today: '+P.newMemberNames.join(', '):'No one new on the member list'):'Best guess, check it'):''));
 w.appendChild(tiles);
 // clients table
 var card=$('div',{class:'card'},$('h2',{},'Today’s clients'),$('div',{class:'note'},inClinic.length+' clients in clinic. Type Xeomin, Dysport and filler units; everything else is from Momence.'));
 var tb=$('tbody',{});
 inClinic.forEach(function(k){var c=C[k],u=E.units[k]||(E.units[k]={});
  function inp(f,ph){return $('input',{type:'number',min:'0',step:'any',inputmode:'decimal',placeholder:ph,value:u[f]==null?'':u[f],oninput:function(e){u[f]=e.target.value;},onchange:function(){render()}})}
  tb.appendChild($('tr',{},$('td',{},$('b',{},c.name),c.member?$('div',{class:'note'},'Joined or renewed a membership'):null),$('td',{},c.treat.join(', ')),$('td',{},inp('xeomin','Xeomin')),$('td',{},inp('dysport','Dysport')),$('td',{},inp('filler','Filler')),$('td',{class:'n'},c.retail?money2(c.retail):'-'),$('td',{class:'n'},c.paid-c.mem-c.retail?money2(c.paid-c.mem-c.retail):'-'),$('td',{class:'n'},c.mem?money2(c.mem):'-'),$('td',{},Object.keys(c.methods).map(function(k){return k+' '+money2(c.methods[k])}).join(' · '))))});
 if(!inClinic.length)tb.appendChild($('tr',{},$('td',{colspan:'9'},$('div',{class:'empty'},'No clinic sales in Momence for this day yet.'))));
 tb.appendChild($('tr',{class:'tot'},$('td',{},'Total'),$('td',{}),$('td',{},String(xeo)),$('td',{},String(dys)),$('td',{},String(fil)),$('td',{class:'n'},money2(retail)),$('td',{class:'n'},money2(inClinic.reduce(function(s,k){return s+C[k].paid-C[k].mem-C[k].retail},0))),$('td',{class:'n'},money2(inClinic.reduce(function(s,k){return s+C[k].mem},0))),$('td',{})));
 card.appendChild($('div',{class:'eodw'},$('table',{},$('thead',{},$('tr',{},$('th',{},'Client'),$('th',{},'Treatment'),$('th',{},'Xeomin'),$('th',{},'Dysport'),$('th',{},'Filler'),$('th',{class:'n'},'Retail'),$('th',{class:'n'},'Treatment'),$('th',{class:'n'},'Membership'),$('th',{},'Method'))),tb)));
 if(autoOnly.length){var am=autoOnly.reduce(function(s,k){return s+C[k].paid},0);card.appendChild($('div',{class:'note',style:'margin-top:10px'},'Also today: '+autoOnly.length+' membership payment'+(autoOnly.length>1?'s':'')+' taken automatically ('+money2(am)+'). Included in the totals.'))}
 var RL=L.filter(function(l){return l.kind==='retail'});
 var rc=$('div',{class:'card'},$('h2',{},'Retail'),$('div',{class:'note'},RL.length?RL.length+' product sale'+(RL.length>1?'s':'')+', '+money2(retail):(P.source==='bookings'?'Retail sales show once the sales report comes through from Momence.':'No retail sold this day.')));
 if(RL.length){var rb=$('tbody',{});RL.forEach(function(l){rb.appendChild($('tr',{},$('td',{},l.client),$('td',{},l.item+(l.qty>1?' x'+l.qty:'')),$('td',{},l.method),$('td',{class:'n'},money2(l.amount))))});rb.appendChild($('tr',{class:'tot'},$('td',{},'Total'),$('td',{}),$('td',{}),$('td',{class:'n'},money2(retail))));rc.appendChild($('div',{class:'eodw'},$('table',{style:'min-width:480px'},$('thead',{},$('tr',{},$('th',{},'Client'),$('th',{},'Product'),$('th',{},'Method'),$('th',{class:'n'},'Amount'))),rb)))}
 w.appendChild(card);
 var bc=$('div',{class:'card',style:'margin-top:14px'},$('h2',{},'Biostimulators'),$('div',{class:'note'},'Type the Radiesse and Sunekos used for each client today.'));var bt=$('tbody',{});
 inClinic.forEach(function(k){var c=C[k],u=E.units[k]||(E.units[k]={});function bi(f,ph){return $('input',{type:'number',min:'0',step:'any',inputmode:'decimal',placeholder:ph,value:u[f]==null?'':u[f],oninput:function(e){u[f]=e.target.value;},onchange:function(){render()}})}bt.appendChild($('tr',{},$('td',{},$('b',{},c.name)),$('td',{},c.treat.join(', ')),$('td',{},bi('radiesse','Radiesse')),$('td',{},bi('sunekos','Sunekos'))))});
 if(!inClinic.length)bt.appendChild($('tr',{},$('td',{colspan:'4'},$('div',{class:'empty'},'No clinic clients for this day yet.'))));
 bt.appendChild($('tr',{class:'tot'},$('td',{},'Total'),$('td',{}),$('td',{},String(rad)),$('td',{},String(sun))));
 bc.appendChild($('div',{class:'eodw'},$('table',{},$('thead',{},$('tr',{},$('th',{},'Client'),$('th',{},'Treatment'),$('th',{},'Radiesse'),$('th',{},'Sunekos'))),bt)));
 w.appendChild(bc);
 w.appendChild(rc);
 // close the day
 var cl=$('div',{class:'card'},$('h2',{},'Close the day'));
 var done=E.closes&&E.closes[E.date];
 if(done)cl.appendChild($('div',{class:'eodok g'},'Closed by '+done.by+' at '+fmtT(done.at)+'. Closing again replaces it.'));
 var nmI=$('input',{type:'number',min:'0',value:String(nm),style:'width:90px',onchange:function(e){E.newMembers=Math.max(0,Math.round(Number(e.target.value)||0));render()}});
 var notes=$('textarea',{rows:'2',placeholder:'Anything to note? A refund, a cash difference, a client to follow up.',oninput:function(e){E.notes=e.target.value}});notes.value=E.notes||'';
 cl.appendChild($('div',{style:'display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:8px 0'},$('label',{class:'note'},'New members today ',nmI)));
 cl.appendChild(notes);
 cl.appendChild($('div',{style:'margin-top:10px'},$('button',{class:'b',onclick:function(){
  if(!WHO){alert('Pick your name at the top right first');return}
  var clients=inClinic.map(function(k){var c=C[k],u=E.units[k]||{};return {name:c.name,treatment:c.treat.join(', '),paid:c.paid,method:Object.keys(c.methods).join(', '),retail:c.retail,xeomin:Number(u.xeomin)||0,dysport:Number(u.dysport)||0,filler:Number(u.filler)||0,radiesse:Number(u.radiesse)||0,sunekos:Number(u.sunekos)||0,member:c.member}});
  post('/api/eod',{action:'close',date:E.date,totals:{total:total,methods:M,retail:retail,xeomin:xeo,dysport:dys,filler:fil,radiesse:rad,sunekos:sun,newMembers:nm},clients:clients,notes:E.notes}).then(function(j){if(j.closes){E.closes=j.closes;render()}})}},done?'Close the day again':'Close the day')));
 var dt0=new Date(E.date+'T00:00:00');var ml=Object.keys(M).filter(function(k){return M[k]}).map(function(k){return k+' '+money2(M[k])}).join(' · ');
 var msg='Third Space end of day, '+DAYN[dt0.getDay()]+' '+dt0.getDate()+'/'+(dt0.getMonth()+1)+'\n'+'Total '+money2(total)+'\n'+ml+'\n'+'Retail '+money2(retail)+'\n'+'Units: Xeomin '+xeo+', Dysport '+dys+', filler '+fil+'\n'+'Biostimulators: Radiesse '+rad+', Sunekos '+sun+'\n'+'New members: '+nm+'\n'+'Clients: '+inClinic.length+(done?'\nClosed by '+done.by:'');
 var enc=encodeURIComponent(msg);
 cl.appendChild($('div',{style:'display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;align-items:center'},$('span',{class:'note'},'Send the summary to the team: '),$('a',{class:'btn',href:'https://wa.me/?text='+enc,target:'_blank',rel:'noopener'},'WhatsApp'),$('a',{class:'btn',href:'sms:?&body='+enc},'Text message')));
 w.appendChild(cl);
 w.appendChild(eodHistory(E));
 return w}
function eodHistory(E){
 var c=$('div',{class:'card'},$('h2',{},'Closed days'));
 var ks=Object.keys(E.closes||{}).sort().reverse().slice(0,21);
 if(!ks.length){c.appendChild($('div',{class:'empty'},E.closes?'No days closed yet.':'Loading...'));return c}
 var tb=$('tbody',{}),S={t:0,sq:0,bk:0,cd:0,ca:0,r:0,u:0,n:0,x:0,d:0,f:0};
 ks.forEach(function(k){var d=E.closes[k],m=d.methods||{};var u=(d.xeomin!=null||d.dysport!=null)?(d.xeomin||0)+' / '+(d.dysport||0)+' / '+(d.filler||0):'tox '+(d.tox||0)+' / '+(d.filler||0);S.x+=d.xeomin||0;S.d+=d.dysport||0;S.f+=d.filler||0;S.t+=d.total||0;S.sq+=m.Square||0;S.bk+=m.Bank||0;S.cd+=m.Card||0;S.ca+=m.Cash||0;S.r+=d.retail||0;S.n+=d.newMembers||0;
  var dt=new Date(k+'T00:00:00');
  tb.appendChild($('tr',{},$('td',{},$('a',{href:'#eod',onclick:function(e){e.preventDefault();E.date=k;E.pull=null;E.units={};(d.clients||[]).forEach(function(x){E.units[x.name]={xeomin:x.xeomin||'',dysport:x.dysport||'',filler:x.filler||''}});E.newMembers=d.newMembers;E.notes=d.notes||'';render();window.scrollTo(0,0)}},DAYN[dt.getDay()]+' '+dt.getDate()+'/'+(dt.getMonth()+1))),$('td',{class:'n'},money2(d.total)),$('td',{class:'n'},money2(m.Square||0)),$('td',{class:'n'},money2(m.Bank||0)),$('td',{class:'n'},money2(m.Card||0)),$('td',{class:'n'},money2(m.Cash||0)),$('td',{class:'n rt'},money2(d.retail||0)),$('td',{class:'n'},u),$('td',{class:'n'},String(d.newMembers||0)),$('td',{},d.by||'')))});
 tb.appendChild($('tr',{class:'tot'},$('td',{},'Total'),$('td',{class:'n'},money2(S.t)),$('td',{class:'n'},money2(S.sq)),$('td',{class:'n'},money2(S.bk)),$('td',{class:'n'},money2(S.cd)),$('td',{class:'n'},money2(S.ca)),$('td',{class:'n rt'},money2(S.r)),$('td',{class:'n'},S.x+' / '+S.d+' / '+S.f),$('td',{class:'n'},String(S.n)),$('td',{})));
 c.appendChild($('div',{class:'eodw'},$('table',{},$('thead',{},$('tr',{},$('th',{},'Day'),$('th',{class:'n'},'Total'),$('th',{class:'n'},'Square'),$('th',{class:'n'},'Bank'),$('th',{class:'n'},'Card'),$('th',{class:'n'},'Cash'),$('th',{class:'n rt'},'Retail'),$('th',{class:'n'},'Xeomin / Dysport / Filler'),$('th',{class:'n'},'New members'),$('th',{},'Closed by'))),tb)));
 return c}

var TSV={rec:null,heard:'',owner:''};
var TSV_OWN=['Nichola','Fernanda','Dhara','Team'];
function tsvPad(n){return (n<10?'0':'')+n}
function tsvISO(d){return d.getFullYear()+'-'+tsvPad(d.getMonth()+1)+'-'+tsvPad(d.getDate())}
function tsvCut(s,ph){var i=s.indexOf(' '+ph+' ');if(i<0)return s;return (s.slice(0,i)+' '+s.slice(i+ph.length+2)).replace(/ +/g,' ')}
function tsvParse(raw,now){
  now=now||new Date();
  var s=' '+String(raw||'').toLowerCase().replace(/[^a-z0-9' ]/g,' ').replace(/ +/g,' ').trim()+' ';
  var r={owner:'',high:false,due:'',text:''},i,k;
  var hp=['this is high priority','this is a high priority','its high priority','it s high priority','high priority','top priority','this is urgent','urgent','asap','as soon as possible','important'];
  for(i=0;i<hp.length;i++){if(s.indexOf(' '+hp[i]+' ')>=0){r.high=true;s=tsvCut(s,hp[i])}}
  var d=null,dp=[['by end of the week',5],['by the end of the week',5],['end of the week',5],['end of week',5],['by tomorrow',-1],['tomorrow',-1],['by today',0],['today',0],['next week',1]];
  for(i=0;i<dp.length&&!d;i++){if(s.indexOf(' '+dp[i][0]+' ')>=0){var x=new Date(now.getFullYear(),now.getMonth(),now.getDate());
    if(dp[i][1]===-1)x.setDate(x.getDate()+1);
    else if(dp[i][1]===5){x.setDate(x.getDate()+((5-x.getDay()+7)%7))}
    else if(dp[i][1]===1){x.setDate(x.getDate()+((8-x.getDay())%7||7))}
    d=x;s=tsvCut(s,dp[i][0])}}
  var days=['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
  for(i=0;i<7&&!d;i++){var w=days[i],pre=['by next '+w,'next '+w,'by '+w,'on '+w,'this '+w,w];
    for(k=0;k<pre.length;k++){if(s.indexOf(' '+pre[k]+' ')>=0){var y=new Date(now.getFullYear(),now.getMonth(),now.getDate());y.setDate(y.getDate()+((i-y.getDay()+7)%7||7));d=y;s=tsvCut(s,pre[k]);break}}}
  if(d)r.due=tsvISO(d);
  var names=['fernanda','fern','dhara','nichola','nicola','nic','team','everyone','the team','me','myself'];
  var verbs=['leave a note for','leave a task for','leave note for','leave task for','add a task for','add a note for','add task for','add note for','make a task for','create a task for','a note for','a task for','note for','task for','remind','ask','get','tell','for'];
  for(i=0;i<verbs.length&&!r.owner;i++){for(k=0;k<names.length;k++){var ph=verbs[i]+' '+names[k];if(s.indexOf(' '+ph+' ')>=0){var n=names[k];
    r.owner=(n==='fern'||n==='fernanda')?'Fernanda':n==='dhara'?'Dhara':(n==='team'||n==='everyone'||n==='the team')?'Team':(n==='me'||n==='myself')?(WHO||''):'Nichola';
    s=tsvCut(s,ph);break}}}
  var lead=['leave a task','leave a note','add a task','add a note','make a task','create a task','new task','a task','a note','please','can you','could you','to','and','that','saying','says','say','just'];
  var t=' '+s.trim()+' ',changed=true;
  while(changed){changed=false;for(i=0;i<lead.length;i++){if(t.indexOf(' '+lead[i]+' ')===0){t=t.slice(lead[i].length+1);changed=true}}}
  var tail=['please','thanks','thank you','and','okay','ok'];changed=true;
  while(changed){changed=false;for(i=0;i<tail.length;i++){var e=' '+tail[i]+' ';if(t.length>=e.length&&t.slice(t.length-e.length)===e){t=t.slice(0,t.length-e.length+1);changed=true}}}
  t=t.replace(/ +/g,' ').trim();
  var orig=String(raw||'').replace(/[^A-Za-z0-9' ]/g,' ').split(' '),cmap={};
  for(i=1;i<orig.length;i++){var o=orig[i];if(o&&o!==o.toLowerCase()&&!cmap[o.toLowerCase()])cmap[o.toLowerCase()]=o}
  t=t.split(' ').map(function(wd){return cmap[wd]||wd}).join(' ');
  r.text=t?t.charAt(0).toUpperCase()+t.slice(1):'';
  return r}
function tsvEl(id){return document.getElementById(id)}
function tsvInit(){if(tsvEl('tsvfab'))return;
  var b=document.createElement('button');b.id='tsvfab';b.type='button';b.setAttribute('aria-label','Speak a task');b.title='Speak a task';
  b.style.cssText='position:fixed;right:18px;bottom:22px;z-index:900;width:62px;height:62px;border-radius:50%;border:0;background:#694927;color:#FBF8F3;box-shadow:0 6px 18px rgba(42,26,12,.28);cursor:pointer;display:flex;align-items:center;justify-content:center';
  b.innerHTML='<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>';
  b.onclick=tsvOpen;document.body.appendChild(b);
  var m=document.createElement('div');m.id='tsvsheet';
  m.style.cssText='position:fixed;inset:0;z-index:950;background:rgba(42,26,12,.35);display:none;align-items:flex-end;justify-content:center';
  m.innerHTML='<div style="background:#FBF8F3;width:100%;max-width:560px;border-radius:18px 18px 0 0;padding:20px 18px 26px;font-family:Poppins,system-ui,sans-serif;color:#2A1A0C;box-shadow:0 -8px 30px rgba(42,26,12,.18)"><div id="tsvbody"></div></div>';
  m.onclick=function(e){if(e.target===m)tsvClose()};document.body.appendChild(m)}
function tsvClose(){try{if(TSV.rec)TSV.rec.abort()}catch(e){}TSV.rec=null;tsvEl('tsvsheet').style.display='none'}
var tsvLbl='font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#8a6a45;margin:14px 0 6px';
var tsvInp='width:100%;box-sizing:border-box;font:inherit;font-size:16px;padding:11px 12px;border:1px solid #e3d8c8;border-radius:10px;background:#fff;color:#2A1A0C';
var tsvBtn='font:inherit;font-size:15px;font-weight:500;padding:12px 18px;border-radius:999px;border:0;cursor:pointer';
function tsvOpen(){tsvInit();tsvEl('tsvsheet').style.display='flex';var SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SR){tsvTypeView('Voice isn&#8217;t available in this browser, so type it the way you&#8217;d say it.');return}
  tsvEl('tsvbody').innerHTML='<div style="'+tsvLbl+';margin-top:0">Listening</div><div id="tsvlive" style="font-size:20px;line-height:1.4;min-height:84px">Say something like &#8220;Leave a task for Fernanda to order more cartridges by Friday, high priority&#8221;</div><div style="display:flex;gap:10px;margin-top:16px;flex-wrap:wrap"><button type="button" style="'+tsvBtn+';background:#694927;color:#FBF8F3;flex:1" onclick="tsvStop()">Done</button><button type="button" style="'+tsvBtn+';background:#efe6d8;color:#2A1A0C" onclick="tsvTypeView()">Type instead</button><button type="button" style="'+tsvBtn+';background:transparent;color:#8a6a45" onclick="tsvClose()">Cancel</button></div>';
  var r=new SR();TSV.rec=r;TSV.heard='';r.lang='en-AU';r.interimResults=true;r.continuous=false;
  r.onresult=function(e){var f='',it='';for(var i=0;i<e.results.length;i++){if(e.results[i].isFinal)f+=e.results[i][0].transcript;else it+=e.results[i][0].transcript}TSV.heard=(f+it).trim();var l=tsvEl('tsvlive');if(l)l.textContent=TSV.heard||'...'};
  r.onerror=function(e){TSV.rec=null;if(e.error==='not-allowed'||e.error==='service-not-allowed')tsvTypeView('Microphone access is blocked. Allow it in your browser settings, or type it here.');else if(!TSV.heard)tsvTypeView('I didn&#8217;t catch that. Try again, or type it here.')};
  r.onend=function(){TSV.rec=null;if(TSV.heard)tsvConfirm(tsvParse(TSV.heard),TSV.heard)};
  try{r.start()}catch(e){tsvTypeView()}}
function tsvStop(){if(TSV.rec){try{TSV.rec.stop()}catch(e){}}else if(TSV.heard){tsvConfirm(tsvParse(TSV.heard),TSV.heard)}}
function tsvTypeView(msg){try{if(TSV.rec)TSV.rec.abort()}catch(e){}TSV.rec=null;
  tsvEl('tsvbody').innerHTML=(msg?'<div style="font-size:13px;color:#8a6a45;margin-bottom:8px">'+msg+'</div>':'')+'<div style="'+tsvLbl+';margin-top:0">Your task</div><textarea id="tsvtyped" rows="3" style="'+tsvInp+'" placeholder="Leave a task for Dhara to post the LED story tomorrow"></textarea><div style="display:flex;gap:10px;margin-top:14px"><button type="button" style="'+tsvBtn+';background:#694927;color:#FBF8F3;flex:1" onclick="var v=document.getElementById(&#39;tsvtyped&#39;).value;if(v.trim())tsvConfirm(tsvParse(v),v)">Next</button><button type="button" style="'+tsvBtn+';background:transparent;color:#8a6a45" onclick="tsvClose()">Cancel</button></div>';
  setTimeout(function(){var t=tsvEl('tsvtyped');if(t)t.focus()},50)}
function tsvConfirm(p,heard){
  var opts=TSV_OWN.map(function(n){return '<option'+(n===(p.owner||'Team')?' selected':'')+'>'+n+'</option>'}).join('');
  tsvEl('tsvbody').innerHTML='<div style="font-size:12px;color:#8a6a45;margin-bottom:2px">I heard</div><div style="font-size:14px;color:#6b5a48;margin-bottom:4px">&#8220;'+String(heard).replace(/[<>&"]/g,'')+'&#8221;</div>'
   +'<div style="'+tsvLbl+'">Task</div><input id="tsvtext" style="'+tsvInp+'">'
   +'<div style="display:flex;gap:10px"><div style="flex:1"><div style="'+tsvLbl+'">For</div><select id="tsvown" style="'+tsvInp+'">'+opts+'</select></div><div style="flex:1"><div style="'+tsvLbl+'">Due</div><input id="tsvdue" type="date" style="'+tsvInp+'"></div></div>'
   +'<label style="display:flex;align-items:center;gap:8px;font-size:15px;padding:12px 0 0"><input id="tsvhigh" type="checkbox" style="width:20px;height:20px;accent-color:#694927"> High priority</label>'
   +'<div id="tsvmsg" style="font-size:13px;color:#b42318;min-height:18px;margin-top:8px"></div>'
   +'<div style="display:flex;gap:10px;margin-top:6px;flex-wrap:wrap"><button type="button" id="tsvsave" style="'+tsvBtn+';background:#694927;color:#FBF8F3;flex:1" onclick="tsvSave()">Add task</button><button type="button" style="'+tsvBtn+';background:#efe6d8;color:#2A1A0C" onclick="tsvOpen()">Again</button><button type="button" style="'+tsvBtn+';background:transparent;color:#8a6a45" onclick="tsvClose()">Cancel</button></div>';
  tsvEl('tsvtext').value=p.text;tsvEl('tsvdue').value=p.due;tsvEl('tsvhigh').checked=p.high}
function tsvSave(){var text=tsvEl('tsvtext').value.trim();if(!text){tsvEl('tsvmsg').textContent='Add the task wording first.';return}
  if(!WHO){tsvEl('tsvmsg').textContent='Pick your name at the top right first, then tap Add task.';return}
  if(tsvEl('tsvhigh').checked&&!/^urgent/i.test(text))text='Urgent: '+text;
  var owner=tsvEl('tsvown').value,btn=tsvEl('tsvsave');btn.disabled=true;btn.textContent='Adding...';
  fetch('/api/todos',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({who:WHO,action:'add',text:text,owner:owner,due:tsvEl('tsvdue').value,notes:'Added by voice'})}).then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j}})}).then(function(x){
    if(!x.ok){tsvEl('tsvmsg').textContent=(x.j&&x.j.error)||'That didn’t save.';btn.disabled=false;btn.textContent='Add task';return}
    tsvEl('tsvbody').innerHTML='<div style="font-size:18px;padding:18px 0 6px">Added for '+owner+'.</div>';
    setTimeout(tsvClose,1300);if(typeof load==='function')load()}).catch(function(){tsvEl('tsvmsg').textContent='That didn’t save. Check your connection and try again.';btn.disabled=false;btn.textContent='Add task'})}

// ----- Team home (shared operations screen) -----
var APPS=[
 {k:'mem',n:'Memberships',tabs:['mlist','member'],c:'#694927',g:'<circle cx="12" cy="9" r="3.2"/><path d="M5.5 19c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5"/>'},
 {k:'fin',n:'Finance',tabs:['sales','profit','breakeven','monthend'],c:'#4f5b4a',g:'<path d="M5 19V11M10 19V6M15 19v-5M20 19V9"/>'},
 {k:'mkt',n:'Marketing',tabs:['web'],c:'#8a5a3c',g:'<path d="M4 10v4h3l6 4V6L7 10H4z"/><path d="M17 9c1 1 1 5 0 6"/>'},
 {k:'act',n:'Actions',tabs:['actions'],c:'#a0603e',g:'<path d="M6 12.5l4 4 8-9"/>'},
 {k:'chk',n:'Checklists',tabs:['lists'],c:'#6d6458',g:'<path d="M9 7h10M9 12h10M9 17h10"/><path d="M4.5 7l1 1 1.8-2M4.5 12l1 1 1.8-2M4.5 17l1 1 1.8-2"/>'},
 {k:'perf',n:'Performance',tabs:['numbers'],c:'#5a6b78',g:'<path d="M4 17l5-5 4 3 7-8"/><path d="M15 7h5v5"/>'},
 {k:'tpl',n:'Templates',tabs:['templates'],c:'#7b6a5a',g:'<rect x="5" y="4" width="14" height="16" rx="2"/><path d="M9 9h6M9 13h6M9 17h3"/>'},
 {k:'his',n:'History',tabs:['history'],c:'#5c534b',g:'<circle cx="12" cy="12" r="7.5"/><path d="M12 8v4.5l3 2"/>'},
 {k:'upd',n:'Updates',tabs:['updates'],c:'#9c6b43',g:'<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5h4"/>'},
 {k:'mon',n:'Month overview',tabs:['month'],c:'#C0567E',g:'<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4M8 14h2M14 14h2M8 17h2"/>'},
 {k:'rs',n:'Schedule',tabs:['roster'],c:'#4f6a6b',g:'<rect x=\"4\" y=\"5.5\" width=\"16\" height=\"14\" rx=\"2.5\"/><path d=\"M4 10h16M8.5 3.5v4M15.5 3.5v4M8 14h3\"/>'},
 {k:'hr',n:'HR',tabs:['hr'],c:'#6b4f3a',g:'<circle cx=\"9\" cy=\"9\" r=\"2.6\"/><circle cx=\"16\" cy=\"10\" r=\"2.2\"/><path d=\"M4 18c.6-2.6 2.6-4 5-4s4.4 1.4 5 4M14.5 17.5c.4-1.7 1.6-2.7 3-2.7s2.6 1 3 2.6\"/>'},
 {k:'appr',n:'Social approvals',tabs:['_appr'],url:'https://claude.ai/artifact/JNmfyvwRN7Ugd4oshZ9BrF',c:'#7a5a3c',g:'<rect x=\"4.5\" y=\"4.5\" width=\"15\" height=\"15\" rx=\"4\"/><path d=\"M8.5 12.2l2.4 2.3 4.6-5\"/>'},
{k:'onb',n:'Onboarding',tabs:['ob','obteam','obexp','obled','obedu'],c:'#5F4325',g:'<path d=\"M3 9.5l9-4.5 9 4.5-9 4.5z\"/><path d=\"M7 11.6v4.4c1.4 1.3 3 2 5 2s3.6-.7 5-2v-4.4M21 9.5v5\"/>'},
{k:'scs',n:'Social Content Studio',tabs:['_scs'],url:'https://claude.ai/artifact/EK3nozdyXBq5EYfzeSZ1TD',c:'#9C6B43',g:'<rect x=\"5.5\" y=\"3.5\" width=\"13\" height=\"17\" rx=\"3\"/><path d=\"M10.5 9.6v4.8l4-2.4z\"/>'},
 {k:'stk',n:'Synergie stock',tabs:['stock'],c:'#8a6a45',g:'<rect x=\"7\" y=\"8.5\" width=\"10\" height=\"11.5\" rx=\"2\"/><path d=\"M9.5 8.5V5h5v3.5M7 13.5h10\"/>'},
 {k:'eod',n:'End of day',tabs:['eod'],c:'#3f342c',g:'<path d="M18 14.5A7 7 0 0 1 9.5 6a7 7 0 1 0 8.5 8.5z"/>'}
];
var TNAME={};TABS.forEach(function(t){TNAME[t[0]]=t[1]});
function appOf(t){for(var i=0;i<APPS.length;i++)if(APPS[i].tabs.indexOf(t)>-1)return APPS[i];return null}
function svgIcon(g){var s=document.createElementNS('http://www.w3.org/2000/svg','svg');s.setAttribute('viewBox','0 0 24 24');s.setAttribute('aria-hidden','true');s.innerHTML=g;return s}
function daysLate(t,ds){return t.due&&t.due<ds?Math.round((Date.parse(ds)-Date.parse(t.due))/864e5):0}
function isStale(t,ds){return !t.done&&!t.urgent&&!/^urgent\b/i.test(t.text||'')&&daysLate(t,ds)>14}
function isUrgent(t,ds){var l=daysLate(t,ds);return !t.done&&(t.urgent||/^urgent\b/i.test(t.text||'')||(l>0&&l<=14))}
function urgentReason(t,ds){if(t.due&&t.due<ds){var n=Math.round((Date.parse(ds)-Date.parse(t.due))/864e5);return 'Overdue by '+n+' day'+(n===1?'':'s')}return 'Marked urgent'}
function liveNote(x,td){return !x.archived&&(!x.until||x.until>=td)&&(!x.from||x.from<=td)}
function loadUpdates(){if(D.updates||D._updLoading)return;D._updLoading=1;fetch('/api/updates',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'get'})}).then(function(r){return r.json()}).then(function(j){D.updates=j.updates||{};D._updLoading=0;render()}).catch(function(){D._updLoading=0})}
function updSave(body){return post('/api/updates',body).then(function(j){if(j.updates){D.updates=j.updates;render()}})}
function secHead(title,right){return $('div',{class:'sh'},$('h3',{},title),right||null)}

var UEM=[[/urgent|asap|important|must|do not|don't/i,'⚠️'],[/complete|done|confirm|tick/i,'✅'],[/referral|gift/i,'🎁'],[/price|\$|offer|sale|discount|black friday/i,'🏷️'],[/synergie|synergy|skincare|product/i,'🧴'],[/collect|pick it up|pick up/i,'🛍️'],[/paid|pay |payment|prepa/i,'💳'],[/order|deliver|arriv|received|stock/i,'📦'],[/\bled\b|light/i,'💡'],[/roster|schedule|shift|leave|holiday|closed/i,'📅'],[/book|appointment|consult/i,'🗓️'],[/clean|tidy|laundry|room/i,'🧽'],[/member|client/i,'👤'],[/staff|team/i,'👥'],[/check/i,'✅'],[/train|learn|policy|\bhr\b/i,'📘']];
function uEm(s){for(var i=0;i<UEM.length;i++)if(UEM[i][0].test(s))return UEM[i][1];return '•'}
var UELEAD=/^((?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:\uFE0F|\u200D|\p{Extended_Pictographic}|\p{Emoji_Modifier})*)\s*(.*)$/u;
function uSplit(s){var m=String(s).match(UELEAD);return m&&m[2]?[m[1],m[2]]:[uEm(s),s]}
function updFmt(text){var t=String(text||'').trim(),parts=[];
 t.split(/\n+/).forEach(function(line){line.split(/\s(?=\d+[.)]\s)/).forEach(function(p){p=p.trim();if(p)parts.push(p)})});
 var head=parts.shift()||'',m=head.match(/^(.{8,140}?[.!?])\s+(.+)$/);
 if(m){head=m[1];parts.unshift(m[2])}
 var bul=[];parts.forEach(function(p){p=p.replace(/^(\d+[.)]|[-•*])\s*/,'');var ss=p.length>110?p.split(/(?<=[.!?])\s+(?=[A-Z])/):[p];ss.forEach(function(s){s=s.trim();if(s)bul.push(s)})});
 var hs=uSplit(head),he=hs[0],w=$('div',{class:'uf'},$('div',{class:'uh'},(he!=='•'?he+' ':'')+hs[1]));
 if(bul.length)w.appendChild($('ul',{},bul.map(function(s){var q=uSplit(s);return $('li',{},$('span',{class:'ue'},q[0]),$('span',{},q[1]))})));
 return w}
function homeUpdates(ds){var c=$('section',{class:'hs',id:'h-upd'});
 c.appendChild(secHead('Important updates',$('a',{href:'#updates',class:'lnk'},'All updates')));
 loadUpdates();if(!D.updates){c.appendChild($('div',{class:'empty'},'Loading...'));return c}
 var U=D.updates,s=U.sale,of=(U.offers||[]).filter(function(x){return liveNote(x,ds)}),nt=(U.notes||[]).filter(function(x){return liveNote(x,ds)});
 nt.sort(function(a,b){return (b.pinned?1:0)-(a.pinned?1:0)||b.at-a.at});
 var row=$('div',{class:'updgrid'}),any=0;
 if(s&&s.title&&(!s.until||s.until>=ds)){any=1;row.appendChild($('div',{class:'offer'},$('div',{class:'eyebrow'},'Current offer'),$('div',{class:'otitle'},s.title),s.details?$('div',{class:'odet'},s.details):null,$('div',{class:'meta'},(s.until?'Until '+nice(s.until)+' · ':'')+'Set by '+s.by+', '+fmtT(s.at))))}
 if(of.length){any=1;var oc=$('div',{class:'ublock'},$('div',{class:'eyebrow'},s&&s.title?'Also running':'Current offers'));of.slice(0,4).forEach(function(x){oc.appendChild($('div',{class:'uitem'},$('div',{class:'ut'},updFmt(x.text)),$('div',{class:'meta'},(x.until?'Until '+nice(x.until)+' · ':'')+x.by)))});row.appendChild(oc)}
 var lk=(U.links||[]).filter(function(x){return liveNote(x,ds)});if(lk.length){any=1;var lb=$('div',{class:'ublock'},$('div',{class:'eyebrow'},'Links to send clients'));lk.slice(0,8).forEach(function(x){lb.appendChild($('div',{class:'uitem'},$('div',{class:'ut'},$('a',{href:x.url,target:'_blank',rel:'noopener',style:'color:var(--choc);font-weight:500'},x.text)),$('div',{class:'meta'},x.until?'Until '+nice(x.until):'Always on')))});row.appendChild(lb)}
 if(nt.length){any=1;var nc=$('div',{class:'ublock wide'},$('div',{class:'eyebrow'},'Team notices'));
  nt.slice(0,6).forEach(function(x){var acks=x.acks||{},mine=WHO&&acks[WHO],fresh=x.needAck?!mine:(Date.now()-x.at<3*864e5&&!mine);
   var who=Object.keys(acks);
   nc.appendChild($('div',{class:'uitem'+(fresh?' new':'')},
    $('div',{class:'ut'},x.pinned?$('span',{class:'tag'},'Pinned'):null,fresh?$('span',{class:'tag new'},'New'):null,updFmt(x.text)),
    $('div',{class:'meta'},x.by+', '+fmtT(x.at)+(x.editedBy?' · edited by '+x.editedBy:'')+(x.until?' · until '+nice(x.until):'')+(who.length?' · seen by '+who.join(', '):'')),
    x.needAck&&!mine?$('button',{class:'b sm',onclick:function(){if(!needWho())return;updSave({action:'ack',id:x.id})}},'Got it'):(x.needAck&&mine?$('div',{class:'meta'},'You acknowledged this '+fmtT(mine)):null)))});
  if(nt.length>6)nc.appendChild($('a',{href:'#updates',class:'lnk'},(nt.length-6)+' more on the Updates page'));row.appendChild(nc)}
 if(!any)row.appendChild($('div',{class:'empty'},'No current offer or notices. Add them on the Updates page.'));
 c.appendChild(row);return c}

function homeUrgent(ds){var c=$('section',{class:'hs',id:'h-urg'}),list=D.todos.filter(function(t){return isUrgent(t,ds)}).sort(function(a,b){return (a.due||'9999')<(b.due||'9999')?-1:1});
 c.appendChild(secHead('Urgent actions',list.length?$('span',{class:'count r'},list.length+' open'):null));
 if(!list.length)c.appendChild($('div',{class:'allclear'},'No urgent actions outstanding.'));
 var g=$('div',{class:'urglist'});
 list.forEach(function(t,ix){var host=g;if(ix===5&&list.length>6){var more=$('details',{class:'urgmore'},$('summary',{class:'lnk',style:'cursor:pointer;padding:4px 0'},'Show '+(list.length-5)+' more urgent actions'));g.appendChild(more);D._um=more}if(ix>=5&&list.length>6)host=D._um;host.appendChild($('div',{class:'urg'},
  $('input',{type:'checkbox','aria-label':'Mark done: '+t.text,checked:msHas('t|'+t.id)?'checked':false,onchange:function(e){if(D.multi){msPick({k:'t',id:t.id,done:false},e);return}if(!needWho()){e.target.checked=false;return}post('/api/todos',{action:'toggle',id:t.id}).then(function(j){if(j.todos){D.todos=j.todos;D.todolog=j.log;render()}})}}),
  $('div',{class:'t'},$('span',{},t.text.replace(/^urgent:?\s*/i,'')),
   $('small',{},$('b',{},t.owner||'Team'),(t.due?' · due '+nice(t.due):'')+' · '+urgentReason(t,ds)+' · Open'),t.notes?$('small',{class:'nt'},t.notes):null),
  $('button',{class:'b ghost sm',onclick:function(){if(!needWho())return;var v=prompt('Add a note to this action');if(!v||!v.trim())return;post('/api/todos',{action:'notes',id:t.id,notes:(t.notes?t.notes+' | ':'')+ds+' '+WHO+': '+v.trim()}).then(function(j){if(j.todos){D.todos=j.todos;D.todolog=j.log;render()}})}},'Note')))});
 c.appendChild(g);
 var st=D.todos.filter(function(t){return isStale(t,ds)}).length;if(st)c.appendChild($('a',{href:'#actions',class:'lnk',style:'display:block;margin-top:10px'},st+' older action'+(st===1?' is':'s are')+' more than two weeks past the due date. Give '+(st===1?'it':'them')+' a new date or close '+(st===1?'it':'them')+' in Actions.'));
 c.appendChild($('div',{class:'meta',style:'margin-top:8px'},'Urgent means marked urgent, or up to two weeks overdue. Failed payments will appear here once Momence gives the dashboard payment access.'));
 return c}

function ring(p){var r=22,C=2*Math.PI*r,s=document.createElementNS('http://www.w3.org/2000/svg','svg');s.setAttribute('viewBox','0 0 56 56');s.setAttribute('class','ring');s.innerHTML='<circle cx="28" cy="28" r="'+r+'" fill="none" stroke="#eadfcd" stroke-width="6"/><circle cx="28" cy="28" r="'+r+'" fill="none" stroke="#694927" stroke-width="6" stroke-linecap="round" transform="rotate(-90 28 28)" stroke-dasharray="'+(C*p).toFixed(1)+' '+C.toFixed(1)+'"/>';return s}
function taskRow(i,ds,ck){var t=ck[i.id];return $('div',{class:'row'+(t?' done':'')},$('input',{type:'checkbox','aria-label':i.text,checked:(t||msHas('c|'+i.id+'|'+ds))?'checked':false,onchange:function(e){if(D.multi){msPick({k:'c',id:i.id,date:ds,done:!!t},e);return}if(!needWho()){e.target.checked=!e.target.checked;return}post('/api/checklist',{action:'tick',id:i.id,date:ds}).then(function(j){if(j.checks){D.checks=j.checks;D.checklog=j.checklog;render()}})}}),$('div',{class:'t'},$('span',{},i.text),i.note?$('small',{},i.note):null,t&&t.by?$('small',{class:'g'},'Done by '+t.by+', '+fmtT(t.at)):null,noteText(i,ck),noteLink(i,ds,ck)))}
function homeTasks(ds){var c=$('section',{class:'hs',id:'h-tasks'}),ck=D.checks[ds]||{},due=D.checklist.filter(function(i){return dueOn(i,ds)}),done=due.filter(function(i){return ck[i.id]}).length;
 var tickBtn=$('button',{class:'b ghost sm',onclick:function(){D.multi=D.multi?0:1;D.sel={};render()}},D.multi?'Cancel ticking several':'Tick several');
 c.appendChild(secHead("Today's tasks",tickBtn));
 var top=$('div',{class:'tprog'},ring(due.length?done/due.length:0),$('div',{},$('div',{class:'tbig'},done+' of '+due.length+' completed'),$('div',{class:'meta'},nice(ds)+' · whole team')));
 var F=D.flt||'All',chips=$('div',{class:'chips'});['All'].concat(OWNERS).forEach(function(o){chips.appendChild($('button',{class:'chip'+(F===o?' on':''),onclick:function(){D.flt=o;render()}},o))});
 top.appendChild(chips);c.appendChild(top);
 if(!due.length)c.appendChild($('div',{class:'empty'},D.checklist.length?'Nothing scheduled for today.':'No checklist items yet. Add them under Checklists.'));
 var grid=$('div',{class:'tgrid'});
 OWNERS.forEach(function(o){if(F!=='All'&&F!==o)return;var items=due.filter(function(i){return i.owner===o});if(!items.length)return;
  var od=items.filter(function(i){return ck[i.id]}),op=items.filter(function(i){return !ck[i.id]});
  var card=$('div',{class:'card tcard'},$('div',{class:'tch'},$('h2',{},o),$('span',{class:'meta'},od.length+' of '+items.length)),$('div',{class:'prog'},$('i',{style:'width:'+Math.round(od.length*100/items.length)+'%'})));
  if(!op.length)card.appendChild($('div',{class:'empty g'},'All done.'));
  op.forEach(function(i){card.appendChild(taskRow(i,ds,ck))});
  if(od.length){var det=$('details',{},$('summary',{},'Completed ('+od.length+')'));od.forEach(function(i){det.appendChild(taskRow(i,ds,ck))});card.appendChild(det)}
  grid.appendChild(card)});
 c.appendChild(grid);
 var todayActs=D.todos.filter(function(t){return !t.done&&t.due===ds&&!isUrgent(t,ds)&&(F==='All'||(t.owner||'Team')===F)});
 if(todayActs.length){var ac=$('div',{class:'card',style:'margin-top:14px'},$('h2',{},'Actions due today'));todayActs.forEach(function(t){ac.appendChild($('div',{class:'row'},$('input',{type:'checkbox','aria-label':t.text,checked:msHas('t|'+t.id)?'checked':false,onchange:function(e){if(D.multi){msPick({k:'t',id:t.id,done:false},e);return}if(!needWho()){e.target.checked=false;return}post('/api/todos',{action:'toggle',id:t.id}).then(function(j){if(j.todos){D.todos=j.todos;D.todolog=j.log;render()}})}}),$('div',{class:'t'},$('span',{},t.text),$('small',{},(t.owner||'Team')+' · due today'),t.notes?$('small',{},t.notes):null)))});c.appendChild(ac)}
 var uf=unfinishedCard();if(uf){var n=uf.querySelectorAll('.row').length,more=(uf.textContent.match(/And (\d+) more/)||[])[1];var dd=$('details',{class:'card',style:'margin-top:14px'},$('summary',{class:'meta',style:'cursor:pointer;padding:2px 0'},'Not finished earlier this week ('+(n+(+more||0))+'). These stay where they are until someone ticks them.'));while(uf.firstChild)dd.appendChild(uf.firstChild);c.appendChild(dd)}
 return c}

function tile(label,val,sub,cls){return $('div',{class:'tile'},$('div',{class:'tv '+(cls||'')},val),$('div',{class:'tl'},label),sub?$('div',{class:'ts'},sub):null)}
function homeGlance(ds){var c=$('section',{class:'hs',id:'h-glance'}),s=D.snaps||{},m=s.members,l=s.leads,o=s.ops,mon=ds.slice(0,7);
 c.appendChild(secHead('Business at a glance',$('a',{href:'#numbers',class:'lnk'},'More in Performance')));
 var g=$('div',{class:'tiles'}),cur=o&&o.months?o.months.filter(function(x){return x.month===mon})[0]:null,lf=o&&o.months?lastFull(o):[null,null],prev=lf[0];
 g.appendChild(tile('Active members',m?num(m.total):'-',m&&m.lostMonth!=null?m.lostMonth+' lost this month':null,m?'':'blank'));
 g.appendChild(tile('New members this month',m&&m.joinedMonth!=null?num(m.joinedMonth):'-',null,m?'':'blank'));
 g.appendChild(tile('New leads, '+(l&&l.windowLabel?l.windowLabel:'last 7 days'),l?num(l.leads):'-',l&&l.cpl!=null?money2(l.cpl)+' per lead':null,l?'':'blank'));
 g.appendChild(tile('Appointments this month',cur?num(cur.attended):'-',cur&&prev?num(prev.attended)+' in '+prev.month:null,cur?'':'blank'));
 g.appendChild(tile('No-shows this month',cur?num(cur.noShow):'-',cur&&cur.lateCancel!=null?num(cur.lateCancel)+' late cancels':null,cur?(cur.noShow?'r':''):'blank'));
 var openA=D.todos.filter(function(t){return !t.done}).length;g.appendChild(tile('Open team actions',num(openA),'See Actions'));
 c.appendChild(g);
 var bits=[];if(m&&m.updated)bits.push('Members '+fmtT(m.updated));if(l&&l.updated)bits.push('Leads '+fmtT(l.updated));if(o&&o.updated)bits.push('Appointments '+fmtT(o.updated));
 c.appendChild($('div',{class:'meta'},(bits.length?'Updated: '+bits.join(' · '):'Numbers not connected yet')+'. Sales and profit are in Finance.'));
 return c}

// ----- Onboarding -----
var OB={
 welcome:{kick:"Welcome to Third Space Aesthetics",title:"We’re really glad you’re here.",
  intro:["Third Space is a skin and aesthetics clinic in Sippy Downs, opened in May 2026 by Nichola and Fernanda. We built the clinic we wanted ourselves: calm, considered and clinical without being cold.","Memberships are the heart of the business. Most of our clients come back week after week, so the relationship matters far more than any single appointment. That shapes everything about how we work."],
  who:[["What we offer","Skin and aesthetic consultations, MediLUX LED (unlimited for members), skin needling, iDenel Glassifier, Synergie skincare and nurse-led aesthetic treatments."],["Who we look after","Mostly women aged 35 to 55 who want to understand their skin and feel confident in it, without looking overdone."],["How clients find us","Instagram (@thirdspacesippy), our website, Meta ads, referrals and walk-ins. Everyone books through Momence."]],
  mission:"To help people understand their skin and feel confident in it, through honest education, considered treatment and care that continues long after the first visit.",
  missionNote:"Draft mission statement, waiting on Nichola and Fernanda’s sign-off.",
  values:[["People before profit","The right recommendation is sometimes no treatment at all."],["Education before selling","We explain first, recommend second, and respect the decision."],["Long-term relationships","We would rather see someone for years than sell them once."],["Trust in every interaction","Be honest about what a treatment can and can’t do."],["Only what we believe in","We offer treatments and products we would use ourselves."],["Culture first","How we treat each other shows up in how clients feel."]],
  voice:["Warm, informed and straightforward.","Never make ageing sound like a personal failure.","No pressure, no regret-based selling, no promises of results.","Use first names and remember the details people share."]},
 team:[["Nichola Stevenson","Co-founder","Runs the business side: sales, marketing, memberships, rosters and operations. Twenty years in Pilates, wellness and education, with a Diploma of Clinical Pilates.","Business, marketing, memberships, pay, rosters and anything about how the clinic runs."],["Fernanda","Co-founder · Registered Nurse · Clinical lead","Leads aesthetic consultations and nurse-led treatments, and has the final say on every clinical decision.","Anything clinical: contraindications, medications, reactions, manual mode, combination treatments, and whether a client is suitable."],["Dhara","Clinic coordinator · Beauty therapist","Runs the day-to-day flow of the clinic: skin consultations, LED, iDenel Glassifier, Momence bookings and leads.","Bookings, Momence, the daily checklist, stock and where things live."]],
 exp:[["Before every client",["Room clean, reset and ready before they arrive.","Read their notes and last session in Momence.","Phones never go into the treatment room, ours or theirs."]],["How we treat clients",["Consultation before treatment, every time.","Explain clearly, recommend thoughtfully, and leave the decision with them.","Signed consent before every session, not just the first.","Never promise a result, a timeframe or that someone will ‘look younger’.","Membership access never overrides clinical suitability."]],["Privacy",["Everything a client tells us is confidential.","Clinical notes and photos stay in Momence. Never on personal phones.","Separate consent is needed before any photo is used for marketing."]],["Scope and escalation",["Stay within your training and authorisation.","Aesthetic and prescription questions go to Fernanda.","If you’re unsure, stop, defer and ask. No guessing."]],["How we talk about treatments",["Prescription treatments are never named in posts, ads or public messages.","Don’t name team members in public content. We say ‘our team’.","Never say ‘free’. We invite: ‘Curious?’, ‘Would you like to…?’"]],["The dashboard",["Pick your name at the top right when you start.","Tick the daily checklist as you go and finish End of day before you leave.","Read and acknowledge updates the day they are posted."]]],
 expNote:"Draft expectations from how we work now. Nichola to confirm uniform, hours, breaks and leave.",
 lights:[["Blue","415 nm","#4F6FA8","Inflammatory acne and congestion. Caution with Fitzpatrick III+ and any melasma or pigment history."],["Green","520 nm","#5E8A5A","Redness. Emerging evidence; never promise to correct rosacea or vascular concerns."],["Yellow","590 nm","#C9A23A","Tone and brightness. Evidence for pigment is still limited."],["Red","633 nm","#A9473E","Skin appearance and tissue response. The base of most age-management programmes."],["Near-infrared","830 nm","#6B4A57","Deeper tissue response and repair. Invisible light, so the panel looks dim."]],
 presets:[["Age reduction","Red 633 nm, 15 min at 80 mW/cm²","then NIR 830 nm, 5 min at 95 mW/cm²"],["Skin tone correction","Yellow 590 nm, 10 min at 21 mW/cm²","then red 633 nm, 5 min at 80 mW/cm²"],["Acne management","Blue 415 nm, 15 min at 30 mW/cm²","then red 633 nm, 5 min at 80 mW/cm²"],["Redness reduction","Green 520 nm, 10 min at 30 mW/cm²","then yellow 590 nm, 10 min at 21 mW/cm²"],["Dermal repair","NIR 830 nm, 20 min at 95 mW/cm²",""]],
 modules:[
  {id:"led1",t:"1. Get certified first",b:["Complete the MediLUX Theory Workshop on the Global Beauty Group Education HUB. You need 90% or more to pass.","Work through the MediLUX Theory Workbook alongside the online modules. It helps it stick.","Book your practical competency training with a Global Beauty Group dermal educator.","You can’t operate the device until you are certified and Fernanda has authorised you."]},
  {id:"led2",t:"2. How we run LED at Third Space",b:["Every client starts with a consultation. The programme is chosen from what we find, not from what they ask for.","Standard pathway: an initial course of 6 to 8 sessions, usually weekly, then a review and an offer of monthly maintenance where it suits.","Acute acne or redness can follow a different, shorter-interval plan. Fernanda decides.","Members have unlimited LED, but the clinic limit still applies: usually 1 to 2 sessions a week, a maximum of 3 in 7 days, and at least 48 hours between full sessions.","Treatment rooms are phone-free. Clients tell us LED is the best part of their week, so protect that calm."]},
  {id:"led3",t:"3. Roles and boundaries",b:["Coordinator: explains the process, pricing and bookings, and collects the first history. Never diagnoses, overrides a contraindication or chooses light settings.","Qualified practitioner: assesses skin and Fitzpatrick type, checks contraindications, takes consent, selects an approved preset, treats, records and reviews.","Clinical lead (Fernanda): protocols, reactions, complex skin, medication and photosensitivity questions, pigment risk, manual mode and combination treatments."]},
  {id:"led4",t:"4. The consultation",b:["Get to know them first: lifestyle (sleep, diet, water and caffeine, alcohol, smoking, stress, exercise) and their current skincare.","Ask when they last felt good about their skin, and what has changed since.","Hormones matter, so ask gently. Never ask outright if someone is perimenopausal. Ask whether they mind a few questions so you can see the full picture, whether they still have a cycle, and when their last one was.","Record treatment history, then complete the Fitzpatrick phototype assessment together.","Explain how LED works, clear up any myths, and record their goals and expectations.","Screen contraindications, explain pre and post care, and get consent signed.","Assess the skin and take consistent clinical photos (same light, same angle, every visit).","No single answer decides the protocol. Weigh what you see, their skin type and their goals together, and never treat a concern that isn’t visibly there."]},
  {id:"led5",t:"5. Before every treatment",b:["Any change to health, pregnancy or breastfeeding, medication or supplements?","Any photosensitising medicine or light-sensitive condition?","Unwell today? Active infection, cold sore, open wound or compromised barrier?","Recent isotretinoin, peel, laser or other procedure? Fake tan, recent sun or sunburn?","Using blue light? Check for melasma, past pigmentation and Fitzpatrick III to VI, and document your reasoning.","Consent signed for today."]},
  {id:"led6",t:"6. Running the session",b:["Open their journey notes and review the plan.","Check the red emergency stop isn’t pressed in, then turn the key switch to On.","Wash your hands. Cleanse fully, remove make-up and check for fake tan.","Eye shields or goggles on the client, and eye protection for you.","Position the panel about 10 cm from the skin, as trained.","Orange play button for standby, select the preset, then blue play to start.","Tell them it will be bright and may feel warm. Stay with them for the whole session.","Stop immediately for pain, pronounced irritation, hives or anything that worries you."]},
  {id:"led7",t:"7. Stop, defer or escalate",b:["Stop or defer: new photosensitivity risk, pregnancy or breastfeeding, infection, cold sore, open wound, sunburn, fake tan, acute illness, or a compromised barrier.","Escalate to Fernanda: severe, cystic or scarring acne; a changing or suspicious lesion; persistent pigment change; a reaction; an uncertain medication; anything outside your scope.","Never self-book: manual settings, post-procedure repair, a third session in a week, treatment inside 48 hours, or any change to the standard limit.","Severe allergic signs (breathing difficulty, throat or tongue swelling): call 000."]},
  {id:"led8",t:"8. Aftercare, records and rebooking",b:["Aftercare: daily broad-spectrum SPF, avoid direct sun for 24 to 48 hours, and pause retinoids and strong exfoliants for 24 hours unless told otherwise.","After blue light, pigmented spots can temporarily darken, usually fading within 3 to 7 days.","Record the preset, wavelengths, time, panel distance, eye protection, skin response, visit number and next review.","Clean and disinfect the panel and eyewear as instructed.","Rebook before they leave. Reviews happen at session 1 (baseline and photos), sessions 3 to 4 (comfort and homecare) and sessions 6 to 8 (repeat photos and what next)."]},
  {id:"led9",t:"9. Homecare with Synergie",b:["Look at what they already use before recommending anything new.","Keep it practical: a suitable cleanser, moisturiser and daily SPF. Add actives only where they suit the skin.","Members get 10% off skincare. Products can be pre-ordered in our online store and usually take 3 to 4 business days to arrive."]}
 ],
 ledNote:"Built from the Global Beauty Group training, our MediLUX SOP, employee guide, practitioner cheat sheet and consultation form. Fernanda to sign off before a new team member treats anyone.",
 docs:["MediLUX Online Module & Clinical Resources Guide","MediLUX Theory Workbook","Understanding your MediLUX Contraindications 2026","Step by Step Guide to a MediLUX Consultation","MediLUX practitioner cheat sheet","MediLUX 5 Light Cheat Sheet","Third Space LED consultation form","Third Space MediLUX SOP and employee guide","MediLUX Rebooking Tips","MediLUX Consumables List","Third Space LED member guide (trifold)"],
 edu:[["Global Beauty Group Education HUB","Updated modules land regularly. The latest added the hydrogel face mask tutorial, LED combination research and more on blue light for darker skin. Check in every quarter."],["Business of MediLUX","The marketing and business workshops on the same HUB: brochures, price lists, rebooking and conversation tips."],["Monthly team learning","One topic a month, 30 minutes, ideally on a quiet morning. Someone presents, everyone asks questions."],["Annual SOP review","Every January, Fernanda reviews the LED SOP, cheat sheet and contraindications against the latest manufacturer guidance."],["Coming next","Synergie skincare, skin needling, iDenel Glassifier, consultations and membership conversations, and Momence. Each will have quiz questions to test recall."]]
};
var OBTABS={ob:'Welcome',obteam:'Meet the team',obexp:'Expectations',obled:'MediLUX LED training',obedu:'Ongoing education'};
function obLoad(){if(!D.ob&&!D._obL){D._obL=1;post('/api/onboard',{action:'get'}).then(function(j){D.ob=j.done||{};D._obL=0;render()}).catch(function(){D._obL=0})}}
function obDone(id){return !!(D.ob&&WHO&&D.ob[WHO]&&D.ob[WHO][id])}
function obTick(id,label){return $('label',{class:'obtick'+(obDone(id)?' on':'')},$('input',{type:'checkbox',checked:obDone(id)?'checked':false,onchange:function(e){if(!needWho()){e.target.checked=false;return}post('/api/onboard',{action:'tick',id:id}).then(function(j){if(j.done){D.ob=j.done;render()}})}}),$('span',{},label||'I’ve read and understood this'))}
function obCss(){if(document.getElementById('obcss'))return;var st=document.createElement('style');st.id='obcss';st.textContent='.ob{display:grid;gap:14px}.ob .card{margin:0}.obhero{background:#694927;color:#FBF8F3;border-radius:16px;padding:26px 24px;display:grid;gap:10px}.obhero .k{font-size:12px;letter-spacing:.22em;text-transform:uppercase;color:#EADBC6}.obhero h2{margin:0;font-size:26px;font-weight:600;color:#FBF8F3}.obhero p{margin:0;line-height:1.6;max-width:64ch;color:#F3E9DC}.obg{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}.ob h2{margin:0 0 8px;font-size:17px}.ob p{margin:0;line-height:1.55}.ob ul{margin:6px 0 0;padding-left:18px;line-height:1.55}.ob li{margin:3px 0}.obk{font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:#A07A4E;font-weight:600}.obmis{font-size:19px;line-height:1.5;font-weight:500;color:#3E2B18}.obdraft{display:inline-block;margin-top:8px;font-size:12px;padding:3px 10px;border-radius:99px;background:#F4E6CC;color:#8A5A12}.obtick{display:flex;gap:8px;align-items:center;margin-top:12px;font-size:13px;font-weight:500;color:#694927;cursor:pointer}.obtick.on{color:#3F6B45}.obtick input{width:18px;height:18px;accent-color:#3F6B45}.obprog{display:flex;align-items:center;gap:10px;font-size:13px;color:#7A6650}.obprog .b{flex:1;height:8px;border-radius:4px;background:#EADBC6;overflow:hidden}.obprog .b i{display:block;height:100%;background:#3F6B45}.obperson{display:grid;gap:6px}.obperson .av{width:52px;height:52px;border-radius:50%;background:#EBD9BF;color:#694927;display:grid;place-items:center;font-weight:600;font-size:18px}.oblight{display:grid;grid-template-columns:14px minmax(0,1fr);gap:10px;align-items:start;padding:8px 0;border-top:1px solid #EADBC6}.oblight i{width:14px;height:14px;border-radius:50%;margin-top:4px}.obw{overflow-x:auto}.obw table{width:100%;border-collapse:collapse;font-size:14px}.obw th,.obw td{text-align:left;padding:8px 7px;border-bottom:1px solid #E2D6C6;vertical-align:top}.obw th{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#7A6650;font-weight:500}.obsign{background:#E3EDDF;color:#3F6B45;border-radius:12px;padding:12px 14px;font-size:14px}';document.head.appendChild(st)}
function obProgress(ids,label){var n=ids.filter(obDone).length,p=ids.length?Math.round(100*n/ids.length):0;return $('div',{class:'obprog'},$('span',{},label+': '+n+' of '+ids.length),$('span',{class:'b'},$('i',{style:'width:'+p+'%'})))}
function obAllIds(){return ['w1','t1','e1'].concat(OB.modules.map(function(m){return m.id})).concat(['edu1'])}
function obView(t){obCss();obLoad();var w=$('div',{class:'ob'}),O=OB.welcome;
 if(!WHO)w.appendChild($('div',{class:'card'},$('p',{},'Pick your name at the top right so your progress is saved.')));
 else w.appendChild($('div',{class:'card'},obProgress(obAllIds(),'Your onboarding')));
 if(t==='ob'){
  w.appendChild($('div',{class:'obhero'},$('div',{class:'k'},O.kick),$('h2',{},O.title),O.intro.map(function(p){return $('p',{},p)})));
  var g=$('div',{class:'obg'});O.who.forEach(function(x){g.appendChild($('div',{class:'card'},$('div',{class:'obk'},x[0]),$('p',{style:'margin-top:6px'},x[1])))});w.appendChild(g);
  w.appendChild($('div',{class:'card'},$('div',{class:'obk'},'Our mission'),$('p',{class:'obmis',style:'margin-top:8px'},O.mission),$('span',{class:'obdraft'},O.missionNote)));
  var v=$('div',{class:'obg'});O.values.forEach(function(x){v.appendChild($('div',{class:'card'},$('h2',{},x[0]),$('p',{},x[1])))});
  w.appendChild($('div',{},$('div',{class:'obk',style:'margin:4px 0 10px'},'What we believe'),v));
  w.appendChild($('div',{class:'card'},$('h2',{},'How we sound'),$('ul',{},O.voice.map(function(x){return $('li',{},x)})),obTick('w1')));
 }else if(t==='obteam'){
  var tg=$('div',{class:'obg'});OB.team.forEach(function(p){tg.appendChild($('div',{class:'card obperson'},$('div',{class:'av'},p[0].charAt(0)),$('h2',{style:'margin:4px 0 0'},p[0]),$('div',{class:'obk'},p[1]),$('p',{},p[2]),$('p',{style:'font-size:13px;color:#7A6650'},'Go to them for: '+p[3])))});
  w.appendChild(tg);w.appendChild($('div',{class:'card'},$('h2',{},'Who to ask, quickly'),$('ul',{},$('li',{},'Clinical, safety or “is this client suitable?”: Fernanda.'),$('li',{},'Bookings, Momence, stock, where things live: Dhara.'),$('li',{},'Business, memberships, rosters, pay or anything else: Nichola.')),obTick('t1','I know who to go to')));
 }else if(t==='obexp'){
  var eg=$('div',{class:'obg'});OB.exp.forEach(function(x){eg.appendChild($('div',{class:'card'},$('h2',{},x[0]),$('ul',{},x[1].map(function(y){return $('li',{},y)}))))});
  w.appendChild(eg);w.appendChild($('div',{class:'card'},$('span',{class:'obdraft',style:'margin:0'},OB.expNote),obTick('e1','I’ve read and agree to these expectations')));
 }else if(t==='obled'){
  w.appendChild($('div',{class:'obhero'},$('div',{class:'k'},'Training module'),$('h2',{},'MediLUX LED at Third Space'),$('p',{},'You’ll complete the official MediLUX certification online. This module is the overview of how we run LED here: the lights, our presets, the consultation, the session itself, and when to stop and ask.')));
  w.appendChild($('div',{class:'card'},obProgress(OB.modules.map(function(m){return m.id}),'Module progress')));
  var lc=$('div',{class:'card'},$('h2',{},'The five lights'));OB.lights.forEach(function(l){lc.appendChild($('div',{class:'oblight'},$('i',{style:'background:'+l[2]}),$('div',{},$('b',{},l[0]+' · '+l[1]),$('p',{style:'font-size:14px;color:#4A3424'},l[3]))))});
  var pc=$('div',{class:'card'},$('h2',{},'Our presets'),$('p',{class:'note',style:'margin:0 0 8px'},'Manufacturer settings, September 2026. Always confirm on the device. Manual mode is up to 20 minutes and only with Fernanda’s authorisation.'));
  var tb=$('table',{},$('tr',{},$('th',{},'Preset'),$('th',{},'Light 1'),$('th',{},'Light 2')));OB.presets.forEach(function(p){tb.appendChild($('tr',{},$('td',{},$('b',{},p[0])),$('td',{},p[1]),$('td',{},p[2]||'·')))});pc.appendChild($('div',{class:'obw'},tb));
  w.appendChild($('div',{class:'obg'},lc,pc));
  OB.modules.forEach(function(m){w.appendChild($('div',{class:'card'},$('h2',{},m.t),$('ul',{},m.b.map(function(x){return $('li',{},x)})),obTick(m.id)))});
  w.appendChild($('div',{class:'card'},$('h2',{},'Documents to read'),$('p',{class:'note',style:'margin:0 0 6px'},'Ask Nichola for copies. The official ones also live in the Education HUB resources folder.'),$('ul',{},OB.docs.map(function(x){return $('li',{},x)}))));
  var sign=D.ob&&D.ob._signoff?D.ob._signoff:{};
  var sc=$('div',{class:'card'},$('h2',{},'Clinical sign-off'),$('p',{},'Fernanda signs off each person once they are certified and she has watched them treat. Until then, no treating on your own.'));
  PEOPLE.forEach(function(p){var s=sign[p];sc.appendChild($('div',{class:'row'},$('div',{class:'t'},p),s?$('span',{class:'obsign'},'Signed off by '+s.by+', '+fmtT(s.at)):(WHO==='Fernanda'?$('button',{class:'btn',onclick:function(){post('/api/onboard',{action:'signoff',person:p}).then(function(j){if(j.done){D.ob=j.done;render()}})}},'Sign off '+p):$('span',{class:'note',style:'margin:0'},'Not signed off yet'))))});
  w.appendChild(sc);w.appendChild($('p',{class:'note'},OB.ledNote));
 }else if(t==='obedu'){
  var dg=$('div',{class:'obg'});OB.edu.forEach(function(x){dg.appendChild($('div',{class:'card'},$('h2',{},x[0]),$('p',{},x[1])))});
  w.appendChild(dg);w.appendChild($('div',{class:'card'},$('h2',{},'Your commitment'),$('p',{},'Keep your MediLUX certification current, finish each new module as it lands, and bring one question a month to team learning.'),obTick('edu1','I’ll keep my training up to date')));
 }
 return w}

function homeApps(){var c=$('section',{class:'hs',id:'h-apps'});c.appendChild(secHead('Clinic applications'));
 var ds=aestToday(),g=$('div',{class:'apps'});
 var badge={act:D.todos.filter(function(t){return isUrgent(t,ds)}).length,upd:D.updates&&WHO?(D.updates.notes||[]).filter(function(x){return liveNote(x,ds)&&x.needAck&&!(x.acks||{})[WHO]}).length:0};
 APPS.forEach(function(a){var ic=$('span',{class:'ic',style:'background:'+a.c});ic.appendChild(svgIcon(a.g));if(badge[a.k])ic.appendChild($('span',{class:'bdg'},String(badge[a.k])));
  g.appendChild($('a',a.url?{class:'app',href:a.url,target:'_blank',rel:'noopener'}:{class:'app',href:'#'+a.tabs[0]},ic,$('span',{class:'an'},a.n)))});
 c.appendChild(g);return c}

/* Month overview: offers (from Updates), events, campaigns, closures, reminders, public holidays and key dates, three months ahead */
var MON_HOL=[['2026-12-24','Christmas Eve'],['2026-12-25','Christmas Day'],['2026-12-26','Boxing Day'],['2026-12-28','Boxing Day holiday'],['2027-01-01','New Year’s Day'],['2027-01-26','Australia Day'],['2027-03-26','Good Friday'],['2027-03-27','Day after Good Friday'],['2027-03-28','Easter Sunday'],['2027-03-29','Easter Monday'],['2027-04-26','Anzac Day holiday'],['2027-05-03','Labour Day'],['2027-10-04','King’s Birthday'],['2027-12-24','Christmas Eve'],['2027-12-25','Christmas Day'],['2027-12-26','Boxing Day'],['2027-12-27','Christmas Day holiday'],['2027-12-28','Boxing Day holiday']];
var MON_KEY=[['2026-12-31','New Year’s Eve'],['2027-02-14','Valentine’s Day'],['2027-03-08','International Women’s Day'],['2027-04-25','Anzac Day'],['2027-05-09','Mother’s Day'],['2027-05-12','International Nurses Day'],['2027-09-05','Father’s Day'],['2027-10-10','World Mental Health Day'],['2027-11-26','Black Friday']];
var MON_KIND={offer:['🏷️ Offer','#D9468F'],event:['🎉 Event','#2E9E5B'],campaign:['📣 Campaign or post','#0EA5B7'],closed:['🔒 Clinic closed','#D64545'],reminder:['⏰ Reminder','#64748B'],holiday:['🇦🇺 Public holiday','#E0A800'],keydate:['⭐ Key date','#3B82F6']};
var monSel=null;
function monCss(){if(document.getElementById('moncss'))return;var s=document.createElement('style');s.id='moncss';s.textContent=[
'.mon{display:grid;gap:14px}.mon .card{margin:0}',
'.mon-leg{display:flex;flex-wrap:wrap;gap:8px 16px;font-size:13px;margin:4px 0 2px}.mon-leg span{display:inline-flex;align-items:center;gap:6px}.mon-dot{width:13px;height:13px;border-radius:4px;display:inline-block}',
'.mon-h{font-size:16px;font-weight:600;margin:0 0 8px;color:var(--choc)}',
'.mon-g{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px}',
'.mon-w{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--mute);text-align:center;padding:2px 0}',
'.mon-c{min-height:86px;border:1px solid var(--line);border-radius:8px;padding:3px;display:flex;flex-direction:column;gap:2px;min-width:0;background:#fff}',
'.mon-x{border:0;background:transparent}.mon-today{outline:2px solid var(--bronze);outline-offset:-1px}.mon-past{opacity:.5}.mon-closed{background:#fbeaea}',
'.mon-d{font-size:11px;color:var(--mute);font-weight:500}',
'.mon-e{font-size:11.5px;line-height:1.3;color:var(--choc);border-left:5px solid;border-radius:4px;padding:2px 4px;font-weight:600;overflow:hidden;overflow-wrap:break-word;cursor:pointer}',
'.mon-e.sel{outline:2px solid var(--bronze)}.mon-bar{height:7px;padding:0;border-left-width:0;border-radius:3px}',
'.mon-li{display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-top:1px solid var(--line);font-size:14px;cursor:pointer}.mon-li:first-child{border-top:0}',
'.mon-li .bar{flex:0 0 5px;align-self:stretch;border-radius:3px}.mon-li .dt{min-width:118px;color:var(--mute);font-size:13px}.mon-li .tx{flex:1;min-width:0}',
'.mon-mo{font-weight:600;font-size:15px;margin:14px 0 2px;color:var(--choc)}',
'.mon-sel{border:2px solid var(--bronze)}.mon-f{display:grid;gap:8px}.mon-f .r{display:flex;gap:8px;flex-wrap:wrap}.mon-f .r>*{flex:1;min-width:140px}',
'.mon-f input,.mon-f select,.mon-f textarea{font:inherit;padding:7px 9px;border:1px solid var(--line);border-radius:6px;background:#fff;width:100%;box-sizing:border-box}',
'.mon-run{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}.mon-run .it{border-left:5px solid #D9468F;background:#fff;border-radius:8px;padding:8px 10px}',
'.mon-cal{display:grid;gap:22px}.mon-list{display:none}',
'@media (max-width:640px){.mon-cal{display:none}.mon-list{display:block}}'].join('');document.head.appendChild(s)}
function monAddDays(ds,n){return new Date(Date.parse(ds+'T00:00:00Z')+n*864e5).toISOString().slice(0,10)}
function monShort(ds){return new Date(ds+'T00:00:00Z').toLocaleDateString('en-AU',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'})}
function monItems(winEnd){var out=[];
 MON_HOL.forEach(function(h){out.push({key:'h:'+h[0],date:h[0],title:h[1],kind:'holiday',auto:1})});
 MON_KEY.forEach(function(h){out.push({key:'k:'+h[0],date:h[0],title:h[1],kind:'keydate',auto:1})});
 (D.cal||[]).forEach(function(e){out.push({key:'c:'+e.id,id:e.id,src:'cal',date:e.date,end:e.end||'',time:e.time||'',title:e.title,kind:e.kind||'event',note:e.note||'',by:e.by})});
 var U=D.updates||{};(U.offers||[]).forEach(function(o){if(o.archived)return;var st=o.from||new Date((o.at||Date.now())+36e6).toISOString().slice(0,10);var lines=String(o.text||'').split('\n');
  out.push({key:'o:'+o.id,id:o.id,src:'offer',date:st,end:o.until||'',open:!o.until,showEnd:o.until||winEnd,title:lines[0].slice(0,90),note:lines.slice(1).join(' ').trim(),full:o.text,kind:'offer',by:o.by,from:o.from||''})});
 out.forEach(function(e){if(!e.showEnd)e.showEnd=e.end||e.date});
 return out.sort(function(a,b){return (a.date+(a.time||'')).localeCompare(b.date+(b.time||''))})}
function monSave(url,body){if(!needWho())return;post(url,body).then(function(j){if(j.cal)D.cal=j.cal;if(j.updates)D.updates=j.updates;if(j.cal||j.updates){monSel=null;render()}})}
function monView(){return monthView()}
function monthView(){monCss();loadUpdates();var w=$('div',{class:'mon'});
 if(!D.updates){w.appendChild($('div',{class:'card'},$('div',{class:'empty'},'Loading...')));return w}
 var td=aestToday(),y=+td.slice(0,4),m=+td.slice(5,7)-1;
 var winEnd=new Date(Date.UTC(y,m+3,0)).toISOString().slice(0,10),winStart=td.slice(0,7)+'-01';
 var items=monItems(winEnd);
 var head=$('div',{class:'card'},$('h2',{},'Month overview'),$('div',{class:'note',style:'font-size:13px;margin-top:0'},'Offers, events, campaigns, closures and key dates for the next three months. Anything that runs over several days shows its name on the first day and each Monday, then a coloured line. Tap anything to see it or change it. Offers added here also show under Current offers on the team home.'),
  $('div',{class:'mon-leg'},Object.keys(MON_KIND).map(function(k){return $('span',{},$('span',{class:'mon-dot',style:'background:'+MON_KIND[k][1]}),MON_KIND[k][0])})));
 w.appendChild(head);
 // running now
 var run=items.filter(function(e){return e.kind==='offer'&&e.date<=td&&(!e.end||e.end>=td)});
 var soon=items.filter(function(e){return e.kind==='offer'&&e.date>td&&e.date<=winEnd});
 var rc=$('div',{class:'card'},$('h2',{},'🏷️ Offers running now'));
 if(!run.length)rc.appendChild($('div',{class:'empty'},'No offers running today.'));
 else{var g=$('div',{class:'mon-run'});run.forEach(function(e){g.appendChild($('div',{class:'it'},$('div',{style:'font-weight:600'},e.title),$('div',{class:'note',style:'margin-top:2px'},e.end?'Ends '+monShort(e.end):'No end date set')))});rc.appendChild(g)}
 if(soon.length){rc.appendChild($('div',{style:'font-weight:600;margin-top:12px'},'Starting soon'));soon.forEach(function(e){rc.appendChild($('div',{style:'margin-top:4px'},'• '+e.title+' (from '+monShort(e.date)+(e.end?' to '+monShort(e.end):'')+')'))})}
 w.appendChild(rc);
 // selected item
 if(monSel){var cur=items.filter(function(e){return e.key===monSel})[0];if(cur)w.appendChild(monDetail(cur));else monSel=null}
 // calendars
 var pad=function(n){return (n<10?'0':'')+n};
 function chip(e,ds){var k=MON_KIND[e.kind]||MON_KIND.event;var cont=ds!==e.date&&ds.slice(8)!=='01'&&new Date(ds+'T00:00:00Z').getUTCDay()!==1;var el=cont?$('div',{class:'mon-e mon-bar'+(monSel===e.key?' sel':''),style:'background:'+k[1]+'99;border-left-color:'+k[1],title:k[0]+': '+e.title}):$('div',{class:'mon-e'+(monSel===e.key?' sel':''),style:'border-left-color:'+k[1]+';background:'+k[1]+'26',title:k[0]+': '+e.title},(e.time?e.time+' ':'')+e.title);
  el.addEventListener('click',function(){monSel=monSel===e.key?null:e.key;render();window.scrollTo({top:0,behavior:'smooth'})});return el}
 function month(yy,mm){var first=new Date(Date.UTC(yy,mm,1)),days=new Date(Date.UTC(yy,mm+1,0)).getUTCDate(),lead=(first.getUTCDay()+6)%7,cells=[],i,d;
  for(i=0;i<lead;i++)cells.push($('div',{class:'mon-c mon-x'}));
  for(d=1;d<=days;d++){var ds=yy+'-'+pad(mm+1)+'-'+pad(d);var evs=items.filter(function(e){return e.date<=ds&&e.showEnd>=ds});
   cells.push($('div',{class:'mon-c'+(ds===td?' mon-today':'')+(ds<td?' mon-past':'')+(evs.some(function(e){return e.kind==='closed'})?' mon-closed':'')},$('div',{class:'mon-d'},String(d)),evs.map(function(e){return chip(e,ds)})))}
  return $('div',{},$('h3',{class:'mon-h'},first.toLocaleDateString('en-AU',{month:'long',year:'numeric',timeZone:'UTC'})),$('div',{class:'mon-g'},['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(function(x){return $('div',{class:'mon-w'},x)}),cells))}
 var cal=$('div',{class:'mon-cal'});for(var i=0;i<3;i++){var mm=(m+i)%12,yy=y+Math.floor((m+i)/12);cal.appendChild(month(yy,mm))}
 // phone list
 var list=$('div',{class:'mon-list'}),lastMo='';
 items.filter(function(e){return e.showEnd>=winStart&&e.date<=winEnd}).forEach(function(e){var mo=new Date((e.date<winStart?winStart:e.date)+'T00:00:00Z').toLocaleDateString('en-AU',{month:'long',year:'numeric',timeZone:'UTC'});if(mo!==lastMo){list.appendChild($('div',{class:'mon-mo'},mo));lastMo=mo}
  var k=MON_KIND[e.kind]||MON_KIND.event;var li=$('div',{class:'mon-li'+(e.showEnd<td?' mon-past':'')},$('span',{class:'bar',style:'background:'+k[1]}),$('span',{class:'dt'},monShort(e.date)+(e.end&&e.end!==e.date?' to '+monShort(e.end):'')),$('span',{class:'tx'},$('b',{},e.title),e.time?' · '+e.time:'',$('div',{class:'note',style:'margin-top:2px'},k[0])));
  li.addEventListener('click',function(){monSel=monSel===e.key?null:e.key;render();window.scrollTo({top:0,behavior:'smooth'})});list.appendChild(li)});
 w.appendChild($('div',{class:'card'},cal,list));
 w.appendChild(monAddForm());
 return w}
function monAddForm(){var f=function(t,ph){return $('input',{type:t,placeholder:ph||''})};
 var ti=f('text','What is it? e.g. 20% off LED packs'),ki=$('select',{},['offer','event','campaign','closed','reminder'].map(function(k){return $('option',{value:k},MON_KIND[k][0])})),d1=f('date'),d2=f('date'),tm=f('text','Time (optional)'),no=f('text','Details (optional)');
 return $('div',{class:'card'},$('h2',{},'➕ Add to the month'),$('form',{class:'mon-f',onsubmit:function(e){e.preventDefault();if(!ti.value.trim()||!d1.value){alert('Add what it is and a start date');return}
   if(d2.value&&d2.value<d1.value){alert('The end date is before the start date');return}
   if(ki.value==='offer')monSave('/api/updates',{action:'add',list:'offers',text:ti.value.trim()+(no.value.trim()?'\n'+no.value.trim():''),from:d1.value,until:d2.value});
   else monSave('/api/calendar',{action:'add',title:ti.value,kind:ki.value,date:d1.value,end:d2.value,time:tm.value,note:no.value})}},
  $('div',{class:'r'},ti,ki),$('div',{class:'r'},$('label',{class:'note',style:'margin:0'},'Starts',d1),$('label',{class:'note',style:'margin:0'},'Ends (optional)',d2),tm),no,
  $('div',{},$('button',{class:'b',type:'submit'},'Add'))))}
function monDetail(e){var k=MON_KIND[e.kind]||MON_KIND.event;var c=$('div',{class:'card mon-sel'},$('div',{style:'display:flex;justify-content:space-between;gap:10px;align-items:baseline'},$('h2',{style:'margin:0'},e.title),$('button',{class:'b ghost sm',type:'button',onclick:function(){monSel=null;render()}},'Close')),
  $('div',{class:'note',style:'font-size:13px'},k[0]+' · '+monShort(e.date)+(e.end&&e.end!==e.date?' to '+monShort(e.end):(e.open?' · no end date':''))+(e.time?' · '+e.time:'')+(e.by?' · added by '+e.by:'')),
  e.note?$('div',{style:'margin-top:6px;white-space:pre-wrap'},e.note):null);
 if(e.auto){c.appendChild($('div',{class:'note'},'Added automatically. Public holidays are from the Queensland Government list.'));return c}
 var d1=$('input',{type:'date',value:e.from||e.date}),d2=$('input',{type:'date',value:e.end||''}),ti=$('input',{type:'text',value:e.src==='offer'?(e.full||e.title):e.title}),tm=$('input',{type:'text',value:e.time||'',placeholder:'Time (optional)'}),no=$('input',{type:'text',value:e.src==='offer'?'':e.note,placeholder:'Details (optional)'});
 if(e.src==='offer')ti=$('textarea',{rows:'2'},e.full||e.title);
 var ki=$('select',{},['event','campaign','closed','reminder'].map(function(x){return $('option',{value:x},MON_KIND[x][0])}));ki.value=e.kind;
 c.appendChild($('details',{style:'margin-top:10px'},$('summary',{style:'cursor:pointer;color:var(--bronze)'},'Change it'),$('form',{class:'mon-f',style:'margin-top:8px',onsubmit:function(ev){ev.preventDefault();if(!ti.value.trim()||!d1.value){alert('Add what it is and a start date');return}if(d2.value&&d2.value<d1.value){alert('The end date is before the start date');return}
   if(e.src==='offer')monSave('/api/updates',{action:'edit',id:e.id,text:ti.value,from:d1.value,until:d2.value});
   else monSave('/api/calendar',{action:'edit',id:e.id,title:ti.value,kind:ki.value,date:d1.value,end:d2.value,time:tm.value,note:no.value})}},
  ti,e.src==='offer'?null:ki,$('div',{class:'r'},$('label',{class:'note',style:'margin:0'},'Starts',d1),$('label',{class:'note',style:'margin:0'},'Ends (optional)',d2),e.src==='offer'?null:tm),e.src==='offer'?null:no,
  $('div',{},$('button',{class:'b',type:'submit'},'Save changes')))));
 c.appendChild($('div',{style:'margin-top:10px'},$('button',{class:'b ghost sm',type:'button',onclick:function(){if(!confirm('Remove '+e.title+'?'))return;if(e.src==='offer')monSave('/api/updates',{action:'delete',id:e.id});else monSave('/api/calendar',{action:'remove',id:e.id})}},'Remove')));
 return c}

function homeView(){var ds=aestToday(),w=$('div',{class:'home'});
 w.appendChild(homeApps());w.appendChild(homeGlance(ds));w.appendChild(homeUpdates(ds));w.appendChild(homeUrgent(ds));w.appendChild(homeTasks(ds));return w}
function marketingLinks(){return $('div',{class:'card',style:'margin-bottom:14px'},$('h2',{},'Approvals and creative'),
 $('div',{class:'row'},$('div',{class:'t'},$('a',{href:'https://claude.ai/artifact/JNmfyvwRN7Ugd4oshZ9BrF',target:'_blank',rel:'noopener',class:'lnk'},'Third Space social approvals'))),
 $('div',{class:'row'},$('div',{class:'t'},$('a',{href:'https://claude.ai/artifact/UvWcH7PuZTdDCaCL8KNFd8',target:'_blank',rel:'noopener',class:'lnk'},'Founder (Nichola) social approvals'))),
 $('div',{class:'row'},$('div',{class:'t'},$('a',{href:'https://claude.ai/artifact/QaGAfMKPetJvKxE3eS19WT',target:'_blank',rel:'noopener',class:'lnk'},'Creative Studio'))))}

function render(){bar();tsvInit();setTimeout(msBar,0);var v=document.getElementById('view');v.textContent='';var t=tab();v.appendChild(t==='home'?homeView():t==='today'?todayView():t==='actions'?actionsView():t==='numbers'?numbersView():t==='monthend'?monthEndView():t==='lists'?listsView():t==='updates'?updatesView():t==='mlist'?memberListView():t==='member'?memberActionsView():t==='templates'?templatesView():t==='eod'?eodView():t==='profit'?profitView():t==='breakeven'?beView():t==='web'?(function(){var w=$('div',{});w.appendChild(marketingLinks());w.appendChild(mkView());return w})():t==='sales'?dsView():t==='roster'?rsView():t==='hr'?hrView():t==='stock'?stockView():t==='month'?monthView():t.slice(0,2)==='ob'?obView(t):historyView())}
function load(){return fetch('/api/data').then(function(r){if(r.status===401){location.reload();return null}return r.json()}).then(function(d){if(!d)return;D=d;D.checklist=D.checklist||[];D.checks=D.checks||{};D.todos=D.todos||[];D.todolog=D.todolog||[];D.checklog=D.checklog||[];D.snaps=D.snaps||{};
 var bits=[];['money','leads','members'].forEach(function(k){if(D.snaps[k]&&D.snaps[k].updated)bits.push(k+' '+fmtT(D.snaps[k].updated))});document.getElementById('status').textContent=bits.length?'Numbers updated: '+bits.join(' / '):'Numbers not connected yet';render()})}
window.addEventListener('hashchange',render);load();
</script></body></html>`;

// ---------- routes ----------

// ---------- Momence (OAuth, read-only use) ----------
const MOM = 'https://api.momence.com/api/v2';
const momRedirect = (url) => url.origin + '/momence/callback';
async function momSign(env, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode('mom|' + String(env.DASH_PASSCODE || env.SNAPSHOT_TOKEN || 'x')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
async function momMakeState(env) { const m = Date.now() + '-' + crypto.randomUUID().slice(0, 8); return m + '.' + await momSign(env, m); }
async function momCheckState(env, st) {
  const p = String(st || '').split('.'); if (p.length !== 2) return 'State missing or the wrong shape';
  if (p[1] !== await momSign(env, p[0])) return 'State signature did not match';
  const t = Number(p[0].split('-')[0]); if (!(Date.now() - t < 30 * 60000)) return 'Sign-in took more than 30 minutes';
  return '';
}
async function momTokenCall(env, params) {
  const id = String(env.MOMENCE_CLIENT_ID || '').trim(), sec = String(env.MOMENCE_CLIENT_SECRET || '').trim();
  const send = async (basic) => {
    const body = new URLSearchParams(params);
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (basic) headers.Authorization = 'Basic ' + btoa(id + ':' + sec); else { body.set('client_id', id); body.set('client_secret', sec); }
    const r = await fetch(MOM + '/auth/token', { method: 'POST', headers, body });
    const t = await r.text();
    let j = null; try { j = JSON.parse(t); } catch (e) {}
    return { ok: r.ok, status: r.status, j, text: t };
  };
  let r = await send(false);
  if (!r.ok && r.status >= 400 && r.status < 500) { const r2 = await send(true); if (r2.ok) return r2; r.text += ' | basic: ' + r2.text; }
  return r;
}
function momNorm(j) {
  j = j || {};
  const access = j.access_token || j.accessToken;
  const refresh = j.refresh_token || j.refreshToken;
  let exp = Date.parse(j.accessTokenExpiresAt || '');
  if (!(exp > Date.now())) exp = Date.now() + (Number(j.expires_in) || 3600) * 1000;
  return { access, refresh, exp };
}
async function momSave(env, j) {
  const old = (await getJSON(env, 'momence_tok')) || {};
  const n = momNorm(j);
  const tok = { access: n.access, refresh: n.refresh || old.refresh, exp: n.exp, savedAt: Date.now(), refreshExp: Date.parse((j && j.refreshTokenExpiresAt) || '') || null };
  await putJSON(env, 'momence_tok', tok);
  await putJSON(env, 'momence_err', null);
  await momLog(env, { at: Date.now(), event: 'saved', hasRefresh: !!n.refresh, accessMin: Math.round((n.exp - Date.now()) / 60000), refreshDays: tok.refreshExp ? Math.round((tok.refreshExp - Date.now()) / 86400000) : null });
  return tok;
}
async function momLog(env, row) {
  try { const l = (await getJSON(env, 'momence_log')) || []; l.push(row); await putJSON(env, 'momence_log', l.slice(-20)); } catch (e) {}
}
async function momAccess(env) {
  let tok = await getJSON(env, 'momence_tok');
  if (!tok) return await momPasswordLogin(env);
  if (tok.exp - 120000 > Date.now()) return tok.access;
  if (!tok.refresh) { const pw0 = await momPasswordLogin(env); if (pw0) return pw0; }
  if (!tok.refresh) { await putJSON(env, 'momence_err', { at: Date.now(), status: 0, msg: 'No refresh token was saved at sign-in.' }); return null; }
  const r = await momTokenCall(env, { grant_type: 'refresh_token', refresh_token: tok.refresh });
  await momLog(env, { at: Date.now(), ok: !!(r.ok && momNorm(r.j).access), status: r.status, rotated: !!(momNorm(r.j).refresh && momNorm(r.j).refresh !== tok.refresh), accessLeftMin: Math.round((tok.exp - Date.now()) / 60000), savedAgoMin: tok.savedAt ? Math.round((Date.now() - tok.savedAt) / 60000) : null });
  if (r.ok && momNorm(r.j).access) { tok = await momSave(env, r.j); return tok.access; }
  const again = await getJSON(env, 'momence_tok');
  if (again && again.exp - 120000 > Date.now()) return again.access;
  { const pw = await momPasswordLogin(env); if (pw) return pw; }
  await putJSON(env, 'momence_err', { at: Date.now(), status: r.status, msg: String(r.text || '').replace(/[A-Za-z0-9_\-\.]{30,}/g, '[hidden]').slice(0, 200) });
  return null;
}

// ---------- Momence: sign in with username + password (no browser needed) ----------
async function momPasswordLogin(env) {
  const u = String(env.MOMENCE_USERNAME || '').trim(), p = String(env.MOMENCE_PASSWORD || '');
  if (!u || !p) return null;
  const r = await momTokenCall(env, { grant_type: 'password', username: u, password: p });
  const ok = !!(r.ok && momNorm(r.j).access);
  await momLog(env, { at: Date.now(), event: 'password-login', ok, status: r.status });
  if (!ok) return null;
  const t = await momSave(env, r.j);
  return t.access;
}

// ---------- End of day ----------
const EOD_PAY = (x) => {
  const n = String((x && (x.paymentMethodName || x.paymentMethodType)) || '').trim();
  const t = String((x && x.paymentMethodType) || '');
  if (/square/i.test(n)) return 'Square';
  if (/bank|transfer|eft/i.test(n)) return 'Bank';
  if (/cash/i.test(n) || t === 'cash') return 'Cash';
  if (/^stripe/.test(t) || /card/i.test(n)) return 'Card';
  if (t === 'membership' || t === 'money-credit-correction' || t === 'event-credit-correction') return 'Membership credit';
  if (t === 'gift-card') return 'Gift card';
  return n || 'Other';
};
const eodName = (m) => m ? [m.firstName, m.lastName].filter(Boolean).join(' ').trim() : '';
async function eodPull(env, day) {
  const start = Date.parse(day + 'T00:00:00+10:00'), end = start + 86400000;
  const lines = [];
  let err = '';
  for (let p = 0; p < 15; p++) {
    const r = await momGet(env, 'host/sales', 'page=' + p + '&pageSize=100&sortOrder=DESC');
    if (r.status !== 200 || !r.json) { err = r.status + ' ' + (r.error || r.text || ''); break; }
    const L = r.json.payload || [];
    let older = false;
    for (const s of L) {
      const t = Date.parse(s.saleDate);
      if (t >= end) continue;
      if (t < start) { older = true; continue; }
      const pays = ((s.paymentTransaction && s.paymentTransaction.items) || []).map((x) => ({ m: EOD_PAY(x), amt: (Number(x.amountInCurrencyWithoutTax) || 0) + (Number(x.taxAmountInCurrency) || 0) }));
      const method = [...new Set(pays.map((x) => x.m))].join(' + ') || 'Unpaid';
      for (const it of (s.items || [])) {
        const q = Number(it.quantity) || 1;
        const amt = q * ((Number(it.unitPriceExcludingTaxInCurrency) || 0) + (Number(it.unitTaxAmountInCurrency) || 0));
        const type = String(it.itemType || '').toLowerCase().replace(/_/g, '-');
        const name = (it.appointment && it.appointment.name) || it.descriptiveItemName || it.itemName || '';
        let kind = 'other';
        if (type === 'appointment' || type === 'appointment-addon' || type === 'appointment-deposit') kind = 'treatment';
        else if (type === 'product') kind = /script/i.test(name) ? 'other' : 'retail';
        else if (/membership|subscription/.test(type)) kind = 'membership';
        lines.push({ sale: s.id, at: t, client: eodName(it.targetMember) || eodName(it.payingMember) || 'Unknown client', item: name, type, kind, qty: q, amount: Math.round(amt * 100) / 100, method, pays: pays.length > 1 ? pays : undefined });
      }
    }
    if (older || L.length < 100) break;
  }
  if (err) {
    const bk = await eodFromBookings(env, start, end);
    if (bk.ok) return { ok: true, source: 'bookings', salesError: err, day, lines: bk.lines, pulledAt: Date.now() };
  }
  return { ok: !err, error: err, source: 'sales', day, lines: lines.sort((a, b) => a.at - b.at), pulledAt: Date.now() };
}
async function eodFromBookings(env, start, end) {
  const lines = [];
  for (let p = 0; p < 30; p++) {
    const r = await momGet(env, 'host/appointments/reservations', 'page=' + p + '&pageSize=100&sortBy=startsAt&sortOrder=DESC');
    if (r.status !== 200 || !r.json) return { ok: false, lines };
    const L = r.json.payload || [];
    let older = false;
    for (const a of L) {
      const t = Date.parse(a.startsAt);
      if (t >= end) continue;
      if (t < start) { older = true; continue; }
      if (a.cancelledAt) continue;
      const item = (a.serviceVariant && a.serviceVariant.name) || (a.service && a.service.name) || 'Appointment';
      for (const at of (a.appointmentAttendees || [])) {
        if (at.cancelledAt || at.isLateCancelled) continue;
        const amt = Number(a.priceInCurrency) || 0;
        lines.push({ at: t, client: [at.firstName, at.lastName].filter(Boolean).join(' ').trim() || 'Unknown client', item, type: 'appointment', kind: 'treatment', qty: 1, amount: Math.round(amt * 100) / 100, method: amt === 0 ? (/member|review/i.test(item) ? 'Membership' : 'No charge') : (at.isPaid || a.isPaid ? 'Paid' : 'Not paid yet') });
      }
    }
    if (older || L.length < 100) break;
  }
  return { ok: true, lines: lines.sort((x, y) => x.at - y.at) };
}


async function momPost(env, path, body) {
  const a = await momAccess(env);
  if (!a) return { status: 401, error: 'Momence is not connected.' };
  const r = await fetch(MOM + '/' + path.replace(/^\/+/, ''), { method: 'POST', headers: { Authorization: 'Bearer ' + a, accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch (e) {}
  return { status: r.status, json: j, text: j ? undefined : t.slice(0, 300) };
}
const EOD_METHOD = (m) => {
  const n = String(m || '').trim();
  if (/square/i.test(n)) return 'Square';
  if (/bank|transfer|eft/i.test(n)) return 'Bank';
  if (/cash/i.test(n)) return 'Cash';
  if (/card|stripe/i.test(n)) return 'Card';
  if (/member|credit|pack/i.test(n)) return 'Membership credit';
  return n || 'Other';
};
const eodTxMethod = (it) => {
  const tx = Array.isArray(it.transactionItems) ? it.transactionItems : [];
  const by = {};
  tx.forEach((x) => { const m = EOD_METHOD(x.paymentMethod); by[m] = (by[m] || 0) + (Number(x.paidInCurrency) || 0); });
  const ks = Object.keys(by).filter((k) => by[k] > 0);
  if (ks.length > 1 || (/unknown/i.test(String(it.paymentMethod || '')) && ks.length)) return { method: ks.join(' + '), pays: ks.length > 1 ? ks.map((k) => ({ m: k, amt: Math.round(by[k] * 100) / 100 })) : undefined };
  return { method: EOD_METHOD(it.paymentMethod), pays: undefined };
};
async function eodFromReport(env, day, force) {
  const cacheKey = 'eod_rep_' + day;
  const cached = await getJSON(env, cacheKey);
  if (cached && !force && Date.now() - cached.pulledAt < 10 * 60000) return cached;
  const start = Date.parse(day + 'T00:00:00+10:00'), end = start + 86400000 - 1;
  const hostId = Number(env.MOMENCE_HOST_ID) || 326272;
  const c = await momPost(env, 'host/reports', { parameters: { reportType: 'total-sales', hostId, dateRange: { from: new Date(start).toISOString(), to: new Date(end).toISOString() } } });
  const id = c.json && (c.json.id || (c.json.payload && c.json.payload.id));
  if (c.status >= 300 || !id) return { ok: false, error: 'report ' + c.status + ' ' + (c.error || c.text || JSON.stringify(c.json || '')).slice(0, 200) };
  let rep = null;
  for (let i = 0; i < 12; i++) {
    await new Promise((res) => setTimeout(res, i < 3 ? 1500 : 2500));
    const g = await momGet(env, 'host/reports/' + id, '');
    if (g.status !== 200 || !g.json) continue;
    const st = String(g.json.status || '').toLowerCase();
    if (st === 'completed') { rep = g.json; break; }
    if (st === 'failed') return { ok: false, error: 'Momence could not build the report' };
  }
  if (!rep) return { ok: false, error: 'Momence took too long to build the report. Try Refresh.' };
  const items = (rep.data && (rep.data.items || rep.data)) || [];
  const lines = [];
  for (const it of (Array.isArray(items) ? items : [])) {
    const cat = String(it.category || it.paymentCategory || it.type || it.itemType || '').toLowerCase();
    const name = String(it.paymentItem || it.itemName || '');
    const val = Number(it.paymentValue) || 0;
    if (it.refunded && Number(it.refunded) >= val && val > 0) continue;
    let kind = 'other';
    if (/appointment/.test(cat) || it.isAddonItem !== undefined) kind = 'treatment';
    if (/product/.test(cat) || (/product/i.test(String(it.details && it.details.type || '')))) kind = /script/i.test(name) ? 'other' : 'retail';
    if (/subscription|membership|pack/.test(cat)) kind = 'membership';
    lines.push({ at: Date.parse(it.paymentDate) || start, client: it.customerName || it.payingCustomerName || 'Unknown client', item: name, type: cat, kind, qty: Number(it.quantity) || 1, amount: Math.round(val * 100) / 100, method: eodTxMethod(it).method, pays: eodTxMethod(it).pays, status: it.paymentStatus || '', soldBy: it.soldBy || '', _keys: Object.keys(it).join(',') });
  }
  const out = { ok: true, source: 'report', day, lines: lines.sort((a, b) => a.at - b.at), pulledAt: Date.now() };
  await putJSON(env, cacheKey, out);
  return out;
}

async function eodSyncMembers(env, rep) {
  if (!rep || !rep.ok || !Array.isArray(rep.lines)) return 0;
  const TIERS = ['Foundation', 'Renew', 'Elevate', 'Annual'];
  const L = (await getJSON(env, 'memberlist')) || {};
  L.members = L.members || []; L.cancels = L.cancels || [];
  const lo = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z ]/g, '').replace(/ +/g, ' ').trim();
  const ed = (a, b) => { const m = a.length, n = b.length; if (Math.abs(m - n) > 3) return 9; let p = Array.from({ length: n + 1 }, (_, j) => j); for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; } return p[n]; };
  const parts = (s) => { const t = lo(s).split(' ').filter(Boolean); return { f: t[0] || '', l: (t.length > 1 ? t[t.length - 1] : ''), all: t.join('') }; };
  const same = (a, b) => { const x = parts(a), y = parts(b); if (!x.all || !y.all) return false; if (x.all === y.all || ed(x.all, y.all) <= 2) return true; const lastOk = x.l && y.l && (x.l === y.l || ed(x.l, y.l) <= 1 || x.all.endsWith(y.l) || y.all.endsWith(x.l)); const firstOk = x.f[0] === y.f[0] || x.f.includes(y.f) || y.f.includes(x.f) || ed(x.f, y.f) <= 2; return !!(lastOk && firstOk); };
  const known = L.members.map((x) => x.name).concat(L.cancels.map((x) => x.name));
  const close = (p, q) => { const x = lo(p).split(' ').filter(Boolean), y = lo(q).split(' ').filter(Boolean); return !!(x[0] && x[0] === y[0] && x.slice(1).some((w) => y.slice(1).includes(w))); }; const have = { has: (k) => known.some((n) => same(n, k) || close(n, k)) }, gone = { has: () => false };
  let added = 0;
  for (const l of rep.lines) {
    if (l.kind !== 'membership') continue;
    const tier = TIERS.find((t) => new RegExp(t, 'i').test(l.item || ''));
    const nm = String(l.client || '').trim();
    if (!tier || !nm || nm === 'Unknown client') continue;
    if (have.has(nm)) continue;
    L.members.push({ id: crypto.randomUUID(), name: nm, tier, start: rep.day, note: 'Added automatically from Momence (' + String(l.item || '').trim() + ')', by: 'Momence', at: Date.now() });
    known.push(nm); added++;
  }
  if (added) await putJSON(env, 'memberlist', L);
  return added;
}
async function eodAuto(env) {
  try {
    const now = Date.now(), today = new Date(now + 36e6).toISOString().slice(0, 10), hr = new Date(now + 36e6).getUTCHours();
    await eodSyncMembers(env, await eodFromReport(env, today, false));
    if (hr === 1) { const y = new Date(now + 36e6 - 86400000).toISOString().slice(0, 10); await eodSyncMembers(env, await eodFromReport(env, y, true)); }
  } catch (e) {}
}


// ---------- Client form check: daily team task for tomorrow's new skin and LED clients ----------
async function formCheck(env) {
  try {
    const now = Date.now(), aest = new Date(now + 36e6), today = aest.toISOString().slice(0, 10);
    if (aest.getUTCHours() < 6) return;
    if ((await env.STUDIO.get('formcheck_day')) === today) return;
    const tmr = new Date(now + 36e6 + 864e5).toISOString().slice(0, 10);
    const s = Date.parse(tmr + 'T00:00:00+10:00'), e = s + 864e5, iso = (ms) => new Date(ms).toISOString();
    const base = 'pageSize=100&sortBy=startsAt&sortOrder=';
    let tom = [];
    for (let p = 0; p < 3; p++) {
      const r = await momGet(env, 'host/appointments/reservations', 'page=' + p + '&' + base + 'ASC&startAfter=' + iso(s) + '&startBefore=' + iso(e));
      if (r.status !== 200 || !r.json) return;
      const L = r.json.payload || []; tom = tom.concat(L); if (L.length < 100) break;
    }
    const svc = (a) => String((a.service && a.service.name) || '');
    const want = tom.filter((a) => !a.cancelledAt && /skin consultation|led/i.test(svc(a)));
    const seen = new Set();
    if (want.some((a) => /led/i.test(svc(a)) && !/consultation/i.test(svc(a)))) {
      for (let p = 0; p < 40; p++) {
        const r = await momGet(env, 'host/appointments/reservations', 'page=' + p + '&' + base + 'DESC&startBefore=' + iso(s));
        if (r.status !== 200 || !r.json) return;
        const L = r.json.payload || [];
        for (const a of L) { if (a.cancelledAt) continue; for (const t of (a.appointmentAttendees || [])) if (!t.cancelledAt) seen.add(t.memberId); }
        if (L.length < 100) break;
      }
    }
    const lines = [];
    for (const a of want) {
      const consult = /consultation/i.test(svc(a));
      for (const t of (a.appointmentAttendees || [])) {
        if (t.cancelledAt || (!consult && seen.has(t.memberId))) continue;
        const tm = new Date(Date.parse(a.startsAt) + 36e6), h = tm.getUTCHours(), m = tm.getUTCMinutes();
        lines.push(((h % 12) || 12) + ':' + String(m).padStart(2, '0') + (h < 12 ? 'am' : 'pm') + ' ' + svc(a) + ': ' + [t.firstName, t.lastName].filter(Boolean).join(' '));
      }
    }
    if (lines.length) {
      const list = (await getJSON(env, 'todos')) || [], log = (await getJSON(env, 'todolog')) || [];
      const text = "Check client forms for tomorrow's new clients (" + lines.length + ')';
      const notes = lines.join('\n') + '\n\nOpen each booking in Momence. If the client form shows as missing, text them the link: https://momence.com/dashboard/intake-form/dD829J3k7L';
      list.unshift({ id: crypto.randomUUID(), text, owner: 'Team', due: today, notes: notes.slice(0, 1000), done: false, created: now, createdBy: 'Dashboard', doneAt: null, doneBy: '', urgent: false });
      log.unshift({ at: now, who: 'Dashboard', action: 'added', text });
      await putJSON(env, 'todos', list); await putJSON(env, 'todolog', log.slice(0, 500));
    }
    await env.STUDIO.put('formcheck_day', today);
  } catch (e) {}
}

// ---------- Momence stock probe (temporary) ----------
async function momStockProbe(env) {
  const out = {};
  const a = await momAccess(env).catch(() => null);
  out.hasV2 = !!a;
  const u = 'https://momence.com/_api/primary/host/' + (Number(env.MOMENCE_HOST_ID) || 326272) + '/products';
  if (a) { const r = await fetch(u, { headers: { authorization: 'Bearer ' + a, accept: 'application/json' } }); out.bearer = r.status; }
  const email = String(env.MOMENCE_USERNAME || '').trim(), password = String(env.MOMENCE_PASSWORD || '');
  for (const p of ['/_api/primary/auth/login', '/_api/primary/auth/sign-in', '/_api/primary/auth/signin', '/_api/primary/login', '/_api/primary/auth/host/login']) {
    try {
      const r = await fetch('https://momence.com' + p, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ email, password }) });
      const ck = r.headers.get('set-cookie') || '';
      const t = (await r.text()).replace(/[A-Za-z0-9_\-\.]{25,}/g, '[x]').slice(0, 160);
      out[p] = r.status + ' cookie:' + (ck ? ck.split(';')[0].split('=')[0] : 'none') + ' ' + t;
      if (r.status < 300 && ck) {
        const cookie = ck.split(/,(?=\s*[A-Za-z0-9_\-]+=)/).map((c) => c.split(';')[0].trim()).join('; ');
        const g = await fetch(u, { headers: { cookie, accept: 'application/json' } });
        const gt = await g.text(); let n = null; try { const j = JSON.parse(gt); n = (j.payload || j).length; } catch (e) {}
        out.withCookie = g.status + ' n=' + n;
        break;
      }
    } catch (e) { out[p] = 'err ' + String(e).slice(0, 80); }
  }
  return out;
}

// ---------- Profit (owners only): Momence + Xero + Juvae ----------
const PF_OWNERS = ['Nichola', 'Fernanda'];
const pfMonthRange = (m) => {
  const [y, mo] = m.split('-').map(Number);
  const start = Date.parse(m + '-01T00:00:00+10:00');
  const nx = mo === 12 ? (y + 1) + '-01' : y + '-' + String(mo + 1).padStart(2, '0');
  const end = Date.parse(nx + '-01T00:00:00+10:00');
  return { start, end, last: new Date(end - 86400000 + 36000000).toISOString().slice(0, 10) };
};
async function pfMomence(env, month, force) {
  const key = 'pf_mom_' + month;
  const cached = await getJSON(env, key);
  const { start, end } = pfMonthRange(month);
  const past = end < Date.now();
  if (cached && !force && (past || Date.now() - cached.pulledAt < 60 * 60000)) return cached;
  const out = { ok: true, month, pulledAt: Date.now(), sales: {}, kinds: { treatment: 0, membership: 0, retail: 0, other: 0 }, salesError: '', bookings: {}, bookingsError: '', memCust: {} };
  const inv = {};
  // 1. sales by item (total-sales report)
  const hostId = Number(env.MOMENCE_HOST_ID) || 326272;
  const c = await momPost(env, 'host/reports', { parameters: { reportType: 'total-sales', hostId, dateRange: { from: new Date(start).toISOString(), to: new Date(end - 1).toISOString() } } });
  const id = c.json && (c.json.id || (c.json.payload && c.json.payload.id));
  let rep = null;
  if (c.status < 300 && id) {
    for (let i = 0; i < 16; i++) {
      await new Promise((res) => setTimeout(res, i < 3 ? 1500 : 2500));
      const g = await momGet(env, 'host/reports/' + id, '');
      if (g.status !== 200 || !g.json) continue;
      const st = String(g.json.status || '').toLowerCase();
      if (st === 'completed') { rep = g.json; break; }
      if (st === 'failed') break;
    }
  }
  if (!rep) out.salesError = 'Momence sales report did not come through (' + c.status + ')';
  else {
    const items = (rep.data && (rep.data.items || rep.data)) || [];
    for (const it of (Array.isArray(items) ? items : [])) {
      const cat = String(it.category || it.paymentCategory || it.type || it.itemType || '').toLowerCase();
      const name = String(it.paymentItem || it.itemName || 'Other').trim();
      let val = Number(it.paymentValue) || 0;
      if (it.refunded) val -= Math.min(val, Number(it.refunded) || 0);
      let kind = 'other';
      if (/appointment/.test(cat)) kind = 'treatment';
      if (/product/.test(cat)) kind = /script/i.test(name) ? 'other' : 'retail';
      if (/subscription|membership|pack/.test(cat)) kind = 'membership';
      if (/^juvae\s*\|/i.test(name)) kind = /script/i.test(name) ? 'other' : /mask|kit|reclaim|booster|ultracle|serum|cream|spf|cleanser|hyalavive|dermacalm|mineral|lumi|synergie|acceler|zinc|algi|omega|airbrush|clarity/i.test(name) ? 'retail' : 'treatment';
      const s = out.sales[name] || (out.sales[name] = { kind, count: 0, amount: 0 });
      s.count += Number(it.quantity) || 1; s.amount = Math.round((s.amount + val) * 100) / 100;
      out.kinds[kind] = Math.round((out.kinds[kind] + val) * 100) / 100;
      if (kind === 'membership') {
        const tier = /foundation/i.test(name) ? 'Foundation' : /renew/i.test(name) ? 'Renew' : /elevate/i.test(name) ? 'Elevate' : /annual/i.test(name) ? 'Annual' : '';
        const id = String(it.memberId || it.payingMemberId || it.customerEmail || it.customerName || '');
        if (tier && id) (out.memCust[tier] || (out.memCust[tier] = {}))[id] = 1;
      } else if (val > 0 && kind !== 'other') {
        const tx = String(it.paymentTransactionId || it.saleReference || '');
        if (tx) inv[tx] = (inv[tx] || 0) + val;
      }
    }
    out.invoices = Object.keys(inv).length;
    out.invoiceTotal = Math.round(Object.values(inv).reduce((a, b) => a + b, 0) * 100) / 100;
  }
  // 2. treatments delivered (bookings), including member LED sessions
  for (let p = 0; p < 40; p++) {
    const r = await momGet(env, 'host/appointments/reservations', 'page=' + p + '&pageSize=100&sortBy=startsAt&sortOrder=DESC');
    if (r.status !== 200 || !r.json) { out.bookingsError = 'Momence bookings ' + r.status; break; }
    const L = r.json.payload || [];
    let older = false;
    for (const a of L) {
      const t = Date.parse(a.startsAt);
      if (t >= end) continue;
      if (t < start) { older = true; continue; }
      if (a.cancelledAt) continue;
      const name = String((a.service && a.service.name) || (a.serviceVariant && a.serviceVariant.name) || 'Appointment').trim();
      const mins = Math.round((Date.parse(a.endsAt) - t) / 60000) || 0;
      for (const at of (a.appointmentAttendees || [])) {
        if (at.cancelledAt || at.isLateCancelled) continue;
        const b = out.bookings[name] || (out.bookings[name] = { count: 0, minutes: 0, booked: 0 });
        b.count++; b.minutes += mins > 0 && mins < 600 ? mins : 0; b.booked = Math.round((b.booked + (Number(a.priceInCurrency) || 0)) * 100) / 100;
      }
    }
    if (older || L.length < 100) break;
  }
  await putJSON(env, key, out);
  return out;
}
async function pfXeroAuto(env, month) {
  const tok = await xeroAccess(env);
  if (!tok || !(tok.tenants || []).length) return null;
  const t = tok.tenants.find((x) => /third space/i.test(x.name)) || tok.tenants[0];
  const { last } = pfMonthRange(month);
  const r = await fetch('https://api.xero.com/api.xro/2.0/Reports/ProfitAndLoss?fromDate=' + month + '-01&toDate=' + last, { headers: { Authorization: 'Bearer ' + tok.access, 'xero-tenant-id': t.id, accept: 'application/json' } });
  if (r.status !== 200) return null;
  const j = await r.json().catch(() => null);
  const rep = j && j.Reports && j.Reports[0];
  if (!rep) return null;
  const income = {}, expenses = {};
  for (const sec of (rep.Rows || [])) {
    const title = String(sec.Title || '').toLowerCase();
    for (const row of (sec.Rows || [])) {
      if (row.RowType !== 'Row' || !row.Cells) continue;
      const n = String(row.Cells[0].Value || ''), v = Number(row.Cells[1] && row.Cells[1].Value) || 0;
      if (!n || !v) continue;
      if (/income|revenue|trading/.test(title) && !/cost/.test(title)) income[n] = v; else expenses[n] = v;
    }
  }
  return { source: 'xero', at: Date.now(), income, expenses };
}
async function handleProfit(request, env) {
  const b = await request.json().catch(() => ({}));
  if (!PF_OWNERS.includes(b.who)) return bad('The Profit tab is for Nichola and Fernanda only');
  const month = /^\d{4}-\d{2}$/.test(b.month || '') ? b.month : dateKey().slice(0, 7);
  const st = (await getJSON(env, 'profit')) || { settings: { nurseRate: 0, gstIncl: true, toxUnitCost: 0, fillerUnitCost: 0, retailCostPct: 0, items: {} }, months: {} };
  const M = st.months[month] || (st.months[month] = {});
  const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
  const cl = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const save = () => putJSON(env, 'profit', st);
  if (b.action === 'settings') {
    const s = b.settings || {};
    const items = {};
    Object.keys(s.items || {}).slice(0, 150).forEach((k) => { const x = s.items[k] || {}; items[cl(k, 120)] = { group: cl(x.group, 30), consumables: n2(x.consumables), script: n2(x.script), minutes: Math.max(0, Math.round(Number(x.minutes) || 0)) }; });
    st.settings = { nurseRate: n2(s.nurseRate), gstIncl: s.gstIncl !== false, toxUnitCost: n2(s.toxUnitCost), xeominUnitCost: n2(s.xeominUnitCost), dysportUnitCost: n2(s.dysportUnitCost), fillerUnitCost: n2(s.fillerUnitCost), retailCostPct: n2(s.retailCostPct), items, by: b.who, at: Date.now() };
    await save();
  } else if (b.action === 'stock') {
    const rows = {};
    Object.keys(b.stock || {}).slice(0, 200).forEach((k) => { const x = b.stock[k] || {}; rows[cl(k, 120)] = { kind: x.kind === 'filler' ? 'filler' : x.kind === 'tox' ? 'tox' : x.kind === 'retail' ? 'retail' : 'other', opening: n2(x.opening), bought: n2(x.bought), used: n2(x.used), unitCost: n2(x.unitCost), boughtCost: n2(x.boughtCost) }; });
    M.stock = rows; M.stockBy = b.who; M.stockAt = Date.now();
    if (b.juvae) M.juvae = { file: cl(b.juvae.file, 120), type: cl(b.juvae.type, 20), rows: Math.round(Number(b.juvae.rows) || 0), at: Date.now(), by: b.who };
    await save();
  } else if (b.action === 'xero') {
    const clean = (o) => { const r = {}; Object.keys(o || {}).slice(0, 80).forEach((k) => { r[cl(k, 80)] = n2(o[k]); }); return r; };
    M.xero = { source: cl(b.source || 'manual', 20), at: Date.now(), income: clean(b.income), expenses: clean(b.expenses) };
    await save();
  }
  let mom = null;
  if (b.action === 'get' || b.action === 'momence') mom = await pfMomence(env, month, b.action === 'momence' && !!b.force);
  if ((b.action === 'get' || b.action === 'xerorefresh') && (!M.xero || M.xero.source === 'xero' || b.action === 'xerorefresh')) {
    const x = await pfXeroAuto(env, month).catch(() => null);
    if (x) { M.xero = x; await save(); }
  }
  const closes = (await getJSON(env, 'eod')) || {};
  const eod = { days: 0, tox: 0, xeomin: 0, dysport: 0, filler: 0 };
  Object.keys(closes).forEach((d) => { if (d.slice(0, 7) === month) { eod.days++; eod.tox += Number(closes[d].tox) || 0; eod.xeomin += Number(closes[d].xeomin) || 0; eod.dysport += Number(closes[d].dysport) || 0; eod.filler += Number(closes[d].filler) || 0; } });
  const prevKeys = Object.keys(st.months).filter((k) => k < month).sort();
  const prev = prevKeys.length ? st.months[prevKeys[prevKeys.length - 1]] : null;
  return Response.json({ ok: true, month, settings: st.settings, data: M, momence: mom || (await getJSON(env, 'pf_mom_' + month)), eod, prevStock: prev && prev.stock || null, months: Object.keys(st.months).sort() });
}


// ---------- Breakeven, team cost and gap finder (owners only) ----------
async function handleBreakeven(request, env) {
  const b = await request.json().catch(() => ({}));
  if (!PF_OWNERS.includes(b.who)) return bad('The Breakeven tab is for Nichola and Fernanda only');
  const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
  const cl = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  let s = (await getJSON(env, 'breakeven')) || null;
  if (b.action === 'save') {
    const x = b.data || {};
    const FREQ = ['week', 'fortnight', 'month', 'quarter', 'year'];
    s = {
      lines: (Array.isArray(x.lines) ? x.lines : []).slice(0, 80).map((l) => ({ g: cl(l.g, 40), name: cl(l.name, 80), amt: n2(l.amt), freq: FREQ.includes(l.freq) ? l.freq : 'month' })),
      team: (Array.isArray(x.team) ? x.team : []).slice(0, 20).map((t) => ({ name: cl(t.name, 60), type: ['full', 'part', 'casual', 'owner'].includes(t.type) ? t.type : 'part', rate: n2(t.rate), hrs: n2(t.hrs), treat: Math.min(100, Math.max(0, n2(t.treat))) })),
      superPct: n2(x.superPct), useTeam: !!x.useTeam, stockPct: n2(x.stockPct), profitWeek: n2(x.profitWeek), goalYear: n2(x.goalYear), actualMonth: n2(x.actualMonth),
      hoursWeek: n2(x.hoursWeek), daysWeek: n2(x.daysWeek), weeksYear: n2(x.weeksYear), by: b.who, at: Date.now()
    };
    await putJSON(env, 'breakeven', s);
  }
  const pf = (await getJSON(env, 'profit')) || { months: {} };
  const xero = {}, mom = {};
  for (const m of Object.keys(pf.months || {}).sort()) {
    if (pf.months[m].xero) xero[m] = { income: pf.months[m].xero.income || {}, expenses: pf.months[m].xero.expenses || {} };
    const c = await getJSON(env, 'pf_mom_' + m);
    if (c && c.kinds) {
      const ids = {};
      Object.values(c.memCust || {}).forEach((o) => Object.keys(o).forEach((k) => { ids[k] = 1; }));
      mom[m] = Object.assign({}, c.kinds, { members: Object.keys(ids).length });
    }
  }
  return Response.json({ ok: true, saved: s, xero, mom, now: dateKey().slice(0, 7) });
}

// ---------- Website and social (weekly) ----------
const mkWeekStart = (t) => { const d = new Date(t + 36000000); const dow = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - dow); return d.toISOString().slice(0, 10); };
async function refreshWeb(env, force) {
  if (!env.CF_WEB_TOKEN || !env.CF_ZONE_ID) return;
  const last = await getJSON(env, 'web_at');
  if (!force && last && Date.now() - last < 6 * 3600000) return;
  await putJSON(env, 'web_at', Date.now());
  const gql = async (query, variables) => {
    const r = await fetch('https://api.cloudflare.com/client/v4/graphql', { method: 'POST', headers: { Authorization: 'Bearer ' + env.CF_WEB_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || (j.errors && j.errors.length)) throw new Error(String((j.errors && j.errors[0] && j.errors[0].message) || ('status ' + r.status)).slice(0, 200));
    return j.data;
  };
  const out = { at: Date.now(), daily: {}, top: [], refs: [], err: '' };
  const to = new Date(Date.now() + 36000000).toISOString().slice(0, 10), from = new Date(Date.now() + 36000000 - 84 * 86400000).toISOString().slice(0, 10);
  try {
    const d = await gql('query($z:String!,$f:Date!,$t:Date!){viewer{zones(filter:{zoneTag:$z}){httpRequests1dGroups(limit:100,filter:{date_geq:$f,date_leq:$t}){dimensions{date} sum{requests pageViews} uniq{uniques}}}}}', { z: env.CF_ZONE_ID, f: from, t: to });
    const g = (d.viewer.zones[0] || {}).httpRequests1dGroups || [];
    g.forEach((x) => { out.daily[x.dimensions.date] = { pageViews: x.sum.pageViews, uniques: x.uniq.uniques }; });
  } catch (e) { out.err = 'Website traffic: ' + e.message; }
  if (env.CF_WEB_ACCOUNT && env.CF_WEB_SITETAG) {
    try {
      const f2 = new Date(Date.now() - 84 * 86400000).toISOString(), f7 = new Date(Date.now() - 7 * 86400000).toISOString(), t2 = new Date().toISOString();
      const d = await gql('query($a:String!,$s:String!,$f:Time!,$f7:Time!,$t:Time!){viewer{accounts(filter:{accountTag:$a}){days:rumPageloadEventsAdaptiveGroups(limit:100,filter:{siteTag:$s,datetime_geq:$f,datetime_leq:$t}){count sum{visits} dimensions{date}} top:rumPageloadEventsAdaptiveGroups(limit:10,orderBy:[count_DESC],filter:{siteTag:$s,datetime_geq:$f7,datetime_leq:$t}){count dimensions{requestPath}} refs:rumPageloadEventsAdaptiveGroups(limit:10,orderBy:[count_DESC],filter:{siteTag:$s,datetime_geq:$f7,datetime_leq:$t}){count dimensions{refererHost}}}}}', { a: env.CF_WEB_ACCOUNT, s: env.CF_WEB_SITETAG, f: f2, f7, t: t2 });
      const a = d.viewer.accounts[0] || {};
      (a.days || []).forEach((x) => { const k = x.dimensions.date; out.daily[k] = Object.assign(out.daily[k] || {}, { visits: x.sum.visits, views: x.count }); });
      out.top = (a.top || []).map((x) => ({ path: x.dimensions.requestPath, n: x.count }));
      out.refs = (a.refs || []).map((x) => ({ host: x.dimensions.refererHost || 'Direct or app', n: x.count }));
      out.rum = true;
    } catch (e) { out.err = (out.err ? out.err + ' · ' : '') + 'Visitor detail: ' + e.message; }
  }
  await putJSON(env, 'web_snap', out);
}
async function refreshSocial(env, force) {
  if (!env.META_TOKEN) return;
  const last = await getJSON(env, 'soc_at');
  if (!force && last && Date.now() - last < 6 * 3600000) return;
  await putJSON(env, 'soc_at', Date.now());
  const ver = env.META_API_VERSION || 'v23.0', G = 'https://graph.facebook.com/' + ver + '/';
  const get = async (path, tok) => { const r = await fetch(G + path + (path.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(tok || env.META_TOKEN)); const j = await r.json().catch(() => ({})); if (!r.ok || j.error) throw new Error(String((j.error && j.error.message) || ('status ' + r.status)).slice(0, 200)); return j; };
  const snap = (await getJSON(env, 'soc_snap')) || { weeks: {}, followers: {} };
  snap.err = ''; snap.at = Date.now();
  try {
    const acc = await get('me/accounts?fields=id,name,access_token,followers_count,fan_count,instagram_business_account{id,username,followers_count}&limit=25');
    const pages = acc.data || [];
    const p = pages.find((x) => env.META_PAGE_ID ? x.id === env.META_PAGE_ID : /third space/i.test(x.name)) || pages[0];
    if (!p) throw new Error('No Facebook Page found for this key. In Business Settings, add the Third Space Page to the system user.');
    const ig = p.instagram_business_account;
    const today = new Date(Date.now() + 36000000).toISOString().slice(0, 10);
    snap.followers[today] = { fb: p.followers_count || p.fan_count || 0, ig: ig ? ig.followers_count : null };
    snap.page = p.name; snap.ig = ig ? ig.username : null;
    const fk = Object.keys(snap.followers).sort(); while (fk.length > 200) delete snap.followers[fk.shift()];
    if (ig) {
      const thisWeek = mkWeekStart(Date.now());
      for (let i = 0; i < 9; i++) {
        const ws = new Date(Date.parse(thisWeek) - i * 7 * 86400000).toISOString().slice(0, 10);
        if (i > 1 && snap.weeks[ws] && snap.weeks[ws].ig) continue;
        const s = Math.floor(Date.parse(ws + 'T00:00:00+10:00') / 1000), u = Math.min(Math.floor(Date.now() / 1000), s + 7 * 86400);
        const ins = await get(ig.id + '/insights?metric=reach,profile_views,website_clicks,accounts_engaged,total_interactions,views&period=day&metric_type=total_value&since=' + s + '&until=' + u);
        const o = {}; (ins.data || []).forEach((m) => { o[m.name] = m.total_value ? m.total_value.value : null; });
        snap.weeks[ws] = Object.assign(snap.weeks[ws] || {}, { ig: o });
      }
      const media = await get(ig.id + '/media?fields=id,caption,timestamp,media_type,media_product_type,permalink,like_count,comments_count&limit=25');
      const since = Date.now() - 7 * 86400000, posts = [];
      for (const m of (media.data || [])) {
        if (Date.parse(m.timestamp) < since) continue;
        let o = {};
        try { const mi = await get(m.id + '/insights?metric=reach,saved,shares,total_interactions'); (mi.data || []).forEach((x) => { o[x.name] = x.values && x.values[0] ? x.values[0].value : (x.total_value ? x.total_value.value : null); }); } catch (e) {}
        posts.push({ at: m.timestamp, type: m.media_product_type || m.media_type, link: m.permalink, caption: String(m.caption || '').slice(0, 90), likes: m.like_count || 0, comments: m.comments_count || 0, reach: o.reach || 0, saves: o.saved || 0, shares: o.shares || 0 });
      }
      snap.posts = posts.sort((a, b) => b.reach - a.reach);
    }
    try {
      const fi = await get(p.id + '/insights?metric=page_impressions_unique,page_post_engagements&period=week', p.access_token);
      const ws = mkWeekStart(Date.now()); const o = {};
      (fi.data || []).forEach((m) => { const v = m.values && m.values[m.values.length - 1]; o[m.name] = v ? v.value : null; });
      snap.weeks[ws] = Object.assign(snap.weeks[ws] || {}, { fb: o });
    } catch (e) { snap.fbErr = e.message; }
    const wk = Object.keys(snap.weeks).sort(); while (wk.length > 60) delete snap.weeks[wk.shift()];
  } catch (e) { snap.err = e.message; }
  await putJSON(env, 'soc_snap', snap);
}
async function handleMarketing(request, env) {
  const b = await request.json().catch(() => ({}));
  if (b.action === 'refresh') { await Promise.all([refreshWeb(env, true), refreshSocial(env, true)]); }
  return Response.json({ ok: true, ready: { web: !!(env.CF_WEB_TOKEN && env.CF_ZONE_ID), rum: !!(env.CF_WEB_ACCOUNT && env.CF_WEB_SITETAG), meta: !!env.META_TOKEN }, web: await getJSON(env, 'web_snap'), social: await getJSON(env, 'soc_snap'), thisWeek: mkWeekStart(Date.now()) });
}


// ---------- Live member count (every 7 min, 45 clients per run, free-plan safe) ----------
const msTier = (n) => { n = String(n || ''); if (/elevate/i.test(n)) return 'Elevate'; if (/annual/i.test(n)) return 'Annual'; if (/foundation/i.test(n)) return /fortnight/i.test(n) ? 'Foundation fortnightly' : /month/i.test(n) ? 'Foundation monthly' : 'Foundation weekly'; if (/renew/i.test(n)) return /fortnight/i.test(n) ? 'Renew fortnightly' : 'Renew'; return n.trim() || 'Other'; };
// ---------- Daily sales summary ----------
const DS_START = '2026-05-01';
const dsDay = (t) => new Date(t + 36000000).toISOString().slice(0, 10);
function dsAdd(days, s) {
  const t = Date.parse(s.saleDate); if (!t) return false;
  const d = dsDay(t); if (d < DS_START) return false;
  const o = days[d] || (days[d] = { tr: 0, mem: 0, ret: 0, oth: 0, n: 0 });
  let any = 0;
  for (const it of (s.items || [])) {
    const q = Number(it.quantity) || 1;
    const amt = q * ((Number(it.unitPriceExcludingTaxInCurrency) || 0) + (Number(it.unitTaxAmountInCurrency) || 0));
    const type = String(it.itemType || '').toLowerCase().replace(/_/g, '-');
    const name = (it.appointment && it.appointment.name) || it.descriptiveItemName || it.itemName || '';
    let k = 'oth';
    if (/^appointment/.test(type)) k = 'tr';
    else if (type === 'product') k = /script/i.test(name) ? 'oth' : 'ret';
    else if (/membership|subscription/.test(type)) k = 'mem';
    o[k] = Math.round((o[k] + amt) * 100) / 100; any = 1;
  }
  if (any) o.n++;
  return true;
}
async function salesSync(env) {
  const st = (await getJSON(env, 'ds_state')) || { days: {}, seen: {}, page: 0, done: false };
  let err = '';
  const cut = dsDay(Date.now() - 2 * 86400000), fresh = {};
  for (let p = 0; p < 10; p++) {
    const r = await momGet(env, 'host/sales', 'page=' + p + '&pageSize=100&sortOrder=DESC');
    if (r.status !== 200 || !r.json) { err = 'Momence sales ' + r.status; break; }
    const L = r.json.payload || []; let older = false;
    for (const s of L) { const t = Date.parse(s.saleDate); if (!t) continue; if (dsDay(t) < cut) { older = true; continue; } st.seen[s.id] = 1; dsAdd(fresh, s); }
    if (older || L.length < 100) break;
  }
  if (!err) { Object.keys(st.days).forEach((d) => { if (d >= cut) delete st.days[d]; }); Object.assign(st.days, fresh); }
  if (!st.done && !err) {
    for (let k = 0; k < 30; k++) {
      const r = await momGet(env, 'host/sales', 'page=' + st.page + '&pageSize=100&sortOrder=DESC');
      if (r.status !== 200 || !r.json) { err = 'Momence sales history ' + r.status; break; }
      const L = r.json.payload || []; let older = false;
      for (const s of L) {
        if (st.seen[s.id]) continue;
        const t = Date.parse(s.saleDate); if (!t) continue;
        const d = dsDay(t);
        if (d < DS_START) { older = true; continue; }
        if (d >= cut) continue;
        st.seen[s.id] = 1; dsAdd(st.days, s);
      }
      st.page++;
      if (older || L.length < 100) { st.done = true; break; }
    }
  }
  st.at = Date.now(); st.err = err;
  await putJSON(env, 'ds_state', st);
  return { ok: !err, err, done: !!st.done, page: st.page, days: Object.keys(st.days).length };
}
async function handleSales(request, env) {
  const b = await request.json().catch(() => ({}));
  let sync = null;
  if (b.action === 'sync') sync = await salesSync(env);
  const st = (await getJSON(env, 'ds_state')) || { days: {} };
  return Response.json({ ok: !sync || sync.ok, sync, days: st.days || {}, done: !!st.done, at: st.at || 0, err: st.err || '', today: dsDay(Date.now()) });
}
// ---------- Staff schedule ----------
const RS_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const rsDate = (t) => new Date(t + 36000000).toISOString().slice(0, 10);
async function rsBookings(env, ws) {
  const key = 'rb_' + ws; const c = await getJSON(env, key);
  if (c && Date.now() - c.at < 3600000) return c;
  const start = Date.parse(ws + 'T00:00:00+10:00'), end = start + 7 * 86400000;
  const hm = (x) => new Date(x + 36000000).toISOString().slice(11, 16);
  const by = {}; let err = '';
  for (let p = 0; p < 20; p++) {
    const r = await momGet(env, 'host/appointments/reservations', 'page=' + p + '&pageSize=100&sortBy=startsAt&sortOrder=DESC');
    if (r.status !== 200 || !r.json) { err = 'Momence ' + r.status; break; }
    const L = r.json.payload || []; let older = false;
    for (const a of L) {
      const t = Date.parse(a.startsAt); if (!t) continue;
      if (t >= end) continue;
      if (t < start) { older = true; continue; }
      if (a.cancelledAt) continue;
      if (!(a.appointmentAttendees || []).some((x) => !x.cancelledAt && !x.isLateCancelled)) continue;
      const who = (((a.teacher && a.teacher.firstName) || '') + ' ' + ((a.teacher && a.teacher.lastName) || '')).trim() || 'Unassigned';
      const d = rsDate(t), e = Date.parse(a.endsAt) || t;
      by[who] = by[who] || {};
      const o = by[who][d] || (by[who][d] = { n: 0, s: '99:99', e: '00:00' });
      o.n++; if (hm(t) < o.s) o.s = hm(t); if (hm(e) > o.e) o.e = hm(e);
    }
    if (older || L.length < 100) break;
  }
  const out = { at: Date.now(), by, err };
  if (!err) await putJSON(env, key, out);
  return out;
}
async function handleRoster(request, env) {
  const b = await request.json().catch(() => ({}));
  const R = (await getJSON(env, 'roster')) || { pattern: {}, leave: [] };
  R.pattern = R.pattern || {}; R.leave = R.leave || [];
  const clean = (v, n) => String(v || '').trim().slice(0, n);
  const isD = (v) => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v || '');
  const isT = (v) => /^[0-9]{2}:[0-9]{2}$/.test(v || '');
  if (b.action && b.action !== 'get') {
    const who = PEOPLE.includes(b.who) ? b.who : '';
    if (!who) return bad('Pick your name at the top right first');
    if (b.action === 'pattern') {
      const p = clean(b.person, 40), d = RS_DAYS.includes(b.day) ? b.day : '';
      if (!p || !d) return bad('Missing person or day');
      R.pattern[p] = R.pattern[p] || {};
      if (isT(b.s) && isT(b.e) && b.s < b.e) R.pattern[p][d] = { s: b.s, e: b.e }; else delete R.pattern[p][d];
    } else if (b.action === 'addleave') {
      const p = clean(b.person, 40);
      if (!p || !isD(b.from)) return bad('Add a person and a start date');
      const to = isD(b.to) && b.to >= b.from ? b.to : b.from;
      R.leave.push({ id: crypto.randomUUID(), person: p, from: b.from, to, type: clean(b.type, 30) || 'Annual leave', note: clean(b.note, 120), by: who, at: Date.now() });
      R.leave.sort((x, y) => x.from.localeCompare(y.from));
    } else if (b.action === 'delleave') {
      R.leave = R.leave.filter((x) => x.id !== b.id);
    } else return bad('Unknown action');
    const cut = rsDate(Date.now() - 400 * 86400000); R.leave = R.leave.filter((x) => x.to >= cut);
    await putJSON(env, 'roster', R);
  }
  const ws = isD(b.week) ? b.week : mkWeekStart(Date.now());
  const bk = await rsBookings(env, ws);
  return Response.json({ roster: R, week: ws, bookings: bk, today: rsDate(Date.now()) });
}
async function handleHR(request, env) {
  const b = await request.json().catch(() => ({}));
  const H = (await getJSON(env, 'hr')) || { acks: [] };
  H.acks = H.acks || [];
  if (b.action === 'ack') {
    const who = PEOPLE.includes(b.who) ? b.who : '';
    if (!who) return bad('Pick your name at the top right first');
    const pol = String(b.policy || '').slice(0, 60);
    if (!pol) return bad('Policy missing');
    if (!H.acks.some((a) => a.who === who && a.policy === pol)) { H.acks.push({ who, policy: pol, at: Date.now() }); await putJSON(env, 'hr', H); }
  }
  return Response.json({ hr: H });
}
async function salesHourly(env) {
  if (!env.SELF) return;
  const key = await hmacHex(env.DASH_PASSCODE, 'members-scan');
  await env.SELF.fetch('https://self/internal/sales-sync', { method: 'POST', headers: { 'x-scan-key': key } }).catch(() => null);
}
async function memberScanHourly(env) {
  if (!env.SELF) return;
  const key = await hmacHex(env.DASH_PASSCODE, 'members-scan');
  await env.SELF.fetch('https://self/internal/members-scan-all', { method: 'POST', headers: { 'x-scan-key': key } }).catch(() => null);
}
async function memberScan(env, n) {
  let st = (await getJSON(env, 'mem_scan')) || {};
  if (!st.ids || st.i >= st.ids.length) {
    const ids = [], names = {};
    for (let p = 0; p < 10; p++) {
      const r = await momGet(env, 'host/members', 'page=' + p + '&pageSize=100');
      if (r.status !== 200 || !r.json) return { ok: false, error: 'Momence members ' + r.status };
      const L = r.json.payload || [];
      L.forEach((m) => { ids.push(m.id); names[m.id] = [m.firstName, m.lastName].filter(Boolean).join(' ').trim(); });
      if (L.length < 100) break;
    }
    st = { ids, names, i: 0, cur: {}, errors: 0, startedAt: Date.now() };
    await putJSON(env, 'mem_scan', st);
    return { ok: true, started: ids.length };
  }
  const slice = st.ids.slice(st.i, st.i + n);
  await Promise.all(slice.map(async (id) => {
    const r = await momGet(env, 'host/members/' + id + '/bought-memberships/active', 'page=0&pageSize=20');
    if (r.status !== 200 || !r.json) { st.errors++; return; }
    const subs = (r.json.payload || []).filter((x) => x.type === 'subscription');
    if (subs.length) st.cur[id] = subs.map((x) => ({ t: msTier(x.membership && x.membership.name), s: String(x.startDate || '').slice(0, 10), f: !!x.isFrozen }));
  }));
  st.i += slice.length;
  if (st.i >= st.ids.length) {
    const tier = {}, today = new Date(Date.now() + 36000000).toISOString().slice(0, 10), list = [];
    let total = 0, future = 0, frozen = 0;
    Object.keys(st.cur).forEach((id) => {
      const seen = {};
      st.cur[id].forEach((x) => { if (seen[x.t]) return; seen[x.t] = 1; total++; tier[x.t] = (tier[x.t] || 0) + 1; if (x.s > today) future++; if (x.f) frozen++; list.push({ name: st.names[id] || '', tier: x.t, start: x.s, frozen: x.f }); });
    });
    const when = new Date(Date.now() + 36000000);
    const asOf = 'live, ' + when.getUTCDate() + '/' + (when.getUTCMonth() + 1) + ' ' + String(when.getUTCHours()).padStart(2, '0') + ':' + String(when.getUTCMinutes()).padStart(2, '0') + (future ? ', incl. ' + future + ' starting soon' : '') + (st.errors ? ', ' + st.errors + ' not checked' : '');
    const ov = { total, tier, asOf, future, frozen, errors: st.errors, at: Date.now(), live: true };
    if (!st.errors || st.errors < 5) {
      await putJSON(env, 'member_override', ov);
      await putJSON(env, 'mem_live_list', { at: Date.now(), list });
      const snap = await getJSON(env, 'snap_ops');
      if (snap) { snap.memberCount = total; snap.tier = tier; snap.memberSrc = 'Momence subscriptions list, ' + asOf; await putJSON(env, 'snap_ops', snap); }
      const ids = Object.keys(st.cur), mk = today.slice(0, 7);
      let base = await getJSON(env, 'mem_base');
      if (!base || base.month !== mk) { base = { month: mk, ids, full: today.slice(8, 10) === '01' }; await putJSON(env, 'mem_base', base); }
      const bs = new Set(base.ids), cs = new Set(ids);
      const ORDER = ['Foundation weekly', 'Foundation fortnightly', 'Foundation monthly', 'Renew', 'Renew fortnightly', 'Elevate', 'Annual'];
      const byTier = ORDER.filter((t) => tier[t]).concat(Object.keys(tier).filter((t) => !ORDER.includes(t))).map((t) => ({ name: t, count: tier[t] }));
      if (future) byTier.push({ name: 'Of these, starting soon', count: future });
      await putJSON(env, 'snap_members', { total, byTier, joinedMonth: base.full ? ids.filter((i) => !bs.has(i)).length : null, lostMonth: base.full ? base.ids.filter((i) => !cs.has(i)).length : null, pctTreatments: null, updated: Date.now(), source: 'Momence, live count every hour' });
    }
    st.doneAt = Date.now();
  }
  await putJSON(env, 'mem_scan', st);
  return { ok: true, i: st.i, of: st.ids.length, done: st.i >= st.ids.length };
}

async function handleEod(request, env) {
  const b = await request.json().catch(() => ({}));
  const isD = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const num = (v) => Math.round((Number(v) || 0) * 100) / 100;
  let closes = (await getJSON(env, 'eod')) || {};
  if (b.action === 'list') return Response.json({ closes });
  if (b.action === 'pull') { const day = isD(b.date) ? b.date : dateKey(); const rp = await eodFromReport(env, day, !!b.force); if (rp.ok) { rp.membersAdded = await eodSyncMembers(env, rp); const ML = (await getJSON(env, 'memberlist')) || {}; rp.newMemberNames = (ML.members || []).filter((m) => m.start === day).map((m) => m.name); return Response.json(rp); } const fb = await eodPull(env, day); fb.reportError = rp.error; return Response.json(fb); }
  if (b.action === 'close') {
    const who = PEOPLE.includes(b.who) ? b.who : '';
    if (!who) return bad('Pick your name at the top right first');
    const day = isD(b.date) ? b.date : dateKey();
    const t = b.totals || {};
    const methods = {};
    Object.keys(t.methods || {}).slice(0, 12).forEach((k) => { methods[clean(k, 40)] = num(t.methods[k]); });
    closes[day] = {
      date: day, by: who, at: Date.now(),
      total: num(t.total), methods, retail: num(t.retail), xeomin: num(t.xeomin), dysport: num(t.dysport), filler: num(t.filler), radiesse: num(t.radiesse), sunekos: num(t.sunekos), newMembers: Math.max(0, Math.round(Number(t.newMembers) || 0)),
      clients: (Array.isArray(b.clients) ? b.clients : []).slice(0, 120).map((c) => ({ name: clean(c.name, 120), treatment: clean(c.treatment, 300), paid: num(c.paid), method: clean(c.method, 80), retail: num(c.retail), xeomin: num(c.xeomin), dysport: num(c.dysport), filler: num(c.filler), radiesse: num(c.radiesse), sunekos: num(c.sunekos), member: !!c.member })),
      notes: clean(b.notes, 600)
    };
    const keys = Object.keys(closes).sort();
    while (keys.length > 400) delete closes[keys.shift()];
    await putJSON(env, 'eod', closes);
    return Response.json({ closes });
  }
  return bad('Unknown action');
}

async function momGet(env, path, query) {
  const a = await momAccess(env);
  if (!a) return { status: 401, error: 'Momence is not connected. Open /momence/connect while signed in.' };
  const u = new URL(MOM + '/' + path.replace(/^\/+/, ''));
  for (const kv of (query || '').split('&').filter(Boolean)) { const i = kv.indexOf('='); u.searchParams.set(decodeURIComponent(kv.slice(0, i)), decodeURIComponent(kv.slice(i + 1))); }
  const r = await fetch(u.toString(), { headers: { Authorization: 'Bearer ' + a, accept: 'application/json' } });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch (e) {}
  return { status: r.status, json: j, text: j ? undefined : t.slice(0, 300) };
}

const AEST = 10 * 3600000;
const mkey = (iso) => new Date(Date.parse(iso) + AEST).toISOString().slice(0, 7);
const svcCat = (n) => /led/i.test(n) ? 'led' : /needl/i.test(n) ? 'skin' : /consult/i.test(n) ? 'consult' : 'aesth';
async function momAll(env, path, extra) {
  const out = [];
  for (let p = 0; p < 40; p++) {
    const r = await momGet(env, path, 'page=' + p + '&pageSize=100' + (extra || ''));
    if (r.status !== 200 || !r.json) return { error: r.status + ' ' + (r.error || r.text || ''), rows: out };
    const L = r.json.payload || [];
    out.push(...L);
    if (L.length < 100) break;
  }
  return { rows: out };
}
function ledCapacity(ym, now) {
  const [y, m] = ym.split('-').map(Number);
  let slots = 0;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  for (let d = 1; d <= days; d++) {
    const t = Date.UTC(y, m - 1, d, 12) - AEST;
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (dow >= 1 && dow <= 5) slots += 18;
    else if (dow === 6 && Math.floor(Date.UTC(y, m - 1, d) / 604800000) % 2 === 0) slots += 8;
  }
  return slots;
}
function apptKind(a) {
  const sn = (a.service && a.service.name) || '', vn = (a.serviceVariant && a.serviceVariant.name) || '';
  const t = sn + ' ' + vn;
  if (/complimentary|new client/i.test(t)) return 'comp';
  if (/led/i.test(sn)) return /add-?on/i.test(vn) ? 'ledAdd' : 'led';
  if (/needl/i.test(sn)) return 'skin';
  if (/review/i.test(vn)) return 'review';
  return 'aesth';
}
async function refreshMomence(env) {
  const now = Date.now();
  const ap = await momAll(env, 'host/appointments/reservations');
  if (ap.error && !ap.rows.length) return { ok: false, error: ap.error };
  const mem = await momAll(env, 'host/members');
  const months = {};
  const M = (k) => months[k] || (months[k] = { month: k, total: 0, led: 0, ledAdd: 0, skin: 0, aesth: 0, review: 0, comp: 0, attended: 0, noShow: 0, lateCancel: 0, ledAttended: 0, ledBooked: 0, valueSum: 0, valueN: 0, newClients: 0, compBooked: 0, compAttended: 0, compConverted: 0, compNoShow: 0, compJoined: 0, _led: {}, _skin: {}, _aesth: {} });
  const recs = [];
  for (const a of ap.rows) {
    const k = mkey(a.startsAt), m = M(k), cat = apptKind(a), past = Date.parse(a.endsAt) < now, st = Date.parse(a.startsAt);
    for (const t of (a.appointmentAttendees || [])) {
      const late = !!t.isLateCancelled, done = t.attendanceStatus === 'checkedIn';
      if (late) { m.lateCancel++; if (cat === 'comp') m.compBooked++; recs.push({ id: t.memberId, st, cat, paid: a.priceInCurrency > 0, ok: false }); continue; }
      m.total++; m[cat]++;
      if (done) { m.attended++; if (a.priceInCurrency > 0) { m.valueSum += a.priceInCurrency; m.valueN++; } }
      else if (past) { m.noShow++; if (cat === 'comp') m.compNoShow++; }
      if (cat === 'led') { m.ledBooked++; if (done) { m.ledAttended++; m._led[t.memberId] = (m._led[t.memberId] || 0) + 1; } }
      if (cat === 'skin' && done) m._skin[t.memberId] = 1;
      if (cat === 'aesth' && done) m._aesth[t.memberId] = 1;
      if (cat === 'comp') { m.compBooked++; if (done) m.compAttended++; }
      recs.push({ id: t.memberId, st, cat, paid: a.priceInCurrency > 0, ok: true, done, mk: k });
    }
  }
  // lead -> appointment -> sale: a complimentary visit counts as a sale if the same person later has a paid treatment or a members-only LED booking
  for (const r of recs) {
    if (r.cat !== 'comp' || !r.done) continue;
    if (recs.some((x) => x.ok && x.id === r.id && x.st > r.st && ((x.cat !== 'comp' && x.paid) || x.cat === 'led'))) M(r.mk).compConverted++;
    if (recs.some((x) => x.ok && x.id === r.id && x.st > r.st && x.cat === 'led')) M(r.mk).compJoined++;
  }
  for (const c of mem.rows) if (c.firstSeen) M(mkey(c.firstSeen)).newClients++;
  const list = Object.values(months).sort((a, b) => a.month < b.month ? -1 : 1).map((m) => {
    const o = { ...m, avgValue: m.valueN ? m.valueSum / m.valueN : null, ledCapacity: ledCapacity(m.month, now), ledPeople: Object.keys(m._led).length, skinPeople: Object.keys(m._skin).length, aesthPeople: Object.keys(m._aesth).length };
    delete o._led; delete o._skin; delete o._aesth; return o;
  });
  const ov = await getJSON(env, 'member_override');
  const snap = { months: list, memberCount: ov && ov.total ? ov.total : null, tier: ov && ov.tier ? ov.tier : {}, memberSrc: ov && ov.total ? 'Momence subscriptions list, ' + ov.asOf : '', clients: mem.rows.length, partial: !!(ap.error || mem.error) };
  await putJSON(env, 'snap_ops', { ...snap, updated: now, source: 'Momence' });
  return { ok: true };
}

// ---------- Xero ----------
const XSC = 'offline_access accounting.reports.profitandloss.read accounting.reports.aged.read accounting.invoices.read';
const xRedirect = (url) => url.origin + '/xero/callback';
async function xeroTokenCall(env, params) {
  const basic = btoa(String(env.XERO_CLIENT_ID || '').trim() + ':' + String(env.XERO_CLIENT_SECRET || '').trim());
  const r = await fetch('https://identity.xero.com/connect/token', { method: 'POST', headers: { Authorization: 'Basic ' + basic, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(params) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
  return { ok: r.ok, status: r.status, j, text: t };
}
async function xeroSave(env, j) {
  const old = (await getJSON(env, 'xero_tok')) || {};
  const tok = { ...old, access: j.access_token, refresh: j.refresh_token || old.refresh, exp: Date.now() + (Number(j.expires_in) || 1800) * 1000 };
  await putJSON(env, 'xero_tok', tok); return tok;
}
async function xeroAccess(env) {
  let tok = await getJSON(env, 'xero_tok');
  if (!tok) return null;
  if (tok.exp - 120000 > Date.now()) return tok;
  const r = await xeroTokenCall(env, { grant_type: 'refresh_token', refresh_token: tok.refresh });
  if (r.ok && r.j && r.j.access_token) { tok = await xeroSave(env, r.j); await putJSON(env, 'xero_err', null); return tok; }
  const again = await getJSON(env, 'xero_tok');
  if (again && again.exp - 120000 > Date.now()) return again;
  await putJSON(env, 'xero_err', { at: Date.now(), status: r.status, msg: String(r.text || '').replace(/[A-Za-z0-9_\-\.]{30,}/g, '[hidden]').slice(0, 200) });
  return null;
}
async function xeroGet(tok, tenant, path) {
  const r = await fetch('https://api.xero.com/api.xro/2.0/' + path, { headers: { Authorization: 'Bearer ' + tok.access, 'xero-tenant-id': tenant, accept: 'application/json' } });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) {}
  return { status: r.status, json: j, text: j ? undefined : t.slice(0, 200) };
}
const xNum = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(/,/g, '')); return isNaN(n) ? 0 : n; };
function parsePL(rep) {
  const out = { income: 0, expenses: 0, profit: 0, lines: [] };
  const rows = (rep && rep.Reports && rep.Reports[0] && rep.Reports[0].Rows) || [];
  for (const sec of rows) {
    if (sec.RowType === 'Section') {
      const title = String(sec.Title || '');
      const sum = (sec.Rows || []).find((x) => x.RowType === 'SummaryRow');
      const total = sum ? xNum(sum.Cells && sum.Cells[1] && sum.Cells[1].Value) : 0;
      if (/income|revenue|trading/i.test(title) && !/other/i.test(title)) { out.income += total; (sec.Rows || []).filter((x) => x.RowType === 'Row').forEach((x) => out.lines.push({ name: x.Cells[0].Value, amount: xNum(x.Cells[1] && x.Cells[1].Value) })); }
      else if (/expense|cost of/i.test(title)) out.expenses += total;
      for (const x of (sec.Rows || [])) if (x.RowType === 'Row' && /net profit|net loss/i.test(x.Cells[0].Value)) out.profit = xNum(x.Cells[1].Value);
    }
  }
  if (!out.profit) out.profit = out.income - out.expenses;
  out.lines.sort((a, b) => b.amount - a.amount); out.lines = out.lines.slice(0, 6);
  return out;
}
async function refreshXero(env) {
  const tok = await xeroAccess(env);
  if (!tok) return { ok: false, error: 'not connected' };
  const now = new Date(Date.now() + AEST), y = now.getUTCFullYear(), m = now.getUTCMonth();
  const ymd = (d) => d.toISOString().slice(0, 10);
  const first = new Date(Date.UTC(y, m, 1)), pFirst = new Date(Date.UTC(y, m - 1, 1)), pLast = new Date(Date.UTC(y, m, 0));
  const today = ymd(now);
  const label = (d) => d.toLocaleString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const orgs = [];
  const prevSnap = await getJSON(env, 'snap_xero');
  const mkey = (d) => d.toISOString().slice(0, 7);
  for (const t of (tok.tenants || [])) {
    const old = prevSnap && (prevSnap.orgs || []).find((x) => x.id === t.id);
    const hist = Object.assign({}, (old && old.hist) || {});
    const o = { name: t.name, id: t.id, month: null, prev: null, prev2: null, overdue: null, hist };
    const keep = (first, rep) => { hist[mkey(first)] = { income: rep.income, expenses: rep.expenses, profit: rep.profit }; };
    const a = await xeroGet(tok, t.id, 'Reports/ProfitAndLoss?fromDate=' + ymd(first) + '&toDate=' + today);
    if (a.status === 200) o.month = { label: label(first), ...parsePL(a.json) };
    const b = await xeroGet(tok, t.id, 'Reports/ProfitAndLoss?fromDate=' + ymd(pFirst) + '&toDate=' + ymd(pLast));
    if (b.status === 200) { o.prev = { label: label(pFirst), ...parsePL(b.json) }; keep(pFirst, o.prev); }
    const p2First = new Date(Date.UTC(y, m - 2, 1)), p2Last = new Date(Date.UTC(y, m - 1, 0));
    const c2 = await xeroGet(tok, t.id, 'Reports/ProfitAndLoss?fromDate=' + ymd(p2First) + '&toDate=' + ymd(p2Last));
    if (c2.status === 200) { o.prev2 = { label: label(p2First), ...parsePL(c2.json) }; keep(p2First, o.prev2); }
    // older months: always refresh 3 months back, fill in up to 6 missing months (back 12 months) per run
    let fetched = 0;
    for (let i = 3; i <= 12 && fetched < 7; i++) {
      const f0 = new Date(Date.UTC(y, m - i, 1)), l0 = new Date(Date.UTC(y, m - i + 1, 0));
      if (i > 3 && hist[mkey(f0)]) continue;
      const r = await xeroGet(tok, t.id, 'Reports/ProfitAndLoss?fromDate=' + ymd(f0) + '&toDate=' + ymd(l0));
      fetched++;
      if (r.status === 200) keep(f0, parsePL(r.json));
    }
    orgs.push(o);
  }
  await putJSON(env, 'snap_xero', { orgs, updated: Date.now(), source: 'Xero' });
  return { ok: true, orgs: orgs.length };
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(Promise.all([memberScanHourly(env), refreshMomence(env), refreshXero(env), refreshMeta(env), eodAuto(env), refreshWeb(env), refreshSocial(env), salesHourly(env), stockSync(env).catch(() => null), onlineOrders(env).catch(() => null), formCheck(env)])); },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.DASH_PASSCODE || !env.STUDIO) {
      return new Response(pageShell('Setup needed', '<h2>Setup not finished</h2><p>The passcode or storage has not been added in Cloudflare yet.</p>'), { status: 503, headers: { 'content-type': 'text/html;charset=utf-8' } });
    }
    if (url.pathname === '/api/snapshot' && request.method === 'POST') return handleSnapshot(request, env);
    if (url.pathname === '/internal/src-backup' && request.method === 'GET') { const tok = await env.STUDIO.get('src_tok'); const q = String(url.searchParams.get('t') || ''); if (!tok || q.length < 32 || !safeEqual(q, tok)) return new Response('Not found', { status: 404 }); await env.STUDIO.delete('src_tok'); const s = await env.STUDIO.get('src_backup'); return new Response(s || '', { headers: { 'content-type': 'text/plain;charset=utf-8', 'cache-control': 'no-store' } }); }
    if (url.pathname === '/internal/sales-sync' && request.method === 'POST') { const key = await hmacHex(env.DASH_PASSCODE, 'members-scan'); if (!safeEqual(String(request.headers.get('x-scan-key') || ''), key)) return new Response('no', { status: 403 }); return Response.json(await salesSync(env)); }
    if (url.pathname.startsWith('/internal/members-scan') && request.method === 'POST') {
      const key = await hmacHex(env.DASH_PASSCODE, 'members-scan');
      if (!safeEqual(String(request.headers.get('x-scan-key') || ''), key)) return new Response('no', { status: 403 });
      if (url.pathname === '/internal/members-scan-all') {
        const out = [];
        for (let k = 0; k < 10; k++) { const r = await env.SELF.fetch('https://self/internal/members-scan', { method: 'POST', headers: { 'x-scan-key': key } }); const j = await r.json().catch(() => ({})); out.push(j); if (!j.ok || j.done) break; }
        return Response.json(out);
      }
      return Response.json(await memberScan(env, 45));
    }
    if (url.pathname === '/login' && request.method === 'POST') {
      const form = await request.formData().catch(() => null);
      const given = form ? String(form.get('passcode') || '') : '';
      const ok = safeEqual(await hmacHex(env.DASH_PASSCODE, 'login:' + given), await hmacHex(env.DASH_PASSCODE, 'login:' + env.DASH_PASSCODE));
      if (!ok) return new Response(loginPage('That passcode did not work.'), { status: 401, headers: { 'content-type': 'text/html;charset=utf-8' } });
      const token = await hmacHex(env.DASH_PASSCODE, 'tsa-dashboard-v1');
      return new Response(null, { status: 303, headers: { Location: '/', 'Set-Cookie': `ts=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` } });
    }
    const taskOk = await taskAllowed(request, env, url); if (taskOk && url.pathname === '/api/snapshot-task') { let b; try { b = await request.json(); } catch (e) { return bad('Bad JSON'); } if (!b || b.kind !== 'leads' || typeof b.data !== 'object' || !b.data) return bad('Unknown kind'); await putJSON(env, 'snap_leads', { ...b.data, updated: Date.now() }); return Response.json({ ok: true, kind: 'leads' }); } if (!taskOk && !(await isSignedIn(request, env))) {
      if (url.pathname.startsWith('/api/')) return bad('Sign in first', 401);
      return new Response(loginPage(''), { status: 200, headers: { 'content-type': 'text/html;charset=utf-8' } });
    }
    if (request.method === 'POST') {
      const origin = request.headers.get('Origin');
      if (origin && new URL(origin).host !== url.host) return bad('Blocked', 403);
    }
    if (url.pathname === '/api/data') {
      const [checklist, checks, todos, todolog, checklog, money, leads, members, ops, merr, xero, xerr, mextra] = await Promise.all(['checklist', 'checks', 'todos', 'todolog', 'checklog', 'snap_money', 'snap_leads', 'snap_members', 'snap_ops', 'momence_err', 'snap_xero', 'xero_err', 'month_extra'].map((k) => getJSON(env, k)));
      return Response.json({ cal: (await getJSON(env, 'tsa_calendar')) || [], nlideas: (await getJSON(env, 'nlideas')) || [], checklist: checklist || [], checks: checks || {}, todos: todos || [], todolog: todolog || [], checklog: checklog || [], snaps: { money, leads, members, ops, xero }, momErr: merr || null, xeroErr: xerr || null, monthExtra: mextra || {}, xeroReady: !!(env.XERO_CLIENT_ID && env.XERO_CLIENT_SECRET) }, { headers: { 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/momence/connect') {
      if (!env.MOMENCE_CLIENT_ID || !env.MOMENCE_CLIENT_SECRET) return new Response('Momence client id or secret is missing in Cloudflare.', { status: 400 });
      const state = await momMakeState(env);
      const au = new URL(MOM + '/auth/authorize');
      au.searchParams.set('client_id', env.MOMENCE_CLIENT_ID);
      au.searchParams.set('redirect_uri', momRedirect(url));
      au.searchParams.set('response_type', 'code');
      au.searchParams.set('scope', 'public-api-v2');
      au.searchParams.set('prompt', 'login');
      au.searchParams.set('state', state);
      return Response.redirect(au.toString(), 302);
    }
    if (url.pathname === '/momence/callback') {
      const code = url.searchParams.get('code');
      const why = code ? await momCheckState(env, url.searchParams.get('state')) : 'Momence did not send a code back';
      if (why) return new Response('That Momence sign-in did not match (' + why + '). Go back and press Connect Momence again.', { status: 400 });
      const r = await momTokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: momRedirect(url) });
      if (!r.ok || !momNorm(r.j).access) return new Response('Momence said no (' + r.status + '): ' + String(r.text).replace(/[A-Za-z0-9_\-\.]{30,}/g, '[hidden]').slice(0, 300), { status: 502 });
      await momSave(env, r.j);
      return new Response(null, { status: 303, headers: { Location: '/#numbers' } });
    }
    if (url.pathname === '/api/member-override' && request.method === 'POST') { const b = await request.json().catch(() => null); if (!b || !(b.total > 0) || typeof b.tier !== 'object') return bad('Needs total and tier', 400); await putJSON(env, 'member_override', { total: b.total, tier: b.tier, asOf: String(b.asOf || '').slice(0, 30) }); return Response.json({ ok: true }); }
    if (url.pathname === '/xero/connect') {
      if (!env.XERO_CLIENT_ID || !env.XERO_CLIENT_SECRET) return new Response('Xero client id or secret is missing in Cloudflare.', { status: 400 });
      const state = crypto.randomUUID();
      await env.STUDIO.put('xero_state', state, { expirationTtl: 600 });
      const au = new URL('https://login.xero.com/identity/connect/authorize');
      au.searchParams.set('response_type', 'code'); au.searchParams.set('client_id', String(env.XERO_CLIENT_ID).trim());
      au.searchParams.set('redirect_uri', xRedirect(url)); au.searchParams.set('scope', XSC); au.searchParams.set('state', state);
      return Response.redirect(au.toString(), 302);
    }
    if (url.pathname === '/xero/callback') {
      const want = await env.STUDIO.get('xero_state'); const code = url.searchParams.get('code');
      if (!code || !want || url.searchParams.get('state') !== want) return new Response('That Xero sign-in did not match. Go back and press Connect Xero again.', { status: 400 });
      await env.STUDIO.delete('xero_state');
      const r = await xeroTokenCall(env, { grant_type: 'authorization_code', code, redirect_uri: xRedirect(url) });
      if (!r.ok || !r.j || !r.j.access_token) return new Response('Xero said no (' + r.status + '): ' + String(r.text).replace(/[A-Za-z0-9_\-\.]{30,}/g, '[hidden]').slice(0, 300), { status: 502 });
      let tok = await xeroSave(env, r.j);
      const c = await fetch('https://api.xero.com/connections', { headers: { Authorization: 'Bearer ' + tok.access, accept: 'application/json' } }).then((x) => x.json()).catch(() => []);
      tok.tenants = (Array.isArray(c) ? c : []).map((x) => ({ id: x.tenantId, name: x.tenantName }));
      await putJSON(env, 'xero_tok', tok);
      await refreshXero(env);
      return new Response(null, { status: 303, headers: { Location: '/#numbers' } });
    }
    if (url.pathname === '/api/xero-refresh') return Response.json(await refreshXero(env));
    if (url.pathname === '/api/momence-refresh') return Response.json(await refreshMomence(env));
    if (url.pathname === '/api/month-extra' && request.method === 'POST') {
      const b = await request.json().catch(() => null);
      if (!b || !/^\d{4}-\d{2}$/.test(String(b.month || '')) || typeof b.data !== 'object' || !b.data) return bad('Needs month (YYYY-MM) and data', 400);
      const all = (await getJSON(env, 'month_extra')) || {};
      const cur = Object.assign({}, all[b.month] || {});
      for (const [k, v] of Object.entries(b.data)) {
        if (!/^[A-Za-z0-9_]{1,40}$/.test(k)) continue;
        if (v === null || v === '') delete cur[k];
        else if (typeof v === 'number' && isFinite(v)) cur[k] = v;
        else if (typeof v === 'object' && !Array.isArray(v)) cur[k] = v;
      }
      all[b.month] = cur;
      await putJSON(env, 'month_extra', all);
      return Response.json({ ok: true, month: b.month, data: cur });
    }
    if (url.pathname === '/api/momence-log') return Response.json({ log: (await getJSON(env, 'momence_log')) || [], err: await getJSON(env, 'momence_err') });
    if (url.pathname === '/api/momence-refresh-test') {
      let cur = await getJSON(env, 'momence_tok');
      if (!cur) return Response.json({ error: 'not connected' });
      const out = [];
      for (let i = 1; i <= 2; i++) {
        const r = await momTokenCall(env, { grant_type: 'refresh_token', refresh_token: cur.refresh });
        const okk = !!(r.ok && momNorm(r.j).access);
        out.push({ try: i, ok: okk, status: r.status, rotated: !!(momNorm(r.j).refresh && momNorm(r.j).refresh !== cur.refresh), msg: okk ? undefined : String(r.text || '').replace(/[A-Za-z0-9_\-\.]{30,}/g, '[hidden]').slice(0, 160) });
        if (!okk) break;
        cur = await momSave(env, r.j);
      }
      return Response.json({ results: out });
    }
    if (url.pathname === '/api/momence-stock-probe') return Response.json(await momStockProbe(env));
    if (url.pathname === '/api/momence') {
      const out = await momGet(env, url.searchParams.get('path') || 'host/members', url.searchParams.get('q') || 'page=0&pageSize=1');
      return Response.json(out);
    }
    if (url.pathname === '/api/eod' && request.method === 'POST') return handleEod(request, env);
    if (url.pathname === '/api/members-scan' && request.method === 'POST') return Response.json(await memberScan(env, 45));
    if (url.pathname === '/api/members-live' && request.method === 'POST') return Response.json((await getJSON(env, 'mem_live_list')) || {});
    if (url.pathname === '/api/profit' && request.method === 'POST') return handleProfit(request, env);
    if (url.pathname === '/api/breakeven' && request.method === 'POST') return handleBreakeven(request, env);
    if (url.pathname === '/api/sales' && request.method === 'POST') return handleSales(request, env);
    if (url.pathname === '/api/hr' && request.method === 'POST') return handleHR(request, env);
    if (url.pathname === '/api/stock' && request.method === 'POST') return handleStock(request, env);
    if (url.pathname === '/api/roster' && request.method === 'POST') return handleRoster(request, env);
    if (url.pathname === '/api/marketing' && request.method === 'POST') return handleMarketing(request, env);
    if (url.pathname === '/api/memberlist' && request.method === 'POST') return handleMemberList(request, env);
    if (url.pathname === '/api/updates' && request.method === 'POST') return handleUpdates(request, env);
    if (url.pathname === '/api/calendar' && request.method === 'POST') return handleTsaCalendar(request, env);
    if (url.pathname === '/api/synergie' && request.method === 'POST') return handleSynergie(request, env);
    if (url.pathname === '/api/spots' && request.method === 'POST') return handleSpots(request, env);
    if (url.pathname === '/api/todos' && request.method === 'POST') return handleTodos(request, env);
    if (url.pathname === '/api/nlideas' && request.method === 'POST') return handleNlIdeas(request, env);
    if (url.pathname === '/api/onboard' && request.method === 'POST') return handleOnboard(request, env);
    if (url.pathname === '/api/checklist' && request.method === 'POST') return handleChecklist(request, env);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(DASHBOARD_HTML, { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } });
    }
    return new Response('Not found', { status: 404 });
  },
};

export { refreshMomence, refreshXero };
export { handleChecklist, handleTodos, handleSnapshot, dueOn, DASHBOARD_HTML };


