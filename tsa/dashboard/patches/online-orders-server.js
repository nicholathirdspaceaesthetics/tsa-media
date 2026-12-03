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

