'use strict';
/**
 * Multi-room bookings (Node's built-in runner): `npm test`
 *
 * Like api.test.js this ALWAYS uses the throwaway database "siroms_test",
 * which is wiped and reseeded at the start.
 *
 * A booking with several rooms is stored as one stay record per room, linked
 * by `group` / `groupRef`; each room keeps its own occupancy, folio, deposit
 * and checkout inspection. Single-room bookings are unchanged.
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
const { today, addDays } = require('../src/utils/time');

if (env.MONGODB_DB !== 'siroms_test') throw new Error('Refusing to run tests outside siroms_test.');
const PW = process.env.SEED_PASSWORD;
let server, base;

function client() {
  let cookie = '';
  const call = async (method, path, body) => {
    const headers = { Accept: 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (method !== 'GET') { headers['Content-Type'] = 'application/json'; headers['X-SIROMS-Request'] = '1'; }
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json, data: json && json.data, error: json && json.error };
  };
  return {
    get: p => call('GET', p), post: (p, b = {}) => call('POST', p, b), patch: (p, b = {}) => call('PATCH', p, b),
    login: async staffId => { const r = await call('POST', '/api/auth/login', { staffId, password: PW }); assert.equal(r.status, 200, JSON.stringify(r.body)); }
  };
}
const fd = client(), hk = client(), mgr = client();
const state = c => c.get('/api/state').then(r => r.data);
const roomOf = async n => (await state(fd)).rooms.find(r => r.n === n);
const D = n => addDays(today(), n);
const show = r => JSON.stringify(r.body);
const ledger = ref => M.Transaction.find({ bookingRef: ref }).sort({ at: 1 });

before(async () => {
  assert.ok(PW && PW.length >= 10, 'Set SEED_PASSWORD (10+ chars) in backend/.env');
  await connectDB();
  await seed();
  const app = createApp();
  await new Promise(ok => { server = app.listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  await Promise.all([fd.login('6767'), hk.login('2211'), mgr.login('5566')]);
  // Test fixture: more rooms to book. Added through the manager API (new rooms start as
  // "cleaning"), then marked clean directly — this is the throwaway test database only.
  for (const [number, type] of [['401', 'Standard'], ['402', 'Standard'], ['403', 'Family'], ['404', 'Family'], ['405', 'Standard'], ['406', 'Family']])
    assert.equal((await mgr.post('/api/rooms', { number, type })).status, 201);
  await M.Room.updateMany({ number: { $in: ['401', '402', '403', '404', '405', '406'] } }, { $set: { status: 'available' } });
});
after(async () => { await new Promise(ok => server.close(ok)); await disconnectDB(); });

const guest = { guest: 'Multi Room Guest', contact: '0917 222 3333', method: 'Cash' };

test('1. two guests in one room: single-room booking as before', async () => {
  const w = await fd.post('/api/reservations/walk-in', { ...guest, adults: 2, kids: 0, roomType: 'Standard', roomNumber: '103', nights: 1, amount: 2800, clientRequestId: 'mr-test-0001' });
  assert.equal(w.status, 201, show(w));
  assert.equal(w.data.room, '103'); assert.equal(w.data.groupRef, undefined, 'no group fields on a single room');
  const doc = await M.Reservation.findOne({ ref: w.data.ref });
  assert.equal(doc.group, null); assert.equal(doc.adults, 2);
  assert.equal((await roomOf('103')).status, 'occupied');
  const r = await fd.post('/api/reservations', { ...guest, checkIn: D(10), checkOut: D(12), roomType: 'Standard', adults: 2, kids: 0, amount: 1000, clientRequestId: 'mr-test-0002' });
  assert.equal(r.status, 201, show(r)); assert.equal(r.data.status, 'Pending payment'); assert.equal(r.data.total, 3600); assert.equal(r.data.room, '—');
});

test('2. four guests in a room that sleeps four', async () => {
  const w = await fd.post('/api/reservations/walk-in', { ...guest, adults: 2, kids: 2, roomType: 'Family', roomNumber: '105', nights: 1, amount: 3600, clientRequestId: 'mr-test-0003' });
  assert.equal(w.status, 201, show(w));
  // …but four guests no longer fit in a Standard room: the booking is refused, not just warned about.
  const over = await fd.post('/api/reservations', { ...guest, checkIn: D(10), checkOut: D(11), roomType: 'Standard', adults: 2, kids: 2, amount: 1000, clientRequestId: 'mr-test-0004' });
  assert.equal(over.status, 422); assert.equal(over.error.details.code, 'OVER_CAPACITY'); assert.match(over.error.message, /Add another room/);
});

let group;   // the 5-guest, 2-room booking (Family + Standard)
test('3/4. five guests need two rooms of different types', async () => {
  const one = await fd.post('/api/reservations', { ...guest, checkIn: D(0), checkOut: D(2), rooms: [{ roomType: 'Family' }], adults: 3, kids: 2, amount: 1000, clientRequestId: 'mr-test-0005' });
  assert.equal(one.status, 422, 'five guests do not fit one Family room');
  const r = await fd.post('/api/reservations', { ...guest, checkIn: D(0), checkOut: D(2), rooms: [{ roomType: 'Family' }, { roomType: 'Standard' }], adults: 3, kids: 2, amount: 2000, clientRequestId: 'mr-test-0006' });
  assert.equal(r.status, 201, show(r));
  assert.equal(r.data.groupSize, 2); assert.equal(r.data.groupIndex, 1); assert.equal(r.data.groupRef, r.data.ref);
  const members = await M.Reservation.find({ groupRef: r.data.ref }).sort({ groupIndex: 1 });
  assert.deepEqual(members.map(m => m.ref), [r.data.ref, `${r.data.ref}-2`]);
  assert.ok(members.every(m => String(m.group) === String(members[0]._id)), 'both rooms point at the booking');
  assert.deepEqual(members.map(m => m.roomType), ['Family', 'Standard']);
  assert.deepEqual(members.map(m => [m.adults, m.kids]), [[2, 2], [1, 0]], 'guests split by capacity, one adult per room');
  // a room of the booking can be looked up by its own reference
  const second = await fd.get(`/api/reservations/${r.data.ref}-2`);
  assert.equal(second.status, 200); assert.equal(second.data.groupRef, r.data.ref);
  // retried submit returns the same booking and records no second payment
  const again = await fd.post('/api/reservations', { ...guest, checkIn: D(0), checkOut: D(2), rooms: [{ roomType: 'Family' }, { roomType: 'Standard' }], adults: 3, kids: 2, amount: 2000, clientRequestId: 'mr-test-0006' });
  assert.equal(again.data.ref, r.data.ref);
  assert.equal(await M.Reservation.countDocuments({ groupRef: r.data.ref }), 2);
  group = r.data.ref;
});

test('5. a room that is not available cannot be chosen', async () => {
  // occupied now (walk-in)
  const busy = await fd.post('/api/reservations/walk-in', { ...guest, adults: 3, kids: 0, rooms: [{ roomType: 'Standard', roomNumber: '103' }, { roomType: 'Standard', roomNumber: '401' }], nights: 1, amount: 9200 });
  assert.equal(busy.status, 409); assert.match(busy.error.message, /Room 103 is not available/);
  // held by another booking on overlapping dates (Miguel Cruz holds 303 from tomorrow)
  const held = await fd.post('/api/reservations', { ...guest, checkIn: D(1), checkOut: D(2), rooms: [{ roomType: 'Standard', roomNumber: '303' }, { roomType: 'Standard' }], adults: 3, kids: 0, amount: 2000 });
  assert.equal(held.status, 409); assert.match(held.error.message, /Miguel Cruz/);
  // occupied by a guest who is still in the room on those dates
  const stay = await fd.post('/api/reservations', { ...guest, checkIn: D(0), checkOut: D(1), rooms: [{ roomType: 'Family', roomNumber: '304' }], adults: 2, kids: 0, amount: 1000 });
  assert.equal(stay.status, 409); assert.match(stay.error.message, /occupied until/);
  // offline for maintenance today
  const offline = await fd.post('/api/reservations', { ...guest, checkIn: D(0), checkOut: D(1), rooms: [{ roomType: 'Standard', roomNumber: '306' }], adults: 1, kids: 0, amount: 1000 });
  assert.equal(offline.status, 409); assert.match(offline.error.message, /maintenance/);
  // a room of the wrong type
  const type = await fd.post('/api/reservations', { ...guest, checkIn: D(5), checkOut: D(6), rooms: [{ roomType: 'Family', roomNumber: '401' }], adults: 1, kids: 0, amount: 1000 });
  assert.equal(type.status, 400);
  // the same room twice
  const dup = await fd.post('/api/reservations/walk-in', { ...guest, adults: 2, kids: 0, rooms: [{ roomType: 'Standard', roomNumber: '401' }, { roomType: 'Standard', roomNumber: '401' }], nights: 1, amount: 5600 });
  assert.equal(dup.status, 422); assert.equal(dup.error.details.code, 'DUPLICATE_ROOM');
  // nothing was written by the refused requests
  assert.equal(await M.Reservation.countDocuments({ 'guest.name': guest.guest, ref: /^WALK/ }), 2);
});

test('6. guests beyond the combined capacity are refused', async () => {
  const over = await fd.post('/api/reservations/walk-in', { ...guest, adults: 3, kids: 2, rooms: [{ roomType: 'Standard', roomNumber: '401' }, { roomType: 'Standard', roomNumber: '402' }], nights: 1, amount: 5600 });
  assert.equal(over.status, 422); assert.equal(over.error.details.code, 'OVER_CAPACITY'); assert.equal(over.error.details.capacity, 4);
  const adults = await fd.post('/api/reservations', { ...guest, checkIn: D(5), checkOut: D(6), rooms: [{ roomType: 'Standard' }, { roomType: 'Standard' }], adults: 1, kids: 2, amount: 2000 });
  assert.equal(adults.status, 422); assert.equal(adults.error.details.code, 'ADULT_PER_ROOM');
  const tooMany = await fd.post('/api/reservations', { ...guest, checkIn: D(5), checkOut: D(6), rooms: Array(6).fill({ roomType: 'Standard' }), adults: 6, kids: 0, amount: 6000 });
  assert.equal(tooMany.status, 400, 'at most five rooms per booking');
  assert.equal((await roomOf('401')).status, 'available');
});

test('7. charges, deposits and totals across rooms', async t => {
  await t.test('walk-in: every room charge plus a deposit per room, collected up front', async () => {
    const b = { ...guest, guest: 'Walk Pair', adults: 4, kids: 1, rooms: [{ roomType: 'Standard', roomNumber: '401' }, { roomType: 'Family', roomNumber: '403' }], nights: 2, clientRequestId: 'mr-test-0007' };
    const total = 1800 * 2 + 2600 * 2 + 2 * 1000;   // 10,800
    assert.equal((await fd.post('/api/reservations/walk-in', { ...b, amount: total - 1 })).status, 422);
    const w = await fd.post('/api/reservations/walk-in', { ...b, amount: total });
    assert.equal(w.status, 201, show(w));
    const ms = await M.Reservation.find({ groupRef: w.data.ref }).sort({ groupIndex: 1 });
    assert.deepEqual(ms.map(m => [m.roomNumber, m.total, m.amountPaid, m.deposit.amount, m.deposit.status, m.status]),
      [['401', 3600, 3600, 1000, 'held', 'Checked in'], ['403', 5200, 5200, 1000, 'held', 'Checked in']]);
    assert.deepEqual(ms.map(m => [m.adults, m.kids]), [[2, 0], [2, 1]]);
    const tx = await M.Transaction.find({ bookingRef: { $in: ms.map(m => m.ref) } });
    assert.deepEqual(tx.map(x => x.amount).sort(), [4600, 6200], 'one ledger row per room: charge + deposit');
    assert.equal(tx.reduce((a, x) => a + x.amount, 0), total);
    for (const m of ms) assert.equal(String((await M.Room.findOne({ number: m.roomNumber })).currentReservation), String(m._id), 'each room is occupied by its own stay');
    const again = await fd.post('/api/reservations/walk-in', { ...b, amount: total });
    assert.equal(again.data.ref, w.data.ref); assert.equal(await M.Transaction.countDocuments({ bookingRef: { $in: ms.map(m => m.ref) } }), 2);
  });
  await t.test('reservation: deposit per room to confirm; payment spread room by room', async () => {
    const b = { ...guest, guest: 'Spread Pay', checkIn: D(20), checkOut: D(22), rooms: [{ roomType: 'Family' }, { roomType: 'Standard', roomNumber: '402' }], adults: 3, kids: 1 };
    assert.equal((await fd.post('/api/reservations', { ...b, amount: 1500 })).status, 422, 'two rooms need ₱2,000 deposit');
    assert.equal((await fd.post('/api/reservations', { ...b, amount: 8801 })).status, 422, 'more than the ₱8,800 total');
    const r = await fd.post('/api/reservations', { ...b, amount: 6000, clientRequestId: 'mr-test-0008' });
    assert.equal(r.status, 201, show(r));
    const ms = await M.Reservation.find({ groupRef: r.data.ref }).sort({ groupIndex: 1 });
    assert.deepEqual(ms.map(m => [m.roomType, m.roomNumber, m.total, m.amountPaid, m.status]),
      [['Family', '', 5200, 5000, 'Pending payment'], ['Standard', '402', 3600, 1000, 'Pending payment']]);
    const tx = await M.Transaction.find({ bookingRef: { $in: ms.map(m => m.ref) } });
    assert.equal(tx.reduce((a, x) => a + x.amount, 0), 6000);
    // Room 402 is now held for those dates
    const clash = await fd.post('/api/reservations', { ...guest, checkIn: D(21), checkOut: D(23), rooms: [{ roomType: 'Standard', roomNumber: '402' }], adults: 1, kids: 0, amount: 1000 });
    assert.equal(clash.status, 409);
    const full = await fd.post('/api/reservations', { ...b, rooms: [{ roomType: 'Family' }, { roomType: 'Standard' }], amount: 8800, clientRequestId: 'mr-test-0009' });
    assert.equal(full.status, 201);
    assert.deepEqual((await M.Reservation.find({ groupRef: full.data.ref })).map(m => m.status), ['Confirmed', 'Confirmed']);
  });
});

test('8. check-in and checkout with several rooms', async t => {
  const ref = group, url = `/api/reservations/${ref}/check-in`;
  const members = () => M.Reservation.find({ groupRef: ref }).sort({ groupIndex: 1 });
  const ms0 = await members();
  const due = ms0.reduce((a, m) => a + m.balance, 0);   // 5200 + 3600 - 2000 = 6800
  assert.equal(due, 6800);
  await t.test('every room must be assigned, once, with room for everyone, and the whole balance paid', async () => {
    assert.equal((await fd.post(url, { roomNumber: '404', adults: 3, kids: 2, method: 'Cash', amount: due })).status, 400, 'a room for each room of the booking');
    assert.equal((await fd.post(url, { rooms: [{ ref, roomNumber: '404' }], adults: 3, kids: 2, method: 'Cash', amount: due })).status, 400);
    const dup = await fd.post(url, { rooms: [{ ref, roomNumber: '404' }, { ref: `${ref}-2`, roomNumber: '404' }], adults: 3, kids: 2, method: 'Cash', amount: due });
    assert.equal(dup.status, 422); assert.equal(dup.error.details.code, 'DUPLICATE_ROOM');
    const small = await fd.post(url, { rooms: [{ ref, roomNumber: '405' }, { ref: `${ref}-2`, roomNumber: '402' }], adults: 3, kids: 2, method: 'Cash', amount: due });
    assert.equal(small.status, 422, 'two Standard rooms sleep 4, not 5'); assert.equal(small.error.details.code, 'OVER_CAPACITY');
    const low = await fd.post(url, { rooms: [{ ref, roomNumber: '404' }, { ref: `${ref}-2`, roomNumber: '405' }], adults: 3, kids: 2, method: 'Cash', amount: due - 100 });
    assert.equal(low.status, 422); assert.match(low.error.message, /must be settled/);
    const busy = await fd.post(url, { rooms: [{ ref, roomNumber: '403' }, { ref: `${ref}-2`, roomNumber: '405' }], adults: 3, kids: 2, method: 'Cash', amount: due });
    assert.equal(busy.status, 409);
    assert.ok((await members()).every(m => m.status === 'Pending payment'), 'nothing changed');
    assert.equal((await roomOf('404')).status, 'available');
  });
  await t.test('valid check-in puts every room in house; retry is refused', async () => {
    const ok = await fd.post(`/api/reservations/${ref}-2/check-in`, { rooms: [{ ref, roomNumber: '404' }, { ref: `${ref}-2`, roomNumber: '405' }], adults: 3, kids: 2, method: 'GCash', amount: due });
    assert.equal(ok.status, 200, show(ok));
    const ms = await members();
    assert.deepEqual(ms.map(m => [m.status, m.roomNumber, m.balance, m.deposit.status, m.adults, m.kids]),
      [['Checked in', '404', 0, 'held', 2, 2], ['Checked in', '405', 0, 'held', 1, 0]]);
    for (const m of ms) assert.equal(String((await M.Room.findOne({ number: m.roomNumber })).currentReservation), String(m._id));
    const tx = await M.Transaction.find({ idempotencyKey: { $in: ms.map(m => `checkin:${m._id}`) } });
    assert.deepEqual(tx.map(x => x.amount).sort((a, b) => a - b), [2600, 4200], 'each room records its own balance');
    const again = await fd.post(url, { rooms: [{ ref, roomNumber: '404' }, { ref: `${ref}-2`, roomNumber: '405' }], adults: 3, kids: 2, method: 'GCash', amount: due });
    assert.equal(again.status, 409); assert.equal(again.error.code, 'ALREADY_DONE');
    const st = await state(fd);
    const vm = st.reservations.filter(r => r.groupRef === ref);
    assert.equal(vm.length, 2); assert.ok(vm.every(r => r.groupSize === 2 && r.groupId));
    assert.equal(st.rooms.find(r => r.n === '405').stay.groupRef, ref);
    assert.equal(st.rooms.find(r => r.n === '405').stay.groupIndex, 2);
  });
  await t.test('rooms check out separately, each with its own inspection and deposit', async () => {
    const start = await fd.post(`/api/reservations/${ref}-2/checkout/start`, { method: 'Cash', amount: 0 });
    assert.equal(start.status, 200, show(start)); assert.equal(start.data.status, 'Pending Room Inspection');
    assert.deepEqual((await members()).map(m => m.status), ['Checked in', 'Pending Room Inspection'], 'the other room stays in house');
    const r405 = await roomOf('405');
    const insp = await hk.post(`/api/inspections/${r405.stay.inspectionId}/submit`, { checklist: [true, true, true, true, true, true], findings: [{ category: 'Missing Item', item: 'Bath towel', qty: 1, cost: 150 }] });
    assert.equal(insp.status, 200, show(insp)); assert.equal(insp.data.settlement.refund, 850);
    const done = await fd.post(`/api/reservations/${ref}-2/checkout/complete`, { method: 'Cash', amount: 0 });
    assert.equal(done.status, 200, show(done)); assert.equal(done.data.reservation.status, 'Checked Out');
    assert.equal((await roomOf('405')).status, 'cleaning');
    assert.equal((await roomOf('404')).status, 'occupied', 'the first room is still occupied');
    // the first room: its own inspection record (one per room-stay), full refund
    await fd.post(`/api/reservations/${ref}/checkout/start`, { method: 'Cash', amount: 0 });
    const r404 = await roomOf('404');
    assert.notEqual(r404.stay.inspectionId, r405.stay.inspectionId);
    await hk.post(`/api/inspections/${r404.stay.inspectionId}/submit`, { checklist: [true, true, true, true, true, true], findings: [] });
    const out = await fd.post(`/api/reservations/${ref}/checkout/complete`, { method: 'Cash', amount: 0 });
    assert.equal(out.status, 200, show(out)); assert.equal(out.data.settlement.refund, 1000);
    assert.deepEqual((await members()).map(m => m.status), ['Checked Out', 'Checked Out']);
    assert.equal(await M.Inspection.countDocuments({ reservation: { $in: (await members()).map(m => m._id) } }), 2);
  });
});

test('cancelling a multi-room booking cancels every room; refunds come from the rooms paid', async () => {
  const r = await fd.post('/api/reservations', { ...guest, guest: 'Cancel Pair', checkIn: D(30), checkOut: D(31), rooms: [{ roomType: 'Standard' }, { roomType: 'Standard' }], adults: 2, kids: 0, amount: 3000, clientRequestId: 'mr-test-0010' });
  assert.equal(r.status, 201, show(r));
  const ms = await M.Reservation.find({ groupRef: r.data.ref }).sort({ groupIndex: 1 });
  assert.deepEqual(ms.map(m => m.amountPaid), [1800, 1200]);
  assert.equal((await fd.post(`/api/reservations/${r.data.ref}/cancel`, { reason: 'Guest cancelled', refund: 3001, method: 'Cash' })).status, 422);
  const c = await fd.post(`/api/reservations/${r.data.ref}-2/cancel`, { reason: 'Guest cancelled', refund: 2500, method: 'Cash' });
  assert.equal(c.status, 200, show(c));
  const after = await M.Reservation.find({ groupRef: r.data.ref }).sort({ groupIndex: 1 });
  assert.deepEqual(after.map(m => [m.status, m.amountPaid]), [['Cancelled', 500], ['Cancelled', 0]]);
  const refunds = await M.Transaction.find({ bookingRef: { $in: ms.map(m => m.ref) }, type: 'Refund' });
  assert.equal(refunds.reduce((a, x) => a + x.amount, 0), -2500);
  const again = await fd.post(`/api/reservations/${r.data.ref}/cancel`, { reason: 'Guest cancelled', refund: 2500, method: 'Cash' });
  assert.equal(again.status, 409);
  assert.equal(await M.Transaction.countDocuments({ bookingRef: { $in: ms.map(m => m.ref) }, type: 'Refund' }), 2);
});

test('editing a multi-room booking updates every room and keeps guests within capacity', async () => {
  const r = await fd.post('/api/reservations', { ...guest, guest: 'Edit Pair', checkIn: D(40), checkOut: D(41), rooms: [{ roomType: 'Family' }, { roomType: 'Standard' }], adults: 2, kids: 0, amount: 2000, clientRequestId: 'mr-test-0011' });
  assert.equal(r.status, 201, show(r));
  const e = await fd.patch(`/api/reservations/${r.data.ref}`, { guest: 'Edited Pair', adults: 4, kids: 2 });
  assert.equal(e.status, 200, show(e));
  const ms = await M.Reservation.find({ groupRef: r.data.ref }).sort({ groupIndex: 1 });
  assert.deepEqual(ms.map(m => [m.guest.name, m.adults, m.kids]), [['Edited Pair', 3, 1], ['Edited Pair', 1, 1]], 'six guests re-split over Family (4) + Standard (2)');
  const over = await fd.patch(`/api/reservations/${r.data.ref}`, { adults: 5, kids: 2 });
  assert.equal(over.status, 422); assert.equal(over.error.details.code, 'OVER_CAPACITY');
});

test('single-room check-in, checkout and online imports are unchanged', async () => {
  // seeded single-room booking: check-in exactly as before (capacity at check-in stays advisory)
  const ok = await fd.post('/api/reservations/SSR-2026-0721/check-in', { roomNumber: '106', adults: 2, kids: 0, method: 'Cash', amount: 1000 });
  assert.equal(ok.status, 200, show(ok)); assert.equal(ok.data.room, '106'); assert.equal(ok.data.groupRef, undefined);
  const imp = await fd.post('/api/reservations/online-bookings/BDC-778120/import');
  assert.equal(imp.status, 201, show(imp)); assert.equal(imp.data.groupRef, undefined);
});
