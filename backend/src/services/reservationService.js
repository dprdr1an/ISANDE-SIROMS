'use strict';
/**
 * Reservations, check-in, walk-in, guest transfer and checkout.
 * Every money amount is validated here against server-side balances;
 * the browser only proposes how much was received.
 */
const { Reservation, Room, OnlineBooking, Inspection, Incident, HousekeepingTask } = require('../models');
const { ROOM_TYPES, DEPOSIT, PRE_ARRIVAL, MAX_ROOMS_PER_BOOKING } = require('../config/business');
const { runWorkflow, opt } = require('../utils/workflow');
const { notFound, conflict, unprocessable, badRequest } = require('../utils/errors');
const { today, nights, addDays } = require('../utils/time');
const { money: fmt } = require('../utils/format');
const { REFS, actor, notify, transition, settle } = require('./shared');
const ledger = require('./ledger');
const tasks = require('./taskFactory');

const hist = (user, status, note = '') => ({ status, at: new Date(), ...actor(user), note });

async function getByRef(ref, session) {
  const r = await Reservation.findOne({ ref }, null, opt(session));
  if (!r) throw notFound('Reservation');
  return r;
}

async function list({ q, status, source } = {}) {
  const filter = {};
  if (status) filter.status = status;
  if (source) filter.source = source;
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ 'guest.name': rx }, { ref: rx }, { roomNumber: rx }, { source: rx }];
  }
  return Reservation.find(filter).sort({ checkIn: -1, createdAt: -1 }).limit(500);
}

/** Another pre-arrival booking holding this room for overlapping dates? `except`: one id or a list (the rooms of the same booking). */
async function roomConflict(roomId, checkIn, checkOut, except, session) {
  const ids = (Array.isArray(except) ? except : [except]).filter(Boolean);
  return Reservation.findOne({
    room: roomId, _id: { $nin: ids }, status: { $in: PRE_ARRIVAL },
    checkIn: { $lt: checkOut }, checkOut: { $gt: checkIn }
  }, null, opt(session));
}

/* ---------------- Multi-room bookings ----------------
 * A booking with several rooms is stored as one stay record per room (the
 * existing reservation shape), linked by `group` (the first room's _id),
 * `groupRef` (the booking reference), `groupIndex` (1..n) and `groupSize`.
 * The booking is created, paid, checked in, edited and cancelled as one;
 * checkout, the checkout inspection and the security deposit stay per room.
 */
const capacity = type => ROOM_TYPES[type].cap;

/**
 * Split the booking's guests over its rooms (in room order): every room gets
 * one adult first, then the remaining adults and children fill each room up
 * to its capacity. Refuses guests the rooms cannot hold.
 */
function splitGuests(adults, kids, types) {
  const caps = types.map(capacity);
  const total = adults + kids, room = caps.reduce((a, c) => a + c, 0);
  if (total > room)
    throw unprocessable(`${total} guests don't fit: ${types.length > 1 ? `these ${types.length} rooms sleep` : `a ${types[0]} room sleeps`} ${room}. Add another room.`, { code: 'OVER_CAPACITY', guests: total, capacity: room });
  if (adults < types.length) throw unprocessable(`Each room needs at least one adult: ${types.length} rooms, ${adults} adult${adults === 1 ? '' : 's'}.`, { code: 'ADULT_PER_ROOM' });
  const out = caps.map(() => ({ adults: 1, kids: 0 }));
  let a = adults - types.length, k = kids;
  caps.forEach((cap, i) => {
    const moreA = Math.min(cap - out[i].adults, a); out[i].adults += moreA; a -= moreA;
    const moreK = Math.min(cap - out[i].adults, k); out[i].kids += moreK; k -= moreK;
  });
  return out;
}

/** The request's rooms: `rooms: [{ roomType, roomNumber? }]`, or the single-room `roomType` / `roomNumber`. */
function requestedRooms(b) {
  const list = b.rooms && b.rooms.length ? b.rooms : [{ roomType: b.roomType, roomNumber: b.roomNumber }];
  if (!list.length || list.some(x => !x || !ROOM_TYPES[x.roomType])) throw badRequest('Choose a room type for every room.');
  if (list.length > MAX_ROOMS_PER_BOOKING) throw unprocessable(`A booking can hold up to ${MAX_ROOMS_PER_BOOKING} rooms.`);
  const numbers = list.map(x => x.roomNumber).filter(Boolean);
  const dup = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (dup) throw unprocessable(`Room ${dup} is selected twice. Choose a different room.`, { code: 'DUPLICATE_ROOM' });
  return list.map(x => ({ roomType: x.roomType, roomNumber: x.roomNumber || '' }));
}

/** Is this room free for the given dates? (Room record, a booking holding it, a guest staying past the check-in.) */
async function assertRoomFreeFor(room, type, checkIn, checkOut, except, s, { now = false } = {}) {
  if (room.type !== type) throw badRequest(`Room ${room.number} is a ${room.type} room.`);
  if (now) {
    if (room.status !== 'available' || room.currentReservation) throw conflict(`Room ${room.number} is not available.`);
  } else {
    if (room.status === 'maintenance' && checkIn <= today()) throw conflict(`Room ${room.number} is offline for maintenance.`);
    if (room.currentReservation) {
      const stay = await Reservation.findById(room.currentReservation, null, opt(s));
      if (stay && stay.checkOut > checkIn) throw conflict(`Room ${room.number} is occupied until ${stay.checkOut}.`);
    }
  }
  const clash = await roomConflict(room._id, checkIn, checkOut, except, s);
  if (clash) throw conflict(`Room ${room.number} is reserved for ${clash.guest.name} (${clash.ref}) ${now ? 'during this stay' : 'on overlapping dates'}.`);
}

/** Every stay record of the booking `r` belongs to (just `[r]` for a single room), in room order. */
async function bookingRooms(r, s) {
  if (!r.group) return [r];
  return Reservation.find({ group: r.group }, null, opt(s)).sort({ groupIndex: 1, _id: 1 });
}
/** Rooms still part of a booking: a room removed from a booking stays on file as Cancelled. */
const liveRooms = ms => ms.filter(m => m.status !== 'Cancelled');
const sumOf = (ms, k) => ms.reduce((a, m) => a + (m[k] || 0), 0);
/**
 * The booking a reference belongs to (the booking reference, or any of its rooms'):
 * `all` records, the `rooms` still in it, and whether it is a linked (multi-room) booking.
 */
