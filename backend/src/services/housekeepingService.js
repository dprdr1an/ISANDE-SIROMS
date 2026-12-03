'use strict';
/**
 * Cleaning workflow: Assigned → In Progress → Ready for Inspection → Completed.
 * Housekeepers move only their own tasks; only a supervisor can approve, and
 * approval requires every checklist item to pass. A room becomes Available
 * only on approval (and only if no guest or maintenance hold is on it).
 */
const { HousekeepingTask, Room, User, MaintenanceTicket } = require('../models');
const { INSPECT_CHECKS, REPAIR_CHECKS, TASK_TYPES } = require('../config/business');
const { runWorkflow, opt } = require('../utils/workflow');
const { notFound, conflict, forbidden, unprocessable, badRequest, repairUnconfirmed } = require('../utils/errors');
const { actor, notify, transition } = require('./shared');
const maintenance = require('./maintenanceService');

async function getTask(id, session) {
  const t = await HousekeepingTask.findById(id, null, opt(session));
  if (!t) throw notFound('Housekeeping task');
  return t;
}
async function housekeeper(userId) {
  const u = await User.findOne({ _id: userId, role: 'housekeeper', active: true });
  if (!u) throw badRequest('Choose an active housekeeper.');
  return u;
}

function list(user) {
  const filter = user.role === 'housekeeper' ? { $or: [{ assignedTo: user._id }, { kind: 'inspection', status: { $ne: 'Completed' } }] } : {};
  return HousekeepingTask.find(filter).sort({ assignedAt: -1 }).limit(500);
}
const history = () => HousekeepingTask.find({ status: 'Completed' }).sort({ completedAt: -1 }).limit(200);

/** Supervisor: assign a new cleaning task. */
async function create(user, b) {
  if (b.type === 'Checkout inspection') throw badRequest('Checkout inspections are created by the front desk at checkout.');
  if (!TASK_TYPES.includes(b.type)) throw badRequest('Unknown task type.');
  const room = await Room.findOne({ number: b.roomNumber });
  if (!room) throw notFound('Room');
  if (!['cleaning', 'available'].includes(room.status)) throw conflict(`Room ${room.number} is ${room.status}; tasks can be assigned to rooms that are cleaning or available.`);
  const hk = await housekeeper(b.assigneeId);
  return runWorkflow(async s => {
    const [t] = await HousekeepingTask.create([{
      room: room._id, roomNumber: room.number, kind: 'cleaning', type: b.type, priority: b.priority, note: b.note || '',
      status: 'Assigned', assignedTo: hk._id, assignedToName: hk.name, assignedBy: user._id, openKey: `${room.number}:cleaning`
    }], opt(s)).catch(e => {
      if (e.code === 11000) throw conflict(`Room ${room.number} already has an open housekeeping task. Reassign it instead.`, 'DUPLICATE');
      throw e;
    });
    await notify(['housekeeper'], 'New task assigned', `Room ${room.number} · ${b.type} — ${hk.name}`, s);
    return t;
  });
}

/** Supervisor: (re)assign an open cleaning task. */
async function reassign(user, id, b) {
  const t = await getTask(id);
  if (t.kind !== 'cleaning') throw badRequest('Checkout inspections are not assigned to a single housekeeper.');
  if (t.status === 'Completed') throw conflict('This task is already completed.');
  const hk = await housekeeper(b.assigneeId);
  const set = { assignedTo: hk._id, assignedToName: hk.name };
  if (b.type && b.type !== 'Checkout inspection') set.type = b.type;
  if (b.priority) set.priority = b.priority;
  if (b.note) set.note = b.note;
  return runWorkflow(async s => {
    const updated = await transition(HousekeepingTask, { _id: t._id, status: { $ne: 'Completed' } }, { $set: set }, s);
    await notify(['housekeeper'], 'New task assigned', `Room ${t.roomNumber} · ${updated.type} — ${hk.name}`, s);
    return updated;
  });
}

function assertOwn(user, t) {
  if (t.kind !== 'cleaning') throw badRequest('Checkout inspections are submitted from the inspection form.');
  if (!t.assignedTo || String(t.assignedTo) !== String(user._id)) throw forbidden('Only the housekeeper assigned to this room can update it.');
}

