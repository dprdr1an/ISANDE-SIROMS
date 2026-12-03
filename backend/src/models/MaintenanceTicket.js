'use strict';
const { Schema, model } = require('mongoose');
const { TICKET_CATEGORIES, TICKET_STATUSES, TICKET_PRIORITIES, TICKET_IMPACTS } = require('../config/business');
const { cleanJSON, AuditEntry, actorFields } = require('./common');

/**
 * Work order. stage drives visibility:
 *   assessment → not shown to maintenance staff (supervisor assesses first)
 *   assigned   → forwarded to maintenance
 *   resolved   → closed
 */
const MaintenanceTicketSchema = new Schema({
  ticketNo: { type: String, required: true, unique: true },          // WO-1001
  clientRequestId: { type: String, unique: true, sparse: true },
  room: { type: Schema.Types.ObjectId, ref: 'Room', required: true },
  roomNumber: { type: String, required: true },
  category: { type: String, required: true, enum: TICKET_CATEGORIES },
  issue: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, trim: true, maxlength: 1000, default: '' },
  // Added for reporting during cleaning and by supervisors. All optional with
  // defaults, so tickets created before these fields existed read as before.
  item: { type: String, trim: true, maxlength: 80, default: '' },              // damaged item or equipment
  notes: { type: String, trim: true, maxlength: 500, default: '' },
  suggestedPriority: { type: String, enum: [...TICKET_PRIORITIES, null], default: null }, // reporter's suggestion; the supervisor sets `priority`
  source: { type: String, enum: ['report', 'cleaning', 'supervisor', 'inspection', 'checkout'], default: 'report' },
  task: { type: Schema.Types.ObjectId, ref: 'HousekeepingTask', default: null }, // cleaning task it was reported from
  incident: { type: Schema.Types.ObjectId, ref: 'Incident', default: null },   // guest charge for the same damage (checkout inspection)
  inspection: { type: Schema.Types.ObjectId, ref: 'Inspection', default: null }, // checkout inspection it was found in
  inspectionRound: { type: Number, default: null },                            // cleaning: which inspection round of the task (0 = first)
  // Idempotency keys of later reports that were merged into this ticket instead of
  // creating a duplicate, so a retried request is not merged (and logged) twice.
  mergedKeys: { type: [String], default: [] },
  priority: { type: String, enum: [...TICKET_PRIORITIES, null], default: null },
  impact: { type: String, enum: [...TICKET_IMPACTS, null], default: null },
  status: { type: String, enum: TICKET_STATUSES, default: 'Awaiting assessment' },
  stage: { type: String, enum: ['assessment', 'assigned', 'resolved'], default: 'assessment' },
  eta: { type: Date, default: null },
  parts: { type: String, trim: true, maxlength: 200, default: '' },
  assignedTo: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  assignedToName: { type: String, default: '' },
  reportedBy: actorFields.by,
  reportedByName: { type: String, default: '' },
  reportedAt: { type: Date, default: Date.now },
  assessedBy: actorFields.by,
  assessedAt: Date,
  resolvedAt: Date,
  history: { type: [AuditEntry], default: [] }
}, { timestamps: true });

MaintenanceTicketSchema.index({ stage: 1, priority: 1 });
MaintenanceTicketSchema.index({ room: 1, stage: 1 });
MaintenanceTicketSchema.index({ task: 1 });
MaintenanceTicketSchema.index({ mergedKeys: 1 });
cleanJSON(MaintenanceTicketSchema, ['clientRequestId', 'mergedKeys']);

module.exports = model('MaintenanceTicket', MaintenanceTicketSchema);