async function loadBooking(ref, s) {
  const r = await getByRef(ref, s);
  const all = await bookingRooms(r, s);
  const grouped = all.length > 1;
  return { r, all, grouped, rooms: grouped ? liveRooms(all) : all, groupRef: r.groupRef || r.ref };
}

/** Spread one payment over the rooms of a booking: each room's minimum first, then room by room. */
function allocate(amount, totals, minimum) {
  const out = totals.map(t => Math.min(t, minimum));
  let left = amount - out.reduce((a, x) => a + x, 0);
  totals.forEach((t, i) => { const more = Math.min(t - out[i], left); out[i] += more; left -= more; });
  return out;
}
const groupFields = (primaryId, ref, i, n) => (n > 1 ? { group: primaryId, groupRef: ref, groupIndex: i + 1, groupSize: n } : {});
const memberRef = (ref, i) => (i === 0 ? ref : `${ref}-${i + 1}`);

function assertPayment(amount, due, label) {
  if (amount < due) throw unprocessable(`${label} of ${fmt(due - amount)} must be settled first.`);
  if (amount > due) throw unprocessable(`Amount received (${fmt(amount)}) is more than the ${fmt(due)} due. Enter the exact amount.`);
}

/* ---------------- Create (front desk) ---------------- */
/**
 * One or more rooms (`rooms: [{ roomType, roomNumber? }]`). A room number
 * assigns that room now (it must be free for the dates); without one the
 * room is assigned at check-in, as before. The guests must fit the rooms.
 * The front desk collects at least the deposit for every room; one payment
 * is spread over the rooms (each room's deposit first).
 */
async function createManual(user, b) {
  if (b.checkIn < today()) throw unprocessable('Check-in cannot be in the past.');
  if (b.checkOut <= b.checkIn) throw unprocessable('Check-out must be after check-in.');
  const n = nights(b.checkIn, b.checkOut);
  if (n > 30) throw unprocessable('Reservations are limited to 30 nights.');
  const wanted = requestedRooms(b);
  const split = splitGuests(b.adults, b.kids, wanted.map(x => x.roomType));
  const totals = wanted.map(x => ROOM_TYPES[x.roomType].rate * n);
  const total = totals.reduce((a, t) => a + t, 0), minimum = DEPOSIT * wanted.length;
  if (b.amount < minimum) throw unprocessable(`Collect at least the ${fmt(minimum)} deposit${wanted.length > 1 ? ` (${fmt(DEPOSIT)} per room)` : ''} before confirming.`);
  if (b.amount > total) throw unprocessable(`Amount received (${fmt(b.amount)}) is more than the ${fmt(total)} total.`);
  if (b.clientRequestId) {
    const dup = await Reservation.findOne({ clientRequestId: b.clientRequestId });
    if (dup) return dup;                           // retried submit — same reservation
  }
  return runWorkflow(async s => {
    const roomDocs = [];
    for (const w of wanted) {
      if (!w.roomNumber) { roomDocs.push(null); continue; }
      const room = await Room.findOne({ number: w.roomNumber }, null, opt(s));
      if (!room) throw notFound(`Room ${w.roomNumber}`);
      await assertRoomFreeFor(room, w.roomType, b.checkIn, b.checkOut, null, s);
      roomDocs.push(room);
    }
    const paid = allocate(b.amount, totals, DEPOSIT);
    const ref = await REFS.reservation(s);
    const made = [];
    for (let i = 0; i < wanted.length; i++) {
      const status = paid[i] >= totals[i] ? 'Confirmed' : 'Pending payment';
      const room = roomDocs[i];
      const [r] = await Reservation.create([{
        ref: memberRef(ref, i), clientRequestId: i === 0 ? b.clientRequestId : undefined,
        ...groupFields(made[0] ? made[0]._id : null, ref, i, wanted.length),
        guest: { name: b.guest, contact: b.contact }, source: 'Front Desk',
        checkIn: b.checkIn, checkOut: b.checkOut, roomType: wanted[i].roomType, room: room ? room._id : null, roomNumber: room ? room.number : '',
        adults: split[i].adults, kids: split[i].kids,
        charges: [{ description: `Room charge · ${n} night${n > 1 ? 's' : ''}${wanted.length > 1 ? ` · room ${i + 1} of ${wanted.length}` : ''}`, amount: totals[i], kind: 'room' }],
        amountPaid: paid[i], status, createdBy: user._id,
        statusHistory: [hist(user, status, wanted.length > 1 ? `Reservation taken at the front desk · room ${i + 1} of ${wanted.length} (${ref})` : 'Reservation taken at the front desk')]
      }], opt(s));
      made.push(r);
    }
    // The first room's record is the booking's anchor: point it at itself too.
    if (made.length > 1) made[0] = await Reservation.findOneAndUpdate({ _id: made[0]._id }, { $set: groupFields(made[0]._id, ref, 0, made.length) }, opt(s, { new: true }));
    for (let i = 0; i < made.length; i++)
      await ledger.record({ key: `reservation:${made[i]._id}`, reservation: made[i]._id, bookingRef: made[i].ref, guestName: b.guest, roomNumber: made[i].roomNumber, type: made[i].status === 'Confirmed' ? 'Reservation payment' : 'Deposit', method: b.method, amount: paid[i], user }, s);
    return made[0];
  });
}

