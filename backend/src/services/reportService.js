'use strict';
/** Server-side report figures (used by the Reports CSV export and GET /api/reports/summary). */
const M = require('../models');
const { startOfDay, today, addDays } = require('../utils/time');
const { incidentCost } = require('./shared');

/**
 * Bookings, not room records: a multi-room booking is stored as one record per
 * room (linked by groupRef), so records are grouped by booking before counting.
 * Rooms removed from a booking and cancelled bookings are left out.
 *  - reservations: bookings with a stay in the period (check-in on or before
 *    today, check-out on or after the first day of the period)
 *  - roomsBooked: the rooms in those bookings
 *  - groupReservations: those bookings with two or more rooms
 *  - upcoming: bookings arriving after today (and their rooms)
 */
function bookingStats(records, from, to) {
  const byBooking = new Map();
  for (const r of records) {
    const k = r.groupRef || r.ref;
    if (!byBooking.has(k)) byBooking.set(k, []);
    byBooking.get(k).push(r);
  }
  const out = { reservations: 0, roomsBooked: 0, groupReservations: 0, roomsInGroups: 0, upcoming: { reservations: 0, rooms: 0 }, bySource: {} };
  for (const ms of byBooking.values()) {
    const checkIn = ms.reduce((a, m) => (m.checkIn < a ? m.checkIn : a), ms[0].checkIn);
    const checkOut = ms.reduce((a, m) => (m.checkOut > a ? m.checkOut : a), ms[0].checkOut);
    if (checkIn > to) { out.upcoming.reservations++; out.upcoming.rooms += ms.length; continue; }
    if (checkOut < from) continue;
    out.reservations++; out.roomsBooked += ms.length;
    if (ms.length > 1) { out.groupReservations++; out.roomsInGroups += ms.length; }
    const src = out.bySource[ms[0].source] || (out.bySource[ms[0].source] = { reservations: 0, rooms: 0 });
    src.reservations++; src.rooms += ms.length;
  }
  return out;
}

async function summary(days = 7) {
  const since = startOfDay(-(days - 1));
  const [rooms, tasks, tickets, items, requests, txns, incidents] = await Promise.all([
    M.Room.find(), M.HousekeepingTask.find(), M.MaintenanceTicket.find(), M.InventoryItem.find(),
    M.GuestRequest.find(), M.Transaction.find({ at: { $gte: since } }), M.Incident.find()
  ]);
  const from = addDays(today(), -(days - 1)), to = today();
  const records = await M.Reservation.find({ status: { $ne: 'Cancelled' }, checkOut: { $gte: from } }, { ref: 1, groupRef: 1, checkIn: 1, checkOut: 1, source: 1 });
  // Payments in the period, by booking: every ledger row belongs to exactly one room, so to exactly one booking.
  const resIds = [...new Set(txns.map(t => t.reservation && String(t.reservation)).filter(Boolean))];
  const keyOf = new Map((await M.Reservation.find({ _id: { $in: resIds } }, { ref: 1, groupRef: 1 })).map(r => [String(r._id), r.groupRef || r.ref]));
  const paidBookings = new Set(txns.filter(t => t.amount > 0 && t.method !== 'Charge to room').map(t => (t.reservation && keyOf.get(String(t.reservation))) || t.bookingRef));
  const count = s => rooms.filter(r => r.status === s).length;
  const revenue = txns.filter(t => t.amount > 0).reduce((a, t) => a + t.amount, 0);
  const refunds = txns.filter(t => t.amount < 0).reduce((a, t) => a + t.amount, 0);
  return {
    periodDays: days,
    occupancyRate: rooms.length ? Math.round(count('occupied') / rooms.length * 100) : 0,
    rooms: { total: rooms.length, available: count('available'), occupied: count('occupied'), cleaning: count('cleaning'), maintenance: count('maintenance') },
    revenue: { gross: revenue, refunds, net: revenue + refunds, transactions: txns.length, reservationsPaid: paidBookings.size },
    reservations: bookingStats(records, from, to),
    housekeeping: { completed: tasks.filter(t => t.status === 'Completed').length, open: tasks.filter(t => t.status !== 'Completed').length, readyForInspection: tasks.filter(t => t.status === 'Ready for Inspection').length },
    maintenance: { open: tickets.filter(t => t.stage !== 'resolved').length, resolved: tickets.filter(t => t.stage === 'resolved').length, highOpen: tickets.filter(t => t.stage !== 'resolved' && t.priority === 'High').length },
    inventory: { lowStock: items.filter(i => i.stock <= i.reorderLevel).length },
    guestRequests: { total: requests.length, delivered: requests.filter(r => r.status === 'Delivered').length },
    incidents: { total: incidents.length, pending: incidents.filter(i => i.status === 'Pending').length, charged: incidents.reduce((a, i) => a + incidentCost(i), 0) }
  };
}

module.exports = { summary, bookingStats };