/** Housekeeper: Assigned → In Progress. */
async function start(user, id) {
  const t = await getTask(id);
  assertOwn(user, t);
  if (t.status !== 'Assigned') throw conflict(`This task is already ${t.status}.`, 'ALREADY_DONE');
  return runWorkflow(async s => {
    const updated = await transition(HousekeepingTask, { _id: t._id, status: 'Assigned' }, { $set: { status: 'In Progress', startedAt: new Date() } }, s);
    // An occupied room (stay-over cleaning) stays occupied; maintenance holds stay.
    await Room.updateOne({ _id: t.room, currentReservation: null, status: { $in: ['available', 'cleaning'] } },
      { $set: { status: 'cleaning' }, $push: { statusHistory: { ...actor(user), what: `Cleaning started (${t.type})` } } }, opt(s));
    return updated;
  });
}

/**
 * Housekeeper: In Progress → Ready for Inspection.
 * `damages` (optional) lists damaged or broken items found while cleaning.
 * Each one becomes a maintenance work order for this room, linked to this
 * task and reported by the signed-in housekeeper, in the same workflow as
 * the status change: on a replica set (Atlas) both succeed or neither does.
 * Each item has a key made from the task, the inspection round and the item
 * name, so a retried request cannot create a second ticket; an item already
 * reported for this task and still open is reused, not duplicated.
 */
async function submit(user, id, b = {}) {
  const t = await getTask(id);
  assertOwn(user, t);
  if (t.status !== 'In Progress') throw conflict(t.status === 'Ready for Inspection' ? 'This room is already waiting for inspection.' : `This task is ${t.status}.`, 'ALREADY_DONE');
  const damages = b.damages || [];
  const room = damages.length ? await Room.findById(t.room) : null;
  if (damages.length && !room) throw notFound('Room');
  return runWorkflow(async s => {
    const tickets = [];
    for (const d of damages) {
      tickets.push(await maintenance.createTicket(user, { ...d, roomNumber: t.roomNumber },
        { source: 'cleaning', key: maintenance.damageKey('hk-submit', t, d.item), task: t, room }, s));
    }
    const updated = await transition(HousekeepingTask, { _id: t._id, status: 'In Progress' }, { $set: { status: 'Ready for Inspection', submittedAt: new Date() } }, s);
    const nos = [...new Set(tickets.map(x => x.ticket.ticketNo))];
    const extra = nos.length ? ` ${nos.length} maintenance issue${nos.length > 1 ? 's were' : ' was'} reported (${nos.join(', ')}).` : '';
    await notify(['supervisor'], 'Room ready for inspection', `Room ${t.roomNumber} was submitted by ${user.name}.${extra}`, s);
    return { task: updated, tickets };
  });
}

/**
 * Supervisor: report damage found while inspecting a room that is Ready for
 * Inspection. Each item becomes a work order reported by the supervisor and
 * linked to the task; the task itself does not change. The supervisor then
 * assesses the new work orders before approving the room (see review()).
 */
async function reportDamage(user, id, b) {
  const t = await getTask(id);
  if (t.kind !== 'cleaning') throw badRequest('Checkout inspections record damage on the checkout inspection form.');
  if (t.status !== 'Ready for Inspection') throw conflict(`Room ${t.roomNumber} is not waiting for inspection (status: ${t.status}).`, 'ALREADY_DONE');
  const room = await Room.findById(t.room);
  if (!room) throw notFound('Room');
  return runWorkflow(async s => {
    const tickets = [];
    for (const d of b.damages) {
      tickets.push(await maintenance.createTicket(user, { ...d, roomNumber: t.roomNumber },
        { source: 'inspection', key: maintenance.damageKey('insp', t, d.item), task: t, room }, s));
    }
    return { task: t, tickets };
  });
}

/** Supervisor: approve (room → Available) or return for recleaning. */
/**
 * Open work orders reported for this task: during cleaning, during this
 * inspection, or for the same room since the task was assigned (including
 * reports added to an existing work order).
 */
async function reportedForTask(t) {
  const since = t.assignedAt || t.createdAt || new Date(0);
  const prefixes = [`hk-submit:${t._id}:`, `insp:${t._id}:`];
  const open = await MaintenanceTicket.find({ room: t.room, stage: { $ne: 'resolved' } });
  return open.filter(k => String(k.task) === String(t._id) || k.reportedAt >= since
    || (k.mergedKeys || []).some(key => prefixes.some(p => key.startsWith(p)))
    || (k.history || []).some(h => h.at >= since && /^Also reported/.test(h.what)));
}

