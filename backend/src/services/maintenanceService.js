'use strict';
/**
 * Work orders: a housekeeper (directly, or while submitting a cleaning task)
 * or the housekeeping supervisor reports an issue → the supervisor assesses
 * priority & room impact and forwards it to a technician → the technician
 * updates it until Resolved. Maintenance staff never see tickets still
 * awaiting assessment.
 */
const { MaintenanceTicket, Room, User, HousekeepingTask } = require('../models');
const { TICKET_ACTIVE } = require('../config/business');
const { runWorkflow, opt } = require('../utils/workflow');
const { notFound, conflict, badRequest, forbidden, unprocessable } = require('../utils/errors');
const { fromLocal } = require('../utils/time');
const { REFS, actor, notify, transition } = require('./shared');
const tasks = require('./taskFactory');

const visibleFilter = user => (user.role === 'maintenance' ? { stage: { $ne: 'assessment' } } : {});
const list = user => MaintenanceTicket.find(visibleFilter(user)).sort({ reportedAt: -1 }).limit(500);
async function get(user, id) {
  const t = await MaintenanceTicket.findOne({ _id: id, ...visibleFilter(user) });
  if (!t) throw notFound('Work order');
  return t;
}
const entry = (user, what) => ({ at: new Date(), ...actor(user), what });

/** Short title shown in lists: the damaged item if given, else the first sentence. */
function issueTitle(b) {
  const first = (b.description.split('.')[0] || '').trim().slice(0, 60) || b.description.slice(0, 60);
  if (!b.item) return first;
  return `${b.item}: ${first}`.slice(0, 120);
}
const SOURCE_NOTE = {
  report: 'Issue reported to supervisor',
  supervisor: 'Ticket created by the housekeeping supervisor',
  cleaning: 'Reported during cleaning',
  inspection: 'Found during the cleaning inspection',
  checkout: 'Found during the checkout inspection'
};

/**
 * The single place that creates work orders. The reporter is always the
 * signed-in user (`user`), never a value from the request body.
 *   source  'report' (housekeeper), 'supervisor', or 'cleaning' (submitted with a cleaning task)
 *   key     idempotency key stored in clientRequestId; a retry with the same key returns the same ticket
 *   task    the cleaning task the issue was found during, if any
 * Returns { ticket, created }.
 */
