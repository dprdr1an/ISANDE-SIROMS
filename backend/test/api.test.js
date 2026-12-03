'use strict';
/**
 * End-to-end API tests (Node's built-in runner): `npm test`
 *
 * Uses MONGODB_URI from backend/.env but ALWAYS the database "siroms_test",
 * which is wiped and reseeded at the start. Requires SEED_PASSWORD in .env.
 * Covers the brief's tests A–I against a real MongoDB server.
 */
process.env.MONGODB_DB = 'siroms_test';
process.env.LOGIN_RATE_LIMIT = '1000';
process.env.SIROMS_SEED_RESET = '1';
process.env.NODE_ENV = 'test';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { env } = require('../src/config/env');
const M = require('../src/models');
const { connectDB, disconnectDB } = require('../src/config/db');
const { createApp } = require('../src/app');
const { seed } = require('../scripts/seed');
const staff = require('../src/services/staffService');
const { fromLocal, today, addDays, timeLabel, clockLabel } = require('../src/utils/time');
const TEST_START = new Date();

if (env.MONGODB_DB !== 'siroms_test') throw new Error('Refusing to run tests outside siroms_test.');
const PW = process.env.SEED_PASSWORD;
let server, base;

async function startServer() {
  const app = createApp();
  await new Promise(ok => { server = app.listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}`;
}
async function stopServer() { await new Promise(ok => server.close(ok)); }

/** Minimal client with its own cookie jar. */
function client() {
  let cookie = '';
  const call = async (method, path, body, { csrf = true } = {}) => {
    const headers = { Accept: 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (method !== 'GET') { headers['Content-Type'] = 'application/json'; if (csrf) headers['X-SIROMS-Request'] = '1'; }
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) { cookie = set.split(';')[0]; call.rawCookie = set; }
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json, data: json && json.data, error: json && json.error };
  };
  return {
    get: p => call('GET', p), post: (p, b = {}, o) => call('POST', p, b, o), patch: (p, b = {}) => call('PATCH', p, b),
    login: async staffId => { const r = await call('POST', '/api/auth/login', { staffId, password: PW }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r; },
    get cookie() { return cookie; }, set cookie(v) { cookie = v; }, raw: call
  };
}
const fd = client(), hk = client(), hk2 = client(), sup = client(), mt = client(), mgr = client();
const state = c => c.get('/api/state').then(r => r.data);
const room = async (c, n) => (await state(c)).rooms.find(r => r.n === n);
const txCount = async ref => M.Transaction.countDocuments({ bookingRef: ref });

before(async () => {
  assert.ok(PW && PW.length >= 10, 'Set SEED_PASSWORD (10+ chars) in backend/.env');
  await connectDB();
  await seed();
  await startServer();
  await Promise.all([fd.login('6767'), hk.login('2211'), hk2.login('2212'), sup.login('3344'), mt.login('4455'), mgr.login('5566')]);
});
after(async () => { await stopServer(); await disconnectDB(); });

/* ---------------- TEST I: authentication ---------------- */
test('I. authentication & authorisation', async t => {
  const anon = client();
  await t.test('unauthenticated requests are rejected', async () => {
    assert.equal((await anon.get('/api/state')).status, 401);
    assert.equal((await anon.get('/api/rooms')).status, 401);
  });
  await t.test('invalid credentials are rejected with a generic message', async () => {
    const r = await anon.post('/api/auth/login', { staffId: '6767', password: 'wrong-password' });
    assert.equal(r.status, 401); assert.equal(r.error.code, 'INVALID_CREDENTIALS');
    const u = await anon.post('/api/auth/login', { staffId: '9999', password: 'whatever-123' });
    assert.equal(u.status, 401); assert.equal(u.error.message, r.error.message);
  });
  await t.test('state-changing requests need the CSRF header', async () => {
    const r = await anon.post('/api/auth/login', { staffId: '6767', password: PW }, { csrf: false });
    assert.equal(r.status, 403);
  });
  await t.test('session cookie is HttpOnly and SameSite=Lax', async () => {
    const c = client(); await c.login('6767');
    const raw = c.raw.rawCookie || '';
    assert.match(raw, /HttpOnly/i); assert.match(raw, /SameSite=Lax/i);
  });
  await t.test('role comes from the server, not the client', async () => {
    const me = await hk.get('/api/auth/me');
    assert.equal(me.data.user.role, 'housekeeper');
    const r = await hk.post('/api/inventory/items', { name: 'Hack', category: 'Linen', stock: 1, reorderLevel: 1, role: 'manager' });
    assert.equal(r.status, 403);
  });
  await t.test('password hashes are never returned', async () => {
    const dumps = [await mgr.get('/api/state'), await mgr.get('/api/users/staff'), await fd.get('/api/auth/me')].map(r => JSON.stringify(r.body));
    for (const d of dumps) { assert.ok(!/passwordHash|\$2[aby]\$/.test(d), 'leaked hash'); }
  });
  await t.test('account locks after 5 failed attempts', async () => {
    const c = client();
    for (let i = 0; i < 5; i++) await c.post('/api/auth/login', { staffId: '2214', password: 'bad-guess-' + i });
    const r = await c.post('/api/auth/login', { staffId: '2214', password: PW });
    assert.equal(r.status, 401); assert.equal(r.error.code, 'LOCKED');
    await M.User.updateOne({ staffId: '2214' }, { $set: { lockedUntil: null, failedLogins: 0 } });
  });
  await t.test('logout ends the session', async () => {
    const c = client(); await c.login('6767');
    assert.equal((await c.get('/api/state')).status, 200);
    const old = c.cookie;
    assert.equal((await c.post('/api/auth/logout')).status, 200);
    c.cookie = old;                      // replay the old cookie
    const r = await c.get('/api/state');
    assert.equal(r.status, 401); assert.equal(r.error.code, 'SESSION_EXPIRED');
  });
});

/* ---------------- TEST A: rooms & persistence ---------------- */
test('A. rooms persist across a backend restart', async () => {
  assert.equal((await fd.post('/api/rooms', { number: '401', type: 'Standard' })).status, 403);
  const c = await mgr.post('/api/rooms', { number: '401', type: 'Family' });
  assert.equal(c.status, 201); assert.equal(c.data.status, 'cleaning');
  assert.equal((await mgr.post('/api/rooms', { number: '401', type: 'Family' })).status, 409);
  assert.equal((await mgr.post('/api/rooms', { number: '4A1', type: 'Family' })).status, 400);
  assert.equal((await fd.get('/api/rooms/401')).data.type, 'Family');
  // restart: drop the HTTP server and the DB connection, then reconnect
  await stopServer(); await disconnectDB(); await connectDB(); await startServer();
  const again = await fd.get('/api/rooms/401');
  assert.equal(again.status, 200, 'session and room survive restart'); assert.equal(again.data.number, '401');
  assert.equal((await fd.get('/api/rooms/999')).status, 404);
});

/* ---------------- TEST B: reservations ---------------- */
test('B. reservations: create, retrieve, validation, duplicates', async () => {
  const day = n => { const d = new Date(Date.now() + 8 * 3600e3); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const body = { guest: 'Test Guest', contact: '0917 000 0000', checkIn: day(3), checkOut: day(5), roomType: 'Standard', adults: 2, kids: 0, method: 'Cash', amount: 1000, clientRequestId: 'test-res-0001' };
  const r = await fd.post('/api/reservations', body);
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.data.status, 'Pending payment'); assert.equal(r.data.total, 3600);
  const again = await fd.post('/api/reservations', body);           // retried submit
  assert.equal(again.data.ref, r.data.ref);
  assert.equal(await txCount(r.data.ref), 1, 'retry must not duplicate the payment');
  const got = await fd.get(`/api/reservations/${r.data.ref}`);
  assert.equal(got.status, 200); assert.equal(got.data.transactions.length, 1);
  assert.equal((await fd.post('/api/reservations', { ...body, clientRequestId: 'test-res-0002', checkOut: day(3) })).status, 422);
  assert.equal((await fd.post('/api/reservations', { ...body, clientRequestId: 'test-res-0003', checkIn: day(-2), checkOut: day(1) })).status, 422);
  assert.equal((await fd.post('/api/reservations', { ...body, clientRequestId: 'test-res-0004', amount: 500 })).status, 422);
  assert.equal((await fd.post('/api/reservations', { ...body, clientRequestId: 'test-res-0005', amount: 99999 })).status, 422);
  assert.equal((await fd.post('/api/reservations', { ...body, clientRequestId: 'test-res-0006', amount: 10.5 })).status, 400);
  assert.equal((await hk.post('/api/reservations', { ...body, clientRequestId: 'test-res-0007' })).status, 403);
  assert.equal((await fd.get('/api/reservations?q=Test%20Guest')).data.length, 1);
  assert.equal((await fd.get('/api/reservations/SSR-0000-0000')).status, 404);
});

/* ---------------- TEST K: cancelling before arrival ---------------- */
test('K. cancelling a booking before arrival', async () => {
  const day = n => { const d = new Date(Date.now() + 8 * 3600e3); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const made = await fd.post('/api/reservations', { guest: 'Cancel Guest', contact: '0917 000 1111', checkIn: day(4), checkOut: day(6), roomType: 'Family', adults: 2, kids: 0, method: 'Cash', amount: 1000, clientRequestId: 'test-cancel-0001' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const ref = made.data.ref, url = `/api/reservations/${ref}/cancel`;
  assert.equal((await hk.post(url, { reason: 'Guest cancelled' })).status, 403, 'front desk only');
  assert.equal((await fd.post(url, { reason: 'x' })).status, 400, 'reason is required');
  assert.equal((await fd.post(url, { reason: 'Guest cancelled', refund: 1500, method: 'Cash' })).status, 422, 'refund above amount paid');
  assert.equal((await fd.post(url, { reason: 'Guest cancelled', refund: 500 })).status, 400, 'refund needs a method');
  const ok = await fd.post(url, { reason: 'Guest cancelled', refund: 600, method: 'GCash' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.data.status, 'Cancelled'); assert.equal(ok.data.paid, 400);
  assert.equal((await M.Transaction.findOne({ bookingRef: ref, type: 'Refund' })).amount, -600);
  const again = await fd.post(url, { reason: 'Guest cancelled', refund: 600, method: 'GCash' });
  assert.equal(again.status, 409); assert.equal(again.error.code, 'ALREADY_DONE');
  assert.equal(await M.Transaction.countDocuments({ bookingRef: ref, type: 'Refund' }), 1, 'retry must not refund twice');
  const noShow = await fd.post('/api/reservations/SSR-2026-0724/cancel', { reason: 'Guest did not arrive (no-show)' });
  assert.equal(noShow.status, 200, JSON.stringify(noShow.body)); assert.equal(noShow.data.status, 'Cancelled');
  assert.equal(await M.Transaction.countDocuments({ bookingRef: 'SSR-2026-0724', type: 'Refund' }), 0);
  assert.equal((await fd.post('/api/reservations/SSR-2026-0724/check-in', { roomNumber: '105', adults: 2, kids: 0, method: 'Cash', amount: 2600 })).status, 409, 'a cancelled booking cannot be checked in');
});

/* ---------------- TEST C: check-in & checkout ---------------- */
test('C. check-in and checkout with inspection and deposit settlement', async t => {
  await t.test('check-in blocked by outstanding balance; conflicting room rejected', async () => {
    const low = await fd.post('/api/reservations/SSR-2026-0721/check-in', { roomNumber: '106', adults: 2, kids: 0, method: 'Cash', amount: 500 });
    assert.equal(low.status, 422); assert.match(low.error.message, /must be settled/);
    const clash = await fd.post('/api/reservations/SSR-2026-0721/check-in', { roomNumber: '205', adults: 2, kids: 0, method: 'Cash', amount: 1000 });
    assert.equal(clash.status, 409); assert.match(clash.error.message, /Andrea Lim/);
    const busy = await fd.post('/api/reservations/SSR-2026-0721/check-in', { roomNumber: '101', adults: 2, kids: 0, method: 'Cash', amount: 1000 });
    assert.equal(busy.status, 409);
  });
  await t.test('valid check-in; retry does not double-charge', async () => {
    const ok = await fd.post('/api/reservations/SSR-2026-0721/check-in', { roomNumber: '106', adults: 2, kids: 0, method: 'Cash', amount: 1000 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.data.status, 'Checked in'); assert.equal(ok.data.room, '106');
    assert.equal((await room(fd, '106')).status, 'occupied');
    const before = await txCount('SSR-2026-0721');
    const retry = await fd.post('/api/reservations/SSR-2026-0721/check-in', { roomNumber: '106', adults: 2, kids: 0, method: 'Cash', amount: 1000 });
    assert.equal(retry.status, 409); assert.equal(retry.error.code, 'ALREADY_DONE');
    assert.equal(await txCount('SSR-2026-0721'), before);
    assert.equal((await M.Transaction.findOne({ idempotencyKey: { $regex: '^checkin:' } })).amount, 1000);
  });
  await t.test('checkout → inspection → damage payment → checked out', async () => {
    assert.equal((await fd.post('/api/reservations/SSR-0714/checkout/start', { method: 'Cash', amount: 0 })).status, 422);
    const start = await fd.post('/api/reservations/SSR-0714/checkout/start', { method: 'Cash', amount: 500, note: 'Key returned' });
    assert.equal(start.status, 200, JSON.stringify(start.body)); assert.equal(start.data.status, 'Pending Room Inspection');
    assert.equal((await fd.post('/api/reservations/SSR-0714/checkout/start', { method: 'Cash', amount: 500 })).status, 409);
    assert.equal(await M.Transaction.countDocuments({ bookingRef: 'SSR-0714', type: 'Check-out payment' }), 1);
    assert.equal(await M.HousekeepingTask.countDocuments({ roomNumber: '101', kind: 'inspection', status: { $ne: 'Completed' } }), 1);
    assert.equal((await fd.post('/api/reservations/SSR-0714/checkout/complete', { method: 'Cash', amount: 0 })).status, 409, 'cannot finish before inspection');
    const st = await room(hk, '101');
    assert.equal(st.stay.inspStatus, 'pending');
    assert.equal((await fd.post(`/api/inspections/${st.stay.inspectionId}/submit`, { findings: [] })).status, 403, 'front desk cannot inspect');
    const insp = await hk.post(`/api/inspections/${st.stay.inspectionId}/submit`, {
      checklist: [true, true, true, true, false, true], remarks: 'Mirror cracked',
      findings: [{ category: 'Damaged Item', item: 'Bathroom mirror', qty: 1, cost: 1200 }, { category: 'Missing Item', item: 'Bath towel', qty: 2, cost: 150 }]
    });
    assert.equal(insp.status, 200, JSON.stringify(insp.body));
    assert.deepEqual(insp.data.settlement, { deposit: 1000, damages: 1500, applied: 1000, refund: 0, extra: 500 });
    assert.equal(insp.data.incidents.length, 2);
    // the damaged mirror also goes to maintenance (linked to the charge and this inspection); the missing towels do not
    assert.equal(insp.data.tickets.length, 1);
    const wo = insp.data.tickets[0], mirrorInc = insp.data.incidents.find(i => i.item === 'Bathroom mirror');
    assert.equal(wo.item, 'Bathroom mirror'); assert.equal(wo.room, '101'); assert.equal(wo.source, 'checkout'); assert.equal(wo.reportedBy, 'Ana Cruz');
    assert.equal(wo.incidentRef, mirrorInc._id); assert.equal(wo.inspectionId, st.stay.inspectionId); assert.equal(wo.stage, 'assessment');
    assert.equal((await hk.post(`/api/inspections/${st.stay.inspectionId}/submit`, { findings: [] })).status, 409, 'cannot inspect twice');
    const res = (await fd.get('/api/reservations/SSR-0714')).data;
    assert.equal(res.status, 'Pending Damage Payment');
    assert.equal((await fd.post('/api/reservations/SSR-0714/checkout/complete', { method: 'Cash', amount: 0 })).status, 422);
    assert.equal((await fd.post('/api/reservations/SSR-0714/checkout/complete', { method: 'Cash', amount: 700 })).status, 422);
    const done = await fd.post('/api/reservations/SSR-0714/checkout/complete', { method: 'Cash', amount: 500 });
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.data.reservation.status, 'Checked Out');
    const txs = await M.Transaction.find({ bookingRef: 'SSR-0714' });
    assert.equal(txs.filter(x => x.type === 'Damage charge').length, 1); assert.equal(txs.find(x => x.type === 'Damage charge').amount, 500);
    assert.equal(txs.filter(x => x.type === 'Deposit forfeited').length, 1);
    assert.equal((await fd.post('/api/reservations/SSR-0714/checkout/complete', { method: 'Cash', amount: 500 })).status, 409);
    assert.equal(await M.Transaction.countDocuments({ bookingRef: 'SSR-0714' }), txs.length, 'retry adds no ledger rows');
    const r101 = await room(fd, '101');
    assert.equal(r101.status, 'cleaning'); assert.equal(r101.stay, undefined);
    assert.equal(await M.HousekeepingTask.countDocuments({ roomNumber: '101', kind: 'cleaning', status: 'Assigned', assignedTo: null }), 1);
    assert.equal(await M.Incident.countDocuments({ bookingRef: 'SSR-0714', status: 'Paid' }), 2);
  });
  await t.test('no-issue inspection refunds the full deposit', async () => {
    await fd.post('/api/reservations/SSR-0717/checkout/start', { method: 'Cash', amount: 0 });
    const s = await room(sup, '201');
    await sup.post(`/api/inspections/${s.stay.inspectionId}/submit`, { findings: [] });
    const out = await fd.post('/api/reservations/SSR-0717/checkout/complete', { method: 'GCash', amount: 0 });
    assert.equal(out.status, 200); assert.equal(out.data.settlement.refund, 1000);
    const dep = await M.Transaction.findOne({ bookingRef: 'SSR-0717', type: 'Deposit refund' });
    assert.equal(dep.amount, -1000); assert.equal(dep.method, 'GCash');
  });
  await t.test('waiving a charge releases a booking held for damage payment', async () => {
    await fd.post('/api/reservations/SSR-0712/checkout/start', { method: 'Cash', amount: 250 });
    const s = await room(hk, '302');
    const ins = await hk.post(`/api/inspections/${s.stay.inspectionId}/submit`, { findings: [{ category: 'Missing Item', item: 'Hair dryer', qty: 1, cost: 1400 }] });
    assert.equal(ins.data.settlement.extra, 400);
    const inc = ins.data.incidents[0].id;
    assert.equal((await hk.patch(`/api/incidents/${inc}/status`, { status: 'Waived' })).status, 403);
    const w = await fd.patch(`/api/incidents/${inc}/status`, { status: 'Waived' });
    assert.equal(w.status, 200); assert.equal(w.data.status, 'Waived');
    assert.equal((await fd.get('/api/reservations/SSR-0712')).data.status, 'Inspection Completed');
    const out = await fd.post('/api/reservations/SSR-0712/checkout/complete', { method: 'Cash', amount: 0 });
    assert.equal(out.data.settlement.refund, 1000);
  });
  await t.test('walk-in: payment must cover room + deposit; retry is idempotent', async () => {
    const b = { guest: 'Walk Tester', contact: '0917 123 4567', adults: 1, kids: 0, roomType: 'Standard', roomNumber: '103', nights: 1, method: 'Cash', amount: 2000, clientRequestId: 'walkin-test-0001' };
    assert.equal((await fd.post('/api/reservations/walk-in', b)).status, 422);
    const ok = await fd.post('/api/reservations/walk-in', { ...b, amount: 2800 });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    const again = await fd.post('/api/reservations/walk-in', { ...b, amount: 2800 });
    assert.equal(again.data.ref, ok.data.ref);
    assert.equal(await txCount(ok.data.ref), 1);
  });
});

/* ---------------- TEST D: housekeeping ---------------- */
test('D. housekeeping workflow and supervisor-only approval', async () => {
  const s = await state(sup);
  const task = s.tasks.find(x => x.room === '101' && x.status === 'Assigned' && x.kind !== 'inspection');
  const ana = s.meta.housekeepers.find(h => h.name === 'Ana Cruz');
  // Room 101's checkout inspection sent the cracked mirror to maintenance (test C); the supervisor assesses it first.
  const mirror = s.tickets.find(x => x.room === '101' && x.stage === 'assessment');
  assert.ok(mirror, 'checkout damage is waiting for assessment');
  assert.equal((await sup.post(`/api/maintenance/${mirror.id}/assess`, { priority: 'Low', impact: 'Room can stay in use', technicianId: s.meta.technicians[0].id })).status, 200);
  assert.equal((await sup.post('/api/housekeeping/tasks', { roomNumber: '101', assigneeId: ana.id, type: 'Recleaning', priority: 'Normal' })).status, 409, 'one open task per room');
  assert.equal((await hk.patch(`/api/housekeeping/tasks/${task.id}/assign`, { assigneeId: ana.id })).status, 403);
  assert.equal((await sup.patch(`/api/housekeeping/tasks/${task.id}/assign`, { assigneeId: ana.id, priority: 'High' })).status, 200);
  assert.equal((await hk2.post(`/api/housekeeping/tasks/${task.id}/start`)).status, 403, 'other housekeepers cannot move it');
  assert.equal((await hk.post(`/api/housekeeping/tasks/${task.id}/submit`)).status, 409, 'cannot skip a stage');
  assert.equal((await hk.post(`/api/housekeeping/tasks/${task.id}/start`)).status, 200);
  assert.equal((await hk.post(`/api/housekeeping/tasks/${task.id}/submit`)).status, 200);
  for (const c of [hk, fd, mgr]) assert.equal((await c.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'approve', checklist: [true, true, true, true, true] })).status, 403);
  const partial = await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'approve', checklist: [true, true, true, true, false] });
  assert.equal(partial.status, 422);
  assert.notEqual((await room(sup, '101')).status, 'available');
  const back = await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'reclean', note: 'Streaks on mirror' });
  assert.equal(back.status, 200); assert.equal(back.data.task.status, 'In Progress'); assert.equal(back.data.task.reworked, true);
  assert.equal((await hk.post(`/api/housekeeping/tasks/${task.id}/submit`)).status, 200);
  const ok = await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'approve', checklist: [true, true, true, true, true], note: 'Good' });
  assert.equal(ok.status, 200); assert.equal(ok.data.roomStatus, 'available');
  assert.equal((await room(fd, '101')).status, 'available');
  const hist = await M.HousekeepingTask.findById(task.id);
  assert.equal(hist.inspections.length, 2); assert.equal(hist.openKey, undefined);
  // stay-over cleaning on an occupied room must not change it to "cleaning"
  const occ = await sup.post('/api/housekeeping/tasks', { roomNumber: '305', assigneeId: ana.id, type: 'Stay-over cleaning', priority: 'Normal' });
  assert.equal(occ.status, 409, 'occupied rooms are not offered for assignment (prototype rule)');
});

/* ---------------- TEST E: maintenance ---------------- */
test('E. maintenance: report → assess → repair → resolve', async () => {
  const s = await state(sup);
  const carlo = s.meta.technicians.find(x => x.name === 'Carlo Diaz');
  assert.equal((await fd.post('/api/maintenance', { roomNumber: '105', category: 'Plumbing', description: 'Shower head leaking.' })).status, 403);
  const rep = await hk.post('/api/maintenance', { roomNumber: '105', category: 'Plumbing', description: 'Shower head leaking. Water on floor.', clientRequestId: 'wo-test-0001' });
  assert.equal(rep.status, 201); assert.equal(rep.data.stage, 'assessment');
  assert.equal((await hk.post('/api/maintenance', { roomNumber: '105', category: 'Plumbing', description: 'Shower head leaking. Water on floor.', clientRequestId: 'wo-test-0001' })).data.id, rep.data.id);
  const id = rep.data.id;
  // Technicians see it as "awaiting assessment" but cannot work on it until the supervisor forwards it.
  assert.equal((await mt.get('/api/maintenance')).data.find(x => x.id === id).stage, 'assessment', 'technicians see unassessed tickets');
  assert.equal((await mt.get(`/api/maintenance/${id}`)).status, 200);
  assert.equal((await mt.post(`/api/maintenance/${id}/updates`, { status: 'Repair in progress', availability: 'Keep room offline', eta: '2030-01-01T10:00', notes: 'Started' })).status, 403);
  assert.equal((await hk.post(`/api/maintenance/${id}/assess`, { priority: 'High', impact: 'Room must be taken offline', technicianId: carlo.id })).status, 403);
  const as = await sup.post(`/api/maintenance/${id}/assess`, { priority: 'High', impact: 'Room must be taken offline', technicianId: carlo.id, note: 'Guest arriving tomorrow' });
  assert.equal(as.status, 200); assert.equal(as.data.stage, 'assigned');
  assert.equal((await room(fd, '105')).status, 'maintenance');
  assert.equal((await sup.post(`/api/maintenance/${id}/assess`, { priority: 'Low', impact: 'Room can stay in use', technicianId: carlo.id })).status, 409);
  assert.equal((await mt.post(`/api/maintenance/${id}/updates`, { status: 'Waiting for parts', availability: 'Keep room offline', eta: 'tomorrow', notes: 'x' })).status, 400);
  const up = await mt.post(`/api/maintenance/${id}/updates`, { status: 'Waiting for parts', availability: 'Keep room offline', eta: '2030-01-01T15:00', parts: 'Shower cartridge', notes: 'Ordered cartridge' });
  assert.equal(up.status, 200); assert.equal(up.data.parts, 'Shower cartridge'); assert.equal(up.data.eta, '2030-01-01T15:00');
  const res = await mt.post(`/api/maintenance/${id}/updates`, { status: 'Resolved', availability: 'Return to available', eta: '2030-01-01T15:00', parts: 'Shower cartridge', notes: 'Replaced and tested' });
  assert.equal(res.status, 200); assert.equal(res.data.stage, 'resolved'); assert.equal(res.data.history.length, 4);
  assert.equal((await room(fd, '105')).status, 'available');
  assert.equal((await mt.post(`/api/maintenance/${id}/updates`, { status: 'Testing', availability: 'Keep room offline', eta: '2030-01-01T15:00', notes: 'again' })).status, 409);
});

/* ---------------- TEST M: maintenance reporting & attribution ---------------- */
test('M. maintenance reporting: three ways in, one work order, reporter from the session', async t => {
  const s0 = await state(sup);
  const ana = s0.meta.housekeepers.find(h => h.name === 'Ana Cruz');
  const joy = s0.meta.housekeepers.find(h => h.name === 'Joy Ramos');
  const carlo = s0.meta.technicians.find(x => x.name === 'Carlo Diaz');
  const ticketsFor = async filter => M.MaintenanceTicket.countDocuments(filter);

  await t.test('historical seeded tickets keep their original reporters', async () => {
    const by = Object.fromEntries((await state(sup)).tickets.map(x => [x.ticketNo, x.reportedBy]));
    assert.deepEqual([by['WO-1001'], by['WO-1002'], by['WO-1003'], by['WO-1004'], by['WO-1005']], ['Ana Cruz', 'Ana Cruz', 'Joy Ramos', 'Mika Ong', 'Ana Cruz']);
  });

  await t.test('only housekeepers and the supervisor can create tickets', async () => {
    const body = { roomNumber: '103', category: 'Electrical', description: 'Socket sparks when used.' };
    for (const c of [fd, mt, mgr]) assert.equal((await c.post('/api/maintenance', body)).status, 403);
  });

  await t.test('supervisor creates a ticket; reporter is the supervisor even if the body claims otherwise', async () => {
    const r = await sup.post('/api/maintenance', { roomNumber: '103', category: 'Electrical', item: 'Wall socket', description: 'Wall socket sparks when a plug is inserted.', notes: 'Found during room inspection', priority: 'High', clientRequestId: 'sup-ticket-0001', reportedBy: ana.id, reportedByName: 'Ana Cruz', reportedById: ana.id });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.data.reportedBy, 'Liza Mendoza'); assert.equal(r.data.source, 'supervisor'); assert.equal(r.data.stage, 'assessment');
    assert.equal(r.data.item, 'Wall socket'); assert.equal(r.data.suggestedPriority, 'High'); assert.equal(r.data.priority, null);
    const doc = await M.MaintenanceTicket.findById(r.data.id);
    const liza = await M.User.findOne({ staffId: '3344' });
    assert.equal(String(doc.reportedBy), String(liza._id));
    const again = await sup.post('/api/maintenance', { roomNumber: '103', category: 'Electrical', item: 'Wall socket', description: 'Wall socket sparks when a plug is inserted.', clientRequestId: 'sup-ticket-0001' });
    assert.equal(again.data.id, r.data.id, 'retry returns the same ticket');
    assert.ok((await sup.get('/api/maintenance')).data.some(x => x.id === r.data.id), 'supervisor sees it');
    assert.equal((await mt.get('/api/maintenance')).data.find(x => x.id === r.data.id).stage, 'assessment', 'maintenance sees it, not forwarded yet');
    assert.equal((await mt.post(`/api/maintenance/${r.data.id}/updates`, { status: 'Accepted', availability: 'Keep room offline', eta: '2030-01-01T10:00', notes: 'early' })).status, 403);
    assert.equal((await sup.post(`/api/maintenance/${r.data.id}/updates`, { status: 'Repair in progress', availability: 'Keep room offline', eta: '2030-01-01T10:00', notes: 'x' })).status, 403, 'supervisor cannot do technician updates');
    const as = await sup.post(`/api/maintenance/${r.data.id}/assess`, { priority: 'High', impact: 'Room can stay in use', technicianId: carlo.id });
    assert.equal(as.status, 200); assert.equal(as.data.reportedBy, 'Liza Mendoza', 'assessment keeps the reporter');
    const seen = (await mt.get('/api/maintenance')).data.find(x => x.id === r.data.id);
    assert.ok(seen); assert.equal(seen.reportedBy, 'Liza Mendoza');
  });

  await t.test('housekeeper reports directly; cannot open or manage the maintenance module', async () => {
    const r = await hk.post('/api/maintenance', { roomNumber: '103', category: 'Furniture / Fixture', item: 'Wardrobe door', description: 'Wardrobe door hinge is loose.', clientRequestId: 'hk-ticket-0001', reportedByName: 'Liza Mendoza' });
    assert.equal(r.status, 201); assert.equal(r.data.reportedBy, 'Ana Cruz'); assert.equal(r.data.source, 'report');
    assert.equal((await hk.get('/api/maintenance')).status, 403);
    assert.equal((await hk.get(`/api/maintenance/${r.data.id}`)).status, 403);
    assert.equal((await hk.post(`/api/maintenance/${r.data.id}/assess`, { priority: 'Low', impact: 'Room can stay in use', technicianId: carlo.id })).status, 403);
    assert.equal((await hk.post(`/api/maintenance/${r.data.id}/updates`, { status: 'Accepted', availability: 'Keep room offline', eta: '2030-01-01T10:00', notes: 'x' })).status, 403);
  });

  await t.test('submitting a room with no damage creates no ticket', async () => {
    const task = (await state(hk)).tasks.find(x => x.room === '204' && x.status === 'In Progress');
    const before = await ticketsFor({});
    const bad = await hk.post(`/api/housekeeping/tasks/${task.id}/submit`, { damages: [{ category: 'Plumbing', description: 'Leaking pipe under sink.' }] });
    assert.equal(bad.status, 400, 'a damage item needs the item name');
    assert.equal((await M.HousekeepingTask.findById(task.id)).status, 'In Progress', 'a rejected report leaves the task unchanged');
    const ok = await hk.post(`/api/housekeeping/tasks/${task.id}/submit`, {});
    assert.equal(ok.status, 200); assert.equal(ok.data.status, 'Ready for Inspection'); assert.deepEqual(ok.data.tickets, []);
    assert.equal(await ticketsFor({}), before);
    assert.equal(await ticketsFor({ task: task.id }), 0);
    // WO-1002 (Room 204) is still awaiting assessment, so approval must wait for it.
    const ap = await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'approve', checklist: [true, true, true, true, true] });
    assert.equal(ap.status, 409); assert.equal(ap.error.code, 'ASSESSMENT_PENDING');
  });

  let faucetId;
  await t.test('damage reported on submit creates one linked ticket per item, without duplicates', async () => {
    const task = (await state(hk)).tasks.find(x => x.room === '301' && x.status === 'Assigned');
    assert.equal((await hk.post(`/api/housekeeping/tasks/${task.id}/start`)).status, 200);
    const damages = [{ item: 'Bathroom faucet', category: 'Plumbing', description: 'Loose bathroom faucet requiring maintenance assessment.', priority: 'Medium', notes: 'Drips when closed', reportedBy: joy.id }];
    assert.equal((await hk2.post(`/api/housekeeping/tasks/${task.id}/submit`, { damages })).status, 403, 'only the assigned housekeeper');
    const sub = await hk.post(`/api/housekeeping/tasks/${task.id}/submit`, { damages });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));
    assert.equal(sub.data.status, 'Ready for Inspection'); assert.equal(sub.data.tickets.length, 1);
    const tk = sub.data.tickets[0]; faucetId = tk.id;
    assert.equal(tk.room, '301'); assert.equal(tk.taskId, task.id); assert.equal(tk.source, 'cleaning');
    assert.equal(tk.reportedBy, 'Ana Cruz'); assert.equal(tk.reportedById, ana.id); assert.equal(tk.item, 'Bathroom faucet'); assert.equal(tk.stage, 'assessment');
    const retry = await hk.post(`/api/housekeeping/tasks/${task.id}/submit`, { damages });
    assert.equal(retry.status, 409); assert.equal(await ticketsFor({ task: task.id }), 1, 'retry does not create another ticket');
    // the supervisor sees it; maintenance sees it as awaiting assessment; approval waits
    assert.ok((await sup.get('/api/maintenance')).data.some(x => x.id === faucetId));
    assert.equal((await mt.get('/api/maintenance')).data.find(x => x.id === faucetId).stage, 'assessment');
    const ap = await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'approve', checklist: [true, true, true, true, true] });
    assert.equal(ap.status, 409); assert.equal(ap.error.code, 'ASSESSMENT_PENDING');
    assert.notEqual((await room(fd, '301')).status, 'available');
    // returned for recleaning, then re-submitted: the same item is not reported twice, a new item is
    assert.equal((await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'reclean', note: 'Mirror streaks' })).status, 200);
    const again = await hk.post(`/api/housekeeping/tasks/${task.id}/submit`, { damages: [
      { item: 'bathroom FAUCET', category: 'Plumbing', description: 'Still loose after cleaning.' },
      { item: 'Bedside lamp', category: 'Electrical', description: 'Bedside lamp does not switch on.' }
    ] });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.data.tickets[0].id, faucetId, 'existing open ticket reused');
    assert.equal(await ticketsFor({ task: task.id }), 2);
    const lamp = again.data.tickets[1];
    // supervisor assesses both, then approval goes through
    assert.equal((await sup.post(`/api/maintenance/${faucetId}/assess`, { priority: 'Medium', impact: 'Room must be taken offline', technicianId: carlo.id })).status, 200);
    assert.equal((await sup.post(`/api/maintenance/${lamp.id}/assess`, { priority: 'Low', impact: 'Room can stay in use', technicianId: carlo.id })).status, 200);
    const ok = await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'approve', checklist: [true, true, true, true, true] });
    assert.equal(ok.status, 200); assert.equal(ok.data.roomStatus, 'maintenance', 'room held for maintenance is not made available');
    assert.equal((await room(fd, '301')).status, 'maintenance');
  });

  await t.test('maintenance processes the same ticket; every role sees the same status and reporter', async () => {
    const seenByMt = (await mt.get('/api/maintenance')).data.find(x => x.id === faucetId);
    assert.ok(seenByMt); assert.equal(seenByMt.reportedBy, 'Ana Cruz'); assert.equal(seenByMt.room, '301');
    const up = await mt.post(`/api/maintenance/${faucetId}/updates`, { status: 'Repair in progress', availability: 'Keep room offline', eta: '2030-01-01T10:00', notes: 'Tightening the faucet base' });
    assert.equal(up.status, 200);
    for (const c of [sup, mgr, mt]) {
      const x = (await state(c)).tickets.find(k => k.id === faucetId);
      assert.equal(x.status, 'Repair in progress'); assert.equal(x.reportedBy, 'Ana Cruz');
    }
    const res = await mt.post(`/api/maintenance/${faucetId}/updates`, { status: 'Resolved', availability: 'Return to available', eta: '2030-01-01T10:00', notes: 'Faucet re-seated and tested' });
    assert.equal(res.status, 200); assert.equal(res.data.stage, 'resolved'); assert.equal(res.data.reportedBy, 'Ana Cruz');
    assert.equal(res.data.history[0].who, 'Ana Cruz', 'original report stays first in the history');
    assert.equal((await room(fd, '301')).status, 'available');
  });

  await t.test('if a ticket cannot be created, the task is not submitted; a retry is safe', async () => {
    const task = (await state(hk2)).tasks.find(x => x.room === '102' && x.status === 'Assigned');
    assert.equal((await hk2.post(`/api/housekeeping/tasks/${task.id}/start`)).status, 200);
    // Force the next work order number to clash so creating the ticket fails mid-request.
    const ctr = await M.Counter.findById('ticket');
    const next = `WO-${Math.max(1006, (ctr ? ctr.seq : 0) + 1)}`;
    const rm = await M.Room.findOne({ number: '102' });
    const blocker = await M.MaintenanceTicket.create({ ticketNo: next, room: rm._id, roomNumber: '102', category: 'Other', issue: 'Blocker', stage: 'resolved', status: 'Resolved' });
    const damages = [{ item: 'Desk lamp', category: 'Electrical', description: 'Desk lamp flickers constantly.' }];
    const fail = await hk2.post(`/api/housekeeping/tasks/${task.id}/submit`, { damages });
    assert.ok(fail.status >= 400, `expected an error, got ${fail.status}`);
    assert.equal((await M.HousekeepingTask.findById(task.id)).status, 'In Progress', 'task not marked Ready for Inspection');
    assert.equal(await ticketsFor({ task: task.id }), 0, 'no partial ticket');
    await M.MaintenanceTicket.deleteOne({ _id: blocker._id });
    const ok = await hk2.post(`/api/housekeeping/tasks/${task.id}/submit`, { damages });
    assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.data.tickets.length, 1);
    assert.equal(ok.data.tickets[0].reportedBy, 'Joy Ramos');
    assert.equal(await ticketsFor({ task: task.id }), 1);
  });

  await t.test('supervisor reports damage during the cleaning inspection, then assesses and approves', async () => {
    const task = (await state(sup)).tasks.find(x => x.room === '202' && x.status === 'Ready for Inspection');
    const url = `/api/housekeeping/tasks/${task.id}/damage`;
    const shower = { item: 'Shower head', category: 'Plumbing', description: 'Shower head is cracked and sprays sideways.', notes: 'Seen during inspection', reportedBy: ana.id };
    for (const c of [hk, hk2, fd, mt, mgr]) assert.equal((await c.post(url, { damages: [shower] })).status, 403);
    assert.equal((await sup.post(url, { damages: [] })).status, 400, 'at least one item');
    const r = await sup.post(url, { damages: [shower] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const k = r.data.tickets[0];
    assert.equal(k.reportedBy, 'Liza Mendoza'); assert.equal(k.source, 'inspection'); assert.equal(k.taskId, task.id); assert.equal(k.stage, 'assessment'); assert.equal(k.room, '202');
    assert.equal(r.data.status, 'Ready for Inspection', 'the task itself does not change');
    assert.equal((await sup.post(url, { damages: [shower] })).data.tickets[0].id, k.id, 'retry returns the same ticket');
    const lamp = await sup.post(url, { damages: [{ item: 'Reading lamp', category: 'Electrical', description: 'Reading lamp flickers.' }] });
    assert.notEqual(lamp.data.tickets[0].id, k.id, 'a different item in the same inspection gets its own ticket');
    assert.equal(await ticketsFor({ task: task.id }), 2);
    const ap = await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'approve', checklist: [true, true, true, true, true] });
    assert.equal(ap.status, 409); assert.equal(ap.error.code, 'ASSESSMENT_PENDING');
    for (const id of [k.id, lamp.data.tickets[0].id])
      assert.equal((await sup.post(`/api/maintenance/${id}/assess`, { priority: 'Low', impact: 'Room can stay in use', technicianId: carlo.id })).status, 200);
    const ok = await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'approve', checklist: [true, true, true, true, true] });
    assert.equal(ok.status, 200);
    assert.equal((await mt.get('/api/maintenance')).data.find(x => x.id === k.id).reportedBy, 'Liza Mendoza');
    assert.equal((await sup.post(url, { damages: [shower] })).status, 409, 'only while the room is waiting for inspection');
  });

  await t.test('checkout inspection: damage goes to maintenance once, with an optional guest charge', async () => {
    assert.equal((await fd.post('/api/reservations/SSR-0719/checkout/start', { method: 'Cash', amount: 0 })).status, 200);
    const st = await room(hk, '206');
    const body = {
      checklist: [false, true, false, true, true, true],
      findings: [{ category: 'Missing Item', item: 'Bath towel', qty: 1, cost: 150 }],
      damages: [
        { item: 'Bathroom mirror', category: 'Furniture / Fixture', description: 'Mirror cracked across the middle.', charge: 850, reportedBy: joy.id },
        { item: 'Aircon', category: 'Air-conditioning', description: 'Aircon blows warm air.', priority: 'High' }
      ]
    };
    const r = await hk.post(`/api/inspections/${st.stay.inspectionId}/submit`, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.data.settlement.damages, 1000, 'only the charged damage and the towel come out of the deposit');
    assert.equal(r.data.incidents.length, 2);
    const mirrorInc = r.data.incidents.find(i => i.item === 'Bathroom mirror');
    assert.equal(mirrorInc.category, 'Damaged Item'); assert.equal(mirrorInc.cost, 850);
    assert.equal(r.data.tickets.length, 2);
    const [mirror, aircon] = r.data.tickets;
    assert.equal(mirror.source, 'checkout'); assert.equal(mirror.room, '206'); assert.equal(mirror.reportedBy, 'Ana Cruz');
    assert.equal(mirror.incidentRef, mirrorInc._id, 'work order linked to the guest charge');
    assert.equal(aircon.incidentRef, null, 'not charged to the guest');
    assert.equal(aircon.suggestedPriority, 'High'); assert.equal(aircon.stage, 'assessment');
    assert.equal((await hk.post(`/api/inspections/${st.stay.inspectionId}/submit`, body)).status, 409);
    assert.equal(await ticketsFor({ roomNumber: '206', source: 'checkout' }), 2, 'no duplicates on retry');
    // aircon must go offline: the guest is still in the room, so the hold applies after cleaning
    assert.equal((await sup.post(`/api/maintenance/${aircon.id}/assess`, { priority: 'High', impact: 'Room must be taken offline', technicianId: carlo.id })).status, 200);
    assert.equal((await sup.post(`/api/maintenance/${mirror.id}/assess`, { priority: 'Medium', impact: 'Room can stay in use', technicianId: carlo.id })).status, 200);
    assert.equal((await fd.post('/api/reservations/SSR-0719/checkout/complete', { method: 'Cash', amount: 0 })).status, 200);
    const task = (await state(sup)).tasks.find(x => x.room === '206' && x.kind !== 'inspection' && x.status !== 'Completed');
    assert.equal((await sup.patch(`/api/housekeeping/tasks/${task.id}/assign`, { assigneeId: ana.id })).status, 200);
    assert.equal((await hk.post(`/api/housekeeping/tasks/${task.id}/start`)).status, 200);
    assert.equal((await hk.post(`/api/housekeeping/tasks/${task.id}/submit`, {})).status, 200);
    const ok = await sup.post(`/api/housekeeping/tasks/${task.id}/review`, { decision: 'approve', checklist: [true, true, true, true, true] });
    assert.equal(ok.status, 200); assert.equal(ok.data.roomStatus, 'maintenance', 'cleaned room is held for the offline work order');
    assert.equal((await room(fd, '206')).status, 'maintenance');
  });

  await t.test('a ticket with no recorded reporter shows "Unknown", not a guessed name', async () => {
    const rm = await M.Room.findOne({ number: '103' });
    const legacy = await M.MaintenanceTicket.create({ ticketNo: 'WO-LEGACY-1', room: rm._id, roomNumber: '103', category: 'Other', issue: 'Legacy ticket', status: 'Awaiting assessment', stage: 'assessment' });
    const x = (await sup.get(`/api/maintenance/${legacy._id}`)).data;
    assert.equal(x.reportedBy, 'Unknown');
    await M.MaintenanceTicket.deleteOne({ _id: legacy._id });
  });
});

/* ---------------- TEST O: automatic maintenance tickets on every damage-reporting path ---------------- */
// The ten scenarios of the "automatic maintenance ticket creation" requirement. Each one checks
// the work order in MongoDB (not only the API reply): room, reporter from the session, the
// task or inspection it came from, that maintenance can see and process it, and no duplicates.
test('O. automatic maintenance tickets: both roles, both inspection types, no duplicates', async t => {
  const s0 = await state(sup);
  const ana = s0.meta.housekeepers.find(h => h.name === 'Ana Cruz');
  const joy = s0.meta.housekeepers.find(h => h.name === 'Joy Ramos');
  const carlo = s0.meta.technicians.find(x => x.name === 'Carlo Diaz');
  const ids = Object.fromEntries((await M.User.find({ staffId: { $in: ['2211', '2212', '3344'] } })).map(u => [u.staffId, String(u._id)]));
  const ANA = ids['2211'], JOY = ids['2212'], LIZA = ids['3344'];
  const count = f => M.MaintenanceTicket.countDocuments(f);
  const doc = id => M.MaintenanceTicket.findById(id);
  const merges = d => d.history.filter(h => /^Also reported/.test(h.what));
  // Maintenance sees the work order (read-only while it awaits assessment), then works on it once assessed.
  async function maintenanceSees(id) {
    const listed = (await mt.get('/api/maintenance')).data.find(x => x.id === id);
    assert.ok(listed, 'listed for maintenance staff');
    assert.equal((await mt.get(`/api/maintenance/${id}`)).status, 200);
    return listed;
  }
  async function assessAndProcess(id, availability = 'Keep room offline', status = 'Repair in progress') {
    assert.equal((await sup.post(`/api/maintenance/${id}/assess`, { priority: 'Medium', impact: 'Room can stay in use', technicianId: carlo.id })).status, 200);
    const up = await mt.post(`/api/maintenance/${id}/updates`, { status, availability, eta: '2030-01-01T10:00', notes: 'Working on it' });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    return up.data;
  }

  let task303, faucet;
  await t.test('1. housekeeper reports damage when submitting a cleaned room (cleaning inspection)', async () => {
    const mk = await sup.post('/api/housekeeping/tasks', { roomNumber: '303', assigneeId: ana.id, type: 'Deep cleaning', priority: 'Normal' });
    assert.equal(mk.status, 201, JSON.stringify(mk.body)); task303 = mk.data.id;
    assert.equal((await hk.post(`/api/housekeeping/tasks/${task303}/start`)).status, 200);
    const sub = await hk.post(`/api/housekeeping/tasks/${task303}/submit`, { damages: [
      { item: 'Bathroom faucet', category: 'Plumbing', description: 'Faucet base is loose and wobbles.', priority: 'Medium', reportedBy: joy.id, reportedByName: 'Joy Ramos' }
    ] });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));
    assert.equal(sub.data.status, 'Ready for Inspection');
    assert.equal(sub.data.tickets.length, 1); assert.equal(sub.data.tickets[0].reused, false);
    faucet = sub.data.tickets[0].id;
    const d = await doc(faucet);
    assert.ok(d, 'saved in MongoDB');
    assert.equal(d.roomNumber, '303'); assert.equal(d.item, 'Bathroom faucet'); assert.match(d.issue, /Bathroom faucet/);
    assert.equal(String(d.reportedBy), ANA, 'reporter is the signed-in housekeeper, not the name in the body'); assert.equal(d.reportedByName, 'Ana Cruz');
    assert.equal(String(d.task), task303); assert.equal(d.source, 'cleaning'); assert.equal(d.inspectionRound, 0);
    assert.equal(d.stage, 'assessment'); assert.equal(d.status, 'Awaiting assessment');
    assert.equal((await maintenanceSees(faucet)).stage, 'assessment');
    assert.equal((await mt.post(`/api/maintenance/${faucet}/updates`, { status: 'Accepted', availability: 'Keep room offline', eta: '2030-01-01T10:00', notes: 'too early' })).status, 403, 'not workable before assessment');
    assert.notEqual((await room(fd, '303')).status, 'maintenance', 'reporting alone does not take the room offline');
  });

  await t.test('8. supervisor confirms the issue the housekeeper reported: the same work order is reused', async () => {
    const url = `/api/housekeeping/tasks/${task303}/damage`;
    const body = { damages: [{ item: 'Faucet', category: 'Plumbing', description: 'Confirmed: faucet is loose at the base.', reportedBy: ana.id }] };
    const r = await sup.post(url, body);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.data.tickets.length, 1); assert.equal(r.data.tickets[0].id, faucet); assert.equal(r.data.tickets[0].reused, true);
    assert.equal(await count({ roomNumber: '303' }), 1, 'no second ticket for the same faucet');
    let d = await doc(faucet);
    assert.equal(String(d.reportedBy), ANA, 'original reporter kept'); assert.equal(d.history[0].byName, 'Ana Cruz', 'original history kept');
    assert.equal(merges(d).length, 1); assert.equal(merges(d)[0].byName, 'Liza Mendoza'); assert.match(merges(d)[0].what, /cleaning inspection/);
    // a retried request does not add the report twice
    assert.equal((await sup.post(url, body)).data.tickets[0].id, faucet);
    d = await doc(faucet); assert.equal(merges(d).length, 1, 'retry is idempotent');
    // wording the matcher would not join, but the supervisor picked the open work order explicitly
    const pick = await sup.post(url, { damages: [{ item: 'Sink tap', category: 'Plumbing', description: 'Same leak seen from the sink side.', existingTicketId: faucet }] });
    assert.equal(pick.data.tickets[0].id, faucet); assert.equal(pick.data.tickets[0].reused, true);
    assert.equal(await count({ roomNumber: '303' }), 1);
  });

  let rod, drain;
  await t.test('2 + 10. supervisor reports other damage in the same inspection: separate work orders', async () => {
    const r = await sup.post(`/api/housekeeping/tasks/${task303}/damage`, { damages: [
      { item: 'Curtain rod', category: 'Furniture / Fixture', description: 'Curtain rod came off the wall bracket.' },
      { item: 'Bathroom drain', category: 'Plumbing', description: 'Shower drain is clogged and slow.' }
    ] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    [rod, drain] = r.data.tickets.map(x => x.id);
    assert.ok(r.data.tickets.every(x => !x.reused)); assert.ok(rod !== faucet && drain !== faucet && rod !== drain, 'different items stay separate');
    assert.equal(await count({ roomNumber: '303' }), 3);
    for (const id of [rod, drain]) {
      const d = await doc(id);
      assert.equal(String(d.reportedBy), LIZA); assert.equal(d.roomNumber, '303'); assert.equal(String(d.task), task303);
      assert.equal(d.source, 'inspection'); assert.equal(d.inspectionRound, 0); assert.equal(d.stage, 'assessment');
      await maintenanceSees(id);
    }
  });

  await t.test('5 (cleaning). an unticked damage check is accepted once the damage is reported; re-reporting reuses', async () => {
    const back = await sup.post(`/api/housekeeping/tasks/${task303}/review`, { decision: 'reclean', checklist: [true, true, true, true, false], note: 'Wipe the bathroom again' });
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const tk = await M.HousekeepingTask.findById(task303);
    assert.equal(tk.inspections[0].checklist[4].repair, 'reported');
    const again = await hk.post(`/api/housekeeping/tasks/${task303}/submit`, { damages: [{ item: 'bathroom FAUCET', category: 'Plumbing', description: 'Still loose after recleaning.' }] });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.data.tickets[0].id, faucet); assert.equal(again.data.tickets[0].reused, true);
    assert.equal(await count({ roomNumber: '303' }), 3);
    // all three assessed and processed through the normal maintenance workflow; then the room is approved
    for (const id of [faucet, rod, drain]) assert.equal((await sup.post(`/api/maintenance/${id}/assess`, { priority: 'Low', impact: 'Room can stay in use', technicianId: carlo.id })).status, 200);
    const ok = await sup.post(`/api/housekeeping/tasks/${task303}/review`, { decision: 'approve', checklist: [true, true, true, true, true] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.data.roomStatus, 'available');
    const done = await mt.post(`/api/maintenance/${faucet}/updates`, { status: 'Resolved', availability: 'Return to available', eta: '2030-01-01T10:00', notes: 'Faucet tightened and tested' });
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.data.stage, 'resolved'); assert.equal(done.data.reportedBy, 'Ana Cruz');
  });

  await t.test('7. no damage reported: no work order (and an unticked damage check must be confirmed first)', async () => {
    const before = await count({});
    const mk = await sup.post('/api/housekeeping/tasks', { roomNumber: '105', assigneeId: joy.id, type: 'Recleaning', priority: 'Normal' });
    assert.equal(mk.status, 201, JSON.stringify(mk.body));
    const id = mk.data.id;
    assert.equal((await hk2.post(`/api/housekeeping/tasks/${id}/start`)).status, 200);
    const sub = await hk2.post(`/api/housekeeping/tasks/${id}/submit`, {});
    assert.equal(sub.status, 200); assert.deepEqual(sub.data.tickets, []);
    const unconfirmed = await sup.post(`/api/housekeeping/tasks/${id}/review`, { decision: 'reclean', checklist: [true, true, true, true, false] });
    assert.equal(unconfirmed.status, 422); assert.equal(unconfirmed.error.code, 'REPAIR_CONFIRMATION_REQUIRED');
    assert.deepEqual(unconfirmed.error.details.checks, ['No damage or maintenance issues']);
    assert.equal((await M.HousekeepingTask.findById(id)).status, 'Ready for Inspection', 'nothing changed');
    const ok = await sup.post(`/api/housekeeping/tasks/${id}/review`, { decision: 'reclean', checklist: [true, true, true, true, false], noRepairNeeded: ['No damage or maintenance issues'], note: 'Only a stain' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await M.HousekeepingTask.findById(id)).inspections[0].checklist[4].repair, 'not needed');
    assert.equal((await sup.post(`/api/housekeeping/tasks/${id}/review`, { decision: 'reclean', checklist: [true, true, true, false, true] })).status, 409, 'other unticked items need no confirmation (task already returned)');
    assert.equal((await hk2.post(`/api/housekeeping/tasks/${id}/submit`, {})).status, 200);
    assert.equal((await sup.post(`/api/housekeeping/tasks/${id}/review`, { decision: 'approve', checklist: [true, true, true, true, true] })).status, 200);
    // checkout inspection with nothing broken: missing items are charges, not maintenance work
    const res = (await fd.get('/api/reservations/SSR-0718')).data;
    const co = await fd.post('/api/reservations/SSR-0718/checkout/start', { method: 'Cash', amount: res.total - res.paid });
    assert.equal(co.status, 200, JSON.stringify(co.body));
    const st = await room(hk2, '203');
    const ins = await hk2.post(`/api/inspections/${st.stay.inspectionId}/submit`, { checklist: [true, true, true, true, false, true], findings: [{ category: 'Missing Item', item: 'Bath towel', qty: 1, cost: 150 }] });
    assert.equal(ins.status, 200, JSON.stringify(ins.body)); assert.deepEqual(ins.data.tickets, []); assert.equal(ins.data.incidents.length, 1);
    assert.equal(await count({}), before, 'no work order was created');
  });

  let aircon;
  await t.test('9 (setup). an issue reported directly before checkout', async () => {
    const r = await hk2.post('/api/maintenance', { roomNumber: '304', category: 'Air-conditioning', item: 'Aircon', description: 'Aircon is not cooling the room.', clientRequestId: 'o-aircon-0001' });
    assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.data.reused, false);
    aircon = r.data.id;
    const same = await hk2.post('/api/maintenance', { roomNumber: '304', category: 'Air-conditioning', item: 'Air-conditioning', description: 'Room is warm, air-conditioning weak.' });
    assert.equal(same.status, 200); assert.equal(same.data.id, aircon); assert.equal(same.data.reused, true);
    assert.equal(await count({ roomNumber: '304' }), 1);
  });

  let lock;
  await t.test('3 + 5 + 6 + 9. housekeeper checkout inspection: equipment check, Other Incident repair, same issue reused', async () => {
    assert.equal((await fd.post('/api/reservations/SSR-0715/checkout/start', { method: 'Cash', amount: 0 })).status, 200);
    const st = await room(hk, '304'); const inspId = st.stay.inspectionId;
    const url = `/api/inspections/${inspId}/submit`;
    // 5: unticking "TV, aircon and appliances working" alone does not create a ticket; staff must say whether it needs repair
    const bare = await hk.post(url, { checklist: [true, true, false, true, true, true] });
    assert.equal(bare.status, 422); assert.equal(bare.error.code, 'REPAIR_CONFIRMATION_REQUIRED');
    assert.deepEqual(bare.error.details.checks, ['TV, aircon and appliances working']);
    assert.equal(await count({ roomNumber: '304' }), 1); assert.equal((await M.Inspection.findById(inspId)).status, 'Pending');
    // a missing item cannot be sent to maintenance
    assert.equal((await hk.post(url, { findings: [{ category: 'Missing Item', item: 'Hair dryer', qty: 1, cost: 900, repair: { category: 'Appliance' } }] })).status, 400);
    const r = await hk.post(url, {
      checklist: [true, false, false, true, true, true],
      noRepairNeeded: ['Bathroom fittings intact'],
      damages: [{ item: 'Air-con unit', category: 'Air-conditioning', description: 'Air-con unit blows warm air only.', check: 'TV, aircon and appliances working', reportedBy: joy.id }],
      findings: [
        { category: 'Other Incident', item: 'Balcony door lock', description: 'Guest forced the balcony door; the lock no longer latches.', qty: 1, cost: 0, repair: { category: 'Furniture / Fixture', priority: 'High' } },
        { category: 'Other Incident', item: 'Noise complaint', description: 'Loud party reported by neighbours.', qty: 1, cost: 500 },
        { category: 'Missing Item', item: 'Bath towel', qty: 1, cost: 150 }
      ]
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.data.incidents.length, 3);
    assert.equal(r.data.tickets.length, 2, 'aircon (reused) and the lock; the noise complaint and the towel are not maintenance work');
    const ac = r.data.tickets.find(x => x.id === aircon); lock = r.data.tickets.find(x => x.id !== aircon).id;
    assert.ok(ac && ac.reused, '9: the open aircon ticket is reused');
    assert.equal(await count({ roomNumber: '304' }), 2);
    let d = await doc(aircon);
    assert.equal(String(d.reportedBy), JOY, 'original reporter kept'); assert.equal(d.source, 'report');
    assert.equal(merges(d).length, 2); assert.match(merges(d)[1].what, /checkout inspection \(Room 304, booking SSR-0715\)/); assert.equal(merges(d)[1].byName, 'Ana Cruz');
    assert.equal(String(d.inspection), inspId, 'a missing inspection link is filled in; nothing else is overwritten');
    d = await doc(lock);
    const lockInc = r.data.incidents.find(i => i.item === 'Balcony door lock');
    assert.equal(d.roomNumber, '304'); assert.equal(d.item, 'Balcony door lock'); assert.equal(d.category, 'Furniture / Fixture'); assert.equal(d.suggestedPriority, 'High');
    assert.equal(String(d.reportedBy), ANA); assert.equal(d.source, 'checkout');
    assert.equal(String(d.inspection), inspId, 'linked to the checkout inspection'); assert.equal(String(d.incident), lockInc._id, 'linked to the incident');
    const hkTask = await M.HousekeepingTask.findOne({ inspection: inspId }); assert.equal(String(d.task), String(hkTask._id));
    const saved = await M.Inspection.findById(inspId);
    assert.equal(saved.checklist[1].repair, 'not needed'); assert.equal(saved.checklist[2].repair, 'reported');
    assert.equal((await hk.post(url, {})).status, 409); assert.equal(await count({ roomNumber: '304' }), 2, 'no duplicates on retry');
    // maintenance sees both and processes them (the guest is still in the room, so the room is unchanged)
    await maintenanceSees(lock); await maintenanceSees(aircon);
    assert.equal((await assessAndProcess(lock)).status, 'Repair in progress');
    assert.equal((await assessAndProcess(aircon)).status, 'Repair in progress');
    assert.equal((await room(fd, '304')).status, 'occupied');
  });

  await t.test('4. supervisor checkout inspection: damage with a guest charge becomes a work order', async () => {
    assert.equal((await fd.post('/api/reservations/SSR-0713/checkout/start', { method: 'Cash', amount: 0 })).status, 200);
    const st = await room(sup, '305'); const inspId = st.stay.inspectionId;
    const before = await count({ roomNumber: '305' });
    const r = await sup.post(`/api/inspections/${inspId}/submit`, {
      checklist: [false, true, true, true, true, true],
      damages: [{ item: 'Desk chair', category: 'Furniture / Fixture', description: 'Desk chair leg is cracked.', charge: 400, check: 'Walls, furniture and fixtures undamaged', reportedBy: ana.id }]
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.data.tickets.length, 1); assert.equal(await count({ roomNumber: '305' }), before + 1);
    const chairInc = r.data.incidents.find(i => i.item === 'Desk chair');
    assert.equal(chairInc.category, 'Damaged Item'); assert.equal(chairInc.cost, 400);
    const d = await doc(r.data.tickets[0].id);
    assert.equal(String(d.reportedBy), LIZA); assert.equal(d.reportedByName, 'Liza Mendoza'); assert.equal(d.roomNumber, '305');
    assert.equal(String(d.inspection), inspId); assert.equal(String(d.incident), chairInc._id); assert.equal(d.source, 'checkout'); assert.equal(d.stage, 'assessment');
    await maintenanceSees(String(d._id));
    assert.equal((await assessAndProcess(String(d._id))).reportedBy, 'Liza Mendoza');
  });

  await t.test('simultaneous reports of the same issue from different staff create one work order', { skip: !require('../src/config/db').supportsTransactions() && 'needs MongoDB transactions (Atlas)' }, async () => {
    const before = await count({ roomNumber: '205' });
    const reqs = [];
    for (let i = 0; i < 4; i++) for (const [c, item] of [[hk, 'Wardrobe hinge'], [hk2, 'wardrobe HINGE'], [sup, 'Hinge']])
      reqs.push(c.post('/api/maintenance', { roomNumber: '205', category: 'Furniture / Fixture', item, description: 'Wardrobe door hinge is loose.' }));
    const res = await Promise.all(reqs);
    assert.ok(res.every(r => r.status === 200 || r.status === 201), res.map(r => r.status).join(','));
    assert.equal(await count({ roomNumber: '205' }), before + 1, 'one work order, not twelve');
    assert.equal(res.filter(r => r.status === 201).length, 1);
    assert.equal(new Set(res.map(r => r.data.id)).size, 1);
    const d = await doc(res[0].data.id);
    assert.equal(merges(d).length, 11, 'every other report is in its history');
    assert.equal(JSON.stringify(d.toJSON()).includes('mergedKeys'), false, 'internal keys are not sent to the browser');
  });

  await t.test('matching keeps unrelated items apart and joins reworded ones', () => {
    const { sameIssue } = require('../src/services/maintenanceService');
    const tk = (item, category = 'Plumbing', issue = item) => ({ item, issue, category });
    const same = (item, t, category = t.category, description = '') => sameIssue({ item, category, description }, t);
    assert.ok(same('Faucet', tk('Bathroom faucet'))); assert.ok(same('Bathroom tap', tk('Bathroom faucet')));
    assert.ok(same('AC', tk('Aircon', 'Air-conditioning'))); assert.ok(same('Air-con unit', tk('Aircon', 'Air-conditioning')));
    assert.ok(same('Lamp', tk('Bedside lamp', 'Electrical')));
    assert.ok(!same('Bathroom drain', tk('Bathroom faucet'))); assert.ok(!same('Reading lamp', tk('Bedside lamp', 'Electrical')));
    assert.ok(!same('Bathroom', tk('Bathroom faucet')), 'a location alone is not an issue');
    assert.ok(!same('Shower head', tk('Bathroom faucet')));
    assert.ok(!same('TV remote', tk('TV', 'Appliance')), 'a part of an appliance is a different item');
    assert.ok(!same('Door', tk('Balcony door lock', 'Furniture / Fixture'))); assert.ok(same('Lock', tk('Balcony door lock', 'Furniture / Fixture')));
    assert.ok(!same('Big mirror', tk('Small mirror', 'Furniture / Fixture')));
    // older tickets without an item name are matched by title and category
    assert.ok(same('Bathroom faucet', tk('', 'Plumbing', 'Loose bathroom faucet')));
    assert.ok(!same('Bathroom faucet', tk('', 'Plumbing', 'Loose bathroom faucet'), 'Furniture / Fixture'));
  });
});

/* ---------------- TEST P: technician room availability ---------------- */
test('P. technician room availability: "No change" leaves the room as it is', async () => {
  // Room 303 is empty and back in service after test O; its curtain-rod work order is assessed.
  const t = (await state(mt)).tickets.find(x => x.room === '303' && x.item === 'Curtain rod' && x.stage === 'assigned');
  assert.ok(t, 'assessed work order for Room 303');
  assert.equal((await room(fd, '303')).status, 'available');
  const up = (status, availability) => mt.post(`/api/maintenance/${t.id}/updates`, { status, availability, eta: '2030-01-01T10:00', notes: `${status} update` });
  assert.equal((await up('Diagnosis in progress', 'Sometimes')).status, 400, 'unknown availability option is rejected');
  assert.equal((await up('Diagnosis in progress', 'No change')).status, 200);
  assert.equal((await room(fd, '303')).status, 'available', 'a progress update with "No change" keeps the room in service');
  assert.equal((await up('Repair in progress', 'Keep room offline')).status, 200);
  assert.equal((await room(fd, '303')).status, 'maintenance', '"Keep room offline" still takes it offline');
  assert.equal((await up('Testing', 'No change')).status, 200);
  assert.equal((await room(fd, '303')).status, 'maintenance', '"No change" keeps an offline room offline');
  const done = await up('Resolved', 'Return to available');
  assert.equal(done.status, 200); assert.equal(done.data.stage, 'resolved'); assert.equal(done.data.reportedBy, 'Liza Mendoza');
  assert.equal((await room(fd, '303')).status, 'available');
  assert.equal(done.data.history.filter(h => / update$/.test(h.what)).length, 4, 'each update is in the history');
});

/* ---------------- TEST N: role permissions & session switching ---------------- */
test('N. role permissions match the page map; switching accounts does not leak', async t => {
  await t.test('page APIs answer only the roles that have the page', async () => {
    const roles = { frontdesk: fd, housekeeper: hk, supervisor: sup, maintenance: mt, manager: mgr };
    const routes = [
      ['/api/reservations', ['frontdesk', 'manager']],
      ['/api/housekeeping/tasks', ['housekeeper', 'supervisor', 'manager']],
      ['/api/maintenance', ['supervisor', 'maintenance', 'manager']],
      ['/api/inspections', ['frontdesk', 'housekeeper', 'supervisor', 'manager']],
      ['/api/incidents', ['frontdesk', 'supervisor', 'manager']],
      ['/api/guest-requests', ['frontdesk', 'housekeeper', 'supervisor', 'manager']],
      ['/api/inventory', ['housekeeper', 'supervisor', 'manager']],
      ['/api/transactions', ['frontdesk', 'manager']],
      ['/api/reports/summary?days=7', ['manager']]
    ];
    for (const [path, allowed] of routes) {
      for (const [role, c] of Object.entries(roles)) {
        const st = (await c.get(path)).status;
        assert.equal(st, allowed.includes(role) ? 200 : 403, `${role} ${path} → ${st}`);
      }
    }
    const meta = (await state(mgr)).meta.permissions;
    assert.deepEqual(meta.housekeeper.includes('maintenance'), false, 'housekeepers have no Maintenance page');
    assert.ok(meta.supervisor.includes('maintenance'));
  });
  await t.test('logging out and in as another role gives that role only', async () => {
    const c = client();
    await c.login('2211');
    assert.equal((await c.get('/api/auth/me')).data.user.role, 'housekeeper');
    assert.equal((await c.post('/api/auth/logout')).status, 200);
    assert.equal((await c.get('/api/state')).status, 401);
    await c.login('5566');
    const me = (await c.get('/api/state')).data.me;
    assert.equal(me.role, 'manager'); assert.equal(me.name, 'Marco Santos');
    assert.equal((await c.get('/api/reports/summary?days=30')).status, 200);
    assert.equal((await c.post('/api/maintenance', { roomNumber: '103', category: 'Other', description: 'Should be refused.' })).status, 403, 'no housekeeper rights carried over');
  });
});

/* ---------------- TEST F: lost & found ---------------- */
test('F. lost & found: log, claim, verified release (front desk only)', async () => {
  const c = await mt.post('/api/lost-and-found', { item: 'Silver ring', category: 'Jewelry / Accessories', location: 'Room 306', condition: 'Good condition', description: 'Thin silver band', foundAt: '2026-01-01T10:00', clientRequestId: 'lf-test-0001' });
  assert.equal(c.status, 201); assert.equal(c.data.status, 'Stored'); assert.equal(c.data.reporter, 'Carlo Diaz');
  const id = c.data.id;
  assert.equal((await hk.get(`/api/lost-and-found/${id}`)).data.item, 'Silver ring');
  assert.equal((await mt.post(`/api/lost-and-found/${id}/claim`, { claimantName: 'X' })).status, 403);
  assert.equal((await fd.post(`/api/lost-and-found/${id}/claim`, { claimantName: 'Maria Lopez' })).data.status, 'Claim pending');
  assert.equal((await hk.post(`/api/lost-and-found/${id}/release`, { ownershipVerified: true })).status, 403);
  assert.equal((await mgr.post(`/api/lost-and-found/${id}/release`, { ownershipVerified: true })).status, 403);
  assert.equal((await fd.post(`/api/lost-and-found/${id}/release`, { ownershipVerified: false })).status, 422);
  const rel = await fd.post(`/api/lost-and-found/${id}/release`, { ownershipVerified: true });
  assert.equal(rel.status, 200); assert.equal(rel.data.status, 'Released'); assert.equal(rel.data.releasedTo, 'Maria Lopez'); assert.equal(rel.data.releasedBy, 'Anne Reyes');
  assert.equal((await fd.post(`/api/lost-and-found/${id}/release`, { ownershipVerified: true })).status, 409);
  assert.equal((await fd.get('/api/lost-and-found/notanid')).status, 400);
});

/* ---------------- TEST G: inventory ---------------- */
test('G. inventory: view-only housekeepers, restock request, consistent stock + log', async () => {
  const items = (await hk.get('/api/inventory')).data;
  const soap = items.find(i => i.name === 'Soap sets');
  assert.equal((await fd.get('/api/inventory')).status, 403);
  assert.equal((await hk.post('/api/inventory/movements', { itemId: soap.id, movement: 'Stock received', qty: 99, reason: 'hack' })).status, 403);
  const rq = await hk.post('/api/inventory/restock-requests', { itemId: soap.id, note: 'Trolley empty' });
  assert.equal(rq.status, 201);
  assert.equal((await hk.post('/api/inventory/restock-requests', { itemId: soap.id })).status, 409);
  const mv = await sup.post('/api/inventory/movements', { itemId: soap.id, movement: 'Stock received', qty: 30, reason: 'Supplier delivery', restockRequestId: rq.data.id });
  assert.equal(mv.status, 201); assert.equal(mv.data.item.stock, soap.stock + 30);
  assert.equal(mv.data.log.stockBefore, soap.stock); assert.equal(mv.data.log.stockAfter, soap.stock + 30);
  assert.equal((await M.RestockRequest.findById(rq.data.id)).status, 'Handled');
  const retry = await sup.post('/api/inventory/movements', { itemId: soap.id, movement: 'Stock received', qty: 30, reason: 'Supplier delivery', restockRequestId: rq.data.id });
  assert.equal(retry.status, 409);
  assert.equal((await M.InventoryItem.findById(soap.id)).stock, soap.stock + 30, 'stock unchanged by rejected retry');
  const used = await mgr.post('/api/inventory/movements', { itemId: soap.id, movement: 'Stock used', qty: 1000, reason: 'Count error' });
  assert.equal(used.data.item.stock, 0, 'never below zero');
  assert.equal((await sup.post('/api/inventory/items', { name: 'soap SETS', category: 'Guest supplies', stock: 1, reorderLevel: 1 })).status, 409);
  assert.equal((await sup.post('/api/inventory/items', { name: 'Hand soap', category: 'Guest supplies', stock: 40, reorderLevel: 10 })).status, 201);
});

/* ---------------- Guest requests ---------------- */
test('Guest requests: catalog prices, folio charge, checkout guard', async () => {
  const r = await fd.post('/api/guest-requests', { roomNumber: '104', items: [{ name: 'Extra mattress', qty: 1, price: 1 }], clientRequestId: 'gr-test-0001' });
  assert.equal(r.status, 201); assert.equal(r.data.items[0].price, 500, 'server uses catalog price, not the client value');
  const res = (await fd.get('/api/reservations/SSR-0716')).data;
  assert.equal(res.total, 4100);
  assert.equal((await fd.post('/api/guest-requests', { roomNumber: '104', items: [{ name: 'Extra mattress', qty: 1 }], clientRequestId: 'gr-test-0001' })).data.id, r.data.id);
  assert.equal(await M.Transaction.countDocuments({ guestRequest: r.data.id }), 1);
  assert.equal((await fd.post('/api/guest-requests', { roomNumber: '103', items: [{ name: 'Other' }] })).status, 400);
  assert.equal((await mt.post(`/api/guest-requests/${r.data.id}/advance`)).status, 403);
  assert.equal((await hk.post(`/api/guest-requests/${r.data.id}/advance`)).data.status, 'In delivery');
});

/* ---------------- TEST H: transactions & reports ---------------- */
test('H. transactions ledger and reports', async () => {
  assert.equal((await hk.get('/api/transactions')).status, 403);
  const all = (await mgr.get('/api/transactions?range=all')).data;
  assert.ok(all.length >= 12);
  const keys = await M.Transaction.find({ idempotencyKey: { $exists: true } }).distinct('idempotencyKey');
  assert.equal(keys.length, await M.Transaction.countDocuments({ idempotencyKey: { $exists: true } }), 'no duplicate financial events');
  const dmg = (await mgr.get('/api/transactions?range=all&type=Damage%20charge')).data;
  assert.ok(dmg.every(x => x.type === 'Damage charge'));
  assert.equal((await fd.get('/api/reports/summary')).status, 403);
  const sum = await mgr.get('/api/reports/summary?days=30');
  assert.equal(sum.status, 200); assert.equal(sum.data.rooms.total, 19);
  assert.equal((await mgr.get('/api/reports/summary?days=9')).status, 400);
});

/* ---------------- TEST J: attendance timestamps (Asia/Manila) ---------------- */
// Same formatting as frontend/app.js fmtInstant (used by the time-out confirmation).
const fmtInstant = d => new Date(d).toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit' });

test('J. attendance: clock-in / clock-out times are real and shown in Manila time', async t => {
  await t.test('seed leaves no open shift, so a login is never pre-dated', async () => {
    const stale = await M.Attendance.countDocuments({ timeOut: null, timeIn: { $lt: TEST_START } });
    assert.equal(stale, 0, 'seeded sample shifts must be closed');
  });

  await t.test('regression: a fresh login records "now", not the sample 7:14 AM', async () => {
    const c = client(), t0 = Date.now();
    const r = await c.login('2213');                                  // Mika Ong: seeded sample shift at 7:14 AM
    const since = new Date(r.data.shift.since);
    assert.match(r.data.shift.since, /Z$/, 'sent as an unambiguous UTC instant');
    assert.equal(r.data.shift.resumed, false);
    assert.ok(since.getTime() >= t0 - 1000 && since.getTime() <= Date.now() + 1000, `time-in ${r.data.shift.since} is not the login time`);
    const s = await state(c);
    assert.equal(s.shift.in, timeLabel(since));                       // dashboard pill = stored time, Manila
    assert.equal(s.shift.in, fmtInstant(r.data.shift.since));
  });

  await t.test('login at 5:58 PM Manila → dashboard "since 5:58 PM", time-out shows the recorded time', async () => {
    const user = await M.User.findOne({ staffId: '4456' });           // Rey Molina: no sample shifts
    const at558 = fromLocal(`${today()}T17:58`);
    assert.equal(at558.getUTCHours(), 9); assert.equal(at558.getUTCMinutes(), 58);   // stored as 09:58 UTC
    await staff.timeIn(user, at558);                                   // the 5:58 PM time-in
    const c = client();
    const r = await c.login('4456');                                   // signing in again during that shift
    assert.equal(r.data.shift.resumed, true);
    assert.equal(r.data.shift.since, at558.toISOString());
    const s = await state(c);
    assert.equal(s.shift.isTimedIn, true);
    assert.equal(s.shift.in, '5:58 PM');
    const t0 = Date.now();
    const out = await c.post('/api/attendance/time-out');
    assert.equal(out.status, 200);
    assert.match(out.data.timeOut, /Z$/);
    const outAt = new Date(out.data.timeOut).getTime();
    assert.ok(outAt >= t0 - 1000 && outAt <= Date.now() + 1000);
    assert.equal(out.data.timeIn, at558.toISOString(), 'time-out closes the same shift');
    assert.equal(fmtInstant(out.data.timeOut), timeLabel(out.data.timeOut), 'confirmation formatting matches the server');
    assert.equal((await state(c)).shift.isTimedIn, false);
    const again = await c.post('/api/attendance/time-out');
    assert.equal(again.status, 409);
  });

  await t.test('date boundary: an open shift from the previous Manila day is shown with its date', async () => {
    const user = await M.User.findOne({ staffId: '2214' });           // Carla Reyes
    const late = fromLocal(`${addDays(today(), -1)}T23:30`);           // 11:30 PM yesterday = 15:30 UTC yesterday
    assert.equal(late.getUTCHours(), 15);
    await staff.timeIn(user, late);
    const c = client(); await c.login('2214');
    const label = (await state(c)).shift.in;
    assert.equal(label, clockLabel(late));
    assert.match(label, /^[A-Z][a-z]{2} \d{1,2}, 11:30 PM$/, `expected a dated label, got "${label}"`);
    const board = (await state(mgr)).attendance.find(a => a.name === 'Carla Reyes');
    assert.equal(board.in, label);
    assert.equal(board.status, 'On shift');
  });
});