/** Update guest details on a booking that has not arrived yet (every room of a multi-room booking). */
async function updateDetails(user, ref, b) {
  const { r, grouped, rooms: members } = await loadBooking(ref);
  if (!grouped) {
    if (!PRE_ARRIVAL.includes(r.status)) throw conflict('Only bookings that have not checked in can be edited.');
    const set = {};
    if (b.guest != null) set['guest.name'] = b.guest;
    if (b.contact != null) set['guest.contact'] = b.contact;
    if (b.adults != null) set.adults = b.adults;
    if (b.kids != null) set.kids = b.kids;
    if (b.markReviewed && r.status === 'Needs review') set.status = r.balance <= 0 ? 'Confirmed' : 'Pending payment';
    return transition(Reservation, { _id: r._id, status: r.status }, { $set: set, $push: { statusHistory: hist(user, set.status || r.status, 'Details updated') } });
  }
  if (!members.length || members.some(m => !PRE_ARRIVAL.includes(m.status))) throw conflict('Only bookings that have not checked in can be edited.');
  const sum = k => members.reduce((a, m) => a + m[k], 0);
  const split = (b.adults != null || b.kids != null) ? splitGuests(b.adults ?? sum('adults'), b.kids ?? sum('kids'), members.map(m => m.roomType)) : null;
  return runWorkflow(async s => {
    let first = null;
    for (let i = 0; i < members.length; i++) {
      const m = members[i], set = {};
      if (b.guest != null) set['guest.name'] = b.guest;
      if (b.contact != null) set['guest.contact'] = b.contact;
      if (split) { set.adults = split[i].adults; set.kids = split[i].kids; }
      if (b.markReviewed && m.status === 'Needs review') set.status = m.balance <= 0 ? 'Confirmed' : 'Pending payment';
      const out = await transition(Reservation, { _id: m._id, status: m.status }, { $set: set, $push: { statusHistory: hist(user, set.status || m.status, 'Details updated') } }, s);
      if (i === 0) first = out;
    }
    return first;
  });
}

/* ---------------- Online booking import ---------------- */
/**
 * Price of each room the channel booked: the per-room totals it sent, or the
 * booking total split by nightly rate (the last room takes any rounding).
 */
function channelPrices(booked, total) {
  if (booked.length === 1) return [total];
  if (booked.every(x => x.total > 0) && booked.reduce((a, x) => a + x.total, 0) === total) return booked.map(x => x.total);
  const rates = booked.map(x => ROOM_TYPES[x.roomType].rate), all = rates.reduce((a, x) => a + x, 0);
  const out = rates.map(x => Math.round(total * x / all));
  out[out.length - 1] = total - out.slice(0, -1).reduce((a, x) => a + x, 0);
  return out;
}
/**
 * Import a booking received from a connected site as one reservation. The
 * rooms the channel booked keep its price and payment; front desk staff can
 * add rooms (charged at the hotel rate, due at check-in) and assign room
 * numbers (`rooms: [{ roomType, roomNumber? }]`, channel rooms first). The
 * guests must fit the rooms. The external reference and guest are kept on
 * every room of the booking.
 */
async function importOnline(user, externalId, body = {}) {
  const b = await OnlineBooking.findOne({ externalId });
  if (!b) throw notFound('Online booking');
  if (b.status === 'Imported') throw conflict('This booking has already been imported.', 'ALREADY_DONE');
  const n = nights(b.checkIn, b.checkOut);
  const booked = b.rooms && b.rooms.length ? b.rooms.map(x => ({ roomType: x.roomType, total: x.total })) : [{ roomType: b.roomType, total: b.total }];
  const wanted = body.rooms && body.rooms.length ? requestedRooms(body) : booked.map(x => ({ roomType: x.roomType, roomNumber: '' }));
  if (wanted.length < booked.length || booked.some((x, i) => wanted[i].roomType !== x.roomType))
    throw badRequest(`Keep the ${booked.length > 1 ? `${booked.length} rooms` : 'room'} booked on ${b.source} (${booked.map(x => x.roomType).join(', ')}) first; add any extra rooms after ${booked.length > 1 ? 'them' : 'it'}.`);
  const split = splitGuests(b.adults, b.kids, wanted.map(w => w.roomType));
  const prices = channelPrices(booked, b.total);
  return runWorkflow(async s => {
    let r = await Reservation.findOne({ clientRequestId: `import-${b._id}` }, null, opt(s));
    if (!r) {
      const roomDocs = [];
      for (const w of wanted) {
        if (!w.roomNumber) { roomDocs.push(null); continue; }
        const room = await Room.findOne({ number: w.roomNumber }, null, opt(s));
        if (!room) throw notFound(`Room ${w.roomNumber}`);
        await assertRoomFreeFor(room, w.roomType, b.checkIn, b.checkOut, null, s);
        roomDocs.push(room);
      }
      const ref = await REFS.reservation(s);
      const made = [];
      for (let i = 0; i < wanted.length; i++) {
        const channel = i < booked.length, room = roomDocs[i];
        const charge = channel ? prices[i] : ROOM_TYPES[wanted[i].roomType].rate * n;
        const paid = channel && b.prepaid ? charge : 0;
        const status = channel && b.prepaid ? 'Confirmed' : 'Pending payment';   // as before for the booked rooms; added rooms are due at check-in
        const note = wanted.length > 1
          ? `Imported from ${b.source} (${b.externalId}) · room ${i + 1} of ${wanted.length}${channel ? '' : ', added at import'}`
          : `Imported from ${b.source} (${b.externalId})`;
        const [m] = await Reservation.create([{
          ref: memberRef(ref, i), externalRef: b.externalId, clientRequestId: i === 0 ? `import-${b._id}` : `import-${b._id}-${i + 1}`,
          ...groupFields(made[0] ? made[0]._id : null, ref, i, wanted.length),
          guest: { name: b.guest, contact: b.contact }, source: b.source,
          checkIn: b.checkIn, checkOut: b.checkOut, roomType: wanted[i].roomType, room: room ? room._id : null, roomNumber: room ? room.number : '',
          adults: wanted.length > 1 ? split[i].adults : b.adults, kids: wanted.length > 1 ? split[i].kids : b.kids,
          charges: [{ description: channel ? `Room charge · ${n} nights` : `Room charge · ${n} night${n > 1 ? 's' : ''} · added at import`, amount: charge, kind: 'room' }],
          amountPaid: paid, status, createdBy: user._id, statusHistory: [hist(user, status, note)]
        }], opt(s));
        made.push(m);
      }
      if (made.length > 1) made[0] = await Reservation.findOneAndUpdate({ _id: made[0]._id }, { $set: groupFields(made[0]._id, ref, 0, made.length) }, opt(s, { new: true }));
      r = made[0];
    }
    // The channel's payment, per booked room (idempotent, so a retried import never records it twice).
    if (b.prepaid) {
      const ms = (await bookingRooms(r, s)).slice(0, booked.length);
      for (let i = 0; i < ms.length; i++)
        await ledger.record({ key: i === 0 ? `import:${b._id}` : `import:${b._id}:${i + 1}`, reservation: ms[i]._id, bookingRef: ms[i].ref, guestName: ms[i].guest.name, roomNumber: ms[i].roomNumber, type: 'Reservation payment', method: 'Online', amount: prices[i], user }, s);
    }
    await transition(OnlineBooking, { _id: b._id, status: 'Pending' }, { $set: { status: 'Imported', importedAs: r._id, importedAt: new Date() } }, s, 'This booking has already been imported.');
    return r;
  });
}

