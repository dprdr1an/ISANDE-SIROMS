# SIROMS API reference

Base path: `/api`. All bodies are JSON.

**Responses**

| Outcome | Shape |
|---|---|
| Success | `{ "ok": true, "data": … }` |
| Error | `{ "ok": false, "error": { "code", "message", "details"? } }` |

**Authentication.** Sign in with `POST /api/auth/login`. This sets the `siroms.sid` session
cookie, which the browser must send with every later request (`credentials: 'include'`).
All `/api/*` routes except `/api/auth/*` and `/api/health` require a session.

**CSRF header.** Every POST/PATCH must include `X-SIROMS-Request: 1`. Without it, the
request gets 403 `FORBIDDEN`.

**Roles:** `frontdesk`, `housekeeper`, `supervisor`, `maintenance`, `manager`.

- "Page: x" means any role whose page permissions include `x`. See `PAGE_PERMISSIONS` in
  `src/config/business.js`.
- The role is always taken from the signed-in user on the server.

**Status codes**

| Code | Meaning |
|---|---|
| 200 / 201 | OK / created |
| 400 | `BAD_REQUEST` (input failed validation, with `details: [{ field, message }]`), `INVALID_ID` or `BAD_JSON` |
| 401 | `UNAUTHENTICATED`, `SESSION_EXPIRED`, `INVALID_CREDENTIALS` or `LOCKED` (5 failed passwords → 15-minute lock) |
| 403 | `FORBIDDEN` (wrong role) |
| 404 | Not found |
| 409 | Conflict: `CONFLICT` (wrong state, room conflict), `DUPLICATE`, `ALREADY_DONE`, `STALE_STATE` (record changed meanwhile) |
| 422 | `RULE_VIOLATION` (valid input that breaks a business rule, such as a wrong payment amount), or `VALIDATION` from a model constraint |
| 429 | Too many sign-in attempts |
| 500 | Generic server error. No internals are returned. |

**Money** is in whole pesos (integers ≥ 0). The server computes every total, balance and
settlement.

**Dates.** Booking dates are `YYYY-MM-DD`. Date-times are local `YYYY-MM-DDTHH:mm` in
`APP_TIMEZONE`.

`method` (payment) is one of `Cash`, `Card`, `GCash`, `Maya`, `Bank transfer`.

**Idempotency.** `clientRequestId` is an optional UUID on create requests. Sending the same
value again returns the original record instead of creating a duplicate.

## Auth — `/api/auth`

| Method | Path | Who | Body / notes |
|---|---|---|---|
| POST | `/login` | anyone (rate limited) | `{ staffId: "6767", password }` → `{ user, shift }`. Records time-in. |
| POST | `/logout` | anyone | Destroys the session and clears the cookie |
| GET | `/me` | anyone | `{ authenticated, user }` (200 even when signed out) |
| GET | `/demo-accounts` | anyone, **development only** | Staff IDs and names, never passwords. Empty in production. |

`GET /api/health` → `{ status: 'up', db: 'connected' | 'disconnected' }` (no auth).