async function review(user, id, { decision, checklist = [], note = '', noRepairNeeded = [] }) {
  const t = await getTask(id);
  if (t.kind !== 'cleaning') throw badRequest('Checkout inspections are reviewed by the front desk at checkout.');
  if (t.status !== 'Ready for Inspection') throw conflict(`Room ${t.roomNumber} is not waiting for inspection (status: ${t.status}).`, 'ALREADY_DONE');
  const results = INSPECT_CHECKS.map((item, i) => ({ item, passed: checklist[i] === true }));
  // A damage check left unticked must be either reported to maintenance or
  // confirmed as needing no repair; an incomplete check never creates a ticket
  // on its own. Only checked when the checklist is sent.
  const repairChecks = Object.keys(REPAIR_CHECKS.cleaning);
  const failedRepair = results.filter((r, i) => checklist.length > i && !r.passed && repairChecks.includes(r.item));
  if (decision === 'reclean' && failedRepair.length) {
    const reported = (await reportedForTask(t)).length > 0;
    const unconfirmed = [];
    for (const r of failedRepair) {
      if (noRepairNeeded.includes(r.item)) r.repair = 'not needed';
      else if (reported) r.repair = 'reported';
      else unconfirmed.push(r.item);
    }
    if (unconfirmed.length) throw repairUnconfirmed(unconfirmed);
  }
  // A reported issue that the supervisor has not assessed yet may need the room
  // taken offline. Approving first would make the room available before that
  // is decided, so approval waits for the assessment (recleaning does not).
  if (decision === 'approve') {
    const pending = await MaintenanceTicket.findOne({ room: t.room, stage: 'assessment' });
    if (pending) throw conflict(`Room ${t.roomNumber} has a maintenance issue awaiting your assessment (${pending.ticketNo} · ${pending.issue}). Assess it first, then approve the room.`, 'ASSESSMENT_PENDING');
  }
  return runWorkflow(async s => {
    if (decision === 'approve') {
      const failed = results.filter(r => !r.passed).length;
      if (failed) throw unprocessable(`${failed} checklist item${failed > 1 ? 's are' : ' is'} not ticked. Approve only a fully passed room.`);
      const insp = { result: 'Approved', at: new Date(), ...actor(user), note, checklist: results, reworked: !!t.reworked };
      const updated = await transition(HousekeepingTask, { _id: t._id, status: 'Ready for Inspection' },
        { $set: { status: 'Completed', completedAt: new Date(), lastInspection: insp }, $push: { inspections: insp }, $unset: { openKey: 1 } }, s);
      // A work order assessed as "Room must be taken offline" while a guest was still in the
      // room (e.g. found at the checkout inspection) could not hold the room then; hold it now.
      const offline = await MaintenanceTicket.findOne({ room: t.room, stage: 'assigned', impact: 'Room must be taken offline' }, null, opt(s));
      const room = offline
        ? await Room.findOneAndUpdate({ _id: t.room, currentReservation: null },
          { $set: { status: 'maintenance' }, $push: { statusHistory: { ...actor(user), what: `Cleaning approved — held offline for ${offline.ticketNo} ${offline.issue}` } } }, opt(s, { new: true }))
        : await Room.findOneAndUpdate({ _id: t.room, currentReservation: null, status: { $ne: 'maintenance' } },
          { $set: { status: 'available' }, $push: { statusHistory: { ...actor(user), what: 'Approved after cleaning inspection — available' } } }, opt(s, { new: true }));
      if (room && room.status === 'available') await notify(['frontdesk'], 'Room available', `Room ${t.roomNumber} passed inspection and is ready for guests.`, s);
      else await notify(['frontdesk'], 'Room cleaned', `Room ${t.roomNumber} passed cleaning inspection${offline ? ` but is held for maintenance (${offline.ticketNo})` : ''}.`, s);
      return { task: updated, roomStatus: room ? room.status : null };
    }
    const insp = { result: 'Returned for recleaning', at: new Date(), ...actor(user), note, checklist: results };
    const updated = await transition(HousekeepingTask, { _id: t._id, status: 'Ready for Inspection' },
      { $set: { status: 'In Progress', reworked: true, lastInspection: insp }, $unset: { submittedAt: 1 }, $push: { inspections: insp } }, s);
    await notify(['housekeeper'], 'Room returned', `Room ${t.roomNumber} needs recleaning${note ? `: ${note}` : '.'}`, s);
    return { task: updated };
  });
}

module.exports = { list, history, create, reassign, start, submit, reportDamage, review, getTask };