/* ---------------- Check-in (reserved guest) ---------------- */
/**
 * Single room: `roomNumber`. Multi-room booking: `rooms: [{ ref, roomNumber }]`
 * for every room of the booking, checked in together. The payment must
 * settle the booking's whole balance; it is recorded against each room.
 */
async function checkIn(user, ref, b) {
  return runWorkflow(async s => {
    const { r, grouped, rooms: members, groupRef } = await loadBooking(ref, s);
    if (grouped) {
      if (!members.length) throw conflict(`${groupRef} is cancelled.`, 'ALREADY_DONE');
      if (!members.some(m => PRE_ARRIVAL.includes(m.status))) throw conflict(`${r.guest.name} is not awaiting check-in (status: ${members[0].status}).`, 'ALREADY_DONE');
      return checkInBooking(user, members, b, s);
    }
    if (!PRE_ARRIVAL.includes(r.status)) throw conflict(`${r.guest.name} is not awaiting check-in (status: ${r.status}).`, 'ALREADY_DONE');
    assertPayment(b.amount, r.balance, 'Outstanding balance');
    const room = await Room.findOne({ number: b.roomNumber }, null, opt(s));
    if (!room) throw notFound('Room');
    if (!(room.status === 'available' && !room.currentReservation) && String(room.currentReservation) !== String(r._id))
      throw conflict(`Room ${room.number} is not available (${room.status}).`);
    const clash = await roomConflict(room._id, r.checkIn, r.checkOut, r._id, s);
    if (clash) throw conflict(`Room ${room.number} is reserved for ${clash.guest.name} (${clash.ref}) on overlapping dates.`);
    // Claim the room (idempotent for a retried request).
    await transition(Room, { _id: room._id, $or: [{ status: 'available', currentReservation: null }, { currentReservation: r._id }] },
      { $set: { status: 'occupied', currentReservation: r._id }, $push: { statusHistory: { ...actor(user), what: `Occupied — ${r.guest.name} checked in (${r.ref})` } } }, s,
      `Room ${room.number} was just taken. Choose another room.`);
    if (b.amount > 0) await ledger.record({ key: `checkin:${r._id}`, reservation: r._id, bookingRef: r.ref, guestName: r.guest.name, roomNumber: room.number, type: 'Check-in payment', method: b.method, amount: b.amount, user }, s);
    return transition(Reservation, { _id: r._id, status: { $in: PRE_ARRIVAL } }, {
      $set: { status: 'Checked in', room: room._id, roomNumber: room.number, adults: b.adults, kids: b.kids, amountPaid: r.total, deposit: { amount: DEPOSIT, status: 'held' }, checkedInAt: new Date() },
      $push: { statusHistory: hist(user, 'Checked in', `Room ${room.number}`) }
    }, s, 'This reservation was already checked in.');
  });
}

async function checkInBooking(user, members, b, s) {
  if (members.some(m => !PRE_ARRIVAL.includes(m.status))) throw conflict('Part of this booking is already checked in. Refresh and try again.', 'ALREADY_DONE');
  // A linked booking with one room left may also be checked in with a plain `roomNumber`.
  const picks = b.rooms || (members.length === 1 && b.roomNumber ? [{ ref: members[0].ref, roomNumber: b.roomNumber }] : []);
  const byRef = new Map(picks.map(p => [p.ref, p.roomNumber]));
  if (picks.length !== members.length || members.some(m => !byRef.get(m.ref)))
    throw badRequest(`Assign a room to each of the ${members.length} rooms in this booking.`);
  const numbers = members.map(m => byRef.get(m.ref));
  const dup = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (dup) throw unprocessable(`Room ${dup} is selected twice. Choose a different room.`, { code: 'DUPLICATE_ROOM' });
  const due = members.reduce((a, m) => a + m.balance, 0);
  assertPayment(b.amount, due, 'Outstanding balance');
  const ids = members.map(m => m._id);
  const rooms = [];
  for (let i = 0; i < members.length; i++) {
    const m = members[i], room = await Room.findOne({ number: numbers[i] }, null, opt(s));
    if (!room) throw notFound(`Room ${numbers[i]}`);
    if (!(room.status === 'available' && !room.currentReservation) && !ids.some(id => String(id) === String(room.currentReservation)))
      throw conflict(`Room ${room.number} is not available (${room.status}).`);
    const clash = await roomConflict(room._id, m.checkIn, m.checkOut, ids, s);
    if (clash) throw conflict(`Room ${room.number} is reserved for ${clash.guest.name} (${clash.ref}) on overlapping dates.`);
    rooms.push(room);
  }
  const split = splitGuests(b.adults, b.kids, rooms.map(x => x.type));
  let first = null;
  for (let i = 0; i < members.length; i++) {
    const m = members[i], room = rooms[i];
    await transition(Room, { _id: room._id, $or: [{ status: 'available', currentReservation: null }, { currentReservation: m._id }] },
      { $set: { status: 'occupied', currentReservation: m._id }, $push: { statusHistory: { ...actor(user), what: `Occupied — ${m.guest.name} checked in (${m.groupRef || m.ref}, room ${i + 1} of ${members.length})` } } }, s,
      `Room ${room.number} was just taken. Choose another room.`);
    if (m.balance > 0) await ledger.record({ key: `checkin:${m._id}`, reservation: m._id, bookingRef: m.ref, guestName: m.guest.name, roomNumber: room.number, type: 'Check-in payment', method: b.method, amount: m.balance, user }, s);
    const out = await transition(Reservation, { _id: m._id, status: { $in: PRE_ARRIVAL } }, {
      $set: { status: 'Checked in', room: room._id, roomNumber: room.number, adults: split[i].adults, kids: split[i].kids, amountPaid: m.total, deposit: { amount: DEPOSIT, status: 'held' }, checkedInAt: new Date() },
      $push: { statusHistory: hist(user, 'Checked in', `Room ${room.number} (room ${i + 1} of ${members.length})`) }
    }, s, 'This reservation was already checked in.');
    if (i === 0) first = out;
  }
  return first;
}