async function createTicket(user, b, { source, key, task = null, room = null, incident = null }, s) {
  if (key) {
    const dup = await MaintenanceTicket.findOne({ clientRequestId: key }, null, opt(s));
    if (dup) return { ticket: dup, created: false };
  }
  room = room || await Room.findOne({ number: b.roomNumber }, null, opt(s));
  if (!room) throw notFound('Room');
  // The same item already reported for this cleaning task and still open:
  // reuse it instead of opening a second ticket (e.g. re-submission after recleaning).
  if (task && b.item) {
    const rx = new RegExp(`^${b.item.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    const open = await MaintenanceTicket.findOne({ task: task._id, item: rx, stage: { $ne: 'resolved' } }, null, opt(s));
    if (open) return { ticket: open, created: false };
  }
  const what = source === 'checkout' ? `${SOURCE_NOTE.checkout} (Room ${room.number}${incident ? `, guest charge ${incident.incidentId}` : ''})`
    : task && ['cleaning', 'inspection'].includes(source) ? `${SOURCE_NOTE[source]} (${task.type}, Room ${room.number})` : SOURCE_NOTE[source];
  const notes = b.notes ? b.notes.trim() : '';
  try {
    const [t] = await MaintenanceTicket.create([{
      ticketNo: await REFS.ticket(s), clientRequestId: key || undefined,
      room: room._id, roomNumber: room.number, category: b.category,
      issue: issueTitle(b), description: b.description, item: b.item || '', notes,
      suggestedPriority: b.priority || null, source, task: task ? task._id : null, incident: incident ? incident._id : null,
      reportedBy: user._id, reportedByName: user.name, reportedAt: new Date(),
      history: [entry(user, what)]
    }], opt(s));
    if (user.role !== 'supervisor')
      await notify(['supervisor'], 'Room issue awaiting assessment', `Room ${room.number} · ${t.issue} — reported by ${user.name}`, s);
    return { ticket: t, created: true };
  } catch (e) {
    // Two identical requests raced past the lookup above: return the one that won.
    if (e && e.code === 11000 && key) {
      const again = await MaintenanceTicket.findOne({ clientRequestId: key }, null, opt(s));
      if (again) return { ticket: again, created: false };
    }
    throw e;
  }
}

/**
 * Idempotency key for damage reported against a cleaning task: the task, the
 * inspection round and the item name. A retry of the same report returns the
 * same ticket; a different item in the same round gets its own ticket.
 */
const damageKey = (prefix, task, item) => `${prefix}:${task._id}:${(task.inspections || []).length}:${item.trim().toLowerCase()}`;

/** Housekeeper or supervisor reports an issue directly (not tied to a cleaning task). */
async function report(user, b) {
  const source = user.role === 'supervisor' ? 'supervisor' : 'report';
  const room = await Room.findOne({ number: b.roomNumber });
  if (!room) throw notFound('Room');
  const out = await runWorkflow(s => createTicket(user, b, { source, key: b.clientRequestId, room }, s));
  return out.ticket;
}

async function assess(user, id, b) {
  const t = await MaintenanceTicket.findById(id);
  if (!t) throw notFound('Work order');
  if (t.stage !== 'assessment') throw conflict('This work order has already been assessed.', 'ALREADY_DONE');
  const tech = await User.findOne({ _id: b.technicianId, role: 'maintenance', active: true });
  if (!tech) throw badRequest('Choose an active maintenance technician.');
  return runWorkflow(async s => {
    const updated = await transition(MaintenanceTicket, { _id: t._id, stage: 'assessment' }, {
      $set: { priority: b.priority, impact: b.impact, assignedTo: tech._id, assignedToName: tech.name, stage: 'assigned', status: 'Accepted', assessedBy: user._id, assessedAt: new Date() },
      $push: { history: entry(user, `Assessed as ${b.priority} priority · ${b.impact}${b.note ? ` — ${b.note}` : ''}`) }
    }, s, 'This work order has already been assessed.');
    if (b.impact === 'Room must be taken offline')
      await Room.updateOne({ _id: t.room, currentReservation: null }, { $set: { status: 'maintenance' }, $push: { statusHistory: { ...actor(user), what: `Taken offline — ${t.ticketNo} ${t.issue}` } } }, opt(s));
    await notify(['maintenance'], 'New work order', `Room ${t.roomNumber} · ${t.issue} · ${b.priority} priority`, s);
    return updated;
  });
}

async function update(user, id, b) {
  const t = await MaintenanceTicket.findById(id);
  if (!t) throw notFound('Work order');
  if (t.stage === 'assessment') throw forbidden('This work order has not been forwarded to maintenance yet.');
  if (t.stage === 'resolved') throw conflict('This work order is already resolved.', 'ALREADY_DONE');
  const eta = fromLocal(b.eta);
  if (!eta) throw badRequest('Estimated completion must be a valid date and time.');
  const room = await Room.findById(t.room);
  const resolved = b.status === 'Resolved';
  if (b.availability === 'Return to available' && room && !room.currentReservation) {
    const openTask = await HousekeepingTask.findOne({ room: room._id, status: { $ne: 'Completed' } });
    if (openTask) throw unprocessable(`Room ${room.number} has an open housekeeping task (${openTask.status}). Send it to housekeeping instead — it becomes available after the supervisor approves it.`);
  }
  return runWorkflow(async s => {
    const set = { status: b.status, eta, parts: b.parts || '' };
    if (!t.assignedTo) { set.assignedTo = user._id; set.assignedToName = user.name; }
    if (resolved) { set.stage = 'resolved'; set.resolvedAt = new Date(); }
    const updated = await transition(MaintenanceTicket, { _id: t._id, stage: 'assigned' }, { $set: set, $push: { history: entry(user, `${b.status} — ${b.notes}`) } }, s);
    if (room && !room.currentReservation) {
      if (b.availability === 'Send to housekeeping') {
        await Room.updateOne({ _id: room._id, currentReservation: null }, { $set: { status: 'cleaning' }, $push: { statusHistory: { ...actor(user), what: `Sent to housekeeping after ${t.ticketNo}` } } }, opt(s));
        const hasOpen = await HousekeepingTask.findOne({ room: room._id, status: { $ne: 'Completed' } }, null, opt(s));
        if (!hasOpen) await tasks.ensureCleaningTask(room, { type: 'Recleaning', priority: 'High', note: 'After maintenance work' }, user, s);
      } else if (b.availability === 'Return to available') {
        await Room.updateOne({ _id: room._id, currentReservation: null }, { $set: { status: 'available' }, $push: { statusHistory: { ...actor(user), what: `Returned to available after ${t.ticketNo}` } } }, opt(s));
      } else if (!resolved) {
        await Room.updateOne({ _id: room._id, currentReservation: null }, { $set: { status: 'maintenance' } }, opt(s));
      }
    }
    if (resolved) await notify(['supervisor', 'frontdesk'], 'Repair completed', `Room ${t.roomNumber} · ${t.issue}`, s);
    return updated;
  });
}

module.exports = { list, get, report, createTicket, damageKey, assess, update, TICKET_ACTIVE };
