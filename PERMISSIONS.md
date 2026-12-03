# SIROMS permission matrix

This is taken from the code, not from intentions: page access comes from
`PAGE_PERMISSIONS` in `backend/src/config/business.js` (the frontend receives the
same map from `/api/state`), and actions come from the `allow(...)` /
`allowPage(...)` guards in `backend/src/routes/api.js`. Every rule is enforced
by the server. Hiding a tab in the browser is only for convenience.

Staff IDs are the development accounts created by `npm run seed`.

## Pages (navigation)

| Page | Front Desk (6767) | Housekeeper (2211) | Housekeeping Supervisor (3344) | Maintenance Staff (4455) | Operations Manager (5566) |
|---|:-:|:-:|:-:|:-:|:-:|
| Dashboard | ✓ | ✓ | ✓ | ✓ | ✓ |
| Front Desk (check-in, walk-in, check-out) | ✓ | | | | |
| Reservations | ✓ | | | | ✓ |
| Rooms | ✓ | ✓ | ✓ | ✓ | ✓ |
| Housekeeping | | ✓ | ✓ | | ✓ |
| Checkout Inspections | ✓ | ✓ | ✓ | | ✓ |
| Incidents | ✓ | | ✓ | | ✓ |
| Maintenance | | | ✓ | ✓ | ✓ |
| Guest Requests | ✓ | ✓ | ✓ | | ✓ |
| Lost & Found | ✓ | ✓ | ✓ | ✓ | ✓ |
| Inventory | | ✓ | ✓ | | ✓ |
| Payments (transactions) | ✓ | | | | ✓ |
| Reports (incl. PDF reports) | | | | | ✓ |

A page's list API (for example `GET /api/maintenance`) answers `403` to roles
without the page. This is covered by test N.

## Actions

| Action | Who | Notes |
|---|---|---|
| Create / edit / cancel reservations, import online bookings, check in, walk-in, check out, transfer guests | Front Desk | Cancel refunds at most the amount paid |
| Settle or waive incidents | Front Desk, Manager | |
| Add rooms / change room type | Manager | |
| Assign / reassign housekeeping tasks | Supervisor | |
| Start a cleaning task, submit it for inspection | Housekeeper (the assigned one only) | Submitting can report damaged items, which become work orders |
| Approve a cleaning or return it for recleaning | Supervisor | Approval waits until any work order on the room awaiting assessment has been assessed |
| Checkout room inspection | Housekeeper, Supervisor | Damage found here goes to maintenance; the guest is charged only if a charge is entered |
| **Report a maintenance issue / create a ticket** | **Housekeeper, Supervisor** | The reporter is always the signed-in user |
| Assess a work order (priority, room impact, technician) | Supervisor | |
| Update repair progress / resolve | Maintenance Staff | Only work orders already assessed |
| View work orders awaiting assessment | Supervisor, Manager, Maintenance Staff | Maintenance Staff see them read-only until the supervisor assesses them |
| Log a guest request | Front Desk, Housekeeper, Supervisor, Manager | |
| Advance a guest request | Front Desk, Housekeeper, Supervisor | |
| Log a found item | Any signed-in role | |
| Record a claim / release a found item | Front Desk | Release requires ownership verified |
| Add inventory items, record stock movements | Supervisor, Manager | |
| Request a restock | Housekeeper | |
| Payments ledger | Front Desk, Manager | |
| Reports summary | Manager | |
| Staff list | Supervisor, Manager | |

## Maintenance: who can do what

| | Housekeeper | Supervisor | Maintenance Staff | Manager |
|---|:-:|:-:|:-:|:-:|
| Report an issue (directly) | ✓ | ✓ (as "Create maintenance ticket") | | |
| Report damage while submitting a cleaning task | ✓ | | | |
| Report damage during the cleaning inspection | | ✓ | | |
| Report damage during the checkout inspection (optionally charging the guest) | ✓ | ✓ | | |
| Send an "Other incident" found at checkout to maintenance ("Needs repair") | ✓ | ✓ | | |
| Answer "Does this need repair?" for an unticked equipment/damage check | ✓ (checkout) | ✓ (cleaning and checkout) | | |
| See the Maintenance page | | ✓ | ✓ | ✓ (view only) |
| See tickets awaiting assessment | own reports, on their dashboard | ✓ | ✓ (read-only) | ✓ |
| Assess and forward to a technician | | ✓ | | |
| Update repair progress / resolve | | | ✓ | |

## Intentional exceptions

* **`/api/state` returns all rooms, housekeeping tasks and work orders to every
  role.** Maintenance Staff see work orders awaiting assessment read-only so they
  know what is coming; they can only update them after the supervisor's
  assessment. Room tiles, the room drawer and the housekeeper's "My reported
  issues" card use them. These records contain no guest payment data. Guest
  reservations and payments are limited to Front Desk and Manager.
* **Lost & Found logging is open to every signed-in role**, because anyone can
  find an item. Only the Front Desk can release one.
* **The Operations Manager has no Front Desk page** and cannot carry out front
  desk transactions. The manager oversees; the front desk transacts.
* **The Housekeeping Supervisor can create and assess work orders but cannot
  update repair progress.** That stays with Maintenance Staff.
