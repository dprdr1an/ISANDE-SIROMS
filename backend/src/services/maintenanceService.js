'use strict';
/**
 * Work orders. Issues are reported directly (housekeeper or supervisor), while
 * submitting a cleaning task, during the supervisor's cleaning inspection, or
 * during a checkout inspection. Every route goes through createTicket(), which
 * either creates a ticket or adds the report to an open ticket for the same
 * issue in the same room. The supervisor then assesses priority & room impact
 * and forwards it to a technician, who updates it until Resolved. Maintenance
 * staff can see tickets awaiting assessment (read-only) but can only work on
 * them once the supervisor has assessed them.
 */
const { MaintenanceTicket, Room, User, HousekeepingTask } = require('../models');
const { TICKET_ACTIVE } = require('../config/business');
const { runWorkflow, opt } = require('../utils/workflow');
const { notFound, conflict, badRequest, forbidden, unprocessable } = require('../utils/errors');
const { fromLocal } = require('../utils/time');
const { REFS, actor, notify, transition } = require('./shared');
const tasks = require('./taskFactory');

const list = () => MaintenanceTicket.find({}).sort({ reportedAt: -1 }).limit(500);
async function get(_user, id) {
  const t = await MaintenanceTicket.findById(id);
  if (!t) throw notFound('Work order');
  return t;
}
const entry = (user, what) => ({ at: new Date(), ...actor(user), what: what.slice(0, 500) });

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

/* ---------- Same issue, same room? ----------
 * Item names are reduced to their meaningful words: common spellings are
 * unified (aircon / air-con / AC → aircon), and condition and filler words
 * (loose, broken, not, the …) are dropped. Two item names describe the same
 * issue when one's words are all contained in the other's AND they name the
 * same thing (the last word, e.g. "faucet" in "bathroom faucet"). So "Faucet",
 * "Bathroom faucet" and "Loose bathroom faucet" match, while "Bathroom faucet"
 * and "Bathroom drain", "Bedside lamp" and "Reading lamp", "TV" and "TV
 * remote", or "Door" and "Balcony door lock" stay separate. Location words
 * alone never match. Older tickets without an item name are compared by their
 * title (words contained) and must also be in the same category. */
const SYNONYMS = [
  [/\bair[\s-]?con(ditioning|ditioner|ditioners)?\b|\ba\/?c\b|\baircon\b/g, ' aircon '],
  [/\btelevision\b|\bt\.?v\.?\b/g, ' tv '],
  [/\btaps?\b|\bfaucets?\b/g, ' faucet '],
  [/\blight ?bulbs?\b|\bbulbs?\b/g, ' bulb '],
  [/\bshowerheads?\b/g, ' shower head '],
  [/\bwc\b|\btoilets?\b/g, ' toilet '],
  [/\bfridges?\b|\brefrigerators?\b/g, ' fridge ']
];
const FILLER = new Set(('a an the and or of in on at to for with is are was not no none any my our its it this that ' +
  'loose broken damaged damage cracked leaking leaky leak faulty dirty stained ' +
  'working work works dripping drips stuck noisy needs need repair issue problem please very unit').split(' '));
const LOCATION = new Set('room bathroom bedroom hallway area side corner left right upper lower main'.split(' '));
function itemWords(text) {
  let t = ` ${String(text || '').toLowerCase()} `;
  for (const [rx, to] of SYNONYMS) t = t.replace(rx, to);
  return new Set(t.split(/[^a-z0-9]+/).map(w => w.replace(/s$/, '')).filter(w => w.length > 1 && !FILLER.has(w)));
}
const meaningful = set => [...set].some(w => !LOCATION.has(w));
const within = (a, b) => [...a].every(w => b.has(w));
const head = set => [...set].pop();
/** Does a new report (b) describe the same issue as an open ticket (t)? */
function sameIssue(b, t) {
  const mine = itemWords(b.item);
  const theirs = itemWords(t.item || t.issue);
  // Older tickets have no item name, only a free-text title, so they must also be in the same category.
  if (!t.item && b.category !== t.category) return false;
  if (mine.size && theirs.size && meaningful(mine) && meaningful(theirs)) {
    if (!(within(mine, theirs) || within(theirs, mine))) return false;
    return !t.item || head(mine) === head(theirs);
  }
  // A report without an item name matches a ticket whose item is named in its description (same category).
  if (!mine.size && t.item && b.category === t.category) {
    const named = itemWords(t.item);
    return meaningful(named) && within(named, itemWords(b.description));
  }
  return false;
}
async function findSameIssue(room, b, s) {
  const open = await MaintenanceTicket.find({ room: room._id, stage: { $ne: 'resolved' } }, null, opt(s)).sort({ reportedAt: 1 });
  return open.find(t => sameIssue(b, t)) || null;
}

/**
 * The single place that creates work orders. The reporter is always the
 * signed-in user (`user`), never a value from the request body.
 *   source      'report' | 'supervisor' | 'cleaning' | 'inspection' | 'checkout'
 *   key         idempotency key; a retry with the same key returns the same ticket
 *   task        the housekeeping task it was found during (cleaning or checkout inspection task)
 *   inspection  the checkout Inspection it was found in
 *   incident    the guest charge for the same damage
 * If the staff member chose an existing ticket (b.existingTicketId), or an open
 * ticket in the same room describes the same issue, the report is added to that
 * ticket's history instead (its original reporter is kept).
 * Returns { ticket, created, reused }.
 */
