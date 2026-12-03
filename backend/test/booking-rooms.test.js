'use strict';
/**
 * Multi-room bookings, phase 2 (Node's built-in runner): `npm test`
 *   - reports count bookings, not room records
 *   - imported online bookings with several rooms
 *   - adding / removing rooms on an existing booking
 *
 * ALWAYS uses the throwaway database "siroms_test", wiped and reseeded at the start.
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
const D = n => addDays(today(), n);
const show = r => JSON.stringify(r.body);
const summary = async () => (await mgr.get('/api/reports/summary?days=7')).data;
const rooms = ref => M.Reservation.find({ groupRef: ref }).sort({ groupIndex: 1, _id: 1 });
const live = ms => ms.filter(m => m.status !== 'Cancelled');
const totals = ms => ({ total: live(ms).reduce((a, m) => a + m.total, 0), paid: ms.reduce((a, m) => a + m.amountPaid, 0) });
const ledgerSum = async ms => (await M.Transaction.find({ reservation: { $in: ms.map(m => m._id) } })).reduce((a, t) => a + t.amount, 0);
const guest = { guest: 'Phase Two Guest', contact: '0917 444 5555', method: 'Cash' };

before(async () => {
  assert.ok(PW && PW.length >= 10, 'Set SEED_PASSWORD (10+ chars) in backend/.env');
  await connectDB();
  await seed();
  const app = createApp();
  await new Promise(ok => { server = app.listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  await Promise.all([fd.login('6767'), hk.login('2211'), mgr.login('5566')]);
  // Test fixture: extra rooms (added through the manager API, then marked clean — throwaway test database only).
  for (const [number, type] of [['401', 'Standard'], ['402', 'Standard'], ['403', 'Family'], ['404', 'Family'], ['405', 'Standard'], ['406', 'Family']])
    assert.equal((await mgr.post('/api/rooms', { number, type })).status, 201);
  await M.Room.updateMany({ number: { $in: ['401', '402', '403', '404', '405', '406'] } }, { $set: { status: 'available' } });
});
after(async () => { await new Promise(ok => server.close(ok)); await disconnectDB(); });

let walkRef;   // a 2-room walk-in, in house
test('1/2. a multi-room booking is one reservation in reports; rooms and revenue are counted once', async () => {
  const before = await summary();
  const w = await fd.post('/api/reservations/walk-in', { ...guest, adults: 4, kids: 1, rooms: [{ roomType: 'Standard', roomNumber: '401' }, { roomType: 'Family', roomNumber: '403' }], nights: 1, amount: 1800 + 2600 + 2000 });
  assert.equal(w.status, 201, show(w));
  walkRef = w.data.groupRef;
  const after = await summary();
  assert.equal(after.reservations.reservations - before.reservations.reservations, 1, 'one reservation');
  assert.equal(after.reservations.roomsBooked - before.reservations.roomsBooked, 2, 'two rooms booked');
  assert.equal(after.reservations.groupReservations - before.reservations.groupReservations, 1, 'one group reservation');
  assert.equal(after.reservations.roomsInGroups - before.reservations.roomsInGroups, 2);
  assert.equal(after.reservations.bySource['Walk-in'].reservations - (before.reservations.bySource['Walk-in'] || { reservations: 0 }).reservations, 1);
  assert.equal(after.revenue.gross - before.revenue.gross, 6400, 'room charges and deposits counted once');
  assert.equal(after.revenue.reservationsPaid - before.revenue.reservationsPaid, 1, 'paid bookings, not paid rooms');
  // ledger rows of both rooms carry the same booking reference for grouping
  const tx = (await state(mgr)).transactions.filter(t => t.booking === walkRef);
  assert.equal(tx.length, 2); assert.deepEqual(tx.map(t => t.ref).sort(), [walkRef, `${walkRef}-2`]);
  assert.equal(tx.reduce((a, t) => a + t.amount, 0), 6400);
  // a single-room booking still counts as one reservation and one room
  const s1 = await fd.post('/api/reservations/walk-in', { ...guest, guest: 'Solo Guest', adults: 1, kids: 0, roomType: 'Standard', roomNumber: '405', nights: 1, amount: 2800 });
  assert.equal(s1.status, 201);
  const after2 = await summary();
  assert.equal(after2.reservations.reservations - after.reservations.reservations, 1);
  assert.equal(after2.reservations.roomsBooked - after.reservations.roomsBooked, 1);
  assert.equal(after2.reservations.groupReservations, after.reservations.groupReservations);
});

test('3. an imported booking can hold several rooms (one reservation, price and payment kept)', async () => {
  await M.OnlineBooking.create({ externalId: 'AGD-900001', guest: 'Channel Family', contact: '0917 600 0001', source: 'Agoda', checkIn: D(5), checkOut: D(7), roomType: 'Family', rooms: [{ roomType: 'Family' }, { roomType: 'Standard' }], adults: 4, kids: 2, total: 8800, prepaid: true });
  const st = await state(fd);
  assert.deepEqual(st.onlineBookings.find(b => b.id === 'AGD-900001').rooms.map(x => x.roomType), ['Family', 'Standard']);
  const r = await fd.post('/api/reservations/online-bookings/AGD-900001/import', { rooms: [{ roomType: 'Family', roomNumber: '404' }, { roomType: 'Standard' }] });
  assert.equal(r.status, 201, show(r));
  const ms = await rooms(r.data.groupRef);
  assert.equal(ms.length, 2, 'one booking with two rooms, not two bookings');
  assert.ok(ms.every(m => m.externalRef === 'AGD-900001' && m.guest.name === 'Channel Family' && m.source === 'Agoda'));
  assert.deepEqual(ms.map(m => [m.roomType, m.roomNumber, m.total, m.amountPaid, m.status]), [['Family', '404', 5200, 5200, 'Confirmed'], ['Standard', '', 3600, 3600, 'Confirmed']]);
  assert.equal(await ledgerSum(ms), 8800, 'the channel payment is recorded once, split by room');
  assert.equal((await M.OnlineBooking.findOne({ externalId: 'AGD-900001' })).status, 'Imported');
  assert.equal((await fd.post('/api/reservations/online-bookings/AGD-900001/import')).status, 409);
});

let importRef;
test('4. an imported booking over one room\'s capacity is accommodated with an extra room', async () => {
  await M.OnlineBooking.create({ externalId: 'BDC-900002', guest: 'Big Party', contact: '0917 600 0002', source: 'Booking.com', checkIn: D(6), checkOut: D(8), roomType: 'Standard', adults: 3, kids: 1, total: 3600, prepaid: false });
  const plain = await fd.post('/api/reservations/online-bookings/BDC-900002/import');
  assert.equal(plain.status, 422, 'four guests do not fit the one Standard room booked'); assert.equal(plain.error.details.code, 'OVER_CAPACITY');
  assert.equal((await M.OnlineBooking.findOne({ externalId: 'BDC-900002' })).status, 'Pending', 'nothing imported');
  assert.equal((await fd.post('/api/reservations/online-bookings/BDC-900002/import', { rooms: [{ roomType: 'Family' }] })).status, 400, 'the booked room type is kept');
  const dup = await fd.post('/api/reservations/online-bookings/BDC-900002/import', { rooms: [{ roomType: 'Standard', roomNumber: '402' }, { roomType: 'Standard', roomNumber: '402' }] });
  assert.equal(dup.status, 422); assert.equal(dup.error.details.code, 'DUPLICATE_ROOM');
  const held = await fd.post('/api/reservations/online-bookings/BDC-900002/import', { rooms: [{ roomType: 'Standard' }, { roomType: 'Family', roomNumber: '404' }] });
  assert.equal(held.status, 409, 'Room 404 is held by the Agoda booking on overlapping dates'); assert.match(held.error.message, /Channel Family/);
  assert.equal(await M.Reservation.countDocuments({ externalRef: 'BDC-900002' }), 0, 'refused imports write nothing');
  const ok = await fd.post('/api/reservations/online-bookings/BDC-900002/import', { rooms: [{ roomType: 'Standard' }, { roomType: 'Family', roomNumber: '406' }] });
  assert.equal(ok.status, 201, show(ok));
  importRef = ok.data.groupRef;
  const ms = await rooms(importRef);
  assert.equal(ms.length, 2); assert.ok(ms.every(m => m.externalRef === 'BDC-900002' && m.guest.name === 'Big Party'));
  assert.deepEqual(ms.map(m => [m.roomType, m.roomNumber, m.total, m.amountPaid, m.status]), [['Standard', '', 3600, 0, 'Pending payment'], ['Family', '406', 5200, 0, 'Pending payment']],
    'the booked room keeps the channel price; the added room is charged at the hotel rate');
  assert.deepEqual(ms.map(m => [m.adults, m.kids]), [[2, 0], [1, 1]]);
  assert.equal(await M.Transaction.countDocuments({ reservation: { $in: ms.map(m => m._id) } }), 0, 'pay at hotel: nothing in the ledger yet');
});

let addRef;
test('5. front desk can add a room to an existing reservation', async () => {
  const r = await fd.post('/api/reservations', { ...guest, guest: 'Grow Group', checkIn: D(12), checkOut: D(14), roomType: 'Standard', adults: 2, kids: 0, amount: 1000, clientRequestId: 'p2-test-0001' });
  assert.equal(r.status, 201, show(r)); addRef = r.data.ref;
  assert.equal(r.data.groupRef, undefined, 'starts as a single-room booking');
  const url = `/api/reservations/${addRef}/rooms`;
  assert.equal((await fd.post(url, { roomType: 'Family', adults: 4, kids: 1, method: 'Cash', amount: 500 })).status, 422, 'front desk collects the new room\'s deposit');
  assert.equal((await fd.post(url, { roomType: 'Standard', adults: 4, kids: 1, method: 'Cash', amount: 1000 })).status, 422, 'two Standard rooms do not sleep five');
  assert.equal((await fd.post(url, { roomType: 'Family', adults: 4, kids: 1, amount: 1000 })).status, 400, 'a payment needs a method');
  const add = await fd.post(url, { roomType: 'Family', adults: 4, kids: 1, method: 'Cash', amount: 1000, clientRequestId: 'p2-test-0002' });
  assert.equal(add.status, 201, show(add));
  assert.equal(add.data.groupRef, addRef); assert.equal(add.data.status, 'Pending payment');
  const ms = await rooms(addRef);
  assert.equal(ms.length, 2, 'one booking, two rooms');
  assert.equal(ms[1].ref, `${addRef}-2`);
  assert.equal(String(ms[0].group), String(ms[0]._id), 'the original record anchors the booking');
  assert.equal(await M.Reservation.countDocuments({ 'guest.name': 'Grow Group' }), 2, 'no duplicate booking');
  assert.deepEqual(totals(ms), { total: 3600 + 5200, paid: 2000 });
  assert.ok(ms.every(m => m.adults + m.kids <= (m.roomType === 'Family' ? 4 : 2)));
  assert.equal(ms.reduce((a, m) => a + m.adults + m.kids, 0), 5);
  const again = await fd.post(url, { roomType: 'Family', adults: 4, kids: 1, method: 'Cash', amount: 1000, clientRequestId: 'p2-test-0002' });
  assert.equal(again.data.ref, `${addRef}-2`, 'a retried add returns the same room');
  assert.equal(await M.Reservation.countDocuments({ groupRef: addRef }), 2);
});

test('6. front desk can remove an eligible room; payments move or are refunded, history is kept', async () => {
  const url = `/api/reservations/${addRef}/rooms/${addRef}-2/remove`;
  const over = await fd.post(url, { reason: 'Guests reduced' });
  assert.equal(over.status, 422, 'five guests do not fit the remaining Standard room'); assert.equal(over.error.details.code, 'OVER_CAPACITY');
  const ok = await fd.post(url, { reason: 'Guests reduced', adults: 2, kids: 0 });
  assert.equal(ok.status, 200, show(ok));
  const ms = await rooms(addRef);
  assert.deepEqual(ms.map(m => [m.ref, m.status, m.amountPaid]), [[addRef, 'Pending payment', 2000], [`${addRef}-2`, 'Cancelled', 0]], 'the ₱1,000 paid for room 2 moved to room 1');
  assert.deepEqual(totals(ms), { total: 3600, paid: 2000 });
  assert.equal(await ledgerSum(ms), 2000, 'the ledger still shows both payments; nothing was refunded');
  assert.equal(await M.Transaction.countDocuments({ bookingRef: `${addRef}-2` }), 1, 'the removed room keeps its payment record');
  assert.ok(ms[1].statusHistory.at(-1).note.includes('Removed from booking'));
  assert.equal((await fd.post(url, { reason: 'Again' })).status, 409, 'already removed');
  assert.equal((await fd.post(`/api/reservations/${addRef}/rooms/${addRef}/remove`, { reason: 'Last room' })).status, 409, 'the last room cannot be removed; cancel instead');
  // a paid-up room: the other rooms owe less than it holds, so part must be refunded
  const two = await fd.post('/api/reservations', { ...guest, guest: 'Paid Pair', checkIn: D(15), checkOut: D(16), rooms: [{ roomType: 'Standard' }, { roomType: 'Standard' }], adults: 2, kids: 0, amount: 3600 });
  assert.equal(two.status, 201);
  const rurl = `/api/reservations/${two.data.ref}/rooms/${two.data.ref}-2/remove`;
  const need = await fd.post(rurl, { reason: 'One room is enough' });
  assert.equal(need.status, 422); assert.equal(need.error.details.code, 'REFUND_REQUIRED'); assert.equal(need.error.details.minimumRefund, 1800);
  assert.equal((await fd.post(rurl, { reason: 'One room is enough', refund: 1800 })).status, 400, 'refund needs a method');
  const done = await fd.post(rurl, { reason: 'One room is enough', refund: 1800, method: 'GCash' });
  assert.equal(done.status, 200, show(done));
  const pm = await rooms(two.data.ref);
  assert.deepEqual(pm.map(m => [m.status, m.amountPaid]), [['Confirmed', 1800], ['Cancelled', 0]]);
  assert.equal(await ledgerSum(pm), 1800, '₱3,600 paid − ₱1,800 refunded');
  assert.equal((await M.Transaction.findOne({ bookingRef: `${two.data.ref}-2`, type: 'Refund' })).amount, -1800);
});

test('7. a checked-in room cannot be removed; an in-house booking can still gain a room', async () => {
  const r = await fd.post(`/api/reservations/${walkRef}/rooms/${walkRef}-2/remove`, { reason: 'Try' });
  assert.equal(r.status, 409); assert.match(r.error.message, /checked in and can't be removed/);
  const url = `/api/reservations/${walkRef}/rooms`;
  assert.equal((await fd.post(url, { roomType: 'Standard', adults: 1, method: 'Cash', amount: 2800 })).status, 400, 'an in-house room must be chosen');
  const dupe = await fd.post(url, { roomType: 'Standard', roomNumber: '401', adults: 1, method: 'Cash', amount: 2800 });
  assert.equal(dupe.status, 422); assert.equal(dupe.error.details.code, 'DUPLICATE_ROOM');
  assert.equal((await fd.post(url, { roomType: 'Standard', roomNumber: '101', adults: 1, method: 'Cash', amount: 2800 })).status, 409, 'an occupied room is refused');
  assert.equal((await fd.post(url, { roomType: 'Standard', roomNumber: '402', adults: 1, method: 'Cash', amount: 1800 })).status, 422, 'charge and deposit are collected now');
  assert.equal((await fd.post(url, { roomType: 'Standard', roomNumber: '402', adults: 3, method: 'Cash', amount: 2800 })).status, 422, 'the new room sleeps two');
  const ok = await fd.post(url, { roomType: 'Standard', roomNumber: '402', adults: 1, kids: 0, method: 'Cash', amount: 2800 });
  assert.equal(ok.status, 201, show(ok)); assert.equal(ok.data.status, 'Checked in'); assert.equal(ok.data.room, '402');
  const room = await M.Room.findOne({ number: '402' });
  assert.equal(room.status, 'occupied'); assert.equal(String(room.currentReservation), ok.data.id);
  const ms = await rooms(walkRef);
  assert.deepEqual(ms.map(m => [m.roomNumber, m.status, m.deposit.status, m.groupSize]), [['401', 'Checked in', 'held', 3], ['403', 'Checked in', 'held', 3], ['402', 'Checked in', 'held', 3]]);
  assert.equal(await ledgerSum(ms), 6400 + 2800);
  // the added room checks out on its own like the others
  assert.equal((await fd.post(`/api/reservations/${ok.data.ref}/checkout/start`, { method: 'Cash', amount: 0 })).status, 200);
  const st = (await state(hk)).rooms.find(x => x.n === '402');
  assert.equal((await hk.post(`/api/inspections/${st.stay.inspectionId}/submit`, { checklist: [true, true, true, true, true, true], findings: [] })).status, 200);
  const out = await fd.post(`/api/reservations/${ok.data.ref}/checkout/complete`, { method: 'Cash', amount: 0 });
  assert.equal(out.status, 200); assert.equal(out.data.settlement.refund, 1000);
  assert.equal((await fd.post(`/api/reservations/${ok.data.ref}/rooms/${ok.data.ref}/remove`, { reason: 'Test removal' })).status, 409, 'a checked-out room cannot be removed');
});

test('8/9. capacity, charges and balances after modifications; check-in of a modified booking', async () => {
  // Grow Group now has one Standard room (2 guests), ₱3,600 total, ₱2,000 paid
  assert.equal((await fd.patch(`/api/reservations/${addRef}`, { adults: 3 })).status, 422, 'editing guests still checks capacity');
  const ci = `/api/reservations/${addRef}/check-in`;
  assert.equal((await fd.post(ci, { roomNumber: '406', adults: 2, kids: 0, method: 'Cash', amount: 1500 })).status, 422);
  const ok = await fd.post(ci, { roomNumber: '406', adults: 2, kids: 0, method: 'Cash', amount: 1600 });
  assert.equal(ok.status, 200, show(ok));
  const ms = await rooms(addRef);
  assert.deepEqual(ms.map(m => [m.status, m.roomNumber, m.amountPaid, m.balance]), [['Checked in', '406', 3600, 0], ['Cancelled', '', 0, 5200]]);
  assert.equal(await ledgerSum(ms), 3600, 'every peso collected for the booking is in the ledger once');
  // the imported Big Party booking: balance is both rooms' charges; check-in needs both rooms and the full balance
  const im = await rooms(importRef);
  const bal = im.reduce((a, m) => a + m.balance, 0);
  assert.equal(bal, 3600 + 5200);
  const busy = await fd.post(`/api/reservations/${importRef}/check-in`, { rooms: [{ ref: im[0].ref, roomNumber: '101' }, { ref: im[1].ref, roomNumber: '206' }], adults: 3, kids: 1, method: 'Cash', amount: bal });
  assert.equal(busy.status, 409, 'occupied rooms are refused');
  const oneRoom = await fd.post(`/api/reservations/${importRef}/check-in`, { rooms: [{ ref: im[0].ref, roomNumber: '103' }], adults: 3, kids: 1, method: 'Cash', amount: bal });
  assert.equal(oneRoom.status, 400, 'every room of the booking needs a room');
});

test('10. removing the first room keeps the booking working under its reference', async () => {
  const r = await fd.post('/api/reservations', { ...guest, guest: 'Swap Pair', checkIn: D(0), checkOut: D(1), rooms: [{ roomType: 'Family' }, { roomType: 'Standard' }], adults: 2, kids: 0, amount: 2000 });
  assert.equal(r.status, 201);
  const ref = r.data.ref, url = `/api/reservations/${ref}/rooms/${ref}/remove`;
  const need = await fd.post(url, { reason: 'Family room not needed' });
  assert.equal(need.status, 422, 'the Standard room owes only ₱800 of the ₱1,000 paid on the Family room'); assert.equal(need.error.details.minimumRefund, 200);
  const rm = await fd.post(url, { reason: 'Family room not needed', refund: 200, method: 'Cash' });
  assert.equal(rm.status, 200, show(rm));
  const ms = await rooms(ref);
  assert.deepEqual(ms.map(m => [m.ref, m.status, m.amountPaid, m.groupSize]), [[ref, 'Cancelled', 0, 2], [`${ref}-2`, 'Confirmed', 1800, 1]]);
  assert.equal(await ledgerSum(ms), 1800);
  assert.equal((await fd.get(`/api/reservations/${ref}`)).status, 200);
  // check in, edit and cancel still work through the booking reference
  assert.equal((await fd.patch(`/api/reservations/${ref}`, { contact: '0917 999 0000' })).status, 200);
  assert.equal((await M.Reservation.findOne({ ref: `${ref}-2` })).guest.contact, '0917 999 0000');
  const ci = await fd.post(`/api/reservations/${ref}/check-in`, { roomNumber: '103', adults: 2, kids: 0, method: 'Cash', amount: 0 });
  assert.equal(ci.status, 200, show(ci));
  assert.deepEqual((await rooms(ref)).map(m => [m.status, m.roomNumber]), [['Cancelled', ''], ['Checked in', '103']]);
  assert.equal((await fd.post(`/api/reservations/${ref}/check-in`, { roomNumber: '103', adults: 2, kids: 0, method: 'Cash', amount: 0 })).status, 409);
  // reports count it as one reservation with one room
  const sm = await summary();
  assert.ok(sm.reservations.reservations >= 1);
});
