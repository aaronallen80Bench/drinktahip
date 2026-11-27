// Signup intake for the Tahip first-batch list.
// Stores to the SIGNUPS KV namespace. One record per address, so a repeat
// submission updates rather than duplicates, and the first-seen date is kept.

const ok = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

const bad = (message, status) =>
  new Response(JSON.stringify({ ok: false, message }), {
    status: status || 400,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.SIGNUPS) return bad('Storage is not configured.', 500);

  let email = '';
  let trap = '';
  try {
    const ct = request.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const body = await request.json();
      email = String(body.email || '');
      trap = String(body.company || '');
    } else {
      const form = await request.formData();
      email = String(form.get('email') || '');
      trap = String(form.get('company') || '');
    }
  } catch (e) {
    return bad('Could not read that submission.');
  }

  // Honeypot: real people leave it empty. Answer as though it worked.
  if (trap.trim() !== '') return ok({ ok: true });

  email = email.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return bad('Please enter a valid email address.');
  }

  const now = new Date().toISOString();
  const key = 'signup:' + email;

  let firstSeen = now;
  try {
    const prior = await env.SIGNUPS.get(key, { type: 'json' });
    if (prior && prior.firstSeen) firstSeen = prior.firstSeen;
  } catch (e) {
    // A read failure must not cost us the signup; fall through and write.
  }

  const record = {
    email,
    firstSeen,
    lastSeen: now,
    country: request.headers.get('cf-ipcountry') || null,
    referer: request.headers.get('referer') || null,
  };

  try {
    await env.SIGNUPS.put(key, JSON.stringify(record));
  } catch (e) {
    return bad('We could not save that just now. Please try again.', 500);
  }

  return ok({ ok: true });
}

// A stray GET gets a plain refusal rather than the page's SPA fallback.
export async function onRequestGet() {
  return new Response('Method not allowed', { status: 405 });
}