/* ---------------- Cancellation (before arrival) ---------------- */
/**
 * Cancel a booking that has not checked in. The front desk records a reason
 * and, if money was collected, how much of it is refunded (0 to the amount
 * paid). A refund is written to the ledger as a negative 'Refund' entry.
 */
async function cancel(user, ref, b) {
  return runWorkflow(async s => {
    const { r, grouped, rooms: members, groupRef } = await loadBooking(ref, s);
    if (!members.length || (!grouped && r.status === 'Cancelled')) throw conflict(`${grouped ? groupRef : r.ref} is already cancelled.`, 'ALREADY_DONE');
    if (members.some(m => !PRE_ARRIVAL.includes(m.status))) throw conflict('Only bookings that have not checked in can be cancelled.');
    const paid = members.reduce((a, m) => a + (m.amountPaid || 0), 0);
    const refund = b.refund || 0;
    if (refund > paid) throw unprocessable(`The refund (${fmt(refund)}) cannot be more than the ${fmt(paid)} paid.`);
    if (refund > 0 && !b.method) throw badRequest('Choose how the refund is paid.');
    const money = refund > 0 ? `refunded ${fmt(refund)}${refund < paid ? `, kept ${fmt(paid - refund)}` : ''}` : paid > 0 ? `kept ${fmt(paid)} (no refund)` : 'nothing paid';
    const note = `${b.reason} · ${money}`;
    // A refund is taken from the rooms' payments, last room first.
    let left = refund, first = null;
    for (let i = members.length - 1; i >= 0; i--) {
      const m = members[i], back = Math.min(left, m.amountPaid || 0); left -= back;
      if (back > 0) await ledger.record({ key: `cancel-refund:${m._id}`, reservation: m._id, bookingRef: m.ref, guestName: m.guest.name, roomNumber: m.roomNumber, type: 'Refund', method: b.method, amount: -back, user }, s);
      const out = await transition(Reservation, { _id: m._id, status: { $in: PRE_ARRIVAL } }, {
        $set: { status: 'Cancelled', amountPaid: (m.amountPaid || 0) - back },
        $push: { statusHistory: hist(user, 'Cancelled', grouped ? `${note} (whole booking, ${members.length} room${members.length > 1 ? 's' : ''})` : note) }
      }, s, 'This booking was just checked in or cancelled by someone else. Refresh and try again.');
      if (i === 0) first = out;
    }
    const label = grouped ? `${groupRef}, ${members.length} room${members.length > 1 ? 's' : ''}` : r.ref;
    await notify(['manager'], 'Booking cancelled', `${r.guest.name} (${label}) was cancelled by ${user.name}. ${note}.`, s);
    return first;
  });
}

/* ---------------- Walk-in registration ---------------- */
/**
 * One or more rooms (`rooms: [{ roomType, roomNumber }]`), checked in now.
 * The room charge and the security deposit of every room are collected up front.
 */
async function walkIn(user, b) {
  if (b.clientRequestId) {
    const dup = await Reservation.findOne({ clientRequestId: b.clientRequestId });
    if (dup) return dup;
  }
  const wanted = requestedRooms(b);
  if (wanted.some(w => !w.roomNumber)) throw badRequest('Choose an available room for every room.');
  return runWorkflow(async s => {
    const start = today(), end = addDays(start, b.nights);
    const rooms = [];
    for (const w of wanted) {
      const room = await Room.findOne({ number: w.roomNumber }, null, opt(s));
      if (!room) throw notFound('Room');
      await assertRoomFreeFor(room, w.roomType, start, end, null, s, { now: true });
      rooms.push(room);
    }
    const split = splitGuests(b.adults, b.kids, rooms.map(x => x.type));
    const charges = rooms.map(x => x.rate * b.nights);
    const total = charges.reduce((a, c) => a + c, 0) + DEPOSIT * rooms.length;
    assertPayment(b.amount, total, rooms.length > 1 ? 'Room charges and deposits' : 'Room charge and deposit');
    const ref = await REFS.walkin(s);
    const made = [];
    for (let i = 0; i < rooms.length; i++) {
      const room = rooms[i];
      const [r] = await Reservation.create([{
        ref: memberRef(ref, i), clientRequestId: i === 0 ? b.clientRequestId : undefined,
        ...groupFields(made[0] ? made[0]._id : null, ref, i, rooms.length),
        guest: { name: b.guest, contact: b.contact }, source: 'Walk-in',
        checkIn: start, checkOut: end, roomType: room.type, room: room._id, roomNumber: room.number,
        adults: split[i].adults, kids: split[i].kids,
        charges: [{ description: `Room charge · ${b.nights} night${b.nights > 1 ? 's' : ''}`, amount: charges[i], kind: 'room' }],
        amountPaid: charges[i], deposit: { amount: DEPOSIT, status: 'held' }, status: 'Checked in', checkedInAt: new Date(),
        createdBy: user._id, statusHistory: [hist(user, 'Checked in', rooms.length > 1 ? `Walk-in, Room ${room.number} (room ${i + 1} of ${rooms.length}, ${ref})` : `Walk-in, Room ${room.number}`)]
      }], opt(s));
      made.push(r);
      await transition(Room, { _id: room._id, status: 'available', currentReservation: null },
        { $set: { status: 'occupied', currentReservation: r._id }, $push: { statusHistory: { ...actor(user), what: `Occupied — walk-in ${r.guest.name} (${ref})` } } }, s,
        `Room ${room.number} was just taken. Choose another room.`);
      await ledger.record({ key: `walkin:${r._id}`, reservation: r._id, bookingRef: r.ref, guestName: r.guest.name, roomNumber: room.number, type: 'Walk-in payment', method: b.method, amount: charges[i] + DEPOSIT, user }, s);
    }
    if (made.length > 1) made[0] = await Reservation.findOneAndUpdate({ _id: made[0]._id }, { $set: groupFields(made[0]._id, ref, 0, made.length) }, opt(s, { new: true }));
    return made[0];
  });
}