async function createTicket(user, b, { source, key, task = null, room = null, incident = null, inspection = null }, s) {
  if (key) {
    const dup = await MaintenanceTicket.findOne({ clientRequestId: key }, null, opt(s));
    if (dup) return { ticket: dup, created: false, reused: false };
    const merged = await MaintenanceTicket.findOne({ mergedKeys: key }, null, opt(s));
    if (merged) return { ticket: merged, created: false, reused: true };
  }
  room = room || await Room.findOne({ number: b.roomNumber }, null, opt(s));
  if (!room) throw notFound('Room');
  const round = task && source !== 'checkout' ? (task.inspections || []).length : null;
  const what = source === 'checkout' ? `${SOURCE_NOTE.checkout} (Room ${room.number}${inspection && inspection.bookingRef ? `, booking ${inspection.bookingRef}` : ''}${incident ? `, guest charge ${incident.incidentId}` : ''})`
    : task && ['cleaning', 'inspection'].includes(source) ? `${SOURCE_NOTE[source]} (${task.type}, Room ${room.number})` : SOURCE_NOTE[source];

  let existing = null;
  if (b.existingTicketId) existing = await MaintenanceTicket.findOne({ _id: b.existingTicketId, room: room._id, stage: { $ne: 'resolved' } }, null, opt(s));
  if (!existing) existing = await findSameIssue(room, b, s);
  if (existing) {
    const said = [b.item, b.description].filter(Boolean).join(' — ');
    // Keep the original reporter, history and links; only fill a missing link to the
    // guest charge or checkout inspection from this report.
    const fill = {};
    if (incident && !existing.incident) fill.incident = incident._id;
    if (inspection && !existing.inspection) fill.inspection = inspection._id;
    const updated = await MaintenanceTicket.findOneAndUpdate({ _id: existing._id, stage: { $ne: 'resolved' } }, {
      ...(Object.keys(fill).length ? { $set: fill } : {}),
      $push: { history: entry(user, `Also reported by ${user.name}: ${what[0].toLowerCase()}${what.slice(1)}${said ? ` — “${said.slice(0, 200)}”` : ''}`), ...(key ? { mergedKeys: key } : {}) }
    }, opt(s, { new: true }));
    // Resolved in the meantime: the problem is back, so it gets a new work order below.
    if (updated) return { ticket: updated, created: false, reused: true };
  }

  const notes = b.notes ? b.notes.trim() : '';
  try {
    const [t] = await MaintenanceTicket.create([{
      ticketNo: await REFS.ticket(s), clientRequestId: key || undefined,
      room: room._id, roomNumber: room.number, category: b.category,
      issue: issueTitle(b), description: b.description, item: b.item || '', notes,
      suggestedPriority: b.priority || null, source, task: task ? task._id : null, incident: incident ? incident._id : null,
      inspection: inspection ? inspection._id : null, inspectionRound: round,
      reportedBy: user._id, reportedByName: user.name, reportedAt: new Date(),
      history: [entry(user, what)]
    }], opt(s));
    if (user.role !== 'supervisor')
      await notify(['supervisor'], 'Room issue awaiting assessment', `Room ${room.number} · ${t.issue} — reported by ${user.name}`, s);
    return { ticket: t, created: true, reused: false };
  } catch (e) {
    // Two identical requests raced past the lookup above: return the one that won.
    if (e && e.code === 11000 && key) {
      const again = await MaintenanceTicket.findOne({ clientRequestId: key }, null, opt(s));
      if (again) return { ticket: again, created: false, reused: false };
    }
    throw e;
  }
}

/**
 * Idempotency key for damage reported against a housekeeping task: the task, the
 * inspection round and the item name. A retry of the same report returns the
 * same ticket; a different item in the same round gets its own ticket.
 */
const damageKey = (prefix, task, item) => `${prefix}:${task._id}:${(task.inspections || []).length}:${item.trim().toLowerCase()}`;

/** Housekeeper or supervisor reports an issue directly (not tied to a task). Returns { ticket, created, reused }. */
async function report(user, b) {
  const source = user.role === 'supervisor' ? 'supervisor' : 'report';
  const room = await Room.findOne({ number: b.roomNumber });
  if (!room) throw notFound('Room');
  return runWorkflow(s => createTicket(user, b, { source, key: b.clientRequestId, room }, s));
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
      } else if (b.availability === 'Keep room offline' && !resolved) {
        await Room.updateOne({ _id: room._id, currentReservation: null }, { $set: { status: 'maintenance' } }, opt(s));
      }
      // 'No change': the room keeps its current status.
    }
    if (resolved) await notify(['supervisor', 'frontdesk'], 'Repair completed', `Room ${t.roomNumber} · ${t.issue}`, s);
    return updated;
  });
}

module.exports = { list, get, report, createTicket, damageKey, sameIssue, itemWords, assess, update, TICKET_ACTIVE };