## State, meta, attendance

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/state` | any | Role-scoped snapshot used by the UI: rooms, reservations, tasks, tickets, requests, lost items, inventory, transactions, incidents, notifications, staff. Finance and guest contact data are sent to front desk/manager only. Ledger rows include `booking` (the booking reference, so a multi-room booking's payments group together); online bookings include `rooms` when the channel sent a room list. |
| GET | `/meta` | any | Room types/rates, deposit, enums, checklists, request catalog, page permissions |
| POST | `/attendance/time-in` | any | Opens a shift (idempotent) |
| POST | `/attendance/time-out` | any | Closes the open shift |

## Rooms

| Method | Path | Who | Body / notes |
|---|---|---|---|
| GET | `/rooms?status=&floor=&q=` | any | |
| GET | `/rooms/:number` | any | |
| POST | `/rooms` | manager | `{ number: "307", type: "Standard" \| "Family" }`. New rooms start in `cleaning`. 409 if the number exists. |
| PATCH | `/rooms/:number` | manager | `{ type }`. Rejected while a guest is in the room. |
| POST | `/rooms/:number/transfer` | frontdesk | `{ toRoom }`. Checked-in guests only. The target must be available and not reserved by an overlapping booking. The old room goes to `cleaning`. |

## Reservations & front desk

| Method | Path | Who | Body / notes |
|---|---|---|---|
| GET | `/reservations?q=&status=&source=` | page: reservations | |
| GET | `/reservations/:ref` | page: reservations | Includes `charges`, `statusHistory`, `transactions` |
| POST | `/reservations` | frontdesk | `{ guest, contact, checkIn, checkOut, roomType, adults, kids, method, amount, clientRequestId? }`, or for several rooms `rooms: [{ roomType, roomNumber? }]` instead of `roomType` (see *Multi-room bookings*). A `roomNumber` assigns that room now; it must be of that type and free for the dates. The guests must fit the rooms (422 `OVER_CAPACITY`). `amount` must be between the deposit (₱1,000 per room) and the total. |
| PATCH | `/reservations/:ref` | frontdesk | `{ guest?, contact?, adults?, kids?, markReviewed? }`. Pre-arrival bookings only. On a multi-room booking the change applies to every room, and new guest counts are re-split over the rooms within their capacity. |
| GET | `/reservations/online-bookings` | page: reservations | Pending channel bookings |
| POST | `/reservations/online-bookings/:externalId/import` | frontdesk | Optional body `{ rooms: [{ roomType, roomNumber? }] }`: the rooms the channel booked first (their types can't change), then any rooms added by the front desk. Without a body the booked rooms are imported as they are. The guests must fit the rooms (422 `OVER_CAPACITY` — add a room). Imported as one reservation: booked rooms keep the channel's price and payment (a channel `rooms` list without per-room totals is split by nightly rate); added rooms are charged at the hotel rate and are due at check-in. The external reference, source and guest are kept on every room. Importing twice returns 409. |
| POST | `/reservations/walk-in` | frontdesk | `{ guest, contact, adults, kids, roomType, roomNumber, nights, method, amount, clientRequestId? }`, or `rooms: [{ roomType, roomNumber }]` for several rooms. Every room must be available now. The guests must fit the rooms (422 `OVER_CAPACITY`). `amount` must equal every room's stay plus a deposit per room. |
| POST | `/reservations/:ref/check-in` | frontdesk | `{ roomNumber, adults, kids, method, amount }`. `amount` must equal the outstanding balance. The room must be available and not reserved by an overlapping booking. Multi-room booking: `{ rooms: [{ ref, roomNumber }], adults, kids, method, amount }` with one entry for every room of the booking (any room's ref works in the URL); all rooms are checked in together, the guests must fit the chosen rooms, and `amount` must equal the booking's whole balance. |
| POST | `/reservations/:ref/cancel` | frontdesk | `{ reason, refund?, method? }`. Cancels a booking that has not checked in (Confirmed, Pending payment, or Needs review). `reason`: 3–200 characters. `refund`: whole pesos from 0 to the amount paid (default 0); `method` is required when `refund` > 0, and the refund is written to the ledger as a negative `Refund` transaction. The rest of the amount paid is kept. Notifies the manager. Repeating the call returns 409 `ALREADY_DONE`. On a multi-room booking every room is cancelled; the refund can be up to the total paid for the booking and is taken from the rooms' payments, last room first. |
| POST | `/reservations/:ref/rooms` | frontdesk | Add a room to a booking: `{ roomType, roomNumber?, adults?, kids?, method?, amount?, clientRequestId? }`. **Before check-in** the room joins the booking for its dates (room number optional, free for those dates); `adults`/`kids` are the booking's new totals, re-split over every room; front-desk bookings collect at least the room's ₱1,000 deposit (other sources: 0 to the room charge). **While in house** (some rooms checked in, none waiting) the room is checked in now for the nights left: an available room is required, `adults`/`kids` are its guests, and `amount` must equal its charge + ₱1,000 deposit. A single-room booking becomes a linked booking (the new room is `REF-2`, `REF-3`, …). Returns the new room. 409 once the booking is checked out or cancelled. |
| POST | `/reservations/:ref/rooms/:roomRef/remove` | frontdesk | Remove a room that has not checked in: `{ reason, refund?, method?, adults?, kids? }`. The remaining rooms must sleep the guests (`adults`/`kids` can lower the totals; 422 `OVER_CAPACITY`). Of what was paid for the room, `refund` goes back to the guest (ledger `Refund`) and the rest is moved to the other rooms' balances; if they owe less, 422 `REFUND_REQUIRED` with `minimumRefund`. The room stays on file as Cancelled with its payments. A checked-in or checked-out room, or the last room of a booking, can't be removed (409). |
| POST | `/reservations/:ref/checkout/start` | frontdesk | `{ method, amount, note? }`. Settles the room balance (exact amount), sets the booking to **Pending Room Inspection**, and creates the inspection and a housekeeping inspection task. |
| POST | `/reservations/:ref/checkout/complete` | frontdesk | `{ method, amount }`. Requires a completed inspection. `amount` must equal the damage charge still due. Records the damage charge, deposit refund/forfeit and incident payments. The room goes to `cleaning`. Returns `{ reservation, settlement }`. |

### Multi-room bookings

A booking can hold up to 5 rooms (`MAX_ROOMS_PER_BOOKING`). It is stored as **one reservation record per room**, the same shape as a single-room reservation, linked by:

| Field | Meaning |
|---|---|
| `group` | `_id` of the booking's first room record (the first room points at itself) |
| `groupRef` | the booking reference, e.g. `SSR-2026-0731` |
| `groupIndex` | 1 … n, the room's position in the booking |
| `groupSize` | n, the number of rooms |

The first room keeps the booking reference; the others get `-2`, `-3`, … (`SSR-2026-0731-2`). Single-room bookings leave these fields empty, so existing records are unchanged. API responses carry `groupId`, `groupRef`, `groupIndex` and `groupSize` (and room stays in `/state` carry `groupRef`, `groupIndex`, `groupSize`) only for multi-room bookings.

Created, paid, checked in, edited and cancelled as one booking. Rooms can be added later (`POST /reservations/:ref/rooms`) and rooms that have not checked in can be removed (`…/rooms/:roomRef/remove`); a removed room stays on file as `Cancelled`, linked to the booking, and every other operation works on the rooms still in it (including when the first room — the one carrying the booking reference — was removed). Each room has its own occupancy, folio, ₱1,000 security deposit and checkout inspection, so rooms check out one at a time through the usual `/checkout/start` and `/checkout/complete` calls with that room's ref.

Guests are split over the rooms: one adult per room first, then each room is filled to its capacity in order. Too many guests for the rooms → 422 with `details.code` `OVER_CAPACITY` (and `guests`, `capacity`); fewer adults than rooms → `ADULT_PER_ROOM`; the same room twice → `DUPLICATE_ROOM`. Capacity is enforced for new front-desk reservations and walk-ins, single-room ones included; imported online bookings and single-room check-ins keep the advisory warning.

A front-desk payment is spread over the rooms: each room's deposit first, then room by room. Each room's share is written to the ledger under that room's ref.

Booking status flow:

- Pre-arrival: `Confirmed`, `Pending payment` or `Needs review`
- Then: `Checked in` → `Pending Room Inspection` → `Inspection Completed` or `Pending Damage Payment` → `Checked Out`

## Housekeeping

| Method | Path | Who | Body / notes |
|---|---|---|---|
| GET | `/housekeeping/tasks` | page: housekeeping | Housekeepers see their own tasks plus open checkout-inspection tasks |
| GET | `/housekeeping/history` | page: housekeeping | |
| POST | `/housekeeping/tasks` | supervisor | `{ roomNumber, assigneeId, type, priority, note? }`. Only one open task per room and type (409 otherwise). |
| PATCH | `/housekeeping/tasks/:id/assign` | supervisor | `{ assigneeId, type?, priority?, note? }` |
| POST | `/housekeeping/tasks/:id/start` | housekeeper (assignee) | Assigned → In Progress |
| POST | `/housekeeping/tasks/:id/submit` | housekeeper (assigned) | `{ damages?: [{ item, category, description, priority?, notes?, existingTicketId? }] }` (max 5). In Progress → Ready for Inspection. Each damage item becomes a work order for the task's room, linked to the task (`source: "cleaning"`, `inspectionRound`) and reported by the signed-in housekeeper, in the same transaction as the status change. See **Work orders from damage reports** below for how duplicates are avoided. Response: the task plus `tickets` (each with `reused`). |
| POST | `/housekeeping/tasks/:id/damage` | supervisor | `{ damages: [{ item, category, description, priority?, notes?, existingTicketId? }] }` (1–5). Damage found while inspecting a task that is Ready for Inspection. Each item becomes a work order awaiting assessment, reported by the signed-in supervisor and linked to the task (`source: "inspection"`), or is added to the open work order for the same issue (for example the one the housekeeper reported). The task does not change. Retrying the same item returns the same ticket. Response adds `tickets` (each with `reused`). |
| POST | `/housekeeping/tasks/:id/review` | supervisor | `{ decision: "approve" \| "reclean", checklist: [bool…], note?, noRepairNeeded?: [check…] }`. Approve requires every checklist item to be true. The room returns to `available` only if it has no guest and is not under maintenance. Approval is refused (409 `ASSESSMENT_PENDING`) while the room has a work order awaiting assessment. Returning a room with “No damage or maintenance issues” unticked is refused (422 `REPAIR_CONFIRMATION_REQUIRED`, `details.checks`) unless damage was reported for this task or the check is listed in `noRepairNeeded`; the answer is saved on the checklist item (`repair: "reported" \| "not needed"`). An unticked box never creates a work order by itself. |

## Checkout inspections & incidents

| Method | Path | Who | Body / notes |
|---|---|---|---|
| GET | `/inspections?status=Pending\|Completed` | page: inspection | |
| GET | `/inspections/:id` | page: inspection | |
| POST | `/inspections/:id/submit` | housekeeper, supervisor | `{ checklist, findings: [{ category, item, description?, qty, cost, photos?, remarks?, repair? }], damages?, noRepairNeeded?, remarks? }`. Creates incident reports and computes the deposit settlement. Submitting a second time returns 409 `ALREADY_DONE`. `damages: [{ item, category, description, priority?, notes?, charge?, check?, existingTicketId? }]` (max 5): things found damaged or not working. Each becomes a maintenance work order reported by the inspector (`source: "checkout"`, linked to this inspection); if `charge` > 0 it is also a Damaged Item charge to the guest, linked to the work order. A `Damaged Item` finding also becomes a work order; an `Other Incident` finding becomes one when it has `repair: { category, priority?, existingTicketId? }`. Missing items never do (400 if `repair` is sent with one). Unticked equipment checks (`Walls, furniture and fixtures undamaged`, `Bathroom fittings intact`, `TV, aircon and appliances working`) must be covered by a damage report or listed in `noRepairNeeded`, otherwise 422 `REPAIR_CONFIRMATION_REQUIRED`. Response adds `tickets` (each with `reused`). |
| GET | `/incidents?status=&category=` | page: incidents | |
| GET | `/incidents/:key` | page: incidents | `key` = `INC-1234` or an id |
| PATCH | `/incidents/:key/status` | frontdesk, manager | `{ status: "Paid" \| "Waived", note? }`. A waiver re-evaluates *Pending Damage Payment*. |

## Maintenance

| Method | Path | Who | Body / notes |
|---|---|---|---|
| GET | `/maintenance` | page: maintenance | Includes tickets awaiting assessment; maintenance staff can view them but only update assessed ones |
| GET | `/maintenance/:id` | page: maintenance | |
| POST | `/maintenance` | housekeeper, supervisor | `{ roomNumber, category, description, item?, notes?, priority?, clientRequestId? }`. Creates a work order awaiting assessment. The reporter is always the signed-in user; any reporter fields in the body are ignored. `priority` is the reporter's suggestion (`suggestedPriority`); the supervisor sets the real priority when assessing. A repeated `clientRequestId` returns the same ticket. If the room already has an open work order for the same issue (or `existingTicketId` names one), the report is added to it: 200 with `reused: true` instead of 201. |
| POST | `/maintenance/:id/assess` | supervisor | `{ priority, impact, technicianId, note? }`. `impact: "Room must be taken offline"` sets a vacant room to `maintenance`. |
| POST | `/maintenance/:id/updates` | maintenance | `{ status, availability, eta, parts?, notes }`. `availability` is one of `No change` (leaves the room as it is; the screen's default), `Keep room offline`, `Send to housekeeping` or `Return to available`. `Return to available` is refused while a housekeeping task is open. Rooms with a guest in them never change. |

### Work orders from damage reports

Every damage-reporting path creates work orders the same way: the housekeeper's submit, the supervisor's cleaning inspection, the checkout inspection (damage rows, `Damaged Item` findings, `Other Incident` findings marked `repair`) and direct reports.

* **Saved fields:** room, category, item, description, reporter (`reportedBy`, from the session), `source`, and links to the housekeeping `task`, the checkout `inspection`, the guest-charge `incident` and the cleaning `inspectionRound` where they apply. New work orders start at stage `assessment` (*Awaiting assessment*); the supervisor's assessment is unchanged.
* **No duplicates:** a report is added to an open work order in the same room for the same issue instead of creating a new one: the original reporter and history are kept and an *Also reported by …* entry is added. Same issue means the item names match after common spellings are unified (aircon / air-con / AC, tap / faucet, TV / television) and condition words are ignored (loose, broken, not working…): one name's words are all in the other's and both name the same thing (the last word). "Faucet", "Bathroom faucet" and "Loose bathroom faucet" match; "Bathroom faucet" and "Bathroom drain", "TV" and "TV remote", or "Door" and "Balcony door lock" don't. Simultaneous reports are serialised by the MongoDB transaction, so they also end up on one work order. Older tickets without an item name are matched by title and must be in the same category. Staff can also pick the open work order explicitly (`existingTicketId`, same room and not resolved).
* **Retries:** each report has a key (task + inspection round + item, or inspection + row), so a retried request returns the same work order and is not added twice.

## Guest requests

| Method | Path | Who | Body / notes |
|---|---|---|---|
| GET | `/guest-requests` | page: requests | |
| POST | `/guest-requests` | page: requests | `{ roomNumber, items: [{ name, qty, custom?, price? }], notes?, clientRequestId? }`. Catalog prices are applied on the server. Charges post to the guest folio and are only allowed while the guest is *Checked in*. |
| POST | `/guest-requests/:id/advance` | frontdesk, housekeeper, supervisor | Pending → In delivery → Delivered |

## Lost & found

| Method | Path | Who | Body / notes |
|---|---|---|---|
| GET | `/lost-and-found` | any | |
| GET | `/lost-and-found/:id` | any | |
| POST | `/lost-and-found` | any | `{ item, category, location, condition, description, foundAt, clientRequestId? }`. `foundAt` cannot be in the future. |
| POST | `/lost-and-found/:id/claim` | frontdesk | `{ claimantName?, note? }`. Stored → Claim pending. |
| POST | `/lost-and-found/:id/release` | frontdesk | `{ ownershipVerified: true, releasedTo? }`. Without `ownershipVerified: true` the request gets 422 `RULE_VIOLATION`. |

## Inventory

| Method | Path | Who | Body / notes |
|---|---|---|---|
| GET | `/inventory` | page: inventory | |
| GET | `/inventory/logs` | page: inventory | Latest 500 movements, with stock before/after |
| POST | `/inventory/items` | supervisor, manager | `{ name, category, stock, reorderLevel }`. 409 if the name exists. |
| POST | `/inventory/movements` | supervisor, manager | `{ itemId, movement, qty, reason, restockRequestId? }`. Stock cannot go negative. Supplying `restockRequestId` marks that request *Handled*. |
| GET | `/inventory/restock-requests` | page: inventory | |
| POST | `/inventory/restock-requests` | housekeeper | `{ itemId, note? }`. One open request per item per housekeeper. |

## Transactions, notifications, reports, staff

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/transactions?range=today\|7\|30\|all\|custom&from=&to=&method=&type=&reservation=` | frontdesk, manager | The ledger is append-only. There is no edit or delete endpoint. |
| GET | `/notifications` | any | Role-targeted, with per-user `unread` |
| POST | `/notifications/:id/read`, `/notifications/read-all` | any | |
| GET | `/reports/summary?days=7\|30` | manager | `reservations` counts bookings, not room records: `reservations` (bookings with a stay in the period), `roomsBooked`, `groupReservations` (2+ rooms), `roomsInGroups`, `upcoming {reservations, rooms}`, `bySource`. `revenue.reservationsPaid` = bookings with payments in the period. Rooms removed from a booking and cancelled bookings are left out. Occupancy, revenue by method/type, housekeeping, maintenance, requests, inspections, deposits. The UI's CSV export is built from this. |
| GET | `/users/staff` | supervisor, manager | Names and roles for assignment pickers. No credentials. |

## Example (curl)

```bash
# sign in and keep the cookie
curl -c jar.txt -H 'Content-Type: application/json' -H 'X-SIROMS-Request: 1' \
     -d '{"staffId":"6767","password":"<your SEED_PASSWORD>"}' http://localhost:3000/api/auth/login
curl -b jar.txt http://localhost:3000/api/reservations/SSR-2026-0721
```