/* ---------------- Add or remove a room on an existing booking ---------------- */
/**
 * Add a room to a booking (`{ roomType, roomNumber?, adults?, kids?, method?, amount? }`).
 * Before check-in: the room joins the booking for its dates (a room number is
 * optional); `adults` / `kids` are the booking's new guest totals, re-split
 * over every room. A front-desk booking collects at least the room's deposit.
 * While guests are in house: the room is checked in now (an available room is
 * required) for the nights left; `adults` / `kids` are the guests in the new
 * room; its charge and security deposit are collected now, as for a walk-in.
 * A single-room booking becomes a linked booking; nothing else is duplicated.
 */
async function addRoom(user, ref, b) {
  if (b.clientRequestId) {
    const dup = await Reservation.findOne({ clientRequestId: b.clientRequestId });
    if (dup) return dup;                           // retried submit — the same added room
  }
  return runWorkflow(async s => {
    const { all, rooms: members, groupRef } = await loadBooking(ref, s);
    if (!members.length || members.every(m => m.status === 'Cancelled')) throw conflict('This booking is cancelled.');
    const pre = members.every(m => PRE_ARRIVAL.includes(m.status));
    const inHouse = !pre && members.some(m => m.status === 'Checked in') && !members.some(m => PRE_ARRIVAL.includes(m.status));
    if (!pre && !inHouse) throw conflict('Rooms can only be added before check-in or while the guests are in house.');
    if (members.length >= MAX_ROOMS_PER_BOOKING) throw unprocessable(`A booking can hold up to ${MAX_ROOMS_PER_BOOKING} rooms.`);
    const first = members[0];
    const start = pre ? first.checkIn : today(), end = members.reduce((a, m) => (m.checkOut > a ? m.checkOut : a), first.checkOut);
    if (end <= start) throw conflict('This booking checks out today, so there are no nights left to add a room for.');
    const n = nights(start, end), charge = ROOM_TYPES[b.roomType].rate * n;
    let room = null;
    if (b.roomNumber) {
      if (members.some(m => m.roomNumber === b.roomNumber)) throw unprocessable(`Room ${b.roomNumber} is already in this booking.`, { code: 'DUPLICATE_ROOM' });
      room = await Room.findOne({ number: b.roomNumber }, null, opt(s));
      if (!room) throw notFound(`Room ${b.roomNumber}`);
      await assertRoomFreeFor(room, b.roomType, start, end, all.map(m => m._id), s, { now: inHouse });
    } else if (inHouse) throw badRequest('Choose an available room: this booking is already checked in.');
    let split = null, guests;
    if (pre) split = splitGuests(b.adults ?? sumOf(members, 'adults'), b.kids ?? sumOf(members, 'kids'), [...members.map(m => m.roomType), b.roomType]);
    else { guests = { adults: b.adults ?? 1, kids: b.kids ?? 0 }; splitGuests(guests.adults, guests.kids, [b.roomType]); }
    const amount = b.amount || 0;
    if (inHouse) assertPayment(amount, charge + DEPOSIT, 'Room charge and deposit');
    else {
      const minimum = first.source === 'Front Desk' ? Math.min(DEPOSIT, charge) : 0;
      if (amount < minimum) throw unprocessable(`Collect at least the ${fmt(minimum)} deposit for the new room.`);
      if (amount > charge) throw unprocessable(`Amount received (${fmt(amount)}) is more than the ${fmt(charge)} room charge.`);
    }
    if (amount > 0 && !b.method) throw badRequest('Choose how the payment is made.');
    // Link the rooms (a single-room booking becomes a linked booking anchored on its own record).
    const anchor = first.group || first._id, count = members.length + 1;
    const used = all.map(m => (m.ref === groupRef ? 1 : Number(m.ref.slice(groupRef.length + 1)) || 0));
    const newRef = `${groupRef}-${Math.max(1, ...used) + 1}`;
    const label = room ? `Room ${room.number}` : `A ${b.roomType} room`;
    for (let i = 0; i < members.length; i++) {
      const m = members[i], set = { group: anchor, groupRef, groupIndex: i + 1, groupSize: count };
      if (split) { set.adults = split[i].adults; set.kids = split[i].kids; }
      await transition(Reservation, { _id: m._id, status: m.status }, { $set: set, $push: { statusHistory: hist(user, m.status, `${label} added to the booking (${count} rooms)`) } }, s,
        'This booking was just changed by someone else. Refresh and try again.');
    }
    const status = inHouse ? 'Checked in' : amount >= charge ? 'Confirmed' : 'Pending payment';
    const [nr] = await Reservation.create([{
      ref: newRef, clientRequestId: b.clientRequestId, externalRef: first.externalRef,
      group: anchor, groupRef, groupIndex: count, groupSize: count,
      guest: { name: first.guest.name, contact: first.guest.contact }, source: first.source,
      checkIn: start, checkOut: end, roomType: b.roomType, room: room ? room._id : null, roomNumber: room ? room.number : '',
      adults: split ? split[count - 1].adults : guests.adults, kids: split ? split[count - 1].kids : guests.kids,
      charges: [{ description: `Room charge · ${n} night${n > 1 ? 's' : ''} · added to booking ${groupRef}`, amount: charge, kind: 'room' }],
      amountPaid: inHouse ? charge : amount,
      ...(inHouse ? { deposit: { amount: DEPOSIT, status: 'held' }, checkedInAt: new Date() } : {}),
      status, createdBy: user._id,
      statusHistory: [hist(user, status, inHouse ? `${label} added to booking ${groupRef} and checked in` : `${label} added to booking ${groupRef}`)]
    }], opt(s));
    if (inHouse) await transition(Room, { _id: room._id, status: 'available', currentReservation: null },
      { $set: { status: 'occupied', currentReservation: nr._id }, $push: { statusHistory: { ...actor(user), what: `Occupied — ${nr.guest.name} (${groupRef}, room added)` } } }, s,
      `Room ${room.number} was just taken. Choose another room.`);
    if (amount > 0) await ledger.record({ key: `add-room:${nr._id}`, reservation: nr._id, bookingRef: nr.ref, guestName: nr.guest.name, roomNumber: nr.roomNumber,
      type: inHouse ? 'Check-in payment' : status === 'Confirmed' ? 'Reservation payment' : 'Deposit', method: b.method, amount, user }, s);
    return nr;
  });
}

