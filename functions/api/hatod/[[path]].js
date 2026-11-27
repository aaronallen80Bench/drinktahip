// Hatod test backend (drinktahip.com/api/hatod/...). Cloudflare Pages Function + D1 (binding: HATOD_DB).
// One shared order book so the customer, kitchen, rider and owner can be on different phones.
//
// PINs live in the HATOD_PINS secret, JSON like:
//   {"owner":"<owner-pin>","sellers":{"<seller-id>":"<pin>"},"riders":{"<rider-name>":"<pin>"}}
// Test phase: payments go to a personal GCash QR and the owner confirms each one by hand.

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const now = () => Date.now();

async function ensure(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL)'),
  ]);
}
async function getKV(db, k, dflt) { const r = await db.prepare('SELECT v FROM kv WHERE k=?').bind(k).first(); return r ? JSON.parse(r.v) : dflt; }
async function setKV(db, k, v) { await db.prepare('INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, JSON.stringify(v)).run(); }
async function getOrder(db, id) { const r = await db.prepare('SELECT data FROM orders WHERE id=?').bind(id).first(); return r ? JSON.parse(r.data) : null; }
async function putOrder(db, o) { o.updated = now(); await db.prepare('INSERT INTO orders (id,data,updated) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated=excluded.updated').bind(o.id, JSON.stringify(o), o.updated).run(); }
async function recentOrders(db) {
  const { results } = await db.prepare('SELECT data FROM orders WHERE updated > ? ORDER BY updated DESC LIMIT 300').bind(now() - 3 * 864e5).all();
  return results.map(r => JSON.parse(r.data));
}

// Who is asking? Returns {role, seller?, rider?}
function who(env, pin) {
  let P = {}; try { P = JSON.parse(env.HATOD_PINS || '{}'); } catch (e) {}
  if (!pin) return { role: 'customer' };
  if (P.owner && pin === P.owner) return { role: 'owner' };
  for (const [sid, p] of Object.entries(P.sellers || {})) if (p === pin) return { role: 'seller', seller: sid };
  for (const [name, p] of Object.entries(P.riders || {})) {
    const rp = typeof p === 'string' ? p : p.pin, base = (typeof p === 'object' && p.base) || 'any';
    if (rp === pin) return { role: 'rider', rider: name, base };
  }
  return { role: 'bad' };
}

// What each person is allowed to see.
function visible(orders, me, mine) {
  if (me.role === 'owner') return orders;
  if (me.role === 'seller') return orders.filter(o => o.seller === me.seller && !['payment_check', 'cashwait', 'prepay_check', 'cancelled'].includes(o.status));
  const near = o => me.base === 'any' || !o.zone || o.zone === me.base;
  if (me.role === 'rider') return orders.filter(o => o.rider === me.rider || (((o.status === 'ready' && !o.rider) || o.status === 'cashwait') && near(o)))
    .map(o => (o.rider === me.rider || o.status === 'cashwait') ? o : { ...o, phone: undefined });
  const ids = new Set(mine); return orders.filter(o => ids.has(o.id));   // customers only see their own orders
}

const RIDER_STEPS = { accept: ['ready', 'ready'], pickedup: ['ready', 'pickedup'], delivered: ['pickedup', 'delivered'] };

export async function onRequest({ request, env, params }) {
  const db = env.HATOD_DB;
  if (!db) return json({ error: 'Database not connected yet.' }, 503);
  await ensure(db);
  const path = (params.path || []).join('/');
  const pin = request.headers.get('x-hatod-pin') || '';
  const me = who(env, pin);
  if (me.role === 'bad') return json({ error: 'Wrong PIN.' }, 401);

  if (request.method === 'GET' && path.startsWith('img/')) {   // seller-uploaded dish photos
    const r = await db.prepare('SELECT data FROM photos WHERE id=?').bind(path.slice(4)).first();
    if (!r) return new Response('Not found', { status: 404 });
    const bin = Uint8Array.from(atob(r.data), c => c.charCodeAt(0));
    return new Response(bin, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } });
  }
  if (request.method === 'GET' && path === 'state') {
    const u = new URL(request.url);
    const mine = (u.searchParams.get('mine') || '').split(',').filter(Boolean).slice(0, 50);
    const [orders, menus, closed, info] = await Promise.all([recentOrders(db), getKV(db, 'menus', {}), getKV(db, 'closed', {}), getKV(db, 'info', {})]);
    const pub = {}; for (const [k, v] of Object.entries(info)) pub[k] = me.role === 'owner' || me.seller === k ? v : {};
    return json({ me, orders: visible(orders, me, mine), menus, closed, info: pub });
  }
  if (request.method !== 'POST' || path !== 'act') return json({ error: 'Not found' }, 404);

  let a; try { a = await request.json(); } catch (e) { return json({ error: 'Bad request' }, 400); }
  const need = role => { if (me.role !== role && me.role !== 'owner') throw new Error('Not allowed.'); };
  try {
    switch (a.type) {
      case 'order.create': {   // anyone (customer). Status waits for a payment check or a cash rider.
        const o = a.order || {};
        if (!o.seller || !Array.isArray(o.items) || !o.items.length || o.items.length > 40) throw new Error('Bad order.');
        const total = Number(o.total) || 0;
        if (o.pay === 'cash' && total > 500) throw new Error('Cash is only for orders up to ₱500.');
        const id = 'H' + crypto.randomUUID().replace(/-/g, '').slice(0, 5).toUpperCase();
        const clean = { id, seller: String(o.seller).slice(0, 40), items: o.items.slice(0, 40), extras: (o.extras || []).slice(0, 20),
          tip: +o.tip || 0, fee: +o.fee || 0, houseStop: !!o.houseStop, mins: +o.mins || 0, km: +o.km || 0, total,
          addr: String(o.addr || '').slice(0, 200), note: String(o.note || '').slice(0, 200), phone: String(o.phone || '').slice(0, 20),
          zone: o.zone === 'valencia' ? 'valencia' : 'malaybalay', chat: [], refundDue: 0,
          buy: !!o.buy,   // not a partner: no kitchen screen; the rider orders at the counter
          pay: o.pay === 'cash' ? 'cash' : 'gcash', status: o.pay === 'cash' ? 'cashwait' : 'payment_check', at: now(), sellerPaid: false };
        await putOrder(db, clean); return json({ ok: true, id });
      }
      case 'payment.ok':        // owner saw the money arrive in GCash
      case 'payment.no': {
        need('owner'); const o = await getOrder(db, a.id); if (!o) throw new Error('No such order.');
        if (a.type === 'payment.ok') o.status = o.buy ? 'ready' : 'paid';   // non-partner orders go straight to riders else { o.status = o.pay === 'cash' ? 'cashwait' : 'cancelled'; if (o.pay === 'cash') { o.rider = null; o.prepaid = 0; } }
        await putOrder(db, o); return json({ ok: true });
      }
      case 'cash.claim': {      // rider has contacted the customer and sent their part by GCash
        need('rider'); const o = await getOrder(db, a.id); if (!o || o.status !== 'cashwait') throw new Error('Someone already took this job.');
        o.rider = me.rider || a.rider; o.prepaid = +a.prepaid || 0; o.status = 'prepay_check'; await putOrder(db, o); return json({ ok: true });
      }
      case 'seller.step': {     // kitchen: paid -> cooking -> ready
        need('seller'); const o = await getOrder(db, a.id); if (!o) throw new Error('No such order.');
        if (me.role === 'seller' && o.seller !== me.seller) throw new Error('Not your order.');
        const ok = (o.status === 'paid' && a.to === 'cooking') || (o.status === 'cooking' && a.to === 'ready');
        if (!ok) throw new Error('That step is already done.'); o.status = a.to; await putOrder(db, o); return json({ ok: true });
      }
      case 'rider.step': {      // rider: accept a ready job, picked up, delivered
        need('rider'); const o = await getOrder(db, a.id); if (!o) throw new Error('No such order.');
        const [from, to] = RIDER_STEPS[a.step] || []; if (!from) throw new Error('Bad step.');
        if (a.step === 'accept') { if (o.rider) throw new Error('Another rider took this job.'); o.rider = me.rider || a.rider; }
        else if (o.rider !== (me.rider || a.rider) && me.role !== 'owner') throw new Error('Not your job.');
        if (o.status !== from) throw new Error('That step is already done.');
        o.status = to; await putOrder(db, o); return json({ ok: true });
      }
      case 'menu.set': {
        need('seller'); const sid = me.role === 'seller' ? me.seller : a.seller; const menus = await getKV(db, 'menus', {});
        menus[sid] = (a.menu || []).slice(0, 80).map(it => ({ id: String(it.id).slice(0, 40), n: String(it.n || '').slice(0, 80), d: String(it.d || '').slice(0, 160), p: Math.max(0, +it.p || 0), out: !!it.out,
          img: /^\/(api\/hatod\/img|delivery\/img)\/[\w.-]+$/.test(it.img || '') ? it.img : '' }));
        await setKV(db, 'menus', menus); return json({ ok: true });
      }
      case 'closed.set': {
        need('seller'); const sid = me.role === 'seller' ? me.seller : a.seller; const closed = await getKV(db, 'closed', {});
        closed[sid] = !!a.closed; await setKV(db, 'closed', closed); return json({ ok: true });
      }
      case 'info.set': {        // seller's payout GCash number
        need('seller'); const sid = me.role === 'seller' ? me.seller : a.seller; const info = await getKV(db, 'info', {});
        info[sid] = { gcash: String(a.gcash || '').slice(0, 20), gname: String(a.gname || '').slice(0, 60) }; await setKV(db, 'info', info); return json({ ok: true });
      }
      case 'photo.put': {       // seller adds a dish photo (already shrunk to a small JPEG on the phone)
        need('seller'); const data = String(a.data || '').replace(/^data:image\/jpeg;base64,/, '');
        if (!data || data.length > 700000) throw new Error('Photo too big. Try again.');
        const sid = me.role === 'seller' ? me.seller : a.seller; const id = sid + '-' + crypto.randomUUID().slice(0, 8);
        await db.prepare('INSERT INTO photos (id,data,at) VALUES (?,?,?)').bind(id, data, now()).run();
        return json({ ok: true, url: '/api/hatod/img/' + id });
      }
      case 'chat.send': {       // order chat: customer <-> rider (owner and kitchen can join)
        const o = await getOrder(db, a.id); if (!o) throw new Error('No such order.');
        const from = me.role === 'customer' ? 'customer' : me.role === 'rider' ? 'rider' : me.role === 'seller' ? 'kitchen' : 'owner';
        if (me.role === 'rider' && o.rider !== me.rider) throw new Error('Not your job.');
        if (me.role === 'seller' && o.seller !== me.seller) throw new Error('Not your order.');
        const text = String(a.text || '').trim().slice(0, 500); if (!text) throw new Error('Empty message.');
        (o.chat = o.chat || []).push({ from, name: me.rider || '', text, at: now() }); o.chat = o.chat.slice(-80);
        await putOrder(db, o); return json({ ok: true });
      }
      case 'item.unavail': {    // rider/kitchen: this item isn't available -> taken off the order, refund owed
        const o = await getOrder(db, a.id); if (!o) throw new Error('No such order.');
        if (me.role === 'rider' && o.rider !== me.rider) throw new Error('Not your job.');
        if (me.role === 'seller' && o.seller !== me.seller) throw new Error('Not your order.');
        if (me.role === 'customer') throw new Error('Not allowed.');
        const it = o.items[+a.index]; if (!it || it[4] === 'out') throw new Error('Already removed.');
        it[4] = 'out'; o.refundDue = (o.refundDue || 0) + it[1] * it[2];
        (o.chat = o.chat || []).push({ from: 'system', text: `${it[2]} × ${it[0]} isn't available, so it was taken off your order. ₱${it[1] * it[2]} goes back to you${o.pay === 'cash' ? ' (pay that much less in cash)' : ' by GCash'}. Want something else instead? Reply here.`, at: now() });
        await putOrder(db, o); return json({ ok: true });
      }
      case 'counter.sent': {    // owner sent the rider the counter price for a non-partner order
        need('owner'); const o = await getOrder(db, a.id); if (!o) throw new Error('No such order.');
        o.counterSent = true; await putOrder(db, o); return json({ ok: true });
      }
      case 'refund.mark': {
        need('owner'); const o = await getOrder(db, a.id); if (!o) throw new Error('No such order.');
        o.refunded = (o.refunded || 0) + (o.refundDue || 0); o.refundDue = 0; await putOrder(db, o); return json({ ok: true });
      }
      case 'payout.mark': {     // owner sent a seller their daily GCash payout
        need('owner'); const orders = (await recentOrders(db)).filter(o => o.seller === a.seller && o.status === 'delivered' && !o.sellerPaid);
        for (const o of orders) { o.sellerPaid = true; await putOrder(db, o); } return json({ ok: true, count: orders.length });
      }
      case 'reset': {           // owner: clear test orders
        need('owner'); if (me.role !== 'owner') throw new Error('Owner only.'); await db.prepare('DELETE FROM orders').run(); return json({ ok: true });
      }
      default: throw new Error('Unknown action.');
    }
  } catch (e) { return json({ error: e.message }, 400); }
}
