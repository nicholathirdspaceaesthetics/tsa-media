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