/**
 * Remove a room from a booking that has not checked in
 * (`{ reason, refund?, method?, adults?, kids? }`). The remaining rooms must
 * still sleep every guest (`adults` / `kids` can lower the totals). Of what was
 * paid for the room, `refund` goes back to the guest and the rest is moved to
 * the other rooms' balances; nothing is kept silently. The room stays on file
 * as Cancelled with its payments, so history is preserved.
 */
async function removeRoom(user, ref, roomRef, b) {
  return runWorkflow(async s => {
    const { all, rooms: members, groupRef } = await loadBooking(ref, s);
    const m = members.find(x => x.ref === roomRef);
    if (!m) {
      if (all.some(x => x.ref === roomRef)) throw conflict('This room was already removed from the booking.', 'ALREADY_DONE');
      throw notFound(`Room ${roomRef} in this booking`);
    }
    const name = m.roomNumber ? `Room ${m.roomNumber}` : `This ${m.roomType} room`;
    if (!PRE_ARRIVAL.includes(m.status)) throw conflict(m.status === 'Checked in' ? `${name} is checked in and can't be removed. Check it out instead.` : `${name} has already been checked in (${m.status}) and can't be removed.`);
    if (members.some(x => !PRE_ARRIVAL.includes(x.status))) throw conflict('Rooms can only be removed before the booking checks in.');
    if (members.length < 2) throw conflict('This is the only room in the booking. Cancel the booking instead.');
    const rest = members.filter(x => x !== m);
    const adults = b.adults ?? sumOf(members, 'adults'), kids = b.kids ?? sumOf(members, 'kids');
    const cap = rest.reduce((a, x) => a + ROOM_TYPES[x.roomType].cap, 0);
    if (adults + kids > cap) throw unprocessable(`Removing ${name.toLowerCase().startsWith('room') ? name : 'this room'} would leave ${adults + kids} guests in rooms that sleep ${cap}. Lower the guest count or keep the room.`, { code: 'OVER_CAPACITY', guests: adults + kids, capacity: cap });
    const split = splitGuests(adults, kids, rest.map(x => x.roomType));
    const paid = m.amountPaid || 0, refund = b.refund || 0;
    if (refund > paid) throw unprocessable(`The refund (${fmt(refund)}) cannot be more than the ${fmt(paid)} paid for this room.`);
    if (refund > 0 && !b.method) throw badRequest('Choose how the refund is paid.');
    const owed = rest.reduce((a, x) => a + Math.max(0, x.balance), 0);
    if (paid - refund > owed) throw unprocessable(`The other rooms owe only ${fmt(owed)}. Refund at least ${fmt(paid - owed)} of the ${fmt(paid)} paid for this room.`, { code: 'REFUND_REQUIRED', minimumRefund: paid - owed });
    const moved = paid - refund;
    if (refund > 0) await ledger.record({ key: `remove-room-refund:${m._id}`, reservation: m._id, bookingRef: m.ref, guestName: m.guest.name, roomNumber: m.roomNumber, type: 'Refund', method: b.method, amount: -refund, user }, s);
    const money = paid > 0 ? [refund > 0 && `refunded ${fmt(refund)}`, moved > 0 && `${fmt(moved)} moved to the other rooms`].filter(Boolean).join(', ') : 'nothing paid';
    await transition(Reservation, { _id: m._id, status: m.status }, {
      $set: { status: 'Cancelled', amountPaid: 0 },
      $push: { statusHistory: hist(user, 'Cancelled', `Removed from booking ${groupRef}: ${b.reason} · ${money}`) }
    }, s, 'This booking was just changed by someone else. Refresh and try again.');
    let left = moved, first = null;
    for (let i = 0; i < rest.length; i++) {
      const x = rest[i], add = Math.min(Math.max(0, x.balance), left); left -= add;
      const set = { groupIndex: i + 1, groupSize: rest.length, adults: split[i].adults, kids: split[i].kids, amountPaid: (x.amountPaid || 0) + add };
      if (add > 0 && x.status === 'Pending payment' && set.amountPaid >= x.total) set.status = 'Confirmed';
      const out = await transition(Reservation, { _id: x._id, status: x.status }, {
        $set: set, $push: { statusHistory: hist(user, set.status || x.status, `${name} removed from the booking${add > 0 ? ` · ${fmt(add)} of its payment moved to this room` : ''}`) }
      }, s, 'This booking was just changed by someone else. Refresh and try again.');
      if (i === 0) first = out;
    }
    return first;
  });
}

/* ---------------- Transfer an in-house guest ---------------- */
async function transfer(user, fromNumber, toNumber) {
  if (fromNumber === toNumber) throw badRequest('Choose a different room.');
  return runWorkflow(async s => {
    const from = await Room.findOne({ number: fromNumber }, null, opt(s));
    const to = await Room.findOne({ number: toNumber }, null, opt(s));
    if (!from || !to) throw notFound('Room');
    if (!from.currentReservation) throw conflict(`Room ${fromNumber} has no guest.`);
    const r = await Reservation.findById(from.currentReservation, null, opt(s));
    if (!r || r.status !== 'Checked in') throw conflict('Only checked-in guests can be transferred (not during checkout).');
    if (to.status !== 'available' || to.currentReservation) throw conflict(`Room ${toNumber} is not available.`);
    const clash = await roomConflict(to._id, today(), r.checkOut, r._id, s);
    if (clash) throw conflict(`Room ${toNumber} is reserved for ${clash.guest.name} (${clash.ref}).`);
    await transition(Room, { _id: to._id, status: 'available', currentReservation: null }, { $set: { status: 'occupied', currentReservation: r._id }, $push: { statusHistory: { ...actor(user), what: `Occupied — ${r.guest.name} transferred from ${fromNumber}` } } }, s);
    await transition(Room, { _id: from._id, currentReservation: r._id }, { $set: { status: 'cleaning', currentReservation: null }, $push: { statusHistory: { ...actor(user), what: `Vacated — guest moved to ${toNumber}` } } }, s);
    await tasks.ensureCleaningTask(from, { type: 'Checkout cleaning', priority: 'High', note: `Turnover after transfer to Room ${toNumber}` }, user, s);
    const updated = await transition(Reservation, { _id: r._id, status: 'Checked in' }, { $set: { room: to._id, roomNumber: to.number, roomType: to.type }, $push: { statusHistory: hist(user, 'Checked in', `Transferred ${fromNumber} → ${toNumber}`) } }, s);
    await notify(['supervisor', 'housekeeper'], 'Room needs turnover', `Room ${fromNumber} was vacated after a guest transfer.`, s);
    return updated;
  });
}

/* ---------------- Checkout, step 1: settle balance → inspection ---------------- */
async function startCheckout(user, ref, b) {
  return runWorkflow(async s => {
    const r = await getByRef(ref, s);
    if (r.status === 'Pending Room Inspection') throw conflict(`Room ${r.roomNumber} is already with housekeeping for inspection.`, 'ALREADY_DONE');
    if (r.status !== 'Checked in') throw conflict(`Checkout can't start: booking status is ${r.status}.`);
    const room = await Room.findById(r.room, null, opt(s));
    if (!room || String(room.currentReservation) !== String(r._id)) throw conflict('Room record does not match this stay. Contact a manager.');
    assertPayment(b.amount, r.balance, 'Room balance');
    if (b.amount > 0) await ledger.record({ key: `checkout-balance:${r._id}`, reservation: r._id, bookingRef: r.ref, guestName: r.guest.name, roomNumber: room.number, type: 'Check-out payment', method: b.method, amount: b.amount, user }, s);
    let insp = await Inspection.findOne({ reservation: r._id }, null, opt(s));
    if (!insp) [insp] = await Inspection.create([{ reservation: r._id, bookingRef: r.ref, room: room._id, roomNumber: room.number, requestedBy: user._id, requestedByName: user.name }], opt(s));
    await tasks.ensureInspectionTask(room, r, insp, user, s);
    const updated = await transition(Reservation, { _id: r._id, status: 'Checked in' }, {
      $inc: { amountPaid: b.amount },
      $set: { status: 'Pending Room Inspection', inspection: insp._id, checkoutNote: b.note || '' },
      $push: { statusHistory: hist(user, 'Pending Room Inspection', 'Checkout started; sent to housekeeping') }
    }, s, 'Checkout was already started for this guest.');
    await notify(['housekeeper', 'supervisor'], 'Room inspection needed', `Room ${room.number} needs a checkout inspection before ${r.guest.name} can check out.`, s);
    return updated;
  });
}

/* ---------------- Checkout, step 2: deposit settlement → checked out ---------------- */
async function completeCheckout(user, ref, b) {
  return runWorkflow(async s => {
    const r = await getByRef(ref, s);
    if (r.status === 'Checked Out') throw conflict(`${r.guest.name} is already checked out.`, 'ALREADY_DONE');
    if (r.status === 'Pending Room Inspection') throw conflict(`Room ${r.roomNumber} is still being inspected by housekeeping.`);
    if (!['Inspection Completed', 'Pending Damage Payment'].includes(r.status)) throw conflict(`Checkout can't be completed: booking status is ${r.status}.`);
    const insp = await Inspection.findById(r.inspection, null, opt(s));
    if (!insp || insp.status !== 'Completed') throw conflict('The checkout inspection has not been submitted.');
    const incidents = await Incident.find({ _id: { $in: insp.incidents } }, null, opt(s));
    const m = settle(r.deposit.amount, incidents);         // authoritative, from live incident status
    if (m.extra > 0) {
      if (b.amount < m.extra) throw unprocessable(`Additional charges of ${fmt(m.extra - b.amount)} must be settled to complete checkout.`);
      if (b.amount > m.extra) throw unprocessable(`Amount received (${fmt(b.amount)}) is more than the ${fmt(m.extra)} due.`);
      await ledger.record({ key: `checkout-damage:${r._id}`, reservation: r._id, bookingRef: r.ref, guestName: r.guest.name, roomNumber: r.roomNumber, type: 'Damage charge', method: b.method, amount: m.extra, incidents: insp.incidents, user }, s);
    }
    await ledger.record({
      key: `checkout-deposit:${r._id}`, reservation: r._id, bookingRef: r.ref, guestName: r.guest.name, roomNumber: r.roomNumber,
      type: m.refund > 0 ? 'Deposit refund' : 'Deposit forfeited', method: m.refund > 0 ? b.method : '—',
      amount: m.refund > 0 ? -m.refund : 0, depositApplied: m.applied, incidents: insp.incidents, user
    }, s);
    await Incident.updateMany({ _id: { $in: insp.incidents }, status: 'Pending' },
      { $set: { status: 'Paid' }, $push: { statusHistory: { status: 'Paid', at: new Date(), ...actor(user), note: 'Settled at checkout' } } }, opt(s));
    const room = await Room.findById(r.room, null, opt(s));
    const updated = await transition(Reservation, { _id: r._id, status: { $in: ['Inspection Completed', 'Pending Damage Payment'] } }, {
      $set: { status: 'Checked Out', checkedOutAt: new Date(), 'deposit.status': m.applied === 0 ? 'refunded' : m.refund > 0 ? 'applied' : 'forfeited' },
      $push: { statusHistory: hist(user, 'Checked Out', m.refund > 0 ? `Refunded ${fmt(m.refund)}` : m.extra > 0 ? `Collected ${fmt(m.extra)} damages` : 'Deposit fully applied') }
    }, s, 'This guest was already checked out.');
    if (room && String(room.currentReservation) === String(r._id)) {
      await Room.updateOne({ _id: room._id, currentReservation: r._id }, { $set: { status: 'cleaning', currentReservation: null }, $push: { statusHistory: { ...actor(user), what: `Checked out — ${r.guest.name}; awaiting cleaning` } } }, opt(s));
      await tasks.ensureCleaningTask(room, { type: 'Checkout cleaning', priority: 'High', note: 'Room vacated after checkout' }, user, s);
    }
    await notify(['supervisor'], 'Room ready for cleaning', `Room ${r.roomNumber} was checked out and now needs cleaning.`, s);
    return { reservation: updated, settlement: m };
  });
}

module.exports = { list, getByRef, bookingRooms, splitGuests, createManual, updateDetails, importOnline, checkIn, cancel, walkIn, addRoom, removeRoom, transfer, startCheckout, completeCheckout };
