/* ============================================================
   SIESTA SPACES · SIROMS
   ============================================================ */
/* Element lookup.
   Historically this returned null for a missing element, so a single absent
   node (e.g. a button removed from the markup) threw inside wire() and every
   handler registered after it was silently never attached — which is exactly
   how the Guest Transactions tabs stopped responding.
   $() now returns an inert stub for missing elements: assigning handlers or
   properties to it is a harmless no-op, so wire() always runs to completion.
   The stub carries __missing:true and logs a one-time console warning. */
const _warned=new Set();
function _stub(id){
 if(!_warned.has(id)){_warned.add(id);console.warn(`[SIROMS] #${id} not found in the DOM — related handler skipped.`);}
 // A permissive object: property writes are absorbed, reads return safe values.
 return new Proxy({__missing:true,id,style:{},dataset:{},classList:{add(){},remove(){},toggle(){},contains(){return false}},
   value:'',textContent:'',innerHTML:'',options:[],checked:false,disabled:false,
   focus(){},click(){},querySelector(){return null},querySelectorAll(){return []},
   addEventListener(){},removeEventListener(){},dispatchEvent(){return false},appendChild(a){return a},reset(){}},{
   get(t,p){ if(p in t)return t[p]; if(typeof p==='string'&&p.startsWith('on'))return null; return undefined; },
   set(){ return true; }   // absorb handler assignments without throwing
 });
}
const $=id=>document.getElementById(id)||_stub(id);
const money=n=>`${n<0?'-':''}₱${Math.abs(Math.round(n)).toLocaleString('en-PH')}`;
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));


/* ============================================================
   CLIENT STATE (v13)
   MongoDB is the source of truth. These arrays are read-only
   mirrors filled from GET /api/state, and replaced after every
   successful change. Nothing operational is created or changed
   here without the server confirming it first.
   ============================================================ */
let TODAY=new Date();TODAY.setHours(0,0,0,0);
const dayOff=n=>{const d=new Date(TODAY);d.setDate(d.getDate()+n);return d;};
const isoDate=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
const isoLocal=d=>`${isoDate(d)}T${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
const nowISO=()=>isoLocal(new Date());
const fmtDay=s=>new Date(s+'T00:00:00').toLocaleDateString('en-PH',{month:'short',day:'numeric'});
const fmtDT=s=>s?new Date(s).toLocaleString('en-PH',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'—';
const fmtTime=s=>s?new Date(s).toLocaleTimeString('en-PH',{hour:'numeric',minute:'2-digit'}):'—';
// Hotel timezone (from the server). fmtInstant is for real instants only (a Date or an
// ISO string with Z/offset); fmtTime above is for the server's local 'YYYY-MM-DDTHH:mm' strings.
let HOTEL_TZ='Asia/Manila';
const fmtInstant=d=>new Date(d).toLocaleTimeString('en-PH',{timeZone:HOTEL_TZ,hour:'numeric',minute:'2-digit'});
const nights=(a,b)=>Math.max(1,Math.round((new Date(b)-new Date(a))/864e5));
let T=isoDate(TODAY);

let currentUser=null,isTimedIn=false,attendanceLocked=false,shiftSince='—';
let uid=100;const nextId=()=>++uid;

/* ---------------- Roles & page permissions ----------------
   Used only to show/hide UI. The server enforces every permission
   independently; this map is refreshed from /api/state. */
const permissions={
 frontdesk:['dashboard','reservations','rooms','checkin','inspection','incidents','requests','lostfound'],
 housekeeper:['dashboard','rooms','housekeeping','inspection','requests','lostfound','inventory'],
 supervisor:['dashboard','rooms','housekeeping','inspection','incidents','maintenance','requests','lostfound','inventory'],
 maintenance:['dashboard','rooms','maintenance','lostfound'],
 manager:['dashboard','reservations','rooms','housekeeping','inspection','incidents','maintenance','requests','lostfound','inventory','transactions','reports']
};
const canManageInventory=()=>['supervisor','manager'].includes(currentUser.role);

/* ---------------- Business constants (overwritten from the server) ---------------- */
const ROOM_TYPES={Standard:{beds:'2 single beds',cap:2,rate:1800},Family:{beds:'4 single beds',cap:4,rate:2600}};
let DEPOSIT=1000,MAX_ROOMS=5;
const housekeepers=[],technicians=[];          // staff names, from the server
const staffIds={};                             // name → user id, for assignment requests
const BOOKING_STATUSES=['Confirmed','Pending payment','Needs review','Checked in','Pending Room Inspection','Inspection Completed','Pending Damage Payment','Checked Out','Cancelled'];
const INCIDENT_CATEGORIES=['Damaged Item','Missing Item','Other Incident'];
const TASK_FLOW=['Assigned','In Progress','Ready for Inspection','Completed'];
const INSPECT_CHECKS=['Beds made and linen changed','Bathroom cleaned and restocked','Floors and surfaces cleaned','Amenities complete','No damage or maintenance issues'];
// Checklist items about something broken (cleaning and checkout inspections), with the
// maintenance category suggested when staff report one. Kept in step with the server.
const REPAIR_CHECKS={cleaning:{'No damage or maintenance issues':'Other'},checkout:{'Walls, furniture and fixtures undamaged':'Furniture / Fixture','Bathroom fittings intact':'Plumbing','TV, aircon and appliances working':'Appliance'}};
const TICKET_ACTIVE=['Accepted','Diagnosis in progress','Waiting for parts','Repair in progress','Testing'];
const REQUEST_CATALOG=[
 {name:'Extra pillow',price:0},{name:'Extra blanket',price:0},{name:'Additional towels',price:0},
 {name:'Toiletry kit',price:0},{name:'Hair dryer',price:0},{name:'Iron',price:0},
 {name:'Power adapter',price:0},{name:'Baby crib',price:300},{name:'Extra mattress',price:500},
 {name:'Bottled water',price:80},{name:'Laundry service',price:250},{name:'Other',price:0}
];

/* ---------------- Record mirrors (filled from the server) ---------------- */
const rooms=[],reservations=[],incidents=[],onlineBookings=[],tasks=[],tickets=[],guestRequests=[],
 lostItems=[],inventory=[],inventoryLog=[],restockRequests=[],transactions=[],notifications=[],attendance=[];

const roomBal=r=>r.stay?r.stay.folio.reduce((a,f)=>a+f[1],0)-r.stay.paid:0;
const resBal=r=>(r.total||0)-(r.paid||0);
const resFor=(ref,room)=>reservations.find(x=>x.ref===ref)||reservations.find(x=>x.room===room&&!['Checked Out','Cancelled'].includes(x.status));
const incidentCost=inc=>inc.cost*(inc.category==='Missing Item'?inc.qty:1);

/* Multi-room bookings. The server keeps one stay record per room (each with
   its own room, occupancy, folio, deposit and checkout inspection), linked by
   groupId / groupRef. `bookings` merges them back into one entry per booking
   for the reservation list, check-in desk and booking details; single-room
   reservations pass through unchanged. `reservations` stays per room. */
const bookings=[];
const PRE_ARRIVAL=['Confirmed','Pending payment','Needs review'];
const STATUS_RANK=['Needs review','Pending payment','Confirmed','Checked in','Pending Room Inspection','Inspection Completed','Pending Damage Payment','Checked Out','Cancelled'];
// A booking is as far along as its least advanced room (cancelled rooms aside).
function bookingStatus(ms){
 const live=ms.filter(m=>m.status!=='Cancelled');
 return live.length?live.map(m=>m.status).sort((a,b)=>STATUS_RANK.indexOf(a)-STATUS_RANK.indexOf(b))[0]:'Cancelled';
}
function mergeBooking(all){
 all.sort((a,b)=>(a.groupIndex||0)-(b.groupIndex||0));
 // A room removed from a booking stays on file as Cancelled; a fully cancelled booking keeps its rooms on show.
 const kept=all.filter(m=>m.status!=='Cancelled'),ms=kept.length?kept:all;
 const p=ms[0],sum=k=>ms.reduce((a,m)=>a+(m[k]||0),0);
 const assigned=ms.filter(m=>m.room&&m.room!=='—').map(m=>m.room);
 return {...p,ref:p.groupRef||p.ref,isGroup:true,members:ms,removed:kept.length?all.filter(m=>m.status==='Cancelled'):[],
   checkIn:ms.reduce((a,m)=>m.checkIn<a?m.checkIn:a,p.checkIn),checkOut:ms.reduce((a,m)=>m.checkOut>a?m.checkOut:a,p.checkOut),
   room:assigned.length?assigned.join(' · '):'—',roomType:[...new Set(ms.map(m=>m.roomType))].join(' + '),
   total:sum('total'),paid:sum('paid'),adults:sum('adults'),kids:sum('kids'),status:bookingStatus(ms)};
}
function buildBookings(){
 const out=[],groups=new Map();
 reservations.forEach(r=>{
   if(!r.groupId){out.push(r);return;}
   if(!groups.has(r.groupId)){const g=[];groups.set(r.groupId,g);out.push(g);}
   groups.get(r.groupId).push(r);
 });
 replaceAll(bookings,out.map(x=>Array.isArray(x)?(x.length>1?mergeBooking(x):x[0]):x));
}
// The booking a reference belongs to (a booking ref or the ref of one of its rooms).
const bookingOf=ref=>bookings.find(b=>b.ref===ref)||bookings.find(b=>b.members&&[...b.members,...(b.removed||[])].some(m=>m.ref===ref));
const resLead=r=>r.isGroup?((r.members.find(m=>m.room&&m.room!=='—')||{}).room||'—'):(r.room&&r.room!=='—'?r.room:'—');
const roomCount_=r=>r.isGroup?r.members.length:1;
const roomsText=r=>r.isGroup?`${plural(r.members.length,'room')} · ${r.roomType}`:r.roomType;
const roomsOf=list=>list.reduce((a,r)=>a+roomCount_(r),0);
// Group bookings (two or more rooms) are marked wherever bookings are listed.
const groupChip=r=>roomCount_(r)>1?chip(`Group · ${r.members.length} rooms`,'info',{sm:true}):'';
/**
 * Reservations in a report period, counted by booking: a multi-room booking is one
 * reservation and each of its rooms is a room booked (same rules as the server's
 * /api/reports/summary). Period: bookings with a stay in it (check-in on or before
 * today, check-out on or after the first day); later arrivals are "upcoming".
 */
function bookingStats(days){
 const from=isoDate(dayOff(-(days-1))),to=T;
 const out={reservations:0,roomsBooked:0,groupReservations:0,roomsInGroups:0,upcoming:{reservations:0,rooms:0},bySource:{},list:[]};
 bookings.forEach(b=>{
   if(b.status==='Cancelled')return;
   const n=roomCount_(b);
   if(b.checkIn>to){out.upcoming.reservations++;out.upcoming.rooms+=n;return;}
   if(b.checkOut<from)return;
   out.reservations++;out.roomsBooked+=n;
   if(n>1){out.groupReservations++;out.roomsInGroups+=n;}
   const src=out.bySource[b.source]||(out.bySource[b.source]={reservations:0,rooms:0});src.reservations++;src.rooms+=n;
   out.list.push(b);
 });
 return out;
}
// Ledger rows grouped by booking: every row belongs to one room, so to one booking — nothing is counted twice.
function revenueByBooking(list){
 const by=new Map();
 list.forEach(t=>{
   const k=t.booking||t.ref;
   const e=by.get(k)||{ref:k,guest:t.guest,rows:0,collected:0,refunds:0,net:0};
   e.rows++;e.net+=t.amount;
   if(t.amount<0)e.refunds+=t.amount;else if(isCollected(t))e.collected+=t.amount;
   by.set(k,e);
 });
 return [...by.values()].map(e=>{const b=bookingOf(e.ref);return {...e,rooms:b?roomCount_(b):1,source:b?b.source:''};}).sort((a,b)=>b.net-a.net);
}
const capOf=types=>types.reduce((a,t)=>a+((ROOM_TYPES[t]||{}).cap||0),0);
/** Same split as the server: one adult per room first, then each room filled to capacity in order. */
function splitGuests(adults,kids,types){
 const out=types.map(()=>({adults:1,kids:0}));let a=adults-types.length,k=kids;
 types.forEach((t,i)=>{const c=ROOM_TYPES[t].cap;const ma=Math.min(c-out[i].adults,a);out[i].adults+=ma;a-=ma;const mk=Math.min(c-out[i].adults,k);out[i].kids+=mk;k-=mk;});
 return out;
}
/** Capacity check for a set of rooms: null when the guests fit, otherwise the reason (shown, and used to block submit). */
function capacityProblem(adults,kids,types){
 const ppl=adults+kids,cap=capOf(types);
 if(ppl>cap)return {kind:'over',short:ppl-cap,text:types.length>1?`${ppl} guests don't fit: these ${types.length} rooms sleep ${cap}.`:`${ppl} guests exceed this room's capacity of ${cap}.`};
 if(adults<types.length)return {kind:'adults',text:`Each room needs at least one adult: ${types.length} rooms, ${plural(adults,'adult')}.`};
 return null;
}
// Room type for the next added room: a Family room when more than two guests still need beds.
const nextRoomType=short=>short>ROOM_TYPES.Standard.cap?'Family':'Standard';

const replaceAll=(arr,items)=>arr.splice(0,arr.length,...(items||[]));
function replaceObj(target,src){Object.keys(target).forEach(k=>delete target[k]);Object.assign(target,src||{});}
/** Copy a server snapshot into the mirrors. */
function applyState(s){
 const m=s.meta||{};
 if(m.today){T=m.today;TODAY=new Date(m.today+'T00:00:00');}
 if(m.timezone)HOTEL_TZ=m.timezone;
 if(m.roomTypes)replaceObj(ROOM_TYPES,m.roomTypes);
 if(m.deposit!=null)DEPOSIT=m.deposit;
 if(m.maxRoomsPerBooking)MAX_ROOMS=m.maxRoomsPerBooking;
 if(m.permissions)replaceObj(permissions,m.permissions);
 if(m.inspectChecks)replaceAll(INSPECT_CHECKS,m.inspectChecks);
 if(m.checkoutChecks)replaceAll(CHECKOUT_INSPECT_CHECKS,m.checkoutChecks);
 if(m.repairChecks)replaceObj(REPAIR_CHECKS,m.repairChecks);
 if(m.requestCatalog)replaceAll(REQUEST_CATALOG,m.requestCatalog);
 replaceAll(housekeepers,(m.housekeepers||[]).map(u=>u.name));
 replaceAll(technicians,(m.technicians||[]).map(u=>u.name));
 replaceObj(staffIds,Object.fromEntries([...(m.housekeepers||[]),...(m.technicians||[])].map(u=>[u.name,u.id])));
 currentUser=s.me;
 isTimedIn=!!(s.shift&&s.shift.isTimedIn);shiftSince=(s.shift&&s.shift.in)||'—';
 replaceAll(rooms,s.rooms);replaceAll(reservations,s.reservations);buildBookings();replaceAll(incidents,s.incidents);
 replaceAll(onlineBookings,s.onlineBookings);replaceAll(tasks,s.tasks);replaceAll(tickets,s.tickets);
 replaceAll(guestRequests,s.guestRequests);replaceAll(lostItems,s.lostItems);replaceAll(inventory,s.inventory);
 replaceAll(inventoryLog,s.inventoryLog);replaceAll(restockRequests,s.restockRequests);replaceAll(transactions,s.transactions);
 replaceAll(notifications,s.notifications);replaceAll(attendance,s.attendance);
}
/** Re-read everything from the server and redraw. */
async function refresh(){const s=await API.get('/api/state');applyState(s);renderAll();return s;}

/** Show an API failure without pretending anything succeeded. */
function handleApiError(e){
 if(e&&e.status===401)return;                       // handled by the session-expired flow
 showToast((e&&e.message)||'Something went wrong. Nothing was saved.','error');
}
/**
 * Run one server-side change. The button is locked while the request is in
 * flight (no double submits). On success the screen is redrawn from the
 * server; on failure an error is shown and nothing is marked as done.
 */
async function act(run,o={}){
 const btn=o.button;
 if(btn){if(btn.dataset.busy==='1')return false;btn.dataset.busy='1';btn.classList.add('is-busy');btn.setAttribute('aria-busy','true');btn.disabled=true;}
 try{
   const data=await run();
   try{await refresh();}catch(_){showToast('Saved — but the screen could not refresh. Reload the page to see the latest data.','warn');}
   if(o.success)showToast(typeof o.success==='function'?o.success(data):o.success);
   return data??true;
 }catch(e){
   handleApiError(e);
   if(e&&(e.status===409||e.status===422))refresh().catch(()=>{});
   return false;
 }finally{
   if(btn){delete btn.dataset.busy;btn.classList.remove('is-busy');btn.removeAttribute('aria-busy');btn.disabled=false;}
   if(currentUser){updateCheckinSummary();updateWalkinSummary();updateCheckoutSummary();}
 }
}


/* ============================================================
   DERIVED DATA  (calculations unchanged from v11)
   ============================================================ */
const roomCount=s=>rooms.filter(r=>r.status===s).length;
const occupancyRate=()=>rooms.length?Math.round(roomCount('occupied')/rooms.length*100):0;
const arrivalsToday=()=>bookings.filter(r=>r.checkIn===T&&['Confirmed','Pending payment','Needs review'].includes(r.status));
// Bookings whose arrival date has passed but were never checked in (late arrivals or no-shows).
const overdueArrivals=()=>bookings.filter(r=>r.checkIn<T&&['Confirmed','Pending payment','Needs review'].includes(r.status));
const daysBetween=(a,b)=>Math.round((Date.parse(b+'T00:00:00Z')-Date.parse(a+'T00:00:00Z'))/864e5);
// "1 day late", or a no-show note once the whole stay is in the past.
const lateText=r=>r.checkOut<=T?`stay ended ${fmtDay(r.checkOut)} · possible no-show`:`${plural(daysBetween(r.checkIn,T),'day')} late`;
const departuresToday=()=>rooms.filter(r=>r.stay&&r.stay.checkOut===T);
// Pre-arrival bookings that still owe money (in-house balances are settled at checkout).
const pendingPayments=()=>bookings.filter(r=>resBal(r)>0&&['Confirmed','Pending payment','Needs review'].includes(r.status));
const openTickets=()=>tickets.filter(t=>t.stage!=='resolved');
const lowStock=()=>inventory.filter(i=>i.stock<=i.reorder);
const myTasks=()=>tasks.filter(t=>t.staff===currentUser.name);
const txToday=()=>transactions.filter(t=>t.when.slice(0,10)===T);
const revenueToday=()=>txToday().reduce((a,t)=>a+t.amount,0);
// Checkout-inspection & incident metrics
const roomsPendingInspection=()=>rooms.filter(r=>r.stay&&r.stay.inspStatus==='pending');
const pendingDamagePayments=()=>reservations.filter(r=>r.status==='Pending Damage Payment');
const roomsWithDamages=()=>rooms.filter(r=>r.stay&&(r.stay.incidents||[]).length);
const depositRefundsToday=()=>transactions.filter(t=>t.type==='Deposit refund'&&t.when.slice(0,10)===T);
// v12 helpers (read-only views over existing data)
const roomsInspected=()=>rooms.filter(r=>r.stay&&r.stay.inspStatus==='done');
const unassignedTasks=()=>tasks.filter(t=>t.staff==='Unassigned'&&t.status!=='Completed'&&t.kind!=='inspection');
const readyForInspection=()=>tasks.filter(t=>t.status==='Ready for Inspection');
const openTaskFor=n=>tasks.find(t=>t.room===n&&t.status!=='Completed'&&t.kind!=='inspection');
const openTicketFor=n=>tickets.find(t=>t.room===n&&t.stage!=='resolved');
const openTicketsForRoom=n=>tickets.filter(t=>t.room===n&&t.stage!=='resolved');
const ticketLine=t=>`<strong>${esc(t.ticketNo||'Work order')}</strong> · ${esc(t.issue)} (${t.stage==='assessment'?'awaiting assessment':esc(t.status)})`;
// How a work order entered the system (shown on the work order and to the supervisor).
function ticketSource(t){
 if(t.source==='cleaning'){const k=tasks.find(x=>x.id===t.taskId);return `Reported while cleaning${k?` (${esc(k.type)})`:''}`;}
 if(t.source==='checkout'){const inc=t.incidentRef&&incidents.find(i=>i._id===t.incidentRef);return `Found during the checkout inspection${inc?` · guest charged (${esc(inc.id)})`:''}`;}
 if(t.source==='inspection'){const k=tasks.find(x=>x.id===t.taskId);return `Found during the cleaning inspection${k?` (${esc(k.type)})`:''}`;}
 if(t.source==='supervisor')return 'Created by the housekeeping supervisor';
 return 'Reported directly';
}
// Toast text for the work orders a damage report created or added to. A report of an
// issue that already has an open work order is added to it instead of duplicating it.
function ticketSummary(list){
 const fresh=list.filter(x=>!x.reused).map(x=>x.ticketNo),old=list.filter(x=>x.reused).map(x=>x.ticketNo);
 const parts=[];
 if(fresh.length)parts.push(`sent to maintenance: ${fresh.join(', ')}`);
 if(old.length)parts.push(`added to the open work order${old.length>1?'s':''} ${old.join(', ')} (same issue, no duplicate)`);
 return parts.join('; ');
}
// The signed-in user is always the reporter; the form only shows who that is.
const reporterLine=()=>`${icon('user','xs')} Reported by <strong>${esc(currentUser.name)}</strong>${currentUser.label?` (${esc(currentUser.label)})`:''}. This is taken from your sign-in and can't be changed.`;
const can=page=>!!currentUser&&permissions[currentUser.role].includes(page);
const isRole=(...r)=>!!currentUser&&r.includes(currentUser.role);
const firstName=n=>String(n||'').split(' ')[0];
const initials=n=>String(n||'?').split(/\s+/).filter(Boolean).slice(0,2).map(s=>s[0]).join('').toUpperCase();
const plural=(n,one,many)=>`${n} ${n===1?one:(many||one+'s')}`;
const guestsText=(a,k)=>`${a} adult${a>1?'s':''}${k?`, ${k} child${k>1?'ren':''}`:''}`;
const todayLong=()=>TODAY.toLocaleDateString('en-PH',{weekday:'long',month:'long',day:'numeric'});

/* ============================================================
   UI PRIMITIVES
   ============================================================ */
const icon=(name,cls='')=>`<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
function chip(text,tone='neutral',o={}){return `<span class="chip tone-${tone}${o.dot?' dot':''}${o.sm?' sm':''}"${o.title?` title="${esc(o.title)}"`:''}>${o.icon?icon(o.icon,'xs'):''}${text}</span>`;}

// Status → tone maps. Every status chip carries its text label, so meaning
// never depends on colour alone.
const BOOKING_TONE={Confirmed:'success','Pending payment':'warning','Needs review':'danger','Checked in':'info','Pending Room Inspection':'warning','Inspection Completed':'info','Pending Damage Payment':'danger','Checked Out':'neutral',Cancelled:'neutral'};
const ROOM_LABEL={available:'Available',occupied:'Occupied',cleaning:'Cleaning',maintenance:'Maintenance'};
const ROOM_TONE={available:'success',occupied:'info',cleaning:'warning',maintenance:'danger'};
const TASK_TONE={Assigned:'neutral','In Progress':'warning','Ready for Inspection':'info',Completed:'success'};
const REQ_TONE={Pending:'warning','In delivery':'info',Delivered:'success'};
const INC_TONE={Pending:'warning',Paid:'success',Waived:'neutral'};
const LF_TONE={Stored:'info','Claim pending':'warning',Released:'neutral'};
const CAT_TONE={'Damaged Item':'danger','Missing Item':'warning','Other Incident':'info'};
const statusBadge=s=>chip(s,BOOKING_TONE[s]||'neutral',{dot:true});
const roomChip=s=>chip(ROOM_LABEL[s]||s,ROOM_TONE[s]||'neutral',{dot:true});
const taskChip=s=>chip(s==='Ready for Inspection'?'Ready for inspection':s==='In Progress'?'In progress':s,TASK_TONE[s]||'neutral',{dot:true});
const ticketTone=t=>t.stage==='resolved'?'success':t.stage==='assessment'?'warning':t.status==='Waiting for parts'?'warning':'info';
function prioTag(p){
 if(!p)return `<span class="prio">Not assessed</span>`;
 const k=/high|urgent/i.test(p)?'high':/medium/i.test(p)?'medium':'low';
 return `<span class="prio p-${k}" title="${esc(p)} priority"><i aria-hidden="true"><b></b><b></b><b></b></i>${esc(p)}</span>`;
}

function card(title,sub,body,action='',o={}){
 return `<article class="card${o.cls?' '+o.cls:''}"${o.id?` id="${o.id}"`:''}>
   <div class="card-head"><div style="min-width:0"><div class="card-title">${o.icon?icon(o.icon,'sm'):''}${title}${o.count!=null?` <span class="card-count${o.attn&&o.count?' attn':''}">${o.count}</span>`:''}</div>${sub?`<p class="card-sub">${sub}</p>`:''}</div>${action}</div>
   ${o.flush?body:`<div class="card-body">${body}</div>`}
 </article>`;
}
const panel=(title,sub,body,action='')=>card(title,sub,body,action);
function empty(title,text='',o={}){return `<div class="empty${o.compact?' compact':''}"><div class="empty-icon${o.ok?' ok':''}">${icon(o.icon||(o.ok?'check':'inbox'),'sm')}</div><div><p class="empty-title">${title}</p>${text?`<p class="empty-text">${text}</p>`:''}</div></div>`;}
const emptyState=(msg,hint='')=>empty(msg,hint);
function kpi(o){
 const tag=o.attr?'button':'div';
 return `<${tag} class="kpi${o.attn?' attn':''}"${o.attr?` type="button" ${o.attr}`:''}>
   <span class="kpi-label">${o.icon?icon(o.icon,'sm'):''}${o.label}</span>
   <span class="kpi-value">${o.value}</span>
   <span class="kpi-sub">${o.sub||''}</span>
   ${o.attn?`<span class="kpi-flag">${chip('Action needed','warning',{sm:true})}</span>`:''}
   ${o.attr?`<span class="go">${icon('arrow-right','sm')}</span>`:''}
 </${tag}>`;
}
const kpis=list=>`<div class="kpis">${list.map(kpi).join('')}</div>`;
// Compact page-level summary. Items may carry an attr (e.g. a filter shortcut).
function statStrip(list){return `<div class="stat-strip">${list.map(s=>{const tag=s.attr?'button':'div';return `<${tag} class="stat${s.attn?' attn':''}${s.active?' active':''}"${s.attr?` type="button" ${s.attr}`:''}><span class="stat-label">${s.label}</span><span class="stat-value">${s.value}</span>${s.sub?`<span class="stat-sub">${s.sub}</span>`:''}</${tag}>`;}).join('')}</div>`;}
// Legacy signature kept for any caller: [[label,value,sub,'warn'],…]
const statCards=list=>statStrip(list.map(c=>({label:c[0],value:c[1],sub:c[2],attn:c[3]==='warn'})));
function segmented(target,options,current,render){
 return options.map(o=>`<button type="button" class="seg-btn${String(o.value)===String(current)?' active':''}" data-seg="${target}" data-value="${esc(o.value)}" data-render="${render}" aria-pressed="${String(o.value)===String(current)}">${o.dot?`<span class="sdot ${o.dot}"></span>`:''}${o.label}${o.count!=null?` <span class="seg-count">${o.count}</span>`:''}</button>`).join('');
}
function listItem(o){
 const tag=o.attr?'button':'div';
 return `<${tag} class="list-item"${o.attr?` type="button" ${o.attr}`:''}>
   ${o.lead!=null?`<span class="li-lead${o.leadTone?' tone-'+o.leadTone:''}">${o.lead}</span>`:''}
   <span class="li-main"><span class="li-title">${o.title}</span>${o.sub?`<span class="li-sub">${o.sub}</span>`:''}</span>
   ${o.meta?`<span class="li-meta">${o.meta}</span>`:''}
   ${o.actions?`<span class="li-actions">${o.actions}</span>`:''}
 </${tag}>`;
}
const listOf=items=>`<div class="list">${items.join('')}</div>`;
function barChart(data){
 const max=Math.max(1,...data.map(d=>Math.abs(d[1])));
 return `<div class="bars" role="img" aria-label="Bar chart">${data.map((d,i)=>`<div class="bar-col${i===data.length-1?' today':''}"><span class="bar-val">${d[2]??d[1]}</span><span class="bar-fill${d[1]<0?' neg':''}" style="height:${Math.max(2,Math.round(Math.abs(d[1])/max*150))}px" title="${esc(d[0])}: ${esc(d[2]??d[1])}"></span></div>`).join('')}</div><div class="bar-labels">${data.map(d=>`<span>${d[0]}</span>`).join('')}</div>`;
}
function distBars(data){
 const total=data.reduce((a,d)=>a+d[1],0)||1;
 if(!data.length)return empty('Nothing to show yet.','',{compact:true});
 return `<div class="hbars">${data.map(d=>`<div class="hbar"><span class="hbar-label">${d[2]?`<i class="swatch sw-${d[2]}"></i>`:''}<span class="truncate">${esc(d[0])}</span></span><div class="hbar-track"><i class="${d[2]?'bg-'+d[2]:''}" style="width:${d[1]/total*100}%"></i></div><span class="hbar-val">${d[3]??d[1]}<small>${Math.round(d[1]/total*100)}%</small></span></div>`).join('')}</div>`;
}
function roomStatusBar(){
 const d=[['Available','available'],['Occupied','occupied'],['Cleaning','cleaning'],['Maintenance','maintenance']].map(([l,k])=>[l,roomCount(k),k]);
 return `<div class="stack-bar" role="img" aria-label="${d.map(x=>`${x[0]} ${x[1]}`).join(', ')}">${d.filter(x=>x[1]).map(x=>`<i class="bg-${x[2]}" style="flex:${x[1]}" title="${x[0]}: ${x[1]}"></i>`).join('')}</div>
 <div class="legend">${d.map(x=>`<span class="legend-item"><i class="swatch sw-${x[2]}"></i>${x[0]}<b>${x[1]}</b></span>`).join('')}</div>`;
}
function progressRow(label,val,total){const pct=total?Math.round(val/total*100):0;return `<div class="meter"><div class="meter-head"><span>${label}</span><span>${val} of ${total} · ${pct}%</span></div><div class="progress"><span style="width:${pct}%"></span></div></div>`;}
function feed(items){return items.length?`<div class="timeline">${items.map(i=>`<div class="tl-item ${i.tone==='ok'?'done':i.tone==='warn'?'warn':''}"><span class="tl-dot"></span><div class="tl-body"><strong>${i.title}</strong><small>${i.text}${i.time?` · ${i.time}`:''}</small></div></div>`).join('')}</div>`:empty('Nothing recorded yet today.','',{compact:true});}
const rows_=(...a)=>rows(...a);
function rows(pairs,cls=''){return `<div class="rows ${cls}">${pairs.filter(Boolean).map(p=>`<div class="${p[2]||''}"><span>${p[0]}</span><strong>${p[1]}</strong></div>`).join('')}</div>`;}
function kv(pairs){return `<dl class="kv">${pairs.filter(Boolean).map(p=>`<div class="${p[3]||''}"><dt>${p[0]}</dt><dd>${p[1]}${p[2]?`<small>${p[2]}</small>`:''}</dd></div>`).join('')}</dl>`;}

/* ---------------- Toasts ---------------- */
function showToast(msg,tone='success'){
 const region=$('toastRegion');
 const t=document.createElement('div');
 t.className=`toast ${tone}`;
 t.innerHTML=`${icon(tone==='success'?'check-circle':tone==='info'?'info':'alert-circle','sm')}<span>${esc(msg)}</span>`;
 region.appendChild(t);
 while(region.children.length>3)region.firstElementChild.remove();
 setTimeout(()=>{t.classList.add('leaving');setTimeout(()=>t.remove(),220);},tone==='success'?3200:4600);
}
const warn=msg=>showToast(msg,'warn');

/* ---------------- Overlays: modal, drawer, confirm ----------------
   One stack handles Escape, focus trapping and focus restoration for
   every dialog, so each modal behaves the same way. */
const overlayStack=[];
const FOCUSABLE='a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
function openBackdrop(id){
 const el=$(id);if(el.__missing)return;
 if(!el.classList.contains('show')){el._returnFocus=document.activeElement;el.classList.add('show');overlayStack.push(id);}
 document.body.style.overflow='hidden';
 closeNotifications();
 setTimeout(()=>{
   const body=el.querySelector('.modal-body,.drawer-body')||el;
   const first=[...body.querySelectorAll('input:not([type=hidden]):not([readonly]):not([disabled]),select:not([disabled]),textarea')].find(x=>x.offsetParent!==null&&!x.closest('[hidden]'));
   const target=(el.id==='drawerBackdrop'||el.id==='confirmBackdrop'||el.id==='modalBackdrop')?el.querySelector('.modal-close,#confirmCancel'):first||el.querySelector('.modal-close');
   target&&target.focus({preventScroll:true});
 },40);
}
function closeBackdrop(id){
 const el=$(id);if(el.__missing||!el.classList.contains('show'))return;
 el.classList.remove('show');
 const i=overlayStack.lastIndexOf(id);if(i>-1)overlayStack.splice(i,1);
 if(!overlayStack.length)document.body.style.overflow='';
 if(id==='confirmBackdrop'&&confirmDialog._resolve){confirmDialog._resolve(false);confirmDialog._resolve=null;}
 if(id==='assessBackdrop'){inspectResume=null;assessQueue=[];}
 const rf=el._returnFocus;if(rf&&document.contains(rf)&&rf.offsetParent!==null)rf.focus({preventScroll:true});
}
function closeAllOverlays(){[...overlayStack].reverse().forEach(closeBackdrop);}
function trapFocus(e){
 const id=overlayStack[overlayStack.length-1];if(!id)return;
 const box=$(id).querySelector('.modal,.drawer');if(!box)return;
 const f=[...box.querySelectorAll(FOCUSABLE)].filter(x=>x.offsetParent!==null);
 if(!f.length)return;
 const first=f[0],last=f[f.length-1];
 if(!box.contains(document.activeElement)){e.preventDefault();first.focus();return;}
 if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
 else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
}
function openDrawer(o){
 $('drawerEyebrow').textContent=o.eyebrow||'';
 $('drawerTitle').textContent=o.title||'';
 $('drawerMeta').innerHTML=o.meta||'';
 $('drawerBody').innerHTML=o.body||'';
 $('drawerFoot').innerHTML=o.foot||'';
 openBackdrop('drawerBackdrop');
 bindAll($('drawerBackdrop'));
 $('drawerBody').scrollTop=0;
}
const closeDrawer=()=>closeBackdrop('drawerBackdrop');
// Promise-based confirm used for consequential actions only.
function confirmDialog(o){
 return new Promise(resolve=>{
   $('confirmTitle').textContent=o.title||'Are you sure?';
   $('confirmBody').innerHTML=o.body||'';
   const ok=$('confirmOk');ok.textContent=o.confirmLabel||'Confirm';
   ok.className=`btn ${o.danger?'btn-danger':'btn-primary'}`;
   $('confirmCancel').textContent=o.cancelLabel||'Cancel';
   confirmDialog._resolve=resolve;
   ok.onclick=()=>{
     if(o.validate&&!o.validate())return;
     const r=confirmDialog._resolve;confirmDialog._resolve=null;closeBackdrop('confirmBackdrop');r&&r(true);
   };
   $('confirmCancel').onclick=()=>closeBackdrop('confirmBackdrop');
   openBackdrop('confirmBackdrop');
   if(o.focus)setTimeout(()=>{const f=$(o.focus);f&&f.focus();},60);
 });
}

/* ---------------- Inline form validation ----------------
   Forms use novalidate so we can show consistent inline messages. */
function validateRequired(form){
 let firstBad=null;
 form.querySelectorAll('[required]').forEach(f=>{
   const host=f.closest('label,.field')||f.parentElement;
   host.querySelector(':scope > .field-error')?.remove();
   const bad=!String(f.value||'').trim();
   f.setAttribute('aria-invalid',bad?'true':'false');
   if(bad){
     const m=document.createElement('span');m.className='field-error';m.textContent='This field is required.';
     host.appendChild(m);firstBad=firstBad||f;
     f.addEventListener('input',()=>{f.setAttribute('aria-invalid','false');m.remove();},{once:true});
   }
 });
 if(firstBad){firstBad.focus();warn('Complete the highlighted fields first.');return false;}
 return true;
}
function clearValidation(form){form.querySelectorAll('.field-error').forEach(e=>e.remove());form.querySelectorAll('[aria-invalid]').forEach(e=>e.setAttribute('aria-invalid','false'));}

/* ============================================================
   AUTH & NAVIGATION
   ============================================================ */
/* Development-only staff directory (IDs only, never passwords). */
async function initLogin(){
 try{
   const d=await API.get('/api/auth/demo-accounts');
   if(!d.enabled||!d.accounts.length){$('demoDirectoryWrap').hidden=true;return;}
   $('demoDirectoryWrap').hidden=false;
   $('demoDirectory').innerHTML=d.accounts.map(a=>`<li><button type="button" class="demo-pin" data-pin="${esc(a.staffId)}"><b>${esc(a.staffId)}</b><strong>${esc(a.name)}</strong><span>${esc(a.label)}</span></button></li>`).join('');
   document.querySelectorAll('.demo-pin').forEach(b=>b.onclick=()=>{$('employeePin').value=b.dataset.pin;$('loginError').classList.add('hidden');$('employeePassword').focus();});
 }catch(_){$('demoDirectoryWrap').hidden=true;}
}
function showLoginError(msg,tone='error'){$('loginErrorText').textContent=msg;$('loginError').classList.remove('hidden');$('loginError').classList.toggle('info',tone==='info');}
async function doLogin(staffId,password){
 const btn=$('loginSubmit');
 if(!/^\d{4}$/.test(staffId)){showLoginError('Enter your 4-digit Staff ID.');$('employeePin').setAttribute('aria-invalid','true');$('employeePin').focus();return;}
 if(!password){showLoginError('Enter your password.');$('employeePassword').focus();return;}
 if(btn.dataset.busy==='1')return;
 btn.dataset.busy='1';btn.disabled=true;btn.classList.add('is-busy');
 try{
   const login=await API.post('/api/auth/login',{staffId,password});
   $('employeePassword').value='';$('loginError').classList.add('hidden');$('employeePin').setAttribute('aria-invalid','false');
   await enterApp();
   showToast(login.shift&&login.shift.resumed?`Welcome back, ${firstName(currentUser.name)}. You’re still on shift since ${shiftSince}.`:`Welcome, ${firstName(currentUser.name)}. Time-in recorded at ${shiftSince}.`);
 }catch(e){
   showLoginError(e.message||'Sign-in failed. Try again.');
   $('employeePassword').select();
 }finally{delete btn.dataset.busy;btn.disabled=false;btn.classList.remove('is-busy');}
}
/** Load the signed-in user's data from the server and open their workspace. */
async function enterApp(){
 const s=await API.get('/api/state');
 applyState(s);
 document.body.classList.remove('logged-out');document.body.classList.add('logged-in');
 applyRole();
 startAutoRefresh();
}
/** Return to the login screen and drop every cached record. */
function leaveApp(message){
 closeAllOverlays();stopAutoRefresh();$('toastRegion').innerHTML='';
 currentUser=null;isTimedIn=false;
 [rooms,reservations,bookings,incidents,onlineBookings,tasks,tickets,guestRequests,lostItems,inventory,inventoryLog,restockRequests,transactions,notifications,attendance].forEach(a=>a.splice(0));
 document.body.classList.remove('logged-in','nav-open');document.body.classList.add('logged-out');
 $('employeePassword').value='';closeNotifications();
 document.title='SIROMS · Siesta Spaces';
 if(message)showLoginError(message,'info');else $('loginError').classList.add('hidden');
 setTimeout(()=>$(($('employeePin').value?'employeePassword':'employeePin')).focus(),30);
}
/* Keep screens current when other staff change things (skipped while typing or in a dialog). */
let autoTimer=null;
function startAutoRefresh(){
 stopAutoRefresh();
 autoTimer=setInterval(()=>{
   if(document.hidden||!currentUser||overlayStack.length||$('notificationPanel').classList.contains('show'))return;
   const a=document.activeElement;
   if(a&&/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))return;
   refresh().catch(()=>{});
 },45000);
}
function stopAutoRefresh(){if(autoTimer)clearInterval(autoTimer);autoTimer=null;}
async function boot(){
 document.body.classList.add('booting');
 initLogin();
 try{const me=await API.get('/api/auth/me');if(me.authenticated)await enterApp();}
 catch(e){if(e.status!==401)showLoginError(e.message||'SIROMS could not load your workspace. Refresh to try again.');}
 finally{document.body.classList.remove('booting');}
}
const QUICK_ACTIONS={
 frontdesk:{label:'New reservation',icon:'plus'},
 supervisor:{label:'Assign task',icon:'plus'},
 housekeeper:{label:'My tasks',icon:'sparkle'},
 maintenance:{label:'Work orders',icon:'tool'},
 manager:{label:'Reports',icon:'chart'}
};
function applyRole(){
 $('profileName').textContent=currentUser.name;
 $('profileRole').textContent=currentUser.label;
 $('profileAvatar').textContent=currentUser.initials;
 const allowed=permissions[currentUser.role];
 document.querySelectorAll('.nav-item').forEach(b=>{
   const pages=(b.dataset.pages||b.dataset.page).split(' ');
   b.style.display=pages.some(p=>allowed.includes(p))?'':'none';
 });
 // Hide group labels whose items are all hidden for this role.
 document.querySelectorAll('.nav-group').forEach(g=>{g.style.display=[...g.querySelectorAll('.nav-item')].some(b=>b.style.display!=='none')?'':'none';});
 document.querySelectorAll('.supervisor-only').forEach(e=>e.style.display=currentUser.role==='supervisor'?'':'none');
 document.querySelectorAll('.housekeeper-only').forEach(e=>e.style.display=currentUser.role==='housekeeper'?'':'none');
 document.querySelectorAll('.inventory-manage').forEach(e=>e.style.display=canManageInventory()?'':'none');
 const qa=QUICK_ACTIONS[currentUser.role];
 $('quickAction').innerHTML=`${icon(qa.icon)}<span class="quick-action-label">${qa.label}</span>`;
 $('quickAction').setAttribute('aria-label',qa.label);
 $('todayLabel').textContent=todayLong();
 updateShift();
 go('dashboard');renderAll();
}
function updateShift(){
 $('attendanceButton').textContent=isTimedIn?'Time out':'Time in';
 $('shiftPill').classList.toggle('off',!isTimedIn);
 $('shiftLabel').textContent=isTimedIn?`On shift${shiftSince&&shiftSince!=='—'?` · since ${shiftSince}`:''}`:'Off shift';
}
// Each page has ONE title (H1, in its own page header) and a supporting subtitle.
const PAGE_META={
 dashboard:['Dashboard','Live shift overview'],
 reservations:['Reservations','Bookings from connected sites and reservations taken at the front desk.'],
 rooms:['Rooms','Live status of every room. Standard rooms sleep 2, family rooms sleep 4.'],
 checkin:['Front Desk','Check in a reservation, register a walk-in, or check a guest out.'],
 housekeeping:['Housekeeping','Cleaning tasks, from assignment to the supervisor\'s cleaning check.'],
 inspection:['Checkout Inspections','Rooms inspected by housekeeping before a guest can be checked out.'],
 incidents:['Incident Reports','Damages, missing items and incidents raised during checkout inspections.'],
 maintenance:['Maintenance','Work orders assessed by the supervisor and assigned to technicians.'],
 requests:['Guest Requests','Extra items requested by in-house guests, delivered by housekeeping.'],
 lostfound:['Lost & Found','Any staff member can log an item. Only the front desk can verify and release one.'],
 inventory:['Inventory','Housekeeping supplies and stock levels.'],
 transactions:['Payments','Every recorded guest payment, refund and charge, filterable by date, method and type.'],
 reports:['Reports','Performance across rooms, revenue, housekeeping, maintenance and supplies.']
};
// Pages presented as tabs of one navigation item.
const SIBLINGS={inspection:['inspection','incidents'],incidents:['inspection','incidents']};
const SIBLING_LABEL={inspection:['clipboard','Checkout inspections'],incidents:['alert','Incident reports']};
let currentPage='dashboard';
function go(page){
 if(!currentUser||!permissions[currentUser.role].includes(page))page='dashboard';
 closeAllOverlays();
 currentPage=page;
 document.querySelectorAll('.page').forEach(p=>p.classList.toggle('active',p.id===page));
 document.querySelectorAll('.nav-item').forEach(n=>{
   const on=(n.dataset.pages||n.dataset.page).split(' ').includes(page);
   n.classList.toggle('active',on);
   if(on)n.setAttribute('aria-current','page');else n.removeAttribute('aria-current');
 });
 const sec=$(page);
 if(page!=='dashboard'){
   const t=sec.querySelector('.page-title'),s=sec.querySelector('.page-sub');
   if(t)t.textContent=PAGE_META[page][0];
   if(s)s.textContent=PAGE_META[page][1];
 }
 document.title=`${PAGE_META[page][0]} · SIROMS`;
 renderSiblingTabs();
 closeNav();
 closeNotifications();
 if(page==='dashboard')renderDashboard();
 if(page==='reservations')renderReservations();
 if(page==='rooms')renderRooms();
 if(page==='checkin')refreshTransactionForms();
 if(page==='housekeeping')renderTasks();
 if(page==='inspection')renderInspections();
 if(page==='incidents')renderIncidents();
 if(page==='maintenance')renderTickets();
 if(page==='requests')renderRequests();
 if(page==='lostfound')renderLostFound();
 if(page==='inventory')renderInventory();
 if(page==='transactions')renderTransactions();
 if(page==='reports')renderReports();
 window.scrollTo({top:0,behavior:'smooth'});
}
// Update a page's subtitle when its content sets a role-specific description.
function setPageSubtitle(page,text){const s=document.querySelector(`#${page} .page-sub`);if(s)s.textContent=text;}
function renderSiblingTabs(){
 if(!currentUser)return;
 document.querySelectorAll('.sibling-tabs').forEach(el=>{
   const here=el.dataset.siblings;
   const allowed=SIBLINGS[here].filter(can);
   if(allowed.length<2){el.hidden=true;el.innerHTML='';return;}
   el.hidden=false;
   const count={inspection:inspectionRooms().length,incidents:incidents.filter(i=>i.status==='Pending').length};
   el.innerHTML=allowed.map(p=>`<button class="tab${p===here?' active':''}" role="tab" aria-selected="${p===here}" data-go="${p}" type="button">${icon(SIBLING_LABEL[p][0],'sm')}${SIBLING_LABEL[p][1]}${count[p]?` <span class="tab-count">${count[p]}</span>`:''}</button>`).join('');
 });
}
function openNav(){document.body.classList.add('nav-open');$('menuButton').setAttribute('aria-expanded','true');setTimeout(()=>{const a=$('sidebar').querySelector('.nav-item.active');a&&a.focus();},50);}
function closeNav(){document.body.classList.remove('nav-open');$('menuButton').setAttribute('aria-expanded','false');}
// Sidebar badges: counts of items the signed-in role can act on.
function renderNavBadges(){
 if(!currentUser)return;
 const r=currentUser.role;
 const set=(page,n,attn)=>{const b=document.querySelector(`[data-badge="${page}"]`);if(!b)return;b.textContent=n?String(n):'';b.classList.toggle('attn',!!attn&&!!n);};
 document.querySelectorAll('[data-badge]').forEach(b=>b.textContent='');
 if(r==='frontdesk'){
   set('checkin',arrivalsToday().length+departuresToday().length);
   set('reservations',onlineBookings.length);
   set('lostfound',lostItems.filter(x=>x.status==='Claim pending').length,true);
 }
 if(r==='housekeeper'){
   set('housekeeping',myTasks().filter(t=>t.status==='Assigned'||t.status==='In Progress').length);
   set('inspection',inspectionRooms().length,true);
   set('requests',guestRequests.filter(x=>x.status!=='Delivered').length);
 }
 if(r==='supervisor'){
   set('housekeeping',readyForInspection().length+unassignedTasks().length,true);
   set('inspection',inspectionRooms().length,true);
   set('maintenance',tickets.filter(t=>t.stage==='assessment').length,true);
   set('inventory',lowStock().length+restockRequests.filter(x=>x.status==='Open').length,true);
 }
 if(r==='maintenance')set('maintenance',tickets.filter(t=>t.stage==='assigned').length);
 if(r==='manager')set('inventory',lowStock().length,true);
}

/* ============================================================
   DASHBOARDS — one command centre per role.
   Every figure comes from the live data structures above; every
   actionable row opens the exact record it refers to.
   ============================================================ */
function dashHead(summary,actions=''){
 const h=new Date().getHours();
 const greet=h<12?'Good morning':h<18?'Good afternoon':'Good evening';
 return `<header class="dash-head"><div><p class="eyebrow">${esc(currentUser.label)} · ${todayLong()}</p><h1 class="dash-title page-title">${greet}, ${esc(firstName(currentUser.name))}</h1><p class="page-sub">${summary}</p></div><div class="page-head-actions">${actions}</div></header>`;
}
function renderDashboard(){
 if(!currentUser)return;
 $('roleDashboard').innerHTML={frontdesk:fdDash,housekeeper:hkDash,supervisor:svDash,maintenance:mtDash,manager:mgDash}[currentUser.role]();
 bindAll($('roleDashboard'));
}
const viewAll=(page,label='View all')=>can(page)?`<button class="link-btn" data-go="${page}" type="button">${label}${icon('chevron-right','xs')}</button>`:'';

/* ---- Front desk ---- */
function fdDash(){
 const arr=arrivalsToday(),dep=departuresToday(),pend=pendingPayments();
 const dmg=pendingDamagePayments(),insp=roomsPendingInspection();
 const ready=arr.filter(r=>resBal(r)<=0).length;
 const avail=rooms.filter(r=>r.status==='available');
 const refunds=depositRefundsToday();
 const openReq=guestRequests.filter(r=>r.status!=='Delivered');
 const attention=pend.length+dmg.length;const lateCount=overdueArrivals().length;
 const summary=`${plural(arr.length,'arrival')} and ${plural(dep.length,'departure')} today${attention?` · <span class="warn-text">${plural(attention,'booking')} need payment</span>`:''}${lateCount?` · <span class="warn-text">${plural(lateCount,'overdue arrival')}</span>`:''}.`;
 const head=dashHead(summary,`<button class="btn btn-secondary" data-desk-tab="walkinRegistration" type="button">${icon('user-plus','sm')}Walk-in</button><button class="btn btn-secondary" data-desk-tab="guestCheckout" type="button">${icon('door-out','sm')}Check-out desk</button>`);
 const k=kpis([
   {label:"Today's arrivals",value:arr.length,sub:`${plural(roomsOf(arr),'room')} · ${ready} ready · ${arr.length-ready} owe a balance`,icon:'door-in',attr:'data-desk-tab="reservationCheckin"'},
   {label:'Departures today',value:dep.length,sub:`${dep.filter(r=>r.stay.inspStatus==='pending').length} being inspected · ${dep.filter(r=>r.stay.inspStatus==='done').length} ready to finish`,icon:'door-out',attr:'data-desk-tab="guestCheckout"'},
   {label:'Rooms available',value:avail.length,sub:`${avail.filter(r=>r.type==='Standard').length} Standard · ${avail.filter(r=>r.type==='Family').length} Family`,icon:'bed',attr:'data-go="rooms"'},
   {label:'Payments to settle',value:attention,sub:`${pend.length} before arrival · ${dmg.length} damage`,icon:'wallet',attn:attention>0}
 ]);
 const arrivals=card("Today's arrivals",'Expected check-ins for this shift',
   arr.length?listOf(arr.map(r=>listItem({lead:resLead(r),title:esc(r.guest),sub:`${r.ref} · ${roomsText(r)} · ${guestsText(r.adults,r.kids)}`,
     meta:`${statusBadge(r.status)}<small>${resBal(r)>0?`<span class="warn-text">${money(resBal(r))} due</span>`:'<span class="ok-text">Fully paid</span>'}</small>`,
     actions:`<button class="btn btn-primary btn-sm" data-checkin-res="${r.ref}" type="button">Check in</button>`}))):empty('No arrivals scheduled for today.','',{compact:true,ok:true}),
   viewAll('reservations','All reservations'),{flush:arr.length>0,icon:'door-in',count:arr.length});
 const departures=card('Departures','Guests due to check out today',
   dep.length?listOf(dep.map(r=>{
     const st=r.stay.inspStatus;
     const meta=st==='pending'?chip('Inspecting','warning',{dot:true}):st==='done'?chip('Inspected','info',{dot:true}):(roomBal(r)>0?chip(`${money(roomBal(r))} balance`,'warning'):chip('Settled','success',{dot:true}));
     const label=st==='pending'?'View':st==='done'?'Finish checkout':'Check out';
     return listItem({lead:r.n,title:esc(r.stay.guest),sub:`${plural(nights(r.stay.checkIn,r.stay.checkOut),'night')} · ${r.type}`,meta,actions:`<button class="btn ${st==='pending'?'btn-secondary':'btn-primary'} btn-sm" data-checkout-room="${r.n}" type="button">${label}</button>`});
   })):empty('No departures today.','',{compact:true,ok:true}),'',{flush:dep.length>0,icon:'door-out',count:dep.length});

 const late=overdueArrivals();
 const actionItems=[
   ...late.map(r=>listItem({lead:resLead(r),leadTone:'warning',title:`${esc(r.guest)} · not checked in${resBal(r)>0?` · ${money(resBal(r))} due`:''}`,sub:`${r.ref} · expected ${fmtDay(r.checkIn)} · ${lateText(r)}`,actions:`<button class="btn btn-secondary btn-sm" data-checkin-res="${r.ref}" type="button">Check in</button>`})),
   ...dmg.map(r=>{const rm=rooms.find(x=>x.n===r.room);const extra=rm&&rm.stay?depositMath(rm.stay).extra:0;return listItem({lead:r.room,leadTone:'danger',title:`${esc(r.guest)} · damage payment`,sub:`${money(extra)} above the deposit · checkout on hold`,actions:`<button class="btn btn-primary btn-sm" data-checkout-room="${r.room}" type="button">Settle</button>`});}),
   ...pend.filter(r=>r.checkIn>=T).map(r=>listItem({lead:resLead(r),leadTone:'warning',title:`${esc(r.guest)} · ${money(resBal(r))} due`,sub:`${r.ref} · arrives ${fmtDay(r.checkIn)}`,actions:`<button class="btn btn-secondary btn-sm" data-open-res="${r.ref}" type="button">Settle</button>`})),
   ...insp.map(r=>listItem({lead:r.n,leadTone:'info',title:`${esc(r.stay.guest)} · inspection in progress`,sub:`${r.stay.ref} · housekeeping is checking the room`,actions:`<button class="btn btn-secondary btn-sm" data-open-inspection="${r.n}" type="button">View</button>`}))
 ];
 const attentionCard=card('Needs attention','Payments and checkouts waiting on the desk',
   actionItems.length?listOf(actionItems):empty('Nothing is waiting on the desk.','All balances are settled and no inspections are pending.',{compact:true,ok:true}),'',{flush:actionItems.length>0,icon:'alert-circle',count:actionItems.length,attn:true});
 const pipeline=card('Checkout inspections','Today’s inspection and deposit activity',
   rows([['Rooms pending inspection',insp.length],['Pending damage payments',dmg.length],['Deposit refunds today',`${money(refunds.reduce((a,t)=>a+Math.abs(t.amount),0))} · ${refunds.length} returned`]]),
   viewAll('inspection','Checkout inspections'),{icon:'shield'});
 const occupancy=card('Room availability','Live status across all floors',roomStatusBar(),viewAll('rooms','Room board'),{icon:'grid'});
 const requests=card('Guest requests','Items awaiting delivery',
   openReq.length?listOf(openReq.map(r=>listItem({lead:r.room,title:r.items.map(i=>`${esc(i.name)} ×${i.qty}`).join(', '),sub:`${esc(r.guest)} · ${fmtTime(r.createdAt)}`,meta:chip(r.status,REQ_TONE[r.status],{dot:true})}))):empty('No open guest requests.','',{compact:true,ok:true}),
   viewAll('requests','Open'),{flush:openReq.length>0,icon:'bell-desk',count:openReq.length});
 return head+k+`<div class="grid-main"><div class="stack">${arrivals}${departures}</div><div class="stack">${attentionCard}${pipeline}${occupancy}${requests}</div></div>`;
}

/* ---- Housekeeper ---- */
function hkDash(){
 const mine=myTasks();
 const by=s=>mine.filter(t=>t.status===s);
 const open=mine.filter(t=>t.status!=='Completed');
 const prioRank=p=>({Urgent:0,High:1,Normal:2}[p]??3);
 const next=by('In Progress')[0]||[...by('Assigned')].sort((a,b)=>prioRank(a.priority)-prioRank(b.priority))[0];
 const returned=mine.filter(t=>t.status==='In Progress'&&t.inspection&&t.inspection.result!=='Approved');
 const insp=roomsPendingInspection();
 const summary=open.length?`You have ${plural(by('Assigned').length+by('In Progress').length,'room')} to clean${by('Ready for Inspection').length?` and ${by('Ready for Inspection').length} waiting for inspection`:''}.`:'All your rooms are done for now.';
 const head=dashHead(summary,`<button class="btn btn-secondary" data-report-room="" type="button">${icon('flag','sm')}Report maintenance issue</button>`);
 let hero='';
 if(next){
   const startNow=next.status==='Assigned';
   hero=`<section class="next-up" aria-label="Next room">
     <div class="next-room">${next.room}</div>
     <div style="min-width:0"><p class="eyebrow">${startNow?'Up next':'In progress'}</p><h2>${esc(next.type)} · Room ${next.room}</h2><p>${esc(next.note||'No special instructions.')} ${/high|urgent/i.test(next.priority)?`· <strong style="color:#f1d3a6">${esc(next.priority)} priority</strong>`:''}</p></div>
     <div class="actions"><button class="btn btn-light btn-lg" data-task-advance="${next.id}" type="button">${icon(startNow?'sparkle':'check','sm')}${startNow?'Start cleaning':'Submit for inspection'}</button></div>
   </section>`;
 }
 const ret=returned.length?`<div class="callout warning" style="margin-bottom:16px">${icon('refresh','sm')}<div><strong>Returned for recleaning:</strong> ${returned.map(t=>`Room ${t.room}${t.inspection.note?` — “${esc(t.inspection.note)}”`:''}`).join('; ')}</div></div>`:'';
 const pipe=`<div class="pipeline">${[['Assigned','To do','not started'],['In Progress','Cleaning','in progress'],['Ready for Inspection','Waiting','for supervisor'],['Completed','Approved','today']].map(([s,l,sub])=>`<div class="pipe"><span class="pipe-label">${l}</span><span class="pipe-value">${by(s).length}</span><span class="pipe-sub">${sub}</span></div>`).join('')}</div>`;
 const myRooms=card('My rooms','Update each room as you go',
   open.length?`<div class="card-body"><div class="my-tasks">${open.map(myTaskRow).join('')}</div></div>`:empty('All your rooms are done. Nice work.','New assignments will appear here.',{ok:true}),
   viewAll('housekeeping','Task board'),{flush:true,icon:'sparkle',count:open.length});
 const inspCard=insp.length?card('Checkout inspections','Inspect these rooms before the guest can check out',
   listOf(insp.map(r=>listItem({lead:r.n,leadTone:'warning',title:esc(r.stay.guest),sub:`${r.stay.ref} · departing · deposit ${money(r.stay.deposit||0)}`,actions:`<button class="btn btn-primary btn-sm" data-inspect-room="${r.n}" type="button">Inspect</button>`}))),
   viewAll('inspection','All checkout inspections'),{flush:true,icon:'clipboard',count:insp.length,attn:true}):'';
 const progress=card('Shift progress','How far along your rooms are',
   progressRow('Approved by supervisor',by('Completed').length,mine.length)+progressRow('Started',mine.filter(t=>t.status!=='Assigned').length,mine.length)
   +`<div class="callout info mt-4">${icon('info','sm')}<span>Rooms only become available once your supervisor approves the inspection.</span></div>`,'',{icon:'trend'});
 const checks=card('What the supervisor checks','Use this as your cleaning checklist',
   `<ul class="checks-ref" style="list-style:none;margin:0;padding:0;display:grid;gap:8px">${INSPECT_CHECKS.map(c=>`<li style="display:flex;gap:8px;align-items:center;font-size:var(--fs-sm);color:var(--text-2)">${icon('check-circle','sm')}${c}</li>`).join('')}</ul>`,'',{icon:'clipboard'});
 // Includes open work orders the housekeeper's report was added to (same issue reported earlier by someone else).
 const addedTo=t=>t.reportedById!==currentUser.id&&(t.history||[]).some(h=>h.who===currentUser.name&&/^Also reported/.test(h.what));
 const myReports=tickets.filter(t=>t.reportedById===currentUser.id||addedTo(t)).sort((a,b)=>(b.reportedAt||'').localeCompare(a.reportedAt||'')).slice(0,6);
 const reportsCard=card('My reported issues','Maintenance issues you reported and where they are now',
   myReports.length?listOf(myReports.map(t=>listItem({lead:t.room,leadTone:t.stage==='resolved'?'':'warning',title:esc(t.issue),sub:`${esc(t.ticketNo||'')} · ${fmtDT(t.reportedAt)}${addedTo(t)?` · first reported by ${esc(t.reportedBy)}`:''}`,meta:chip(t.stage==='assessment'?'With supervisor':t.status,ticketTone(t),{dot:true})}))):empty('You have not reported any issues.','Use “Report maintenance issue”, or report damage when you submit a room.',{compact:true}),
   '',{flush:myReports.length>0,icon:'tool',count:myReports.filter(t=>t.stage!=='resolved').length});
 const activity=card('Recent activity','Your latest task updates',feed(mine.filter(t=>t.startedAt).slice(-5).reverse().map(t=>({title:`Room ${t.room} · ${t.status}`,text:t.type,time:fmtTime(t.submittedAt||t.startedAt),tone:t.status==='Completed'?'ok':''}))),'',{icon:'history'});
 return head+hero+ret+pipe+`<div class="grid-main"><div class="stack">${inspCard}${myRooms}</div><div class="stack">${progress}${reportsCard}${checks}${activity}</div></div>`;
}

/* ---- Supervisor ---- */
function svDash(){
 const inspect=readyForInspection();
 const unassigned=unassignedTasks();
 const assess=tickets.filter(t=>t.stage==='assessment');
 const checkout=tasks.filter(t=>t.kind==='inspection'&&t.status!=='Completed');
 const low=lowStock();
 const restock=restockRequests.filter(r=>r.status==='Open');
 const completed=tasks.filter(t=>t.status==='Completed');
 const firstPass=completed.filter(t=>!t.inspection?.reworked).length;
 const waiting=inspect.length+unassigned.length+assess.length+checkout.length;
 const head=dashHead(waiting?`${plural(waiting,'item')} waiting on you — inspections first, then assignments.`:'Nothing is waiting on you right now.',
   `<button class="btn btn-secondary" data-go="housekeeping" type="button">${icon('sparkle','sm')}Task board</button><button class="btn btn-secondary" data-go="inventory" type="button">${icon('package','sm')}Inventory</button>`);
 const k=kpis([
   {label:'Ready for inspection',value:inspect.length,sub:'rooms submitted by housekeepers',icon:'clipboard',attn:inspect.length>0,attr:'data-go="housekeeping"'},
   {label:'Awaiting assignment',value:unassigned.length,sub:'rooms with no housekeeper',icon:'users',attn:unassigned.length>0,attr:'data-go="housekeeping"'},
   {label:'Issues to assess',value:assess.length,sub:'reported by housekeepers',icon:'tool',attn:assess.length>0,attr:'data-go="maintenance"'},
   {label:'Low stock items',value:low.length,sub:`${restock.length} restock request${restock.length===1?'':'s'} open`,icon:'package',attn:low.length>0,attr:'data-go="inventory"'}
 ]);
 const queue=card('Inspection queue','Approve a room before it goes back into service',
   inspect.length?listOf(inspect.map(t=>listItem({lead:t.room,leadTone:'info',title:`${esc(t.type)}`,sub:`Submitted by ${esc(t.staff)}${t.submittedAt?` · ${fmtTime(t.submittedAt)}`:''}${t.reworked?' · re-submitted':''}`,actions:`<button class="btn btn-primary btn-sm" data-inspect="${t.id}" type="button">Check cleaning</button>`}))):empty('No rooms waiting for inspection.','',{compact:true,ok:true}),
   viewAll('housekeeping','Task board'),{flush:inspect.length>0,icon:'clipboard',count:inspect.length,attn:true});
 const unas=card('Awaiting assignment','Created automatically after checkouts and transfers',
   unassigned.length?listOf(unassigned.map(t=>listItem({lead:t.room,leadTone:'warning',title:esc(t.type),sub:esc(t.note||'No note'),meta:prioTag(t.priority),actions:`<button class="btn btn-primary btn-sm" data-reassign="${t.id}" type="button">Assign</button>`}))):empty('Every room has a housekeeper.','',{compact:true,ok:true}),
   '',{flush:unassigned.length>0,icon:'users',count:unassigned.length,attn:true});
 const issues=card('Issues awaiting your assessment','Set priority and room impact before these reach maintenance',
   assess.length?listOf(assess.map(t=>listItem({lead:t.room,leadTone:'warning',title:esc(t.issue),sub:`${t.category} · reported by ${esc(t.reportedBy)} · ${fmtDT(t.reportedAt)}`,actions:`<button class="btn btn-primary btn-sm" data-assess="${t.id}" type="button">Assess</button>`}))):empty('No reported issues to assess.','',{compact:true,ok:true}),
   viewAll('maintenance','Maintenance'),{flush:assess.length>0,icon:'tool',count:assess.length,attn:true});
 const checkoutCard=checkout.length?card('Checkout inspections','Guests waiting on a room inspection before checkout',
   listOf(checkout.map(t=>{const rm=rooms.find(x=>x.n===t.room);return listItem({lead:t.room,leadTone:'warning',title:esc(rm&&rm.stay?rm.stay.guest:'Guest'),sub:esc(t.note),actions:rm&&rm.stay?`<button class="btn btn-primary btn-sm" data-inspect-room="${t.room}" type="button">Inspect</button>`:''});})),
   viewAll('inspection','Checkout inspections'),{flush:true,icon:'shield',count:checkout.length,attn:true}):'';
 const workload=card('Team workload','Balance new assignments across the team',workloadBars(),`<button class="link-btn" data-dash-assign="1" type="button">Assign${icon('chevron-right','xs')}</button>`,{icon:'users'});
 const perf=card('Cleaning performance','Quality and throughput this shift',
   progressRow('Rooms completed',completed.length,tasks.length)+progressRow('Passed first inspection',firstPass,completed.length||1)
   +rows([['Average rooms per housekeeper',(tasks.length/housekeepers.length).toFixed(1)],['Rooms returned for recleaning',completed.filter(t=>t.inspection?.reworked).length]]),'',{icon:'trend'});
 const inv=card('Inventory alerts','Items at or below reorder level',
   low.length?listOf(low.map(i=>listItem({title:esc(i.item),sub:i.category,meta:`<span class="warn-text">${i.stock} left</span><small>reorder at ${i.reorder}</small>`}))):empty('All supplies are above reorder level.','',{compact:true,ok:true}),
   viewAll('inventory','Manage'),{flush:low.length>0,icon:'package',count:low.length,attn:true});
 return head+k+`<div class="grid-main"><div class="stack">${queue}${checkoutCard}${unas}${issues}</div><div class="stack">${workload}${perf}${inv}</div></div>`;
}
function workloadBars(){
 const counts=housekeepers.map(h=>[h,tasks.filter(t=>t.staff===h&&t.status!=='Completed').length]);
 const max=Math.max(1,...counts.map(c=>c[1]));
 return `<div class="workload">${counts.map(([h,c])=>{const flag=c===0?chip('Free','success',{sm:true}):c>=max&&max>1?chip('Busiest','warning',{sm:true}):chip('Balanced','neutral',{sm:true});return `<div class="wl-row"><span class="wl-name"><span class="avatar sm">${initials(h)}</span><span>${h}</span></span><div class="wl-bar"><i class="${c>=max&&max>1?'busy':''}" style="width:${c/max*100}%"></i></div><span class="wl-count">${c} active ${flag}</span></div>`;}).join('')}</div>`;
}

/* ---- Maintenance ---- */
function mtDash(){
 const mine=tickets.filter(t=>t.stage==='assigned');
 const high=mine.filter(t=>t.priority==='High');
 const parts=mine.filter(t=>t.status==='Waiting for parts');
 const doneToday=tickets.filter(t=>t.stage==='resolved'&&t.resolvedAt?.slice(0,10)===T).length;
 const offline=rooms.filter(r=>r.status==='maintenance');
 const etas=[...mine].filter(t=>t.eta).sort((a,b)=>a.eta.localeCompare(b.eta));
 const head=dashHead(mine.length?`${plural(mine.length,'work order')} forwarded by the supervisor${high.length?` · <span class="danger-text">${high.length} high priority</span>`:''}.`:'No open work orders right now.',
   `<button class="btn btn-secondary" data-go="rooms" type="button">${icon('grid','sm')}Room board</button>`);
 const k=kpis([
   {label:'Active work orders',value:mine.length,sub:`${mine.filter(t=>t.assignedTo===currentUser.name).length} assigned to you`,icon:'tool',attr:'data-go="maintenance"'},
   {label:'High priority',value:high.length,sub:'need attention first',icon:'alert',attn:high.length>0},
   {label:'Waiting for parts',value:parts.length,sub:'blocked until delivery',icon:'box'},
   {label:'Resolved today',value:doneToday,sub:'completed repairs',icon:'check-circle'}
 ]);
 const queue=card('Work order queue','Ordered by priority',
   mine.length?listOf([...mine].sort(pri).map(t=>listItem({lead:t.room,leadTone:t.priority==='High'?'danger':'',title:esc(t.issue),sub:`${t.category} · ${t.status}${t.assignedTo?` · ${t.assignedTo===currentUser.name?'you':esc(t.assignedTo)}`:''}`,meta:`${prioTag(t.priority)}${t.eta?`<small>ETA ${fmtDT(t.eta)}</small>`:''}`,actions:`<button class="btn btn-primary btn-sm" data-ticket="${t.id}" type="button">Update</button>`}))):empty('No open work orders.','',{compact:true,ok:true}),
   viewAll('maintenance','All work orders'),{flush:mine.length>0,icon:'tool',count:mine.length});
 const upcoming=card('Upcoming ETAs','Estimated completion, soonest first',
   etas.length?`<div class="timeline">${etas.map(t=>{const late=new Date(t.eta)<new Date();return `<div class="tl-item ${late?'warn':''}"><span class="tl-dot"></span><div class="tl-body"><strong>${fmtDT(t.eta)} · Room ${t.room}</strong><small>${esc(t.issue)}${late?' · <span class="warn-text">past ETA</span>':''}</small></div></div>`;}).join('')}</div>`:empty('No ETAs recorded.','',{compact:true}),'',{icon:'clock'});
 const affected=card('Rooms offline','Rooms currently held by maintenance',
   offline.length?listOf(offline.map(r=>{const t=openTicketFor(r.n);return listItem({lead:r.n,leadTone:'danger',title:t?esc(t.issue):'Held for maintenance',sub:t?`${t.status}${t.eta?` · ETA ${fmtDT(t.eta)}`:''}`:'',meta:roomChip('maintenance')});})):empty('No rooms are offline.','',{compact:true,ok:true}),'',{flush:offline.length>0,icon:'grid',count:offline.length});
 // Newly reported issues (from cleaning, inspections or direct reports): visible here
 // so maintenance knows what is coming; they become workable once assessed.
 const waiting=tickets.filter(t=>t.stage==='assessment');
 const coming=card('Reported, awaiting assessment','The supervisor sets priority and room impact first',
   waiting.length?listOf(waiting.map(t=>listItem({lead:t.room,leadTone:'warning',title:esc(t.issue),sub:`${t.category} · reported by ${esc(t.reportedBy)}${SOURCE_SHORT[t.source]||''} · ${fmtDT(t.reportedAt)}`,actions:`<button class="btn btn-ghost btn-sm" data-ticket-log="${t.id}" type="button">View</button>`}))):empty('Nothing waiting for assessment.','',{compact:true,ok:true}),
   '',{flush:waiting.length>0,icon:'clock',count:waiting.length});
 const resolved=tickets.filter(t=>t.stage==='resolved');
 const recent=card('Recently resolved','Completed repairs',
   resolved.length?feed(resolved.slice(0,5).map(t=>({title:`Room ${t.room} · ${esc(t.issue)}`,text:`${t.category}${t.parts?` · parts: ${esc(t.parts)}`:''}`,time:fmtDT(t.resolvedAt),tone:'ok'}))):empty('No repairs resolved yet.','',{compact:true}),'',{icon:'check-circle'});
 return head+k+`<div class="grid-main"><div class="stack">${queue}${coming}${recent}</div><div class="stack">${upcoming}${affected}</div></div>`;
}
const pri=(a,b)=>({High:0,Medium:1,Low:2}[a.priority]??3)-({High:0,Medium:1,Low:2}[b.priority]??3);
const priClass=p=>p==='High'?'high':p==='Medium'?'medium':'low';

/* ---- Operations manager ---- */
function mgDash(){
 const rev=revenueToday();
 const open=openTickets();
 const low=lowStock();
 const completed=tasks.filter(t=>t.status==='Completed');
 const highOpen=open.filter(t=>t.priority==='High').length;
 const head=dashHead(`Occupancy is <strong>${occupancyRate()}%</strong> with ${plural(roomCount('available'),'room')} available and ${money(rev)} collected today.`,
   `<button class="btn btn-secondary" data-go="transactions" type="button">${icon('card','sm')}Payments</button>`);
 const k=kpis([
   {label:'Occupancy rate',value:occupancyRate()+'%',sub:`${roomCount('occupied')} of ${rooms.length} rooms occupied`,icon:'bed',attr:'data-go="rooms"'},
   {label:"Today's revenue",value:money(rev),sub:`${plural(txToday().length,'transaction')}`,icon:'wallet',attr:'data-go="transactions"'},
   {label:'Open work orders',value:open.length,sub:`${highOpen} high priority · ${roomCount('maintenance')} room${roomCount('maintenance')===1?'':'s'} offline`,icon:'tool',attn:highOpen>0,attr:'data-go="maintenance"'},
   {label:'Low stock items',value:low.length,sub:'at or below reorder level',icon:'package',attn:low.length>0,attr:'data-go="inventory"'}
 ]);
 const issues=[
   roomsPendingInspection().length&&listItem({lead:roomsPendingInspection().length,leadTone:'warning',title:'Rooms pending checkout inspection',sub:'Guests waiting on housekeeping',attr:'data-go="inspection"'}),
   pendingDamagePayments().length&&listItem({lead:pendingDamagePayments().length,leadTone:'danger',title:'Checkouts on hold for damage payment',sub:'Front desk to collect',attr:'data-go="incidents"'}),
   tickets.filter(t=>t.stage==='assessment').length&&listItem({lead:tickets.filter(t=>t.stage==='assessment').length,leadTone:'warning',title:'Room issues awaiting supervisor assessment',sub:'Not yet forwarded to maintenance',attr:'data-go="maintenance"'}),
   readyForInspection().length&&listItem({lead:readyForInspection().length,leadTone:'info',title:'Rooms ready for cleaning inspection',sub:'Waiting for supervisor approval',attr:'data-go="housekeeping"'}),
   unassignedTasks().length&&listItem({lead:unassignedTasks().length,leadTone:'warning',title:'Cleaning tasks with no housekeeper',sub:'Created after checkouts',attr:'data-go="housekeeping"'}),
   low.length&&listItem({lead:low.length,leadTone:'warning',title:'Supplies below reorder level',sub:low.map(i=>i.item).join(', '),attr:'data-go="inventory"'})
 ].filter(Boolean);
 const ops=card('Operational issues','Anything blocking a room or a guest',issues.length?listOf(issues):empty('No operational issues right now.','',{compact:true,ok:true}),'',{flush:issues.length>0,icon:'alert-circle',count:issues.length,attn:true});
 const revenue=card('Revenue · last 7 days','Payments received per day, net of refunds',barChart(revenueSeries(7).map(d=>[d.label,d.value,money(d.value)])),viewAll('reports','Reports'),{icon:'trend'});
 const status=card('Room status','Live inventory of rooms',roomStatusBar(),viewAll('rooms','Room board'),{icon:'grid'});
 const hk=card('Housekeeping','Task throughput this shift',
   progressRow('Rooms completed',completed.length,tasks.length)+progressRow('Awaiting inspection',readyForInspection().length,tasks.length)
   +rows([['Active housekeepers',housekeepers.length],['Returned for recleaning',completed.filter(t=>t.inspection?.reworked).length]]),viewAll('housekeeping','Open'),{icon:'sparkle'});
 const mt=card('Maintenance','Work order health',
   rows([['Awaiting assessment',tickets.filter(t=>t.stage==='assessment').length],['In progress',tickets.filter(t=>t.stage==='assigned').length],['Resolved (all time)',tickets.filter(t=>t.stage==='resolved').length],['Rooms offline',roomCount('maintenance')]]),viewAll('maintenance','Open'),{icon:'tool'});
 const reqDone=guestRequests.filter(r=>r.status==='Delivered').length;
 const req=card('Guest requests','Service requests this period',
   rows([['Open requests',guestRequests.filter(r=>r.status!=='Delivered').length],['Delivered',reqDone],['Fulfilment rate',`${guestRequests.length?Math.round(reqDone/guestRequests.length*100):0}%`],['Charged to rooms',money(guestRequests.reduce((a,r)=>a+r.items.reduce((s,i)=>s+i.price*i.qty,0),0))]]),viewAll('requests','Open'),{icon:'bell-desk'});
 const insp=card('Checkout inspections','Damage control across departures',
   rows([['Rooms pending inspection',roomsPendingInspection().length],['Pending damage payments',pendingDamagePayments().length],['Incidents today',incidents.filter(i=>i.date.slice(0,10)===T).length],['Deposit refunds today',money(depositRefundsToday().reduce((a,t)=>a+Math.abs(t.amount),0))]]),viewAll('incidents','Incidents'),{icon:'shield'});
 const pendingInc=incidents.filter(i=>i.status==='Pending');
 const dmg=card('Rooms with reported damages','Open incidents by room',
   pendingInc.length?listOf(pendingInc.slice(0,5).map(i=>listItem({lead:i.room,leadTone:'danger',title:esc(i.item),sub:`${i.category} · ${esc(i.guest)}`,meta:`<span class="warn-text">${money(incidentCost(i))}</span>`,attr:`data-incident="${i.id}"`}))):empty('No open damage incidents.','',{compact:true,ok:true}),
   viewAll('incidents','All incidents'),{flush:pendingInc.length>0,icon:'alert',count:pendingInc.length});
 const inv=card('Inventory alerts','Items at or below reorder level',
   low.length?listOf(low.map(i=>listItem({title:esc(i.item),sub:i.category,meta:`<span class="warn-text">${i.stock} left</span><small>reorder at ${i.reorder}</small>`}))):empty('All supplies are healthy.','',{compact:true,ok:true}),
   viewAll('inventory','Inventory'),{flush:low.length>0,icon:'package'});
 const staff=card('Staff on shift','Current attendance',listOf(attendance.map(a=>listItem({lead:`<span class="avatar sm" style="width:100%;height:100%;border-radius:8px">${initials(a.name)}</span>`,title:a.name,sub:a.role,meta:`${chip(a.status,a.status==='On shift'?'success':'neutral',{dot:true})}<small>In ${a.in}${a.out&&a.out!=='—'?` · out ${a.out}`:''}</small>`}))),'',{flush:true,icon:'users'});
 const activity=card('Recent activity','Latest across the property',feed(recentActivity()),'',{icon:'history'});
 // Bookings, not room records: a multi-room booking counts once; its rooms are counted separately.
 const inHouseB=bookings.filter(b=>b.status==='Checked in'),arrB=arrivalsToday(),soon=bookings.filter(b=>PRE_ARRIVAL.includes(b.status)&&b.checkIn>T&&b.checkIn<=isoDate(dayOff(7)));
 const resv=card('Reservations','Bookings and the rooms they hold',
   rows([['Arriving today',`${arrB.length} · ${plural(roomsOf(arrB),'room')}`],['In house',`${inHouseB.length} · ${plural(roomsOf(inHouseB),'room')}`],
     ['Group bookings in house',`${inHouseB.filter(b=>roomCount_(b)>1).length} · ${plural(roomsOf(inHouseB.filter(b=>roomCount_(b)>1)),'room')}`],
     ['Arriving in the next 7 days',`${soon.length} · ${plural(roomsOf(soon),'room')}`]]),viewAll('reservations','Open'),{icon:'calendar'});
 return head+k+`<div class="grid-main"><div class="stack">${revenue}${ops}</div><div class="stack">${resv}${status}${insp}</div></div>
   <div class="grid-3 section-gap">${hk}${mt}${req}</div>
   <div class="grid-2 section-gap">${dmg}${inv}</div>
   <div class="grid-2 section-gap">${staff}${activity}</div>`;
}
function recentActivity(){
 const a=[];
 transactions.slice(0,3).forEach(t=>a.push({title:`${t.type} · ${money(t.amount)}`,text:`${esc(t.guest)} · ${t.method}`,time:fmtDT(t.when),tone:t.amount<0?'warn':'ok'}));
 tasks.filter(t=>t.status==='Completed').slice(0,2).forEach(t=>a.push({title:`Room ${t.room} approved`,text:`${t.type} by ${t.staff}`,time:'today',tone:'ok'}));
 openTickets().slice(0,2).forEach(t=>a.push({title:`Room ${t.room} · ${esc(t.issue)}`,text:t.status,time:fmtDT(t.reportedAt),tone:'warn'}));
 return a.slice(0,7);
}
function revenueSeries(days){
 const out=[];
 for(let i=days-1;i>=0;i--){
   const d=dayOff(-i),key=isoDate(d);
   out.push({label:d.toLocaleDateString('en-PH',{weekday:'short'}),value:transactions.filter(t=>t.when.slice(0,10)===key).reduce((a,t)=>a+t.amount,0)});
 }
 return out;
}

/* ============================================================
   RESERVATIONS
   ============================================================ */
// The next step for a booking, limited to pages the user may open.
function resPrimaryAction(r,size='btn-sm'){
 const s=r.status;
 // Multi-room booking after check-in: each room checks out on its own, from the booking details.
 if(r.isGroup&&!PRE_ARRIVAL.includes(s)&&!['Checked Out','Cancelled'].includes(s))
   return size?`<button class="btn btn-secondary ${size}" data-view-res="${r.ref}" type="button">View rooms</button>`:'';
 if(['Confirmed','Pending payment','Needs review'].includes(s)&&can('checkin'))
   return `<button class="btn btn-primary ${size}" data-checkin-res="${r.ref}" type="button">${resBal(r)>0?'Collect & check in':'Check in'}</button>`;
 if(s==='Checked in'&&can('checkin'))return `<button class="btn btn-secondary ${size}" data-checkout-room="${r.room}" type="button">Check out</button>`;
 if(s==='Pending Room Inspection'&&can('inspection'))return `<button class="btn btn-secondary ${size}" data-open-inspection="${r.room}" type="button">View inspection</button>`;
 if((s==='Inspection Completed'||s==='Pending Damage Payment')&&can('checkin'))return `<button class="btn btn-primary ${size}" data-checkout-room="${r.room}" type="button">Finish checkout</button>`;
 return '';
}
function renderReservations(){
 const q=($('reservationSearch').value||'').trim().toLowerCase();
 const sf=$('reservationStatusFilter').value,src=$('reservationSourceFilter').value;
 const sources=[...new Set(bookings.map(r=>r.source))];
 if($('reservationSourceFilter').options.length!==sources.length+1){
   const keep=src;
   $('reservationSourceFilter').innerHTML='<option value="all">All sources</option>'+sources.map(s=>`<option>${s}</option>`).join('');
   $('reservationSourceFilter').value=sources.includes(keep)?keep:'all';
 }
 // Search matches guest name, reference, room number, and booking source.
 const statusOk=r=>sf==='all'||(sf==='_arrivals'?arrivalsToday().includes(r):sf==='_due'?resBal(r)>0&&!['Checked Out','Cancelled'].includes(r.status):r.status===sf||(r.isGroup&&r.members.some(m=>m.status===sf)));
 const list=bookings.filter(r=>{
   const hay=`${r.guest} ${r.ref} ${r.room} ${r.source}${r.isGroup?' '+r.members.map(m=>`${m.ref} ${m.room}`).join(' '):''}`.toLowerCase();
   return (!q||hay.includes(q))&&statusOk(r)&&(src==='all'||r.source===src);
 });
 const due=bookings.filter(r=>resBal(r)>0&&!['Checked Out','Cancelled'].includes(r.status));
 $('reservationStats').innerHTML=statStrip([
   {label:'Arriving today',value:arrivalsToday().length,sub:`expected check-ins · ${plural(roomsOf(arrivalsToday()),'room')}`,attr:'data-res-filter="_arrivals"',active:sf==='_arrivals'},
   {label:'Balance due',value:due.length,sub:money(due.reduce((a,r)=>a+resBal(r),0))+' outstanding',attr:'data-res-filter="_due"',active:sf==='_due',attn:due.length>0},
   {label:'Needs review',value:bookings.filter(r=>r.status==='Needs review').length,sub:'require staff action',attr:'data-res-filter="Needs review"',active:sf==='Needs review',attn:bookings.some(r=>r.status==='Needs review')},
   {label:'In house',value:bookings.filter(r=>r.status==='Checked in').length,sub:`checked-in bookings · ${plural(roomsOf(bookings.filter(r=>r.status==='Checked in')),'room')}`,attr:'data-res-filter="Checked in"',active:sf==='Checked in'},
   {label:'Online bookings',value:onlineBookings.length,sub:onlineBookings.length?'waiting to import':'all imported',attr:can('checkin')?'data-dash-newres="1"':'',attn:onlineBookings.length>0}
 ]);
 $('reservationCount').textContent=`${list.length} of ${bookings.length}`;
 $('reservationTable').innerHTML=list.map(r=>{const n=nights(r.checkIn,r.checkOut);return `<tr class="clickable" data-view-res="${r.ref}" data-rowclick tabindex="0" aria-label="Open reservation ${r.ref} for ${esc(r.guest)}">
   <td class="primary-cell" data-label="Guest"><span class="cell-main">${esc(r.guest)}</span><small>${esc(r.contact)}</small></td>
   <td data-label="Reference"><span class="ref">${r.ref}</span><small><span class="source-pill">${r.source}</span> ${groupChip(r)}</small></td>
   <td data-label="Stay">${fmtDay(r.checkIn)} – ${fmtDay(r.checkOut)}<small>${plural(n,'night')}${['Confirmed','Pending payment','Needs review'].includes(r.status)?(r.checkIn===T?' · <span class="warn-text">arrives today</span>':r.checkIn<T?` · <span class="warn-text">not checked in · ${lateText(r)}</span>`:''):''}</small></td>
   <td data-label="Room">${r.room==='—'?'<span class="text-3">Not assigned</span>':`<strong>${r.room}</strong>`}<small>${roomsText(r)}</small></td>
   <td data-label="Guests">${r.adults}A${r.kids?` · ${r.kids}C`:''}</td>
   <td class="num" data-label="Balance">${resBal(r)>0?`<span class="warn-text">${money(resBal(r))}</span>`:'<span class="ok-text">Paid</span>'}</td>
   <td data-label="Status">${statusBadge(r.status)}${r.isGroup?`<small>${groupProgress(r)}</small>`:''}</td>
   <td class="actions" data-label="">${resPrimaryAction(r)}</td>
 </tr>`;}).join('')||`<tr><td colspan="8" class="table-empty">${empty(q?`No reservations match “${esc(q)}”.`:'No reservations match these filters.','Try a guest name, reference, room number, or booking source.',{icon:'search'})}</td></tr>`;
 bindAll($('reservations'));
}
// "1 of 2 rooms checked out" once the rooms of a booking are at different stages.
function groupProgress(r){
 const out=r.members.filter(m=>m.status==='Checked Out').length,n=r.members.length;
 return out&&out<n?`${out} of ${n} rooms checked out`:`${n} rooms`;
}
const statusHint=s=>['Confirmed','Checked in','Checked Out','Inspection Completed'].includes(s)?'View reservation':s==='Pending Room Inspection'?'Go to Room Inspections':'Go to Front Desk';

/* Reservation detail drawer (replaces the old receipt modal) */
const LIFECYCLE=['Confirmed','Checked in','Pending Room Inspection','Inspection Completed','Checked Out'];
function showReceipt(r){
 if(!r)return;
 const n=nights(r.checkIn,r.checkOut),ms=r.isGroup?r.members:null;
 const idx=r.status==='Pending Damage Payment'?3:['Pending payment','Needs review'].includes(r.status)?0:LIFECYCLE.indexOf(r.status);
 const refs=ms?ms.map(m=>m.ref):[r.ref];
 const tx=transactions.filter(t=>refs.includes(t.ref));
 const stage=`<ol class="stepper" style="padding:0;border:0">${LIFECYCLE.map((s,i)=>{const label=i===0?'Booked':i===1?'In house':i===2?'Inspection':i===3?(r.status==='Pending Damage Payment'?'Damage payment':'Inspected'):'Checked out';const cls=i<idx||r.status==='Checked Out'?'done':i===idx?(['Pending payment','Needs review','Pending Damage Payment','Pending Room Inspection'].includes(r.status)?'waiting':'current'):'';return `<li class="step ${cls}"><span class="step-dot">${cls==='done'?icon('check'):i+1}</span>${label}</li>`;}).join('')}</ol>`;
 // Every room of the booking with its own guests, status, balance and next step; Add room / Remove room.
 const edit=roomEditMode(r),list=ms||[r];
 const canRemove=m=>edit==='pre'&&list.length>1&&PRE_ARRIVAL.includes(m.status);
 const addBtn=edit?`<button class="btn btn-secondary btn-sm" data-add-room="${r.ref}" type="button">${icon('plus','sm')}Add room</button>`:'';
 const removedList=(r.removed||[]).length?`<p class="field-hint mt-4">Removed from this booking: ${r.removed.map(m=>`${m.room&&m.room!=='—'?`Room ${m.room}`:m.roomType} (${m.ref})`).join(', ')}. Kept on file as Cancelled with its payments.</p>`:'';
 const roomList=(ms||edit)?`<section class="drawer-section"><h3>${icon('bed','sm')}${ms?'Rooms in this booking':'Room'}<span class="grow"></span>${addBtn}</h3>
   <p class="field-hint" style="margin:-4px 0 10px">${guestsText(r.adults,r.kids)} · ${plural(list.length,'room')} sleep${list.length>1?'':'s'} ${capOf(list.map(m=>m.roomType))}</p><div class="card flush room-list">${listOf(list.map((m,i)=>listItem({
   lead:m.room&&m.room!=='—'?m.room:i+1,
   title:m.room&&m.room!=='—'?`Room ${m.room} · ${m.roomType}`:`${list.length>1?`Room ${i+1}`:'Room'} · ${m.roomType} <span class="text-3">· assigned at check-in</span>`,
   sub:`${m.ref} · ${guestsText(m.adults,m.kids)} · sleeps ${ROOM_TYPES[m.roomType].cap}${m.total!=null?` · ${money(m.total)}`:''}`,
   meta:`${statusBadge(m.status)}${resBal(m)>0&&!['Checked Out','Cancelled'].includes(m.status)?`<small class="warn-text">${money(resBal(m))} due</small>`:''}`,
   actions:PRE_ARRIVAL.includes(m.status)?(canRemove(m)?`<button class="btn btn-ghost btn-sm danger-text" data-remove-room="${m.ref}" data-booking="${r.ref}" type="button">Remove</button>`:''):(ms?resPrimaryAction(m):'')})))}</div>${removedList}</section>`:'';
 const body=`
   <section class="drawer-section"><h3>${icon('clock','sm')}Progress</h3>${stage}</section>
   <section class="drawer-section"><h3>${icon('calendar','sm')}Stay</h3>${kv([
     ['Check-in',fmtDay(r.checkIn)],['Check-out',fmtDay(r.checkOut)],
     ['Nights',n],['Guests',guestsText(r.adults,r.kids)],
     ms?['Rooms',plural(ms.length,'room'),`${r.roomType} · sleeps ${capOf(ms.map(m=>m.roomType))}`]:['Room',r.room==='—'?'Assigned at check-in':`Room ${r.room}`,`${r.roomType} · ${ROOM_TYPES[r.roomType].beds}`],['Contact',esc(r.contact)]
   ])}</section>
   ${roomList}
   <section class="drawer-section"><h3>${icon('wallet','sm')}Payment</h3>${rows([['Total charge',money(r.total)],['Amount paid',money(r.paid)],['Balance',`<span class="${resBal(r)>0?'warn-text':'ok-text'}">${money(resBal(r))}</span>`,'total']])}
     ${resBal(r)>0&&['Confirmed','Pending payment','Needs review'].includes(r.status)?`<div class="callout warning mt-4">${icon('alert-circle','sm')}<span>Balance must be settled before check-in.</span></div>`:''}
   </section>
   ${tx.length?`<section class="drawer-section"><h3>${icon('card','sm')}Transactions</h3>${rows(tx.map(t=>[`${t.type} · ${t.method}${ms?` · ${t.room&&t.room!=='—'?`Room ${t.room}`:t.ref}`:''}<small class="cell-sub">${fmtDT(t.when)} · ${esc(t.staff)}</small>`,`<span class="${t.amount<0?'danger-text':''}">${money(t.amount)}</span>`]))}</section>`:''}`;
 openDrawer({eyebrow:`${r.ref} · ${r.source}${ms?` · ${plural(ms.length,'room')}`:''}`,title:r.guest,meta:`${statusBadge(r.status)}${groupChip(r)}${resBal(r)>0?chip(`${money(resBal(r))} due`,'warning'):''}`,body,foot:resPrimaryAction(r,'')});
}
/* ---- Add or remove a room on an existing booking (front desk) ----
   Before check-in a room joins the booking for its dates; while guests are in house a room
   is checked in now for the nights left (charge + deposit collected, as for a walk-in).
   Only rooms that have not checked in can be removed, and the remaining rooms must still
   sleep every guest. Nothing creates a second booking. */
function roomEditMode(r){
 if(!can('checkin')||!r)return null;
 const ms=r.isGroup?r.members:[r];
 if(r.status==='Cancelled'||ms.length>=MAX_ROOMS)return null;
 if(ms.every(m=>PRE_ARRIVAL.includes(m.status)))return 'pre';
 if(ms.some(m=>m.status==='Checked in')&&!ms.some(m=>PRE_ARRIVAL.includes(m.status))&&r.checkOut>T)return 'inhouse';
 return null;
}
function openAddRoom(ref){
 const r=bookingOf(ref)||reservations.find(x=>x.ref===ref);const mode=roomEditMode(r);
 if(!mode)return warn('Rooms can only be added before check-in or while the guests are in house.');
 closeDrawer();
 const ms=r.isGroup?r.members:[r],pre=mode==='pre',start=pre?r.checkIn:T,n=nights(start,r.checkOut);
 const minimum=pre&&r.source==='Front Desk';
 $('modalTitle').textContent=`Add a room to ${r.ref}`;
 $('modalDesc').textContent=pre?`${r.guest} · ${fmtDay(r.checkIn)} – ${fmtDay(r.checkOut)}. The room joins this booking; nothing else is duplicated.`:`${r.guest} is in house. The new room is checked in now for the ${plural(n,'night')} left; its charge and security deposit are collected now.`;
 $('modalDesc').classList.remove('hidden');
 $('modalContent').innerHTML=`<form class="form-grid" id="addRoomForm" novalidate>
   <label>Room type<select id="arType">${roomTypeOptions('Standard')}</select></label>
   <label><span>${pre?'Room <span class="field-hint">Optional</span>':'Available room'}</span><select id="arRoom"></select></label>
   <label>${pre?'Adults in the booking':'Adults in the new room'}<input type="number" id="arAdults" min="${pre?ms.length+1:1}" value="${pre?r.adults:1}"></label>
   <label>${pre?'Children in the booking':'Children in the new room'}<input type="number" id="arKids" min="0" value="${pre?r.kids:0}"></label>
   <label>Payment method<select id="arMethod"><option>Cash</option><option>Card</option><option>GCash</option><option>Maya</option><option>Bank transfer</option></select></label>
   <label>Amount received <span class="field-hint" id="arPaidHint"></span><div class="input-group"><input type="number" id="arPaid" min="0" step="50" value="0" inputmode="decimal"><button type="button" class="btn btn-secondary" id="arFill">Full amount</button></div></label>
   <div class="full" id="arBill"></div>
   <div class="full modal-foot" style="margin:4px -24px -20px"><button class="btn btn-secondary" type="button" data-close="modalBackdrop">Cancel</button><button class="btn btn-primary" type="submit" id="arSubmit">Add room</button></div>
 </form>`;
 openBackdrop('modalBackdrop');
 $('modalContent').querySelector('[data-close]').onclick=()=>closeBackdrop('modalBackdrop');
 const mine=new Set(ms.map(m=>m.room));
 const refreshRooms=()=>{
   const type=$('arType').value,prev=$('arRoom').value;
   const free=rooms.filter(rm=>rm.type===type&&!mine.has(rm.n)&&(pre?roomFreeFor(rm,start,r.checkOut):rm.status==='available'&&!heldByOther(rm.n,{...r,checkIn:start})));
   $('arRoom').innerHTML=(pre?'<option value="">Assign at check-in</option>':'')+free.map(rm=>`<option value="${rm.n}">Room ${rm.n}</option>`).join('')||`<option value="">No ${type} room is free</option>`;
   if(free.some(rm=>rm.n===prev))$('arRoom').value=prev;
 };
 const calc=()=>{
   const type=$('arType').value,charge=ROOM_TYPES[type].rate*n,paid=+$('arPaid').value||0;
   const a=+$('arAdults').value||0,k=+$('arKids').value||0;
   const prob=pre?capacityProblem(a,k,[...ms.map(m=>m.roomType),type]):capacityProblem(a,k,[type]);
   const due=pre?charge:charge+DEPOSIT,min=pre?(minimum?Math.min(DEPOSIT,charge):0):due;
   const newTotal=r.total+charge,newPaid=r.paid+(pre?paid:charge);
   $('arPaidHint').textContent=pre?(minimum?`At least the ${money(min)} deposit`:'Optional — the rest is due at check-in'):`Room charge + ${money(DEPOSIT)} deposit`;
   $('arFill').textContent=`Full amount ${money(due)}`;
   setHTML($('arBill'),`<div class="deposit"><div class="deposit-head">${icon('file','sm')}Updated booking</div>${rows_([
     [`Current ${plural(ms.length,'room')}`,money(r.total)],
     [`New ${type} room <small class="cell-sub">${money(ROOM_TYPES[type].rate)} × ${plural(n,'night')}${pre?'':' · from today'}</small>`,money(charge)],
     ['New total charges',money(newTotal),'total'],
     ...(pre?[]:[[`Security deposit for the new room <small class="cell-sub">Refunded after its checkout inspection</small>`,money(DEPOSIT)]]),
     ['Paid so far',money(r.paid)],[pre?'Received now':'Collected now (charge + deposit)',money(paid)],
   ])}<div class="deposit-outcome ${newTotal-newPaid>0?'owed':'refund'}"><span>${newTotal-newPaid>0?'Booking balance after this change':'Booking fully paid'}</span><strong>${money(Math.max(0,newTotal-newPaid))}</strong></div></div>
   <p class="field-hint mt-4">${plural(ms.length+1,'room')} sleep ${capOf([...ms.map(m=>m.roomType),type])} · ${pre?`${plural(a+k,'guest')} in the booking`:`${plural(r.adults+r.kids+a+k,'guest')} in house after this`}</p>
   ${prob?`<div class="callout warning mt-4">${icon('alert-circle','sm')}<span>${prob.text}</span></div>`:''}`);
   const btn=$('arSubmit'),bad=prob||(!pre&&!$('arRoom').value)||paid<min||paid>due;
   btn.disabled=!!bad;
   btn.textContent=prob?(prob.kind==='over'?'Guests exceed room capacity':'Each room needs an adult'):!pre&&!$('arRoom').value?'Choose an available room':paid<min?`Collect ${money(min-paid)} more`:paid>due?`More than the ${money(due)} due`:pre?'Add room':`Collect ${money(due)} & check in`;
   return {type,paid,a,k,prob,due,min};
 };
 $('arType').onchange=()=>{refreshRooms();calc();};
 ['arRoom','arPaid','arAdults','arKids'].forEach(id=>$(id).oninput=$(id).onchange=calc);
 $('arFill').onclick=()=>{$('arPaid').value=calc().due;calc();};
 refreshRooms();calc();
 $('addRoomForm').onsubmit=async e=>{
   e.preventDefault();
   const c=calc();if($('arSubmit').disabled)return warn($('arSubmit').textContent);
   const form=e.target;form.dataset.rid=form.dataset.rid||API.newRequestId();
   const body={roomType:c.type,adults:c.a,kids:c.k,amount:c.paid,clientRequestId:form.dataset.rid};
   if($('arRoom').value)body.roomNumber=$('arRoom').value;if(c.paid>0)body.method=$('arMethod').value;
   const ok=await act(()=>API.post(`/api/reservations/${encodeURIComponent(r.ref)}/rooms`,body),
     {button:$('arSubmit'),success:x=>`${x.room&&x.room!=='—'?`Room ${x.room}`:`A ${c.type} room`} added to ${r.ref}${pre?'':' and checked in'}.`});
   if(ok){closeBackdrop('modalBackdrop');setTimeout(()=>viewReservation(r.ref),50);}
 };
}
async function removeRoomFlow(bookingRef,roomRef){
 const r=bookingOf(bookingRef);if(!r||!r.isGroup)return;
 const m=r.members.find(x=>x.ref===roomRef);if(!m)return;
 const rest=r.members.filter(x=>x!==m),cap=capOf(rest.map(x=>x.roomType));
 const paid=m.paid||0,owed=rest.reduce((a,x)=>a+Math.max(0,resBal(x)),0),minRefund=Math.max(0,paid-owed);
 const name=m.room&&m.room!=='—'?`Room ${m.room}`:`the ${m.roomType} room`;
 const pending=confirmDialog({title:`Remove ${name} from ${r.ref}?`,
   body:`<p>${name.charAt(0).toUpperCase()+name.slice(1)} (${m.ref}) leaves the booking. It stays on file as Cancelled with its payments.</p>
   ${rows_([['This room’s charge',money(m.total)],['Paid for this room',money(paid)],['Other rooms still owe',money(owed)]])}
   <div class="form-grid mt-4">
     <label class="field"><span class="field-label">Adults in the booking</span><input id="rmAdults" type="number" min="${rest.length}" value="${r.adults}"></label>
     <label class="field"><span class="field-label">Children in the booking</span><input id="rmKids" type="number" min="0" value="${r.kids}"></label>
   </div>
   <p class="field-hint mt-4" id="rmCap"></p>
   ${paid>0?`<div class="form-grid mt-4">
     <label class="field"><span class="field-label">Refund to guest <span class="field-hint">${money(minRefund)} to ${money(paid)}</span></span><input id="rmRefund" type="number" min="${minRefund}" max="${paid}" step="50" value="${minRefund}" inputmode="decimal"></label>
     <label class="field"><span class="field-label">Refund method</span><select id="rmMethod"><option>Cash</option><option>Card</option><option>GCash</option><option>Maya</option><option>Bank transfer</option></select></label>
   </div><p class="field-hint mt-4" id="rmMoney"></p>`:''}
   <label class="field mt-4"><span class="field-label">Reason</span><input id="rmReason" maxlength="150" value="Room no longer needed"></label>`,
   confirmLabel:'Remove room',cancelLabel:'Keep room',danger:true,focus:'rmReason',
   validate:()=>{
     const a=+$('rmAdults').value||0,k=+$('rmKids').value||0;
     if(a+k>cap){warn(`The remaining ${plural(rest.length,'room')} sleep ${cap}. Lower the guest count or keep the room.`);$('rmAdults').focus();return false;}
     if(a<rest.length){warn(`Each room needs at least one adult.`);$('rmAdults').focus();return false;}
     if(($('rmReason').value||'').trim().length<3){warn('Give a reason for removing the room.');$('rmReason').focus();return false;}
     if(paid>0){const n=Number($('rmRefund').value);if(!Number.isInteger(n)||n<minRefund||n>paid){warn(`Enter a whole-peso refund from ${money(minRefund)} to ${money(paid)}.`);$('rmRefund').focus();return false;}}
     return true;
   }});
 const upd=()=>{
   const a=+$('rmAdults').value||0,k=+$('rmKids').value||0;
   $('rmCap').innerHTML=`${plural(rest.length,'room')} left · sleep${rest.length>1?'':'s'} ${cap} · ${plural(a+k,'guest')}${a+k>cap?' <span class="warn-text">— too many guests for the remaining rooms</span>':''}`;
   if(paid>0){const ref_=Number($('rmRefund').value)||0;$('rmMoney').innerHTML=`${money(ref_)} back to the guest · ${money(Math.max(0,paid-ref_))} moved to the other rooms. New booking total ${money(r.total-m.total)} · balance ${money(Math.max(0,(r.total-m.total)-(r.paid-ref_)))}.`;}
 };
 ['rmAdults','rmKids','rmRefund'].forEach(id=>{if($(id))$(id).oninput=upd;});upd();
 if(!await pending)return;
 const body={reason:$('rmReason').value.trim(),adults:+$('rmAdults').value,kids:+$('rmKids').value};
 if(paid>0){body.refund=Number($('rmRefund').value);if(body.refund>0)body.method=$('rmMethod').value;}
 closeDrawer();
 const ok=await act(()=>API.post(`/api/reservations/${encodeURIComponent(r.ref)}/rooms/${encodeURIComponent(m.ref)}/remove`,body),
   {success:`${name.charAt(0).toUpperCase()+name.slice(1)} removed from ${r.ref}${body.refund?` · ${money(body.refund)} refunded`:''}.`});
 if(ok)setTimeout(()=>viewReservation(r.ref),50);
}
function viewReservation(ref){showReceipt(bookingOf(ref)||reservations.find(r=>r.ref===ref));}

/* ============================================================
   CONTEXT-PRESERVING NAVIGATION
   Every action that targets a specific record navigates AND selects
   that record, so staff never land on a generic list and re-search.
   ============================================================ */
function selectTransactionTab(which){
 document.querySelectorAll('[data-transaction]').forEach(x=>{const on=x.dataset.transaction===which;x.classList.toggle('active',on);x.setAttribute('aria-selected',on);});
 document.querySelectorAll('.transaction-panel').forEach(p=>p.classList.toggle('active',p.id===which));
}
function openDeskTab(which){
 if(!can('checkin'))return;
 go('checkin');
 setTimeout(()=>selectTransactionTab(which),20);
}
// Open the check-in desk with a specific reservation already selected.
function openCheckinFor(ref,msg){
 const b=bookingOf(ref);if(b)ref=b.ref;         // a room of a multi-room booking opens the whole booking
 go('checkin');
 setTimeout(()=>{
   selectTransactionTab('reservationCheckin');
   const sel=$('checkinReservation');
   if(sel&&[...sel.options].some(o=>o.value===ref))selectCheckinReservation(ref);
   if(msg)showToast(msg,'info');
 },60);
}
// Open the check-out desk with a specific room's guest already selected.
function openCheckoutFor(roomNo,msg){
 go('checkin');
 setTimeout(()=>{
   selectTransactionTab('guestCheckout');
   const sel=$('checkoutGuest');
   if(sel&&[...sel.options].some(o=>o.value===roomNo))selectCheckoutRoom(roomNo);
   if(msg)showToast(msg,'info');
 },60);
}
// Open walk-in registration with a specific available room preselected.
function openWalkinFor(roomNo){
 go('checkin');
 setTimeout(()=>{
   selectTransactionTab('walkinRegistration');
   const r=rooms.find(x=>x.n===roomNo);
   if(r&&r.status==='available'){$('walkinType').value=r.type;refreshWalkinRooms();$('walkinRoom').value=roomNo;refreshWalkinRooms();updateWalkinSummary();}
   $('walkinGuest').focus();
 },60);
}
// Route a reservation to wherever its current status needs attention.
function openReservationContext(ref){
 const r=bookingOf(ref)||reservations.find(x=>x.ref===ref);if(!r)return;
 // Rooms of a multi-room booking check out one by one: show them all.
 if(r.isGroup&&!PRE_ARRIVAL.includes(r.status))return showReceipt(r);
 if(r.status==='Pending Room Inspection')return openInspectionFor(r.room,`Room ${r.room} is waiting for a checkout inspection.`);
 if(r.status==='Inspection Completed'||r.status==='Pending Damage Payment')
   return openCheckoutFor(r.room,`${r.guest}: review the inspection and finalise checkout.`);
 if(r.status==='Checked in')return openCheckoutFor(r.room,`Checking out ${r.guest} from Room ${r.room}.`);
 if(['Confirmed','Checked Out'].includes(r.status)||!can('checkin'))return showReceipt(r);
 // Pending payment / Needs review both need money handled at the desk.
 openCheckinFor(ref,r.status==='Needs review'?`${r.guest}: review the booking and settle payment.`:`${r.guest} owes ${money(resBal(r))}.`);
}
// Open the checkout inspection queue, opening a specific room's inspection if given.
function openInspectionFor(roomNo,msg){
 go('inspection');
 setTimeout(()=>{
   if(msg)showToast(msg,'info');
   const room=rooms.find(x=>x.n===roomNo);
   // If the current user can inspect and the room is awaiting inspection, open it straight away.
   if(roomNo&&room&&room.stay&&room.stay.inspStatus==='pending'&&['housekeeper','supervisor'].includes(currentUser.role))
     openRoomInspection(roomNo);
 },60);
}
// Open a maintenance work order directly (assess or update depending on stage/role).
function openTicketContext(id){
 go('maintenance');
 setTimeout(()=>{
   const t=tickets.find(x=>x.id===id);if(!t)return;
   if(t.stage==='assessment'&&currentUser.role==='supervisor')openAssess(id);
   else if(t.stage==='assigned'&&currentUser.role==='maintenance')openTicketUpdate(id);
   else showTicketLog(id);
 },60);
}
function statusAction(ref){ openReservationContext(ref); }

/* ---- New reservation: import online or create manually ---- */
function openReservationModal(){
 $('modalTitle').textContent='New reservation';
 $('modalDesc').textContent='Import a booking received from a connected site, or take one at the desk.';
 $('modalDesc').classList.remove('hidden');
 $('modalContent').innerHTML=`<div class="tabs" role="tablist" style="margin-top:-6px"><button class="tab active" role="tab" data-restab="online" type="button">${icon('inbox','sm')}Online bookings <span class="tab-count">${onlineBookings.length}</span></button><button class="tab" role="tab" data-restab="manual" type="button">${icon('edit','sm')}Manual reservation</button></div><div id="resTabBody"></div>`;
 openBackdrop('modalBackdrop');
 document.querySelectorAll('[data-restab]').forEach(b=>b.onclick=()=>{
   document.querySelectorAll('[data-restab]').forEach(x=>x.classList.toggle('active',x===b));
   b.dataset.restab==='online'?onlineTab():manualTab();
 });
 onlineTab();
}
// The rooms a channel booked (several when it sends a room list) and each room's price:
// the per-room totals it sent, or the total split by nightly rate (same as the server).
const channelRooms=b=>b.rooms&&b.rooms.length?b.rooms:[{roomType:b.roomType,total:b.total}];
function channelPrices(booked,total){
 if(booked.length===1)return [total];
 if(booked.every(x=>x.total>0)&&booked.reduce((a,x)=>a+x.total,0)===total)return booked.map(x=>x.total);
 const rates=booked.map(x=>ROOM_TYPES[x.roomType].rate),all=rates.reduce((a,x)=>a+x,0);
 const out=rates.map(x=>Math.round(total*x/all));out[out.length-1]=total-out.slice(0,-1).reduce((a,x)=>a+x,0);return out;
}
function onlineTab(){
 const body=$('resTabBody');
 if(!onlineBookings.length){body.innerHTML=empty('All online bookings have been imported.','New bookings from connected sites will appear here.',{ok:true});return;}
 body.innerHTML=`<div class="card flush">${listOf(onlineBookings.map((b,i)=>{
   const booked=channelRooms(b),cap=capOf(booked.map(x=>x.roomType)),ppl=b.adults+b.kids;
   return listItem({lead:initials(b.guest),title:`${esc(b.guest)} <span class="source-pill" style="margin-left:6px">${b.source}</span>`,
   sub:`${fmtDay(b.checkIn)} – ${fmtDay(b.checkOut)} · ${booked.length>1?`${booked.length} rooms (${booked.map(x=>x.roomType).join(' + ')})`:b.roomType} · ${b.adults}A${b.kids?` ${b.kids}C`:''} · ${money(b.total)} · ${b.id}`,
   meta:`${b.prepaid?chip('Prepaid online','success',{dot:true}):chip('Pay at hotel','warning',{dot:true})}${ppl>cap?`<small class="warn-text">${ppl} guests · rooms sleep ${cap}</small>`:''}`,
   actions:ppl>cap?`<button class="btn btn-primary btn-sm" data-review="${i}" type="button">Assign rooms</button>`:`<button class="btn btn-secondary btn-sm" data-review="${i}" type="button">Review</button><button class="btn btn-primary btn-sm" data-import="${i}" type="button">Import</button>`});}))}</div>`;
 document.querySelectorAll('[data-import]').forEach(b=>b.onclick=()=>importBooking(+b.dataset.import,b));
 document.querySelectorAll('[data-review]').forEach(b=>b.onclick=()=>reviewBooking(+b.dataset.review));
}
/* Review an online booking before import. The rooms the channel booked keep their type and
   price; staff can assign room numbers and add rooms (hotel rate, due at check-in) when the
   guests need more beds. The booking is imported as one reservation. */
function reviewBooking(i){
 const b=onlineBookings[i],booked=channelRooms(b),prices=channelPrices(booked,b.total),n=nights(b.checkIn,b.checkOut);
 $('resTabBody').innerHTML=`${kv([
   ['Guest',esc(b.guest),esc(b.contact)],['Source',b.source,b.id],
   ['Stay',`${fmtDay(b.checkIn)} – ${fmtDay(b.checkOut)}`,plural(n,'night')],['Booked',booked.length>1?plural(booked.length,'room'):b.roomType,booked.map(x=>`${x.roomType} · ${ROOM_TYPES[x.roomType].beds}`).join(' + ')],
   ['Guests',guestsText(b.adults,b.kids)],['Total',money(b.total),b.prepaid?'Prepaid':'Collect on arrival']
 ])}
 <p class="form-section-title mt-4">${icon('bed','sm')}Rooms <span class="field-hint">Room numbers are optional; they can also be assigned at check-in.</span></p>
 <div id="impRooms"></div>
 <div class="room-rows-foot"><button type="button" class="btn btn-secondary btn-sm" id="impAddRoom">${icon('plus','sm')}Add another room</button><span class="field-hint" id="impCapHint" aria-live="polite"></span></div>
 <div class="mt-4" id="impBill"></div>
 <div class="modal-foot" style="margin:20px -24px -20px"><button class="btn btn-secondary" id="backOnline" type="button">${icon('chevron-left','sm')}Back</button><button class="btn btn-primary" id="confirmImport" type="button">Confirm and import</button></div>`;
 const box=$('impRooms');
 const rowHTML=(k,type)=>`<div class="form-grid room-cols${k?' room-row':''}" data-imp-row data-channel="${k<booked.length?1:0}">
   ${k<booked.length?`<label><span>Room ${k+1} · booked on ${esc(b.source)}</span><input value="${type} · ${money(prices[k])}" disabled data-imptype-fixed="${type}"></label>`:`<label><span>Room ${k+1} type</span><select data-imptype>${roomTypeOptions(type)}</select></label>`}
   <label><span>Room <span class="field-hint">Optional</span></span><select data-improom></select></label>
   <div class="room-row-remove">${k<booked.length?'':`<button type="button" class="btn btn-ghost btn-sm danger-text" data-imp-remove>${icon('x','sm')}Remove</button>`}</div></div>`;
 box.innerHTML=booked.map((x,k)=>rowHTML(k,x.roomType)).join('');
 const rows=()=>[...box.querySelectorAll('[data-imp-row]')];
 const typeOf=row=>row.querySelector('[data-imptype]')?row.querySelector('[data-imptype]').value:row.querySelector('[data-imptype-fixed]').dataset.imptypeFixed;
 const refresh=()=>{
   const rs=rows(),chosen=[];
   rs.forEach(row=>{const sel=row.querySelector('[data-improom]'),prev=sel.value;row.free=rooms.filter(rm=>rm.type===typeOf(row)&&roomFreeFor(rm,b.checkIn,b.checkOut));chosen.push(prev&&row.free.some(rm=>rm.n===prev)&&!chosen.includes(prev)?prev:'');});
   rs.forEach((row,k)=>{
     const sel=row.querySelector('[data-improom]'),others=new Set(chosen.filter((x,j)=>j!==k&&x));
     sel.innerHTML=`<option value="">Assign at check-in</option>`+row.free.map(rm=>`<option value="${rm.n}"${others.has(rm.n)?' disabled':''}>Room ${rm.n}${others.has(rm.n)?' · already selected':''}</option>`).join('');
     sel.value=chosen[k];
     if(row.dataset.channel!=='1')row.querySelector('label span').textContent=`Room ${k+1} type`;
     row.querySelectorAll('select').forEach(x=>x.onchange=()=>{refresh();calc();});
     const rm=row.querySelector('[data-imp-remove]');if(rm)rm.onclick=()=>{row.remove();refresh();calc();};
   });
   $('impAddRoom').disabled=rs.length>=MAX_ROOMS;
 };
 const calc=()=>{
   const rs=rows(),types=rs.map(typeOf),prob=capacityProblem(b.adults,b.kids,types),cap=capOf(types);
   const lines=rs.map((row,k)=>k<booked.length?prices[k]:ROOM_TYPES[types[k]].rate*n),extra=lines.slice(booked.length).reduce((a,x)=>a+x,0);
   const total=lines.reduce((a,x)=>a+x,0),paid=b.prepaid?b.total:0,split=prob?null:splitGuests(b.adults,b.kids,types);
   $('impCapHint').innerHTML=`${rs.length>1?`${rs.length} rooms · `:''}sleeps ${cap} · ${plural(b.adults+b.kids,'guest')}`;
   $('impCapHint').className=`field-hint${prob?' warn-text':''}`;
   setHTML($('impBill'),`<div class="deposit"><div class="deposit-head">${icon('file','sm')}Booking summary</div>${rows_([
     ...rs.map((row,k)=>[`Room ${k+1}: ${types[k]}${row.querySelector('[data-improom]').value?` · Room ${row.querySelector('[data-improom]').value}`:''}<small class="cell-sub">${k<booked.length?`Booked on ${esc(b.source)}`:`Added · ${money(ROOM_TYPES[types[k]].rate)} × ${plural(n,'night')}`}${split?` · ${guestsText(split[k].adults,split[k].kids)}`:''}</small>`,money(lines[k])]),
     ['Total charges',money(total)],[b.prepaid?'Paid online':'Paid so far',money(paid)]])}<div class="deposit-outcome ${total-paid>0?'owed':'refund'}"><span>${total-paid>0?(extra&&b.prepaid?'Added rooms are due at check-in':'Due at check-in'):'Fully paid'}</span><strong>${money(Math.max(0,total-paid))}</strong></div></div>
     ${prob?`<div class="callout warning mt-4">${icon('alert-circle','sm')}<div class="grow">${prob.text}${prob.kind==='over'&&rs.length<MAX_ROOMS?` <button type="button" class="link-btn" id="impAddFromWarn">Add another room</button>`:''}</div></div>`:''}`);
   const w=$('impAddFromWarn');if(w)w.onclick=()=>addRow(nextRoomType(prob.short));
   const btn=$('confirmImport');btn.disabled=!!prob;
   btn.textContent=prob?(prob.kind==='over'?`Add a room for ${plural(prob.short,'more guest')}`:'Each room needs an adult'):rs.length>booked.length?`Import with ${plural(rs.length,'room')}`:'Confirm and import';
   return {rs,types,prob};
 };
 const addRow=type=>{
   if(rows().length>=MAX_ROOMS)return warn(`A booking can hold up to ${MAX_ROOMS} rooms.`);
   box.insertAdjacentHTML('beforeend',rowHTML(rows().length,type));refresh();calc();
   const last=rows().at(-1).querySelector('[data-imptype]');if(last)last.focus();
 };
 $('impAddRoom').onclick=()=>{const p=capacityProblem(b.adults,b.kids,rows().map(typeOf));addRow(p&&p.kind==='over'?nextRoomType(p.short):'Standard');};
 refresh();calc();
 $('backOnline').onclick=onlineTab;
 $('confirmImport').onclick=()=>{
   const {rs,types,prob}=calc();if(prob)return warn(prob.text);
   const picks=rs.map((row,k)=>({roomType:types[k],roomNumber:row.querySelector('[data-improom]').value}));
   const plain=picks.length===booked.length&&picks.every(x=>!x.roomNumber);
   importBooking(i,$('confirmImport'),plain?null:{rooms:picks.map(x=>x.roomNumber?x:{roomType:x.roomType})});
 };
}
async function importBooking(i,btn,body){
 const b=onlineBookings[i];if(!b)return;
 const ok=await act(()=>API.post(`/api/reservations/online-bookings/${encodeURIComponent(b.id)}/import`,body||undefined),{button:btn,success:r=>`${b.guest}'s ${b.source} booking imported as ${r.groupRef||r.ref}${r.groupSize>1?` (${r.groupSize} rooms)`:''}.`});
 if(ok)closeBackdrop('modalBackdrop');
}
// Re-render only when the markup changed: a click on a button inside (e.g. "Add another room")
// is then not lost when the field being edited blurs and its change handler redraws the summary.
function setHTML(el,html){if(el._html!==html){el.innerHTML=html;el._html=html;}}
const roomTypeOptions=sel=>Object.keys(ROOM_TYPES).map(t=>`<option value="${t}"${t===sel?' selected':''}>${t} · ${ROOM_TYPES[t].beds} · ${money(ROOM_TYPES[t].rate)} / night</option>`).join('');
// Can this room be promised for these dates? (Mirrors the server check; the server has the final say.)
function roomFreeFor(rm,checkIn,checkOut){
 if(rm.status==='maintenance'&&checkIn<=T)return false;
 if(rm.stay&&rm.stay.checkOut>checkIn)return false;
 return !reservations.some(r=>PRE_ARRIVAL.includes(r.status)&&r.room===rm.n&&r.checkIn<checkOut&&r.checkOut>checkIn);
}
function manualTab(){
 $('resTabBody').innerHTML=`<form class="form-grid" id="manualResForm" novalidate>
   <label>Guest name <span class="sr-only">(required)</span><input id="mrGuest" required placeholder="Full name" autocomplete="off"></label>
   <label>Contact number <span class="sr-only">(required)</span><input id="mrContact" required placeholder="09XX XXX XXXX" inputmode="tel" autocomplete="off"></label>
   <label>Check-in<input type="date" id="mrIn" value="${T}" min="${T}"></label>
   <label>Check-out<input type="date" id="mrOut" value="${isoDate(dayOff(1))}" min="${isoDate(dayOff(1))}"></label>
   <div class="full" id="mrRoomRows">
     <div class="form-grid room-cols" data-mr-row>
       <label><span data-mr-label>Room type</span><select id="mrType" data-mrtype>${roomTypeOptions('Standard')}</select></label>
       <label><span>Room <span class="field-hint">Optional</span></span><select id="mrRoom" data-mrroom></select></label>
       <div class="room-row-remove"></div>
     </div>
   </div>
   <div class="full room-rows-foot" style="margin-top:0"><button type="button" class="btn btn-secondary btn-sm" id="mrAddRoom">${icon('plus','sm')}Add another room</button><span class="field-hint" id="mrCapHint" aria-live="polite"></span></div>
   <label>Adults<input type="number" id="mrAdults" min="1" value="2"></label>
   <label>Children<input type="number" id="mrKids" min="0" value="0"></label>
   <label>Payment method<select id="mrMethod"><option>Cash</option><option>Card</option><option>GCash</option><option>Maya</option></select></label>
   <label>Amount received <span class="field-hint" id="mrPaidHint">At least the ${money(DEPOSIT)} deposit</span><input type="number" id="mrPaid" min="0" step="50" value="0" inputmode="decimal"></label>
   <div class="full" id="mrBill"></div>
   <div class="full modal-foot" style="margin:4px -24px -20px"><button class="btn btn-secondary" type="button" data-close="modalBackdrop">Cancel</button><button class="btn btn-primary" type="submit" id="mrSubmit">Confirm reservation</button></div>
 </form>`;
 $('resTabBody').querySelector('[data-close]').onclick=()=>closeBackdrop('modalBackdrop');
 const rowsEl=()=>[...$('mrRoomRows').querySelectorAll('[data-mr-row]')];
 // Room choices per row: "Assign at check-in", or a room of that type free for the dates (not picked in another row).
 const refreshRooms=()=>{
   const cin=$('mrIn').value,cout=$('mrOut').value,rs=rowsEl(),chosen=[];
   rs.forEach(row=>{
     const type=row.querySelector('[data-mrtype]').value,sel=row.querySelector('[data-mrroom]'),prev=sel.value;
     row.free=rooms.filter(rm=>rm.type===type&&cin&&cout>cin&&roomFreeFor(rm,cin,cout));
     chosen.push(prev&&row.free.some(rm=>rm.n===prev)&&!chosen.includes(prev)?prev:'');
   });
   rs.forEach((row,i)=>{
     const sel=row.querySelector('[data-mrroom]'),others=new Set(chosen.filter((n,j)=>j!==i&&n));
     sel.innerHTML=`<option value="">Assign at check-in</option>`+row.free.map(rm=>`<option value="${rm.n}"${others.has(rm.n)?' disabled':''}>Room ${rm.n}${others.has(rm.n)?' · already selected':''}</option>`).join('');
     sel.value=chosen[i];
     row.querySelector('[data-mr-label]').textContent=rs.length>1?`Room ${i+1} type`:'Room type';
     const rm=row.querySelector('.room-row-remove');
     rm.innerHTML=i>0?`<button type="button" class="btn btn-ghost btn-sm danger-text" data-mr-remove aria-label="Remove room ${i+1}">${icon('x','sm')}Remove</button>`:'';
     const btn=rm.querySelector('[data-mr-remove]');if(btn)btn.onclick=()=>{row.remove();refreshRooms();calc();};
   });
   $('mrAddRoom').disabled=rs.length>=MAX_ROOMS;
   $('mrAddRoom').title=rs.length>=MAX_ROOMS?`A booking can hold up to ${MAX_ROOMS} rooms.`:'';
 };
 const addRoom=type=>{
   if(rowsEl().length>=MAX_ROOMS)return warn(`A booking can hold up to ${MAX_ROOMS} rooms.`);
   const row=document.createElement('div');row.className='form-grid room-cols room-row';row.dataset.mrRow='';
   row.innerHTML=`<label><span data-mr-label>Room type</span><select data-mrtype>${roomTypeOptions(type)}</select></label><label><span>Room <span class="field-hint">Optional</span></span><select data-mrroom></select></label><div class="room-row-remove"></div>`;
   $('mrRoomRows').appendChild(row);
   row.querySelectorAll('select').forEach(x=>x.onchange=()=>{refreshRooms();calc();});
   refreshRooms();calc();row.querySelector('[data-mrtype]').focus();
 };
 const picks=()=>rowsEl().map(row=>({roomType:row.querySelector('[data-mrtype]').value,roomNumber:row.querySelector('[data-mrroom]').value}));
 const calc=()=>{
   const ps=picks(),types=ps.map(x=>x.roomType),n=nights($('mrIn').value,$('mrOut').value);
   const lines=ps.map(x=>ROOM_TYPES[x.roomType].rate*n),total=lines.reduce((a,x)=>a+x,0),paid=+$('mrPaid').value||0;
   const minimum=DEPOSIT*ps.length,enough=paid>=minimum,many=ps.length>1;
   const adults=+$('mrAdults').value||0,kids=+$('mrKids').value||0,cap=capOf(types),prob=capacityProblem(adults,kids,types);
   $('mrPaidHint').textContent=many?`At least the ${money(minimum)} deposit (${money(DEPOSIT)} per room)`:`At least the ${money(DEPOSIT)} deposit`;
   $('mrCapHint').innerHTML=`${many?`${ps.length} rooms · `:''}sleeps ${cap} · ${plural(adults+kids,'guest')}`;
   $('mrCapHint').className=`field-hint${prob?' warn-text':''}`;
   const split=!prob&&many?splitGuests(adults,kids,types):null;
   setHTML($('mrBill'),`<div class="deposit"><div class="deposit-head">${icon('file','sm')}Booking summary</div>${rows([
     ...ps.map((x,i)=>[`${many?`Room ${i+1}: `:''}${x.roomType}${x.roomNumber?` · Room ${x.roomNumber}`:''} · ${money(ROOM_TYPES[x.roomType].rate)} × ${plural(n,'night')}${split?`<small class="cell-sub">${guestsText(split[i].adults,split[i].kids)}</small>`:''}`,money(lines[i])]),
     ...(many?[['Total room charges',money(total)]]:[]),
     [many?`Deposit required to confirm <small class="cell-sub">${money(DEPOSIT)} × ${ps.length} rooms</small>`:'Deposit required to confirm',money(minimum)],['Amount received',money(paid)]])}<div class="deposit-outcome ${paid>=total?'refund':enough?'zero':'owed'}"><span>${paid>=total?'Fully paid — status Confirmed':enough?'Balance after payment — status Pending payment':`Collect ${money(minimum-paid)} more to confirm`}</span><strong>${money(Math.max(0,total-paid))}</strong></div></div>
   ${prob?`<div class="callout warning mt-4">${icon('alert-circle','sm')}<div class="grow">${prob.text}${prob.kind==='over'&&ps.length<MAX_ROOMS?` <button type="button" class="link-btn" id="mrAddFromWarn">Add another room</button>`:''}</div></div>`:''}`);
   const w=$('mrAddFromWarn');if(w)w.onclick=()=>addRoom(nextRoomType(prob.short));
   $('mrSubmit').disabled=!enough||!!prob;
   $('mrSubmit').textContent=prob?(prob.kind==='over'?`Add a room for ${plural(prob.short,'more guest')}`:'Each room needs an adult'):many?`Confirm reservation · ${ps.length} rooms`:'Confirm reservation';
   return {total,paid,minimum,prob,ps};
 };
 $('mrAddRoom').onclick=()=>{const p=capacityProblem(+$('mrAdults').value||0,+$('mrKids').value||0,picks().map(x=>x.roomType));addRoom(p&&p.kind==='over'?nextRoomType(p.short):'Standard');};
 rowsEl()[0].querySelectorAll('select').forEach(x=>x.onchange=()=>{refreshRooms();calc();});
 ['mrIn','mrOut'].forEach(id=>$(id).oninput=$(id).onchange=()=>{refreshRooms();calc();});
 ['mrPaid','mrAdults','mrKids'].forEach(id=>$(id).oninput=$(id).onchange=calc);
 refreshRooms();calc();
 $('manualResForm').onsubmit=async e=>{
   e.preventDefault();
   if(!validateRequired(e.target))return;
   const {paid,minimum,total,prob,ps}=calc();
   if(prob)return warn(prob.kind==='over'?`${prob.text} Add another room.`:prob.text);
   if(paid<minimum){warn(`Collect at least the ${money(minimum)} deposit before confirming.`);return;}
   if(paid>total)return warn(`Amount received is more than the ${money(total)} total.`);
   const form=e.target;form.dataset.rid=form.dataset.rid||API.newRequestId();
   // One room without a room number keeps the original single-room request.
   const roomsBody=ps.length===1&&!ps[0].roomNumber?{roomType:ps[0].roomType}:{rooms:ps.map(x=>x.roomNumber?x:{roomType:x.roomType})};
   const ok=await act(()=>API.post('/api/reservations',{
     guest:$('mrGuest').value.trim(),contact:$('mrContact').value.trim(),checkIn:$('mrIn').value,checkOut:$('mrOut').value,...roomsBody,
     adults:+$('mrAdults').value||1,kids:+$('mrKids').value||0,method:$('mrMethod').value,amount:paid,clientRequestId:form.dataset.rid
   }),{button:$('mrSubmit'),success:r=>`Reservation ${r.groupRef||r.ref}${r.groupSize>1?` (${r.groupSize} rooms)`:''} confirmed and payment recorded.`});
   if(ok)closeBackdrop('modalBackdrop');
 };
}

/* ============================================================
   ROOMS
   ============================================================ */
// Contextual flags derived from live stay / task / work-order data.
function roomFlags(r){
 const f=[];const money_ok=isRole('frontdesk','manager');
 if(r.stay){
   if(r.stay.checkOut===T)f.push(chip('Due out','warning'));
   if(r.stay.inspStatus==='pending')f.push(chip('Inspecting','warning',{dot:true}));
   if(r.stay.inspStatus==='done')f.push(chip('Inspected','info',{dot:true}));
   if(money_ok&&roomBal(r)>0)f.push(chip(`${money(roomBal(r))} due`,'neutral'));
 }else{
   const t=openTaskFor(r.n);
   if(t)f.push(t.status==='Ready for Inspection'?chip('Ready for inspection','info',{dot:true}):t.status==='In Progress'?chip('Cleaning now','warning',{dot:true}):chip(t.staff==='Unassigned'?'Unassigned':'To clean','neutral'));
   const k=openTicketFor(r.n);
   if(k&&r.status==='maintenance')f.push(chip(k.status,'danger'));
 }
 return f.join('');
}
function renderRooms(){
 const f=$('floorFilter').value,s=$('statusFilter').value;
 const q=($('roomSearch').value||'').trim().toLowerCase();
 const awaitingInsp=readyForInspection().length+roomsPendingInspection().length;
 $('roomStats').innerHTML=statStrip([
   {label:'Occupancy',value:occupancyRate()+'%',sub:`${roomCount('occupied')} of ${rooms.length} rooms`},
   {label:'Available now',value:roomCount('available'),sub:`${rooms.filter(r=>r.status==='available'&&r.type==='Standard').length} Standard · ${rooms.filter(r=>r.status==='available'&&r.type==='Family').length} Family`},
   {label:'Due out today',value:departuresToday().length,sub:'checking out'},
   {label:'Awaiting inspection',value:awaitingInsp,sub:`${roomsPendingInspection().length} checkout · ${readyForInspection().length} cleaning`,attn:awaitingInsp>0},
   {label:'Offline',value:roomCount('maintenance'),sub:'held by maintenance',attn:roomCount('maintenance')>0}
 ]);
 $('roomStatusSeg').innerHTML=segmented('statusFilter',[
   {value:'all',label:'All',count:rooms.length},
   ...['available','occupied','cleaning','maintenance'].map(k=>({value:k,label:ROOM_LABEL[k],count:roomCount(k),dot:'bg-'+k}))
 ],s,'rooms');
 const match=r=>(f==='all'||r.floor===f)&&(s==='all'||r.status===s)&&(!q||r.n.includes(q)||(r.stay&&r.stay.guest.toLowerCase().includes(q)));
 const floors=[...new Set(rooms.map(r=>r.floor))];
 const html=floors.map(fl=>{
   const inFloor=rooms.filter(r=>r.floor===fl);
   const shown=inFloor.filter(match);
   if(!shown.length)return '';
   return `<section class="floor"><div class="floor-head"><h2>Floor ${fl}</h2><span>${plural(inFloor.length,'room')} · ${inFloor.filter(r=>r.status==='available').length} available</span></div>
   <div class="room-grid">${shown.map(r=>`<button type="button" class="room-tile ${r.status}" data-open-room="${r.n}" aria-label="Room ${r.n}, ${r.type}, ${ROOM_LABEL[r.status]}${r.stay?`, guest ${esc(r.stay.guest)}`:''}">
     <div class="rt-top"><span class="rt-num">${r.n}</span>${roomChip(r.status)}</div>
     <span class="rt-type">${r.type} · sleeps ${ROOM_TYPES[r.type].cap}</span>
     ${r.stay?`<span class="rt-guest">${esc(r.stay.guest)}</span><span class="rt-type">Out ${fmtDay(r.stay.checkOut)}</span>`:`<span class="rt-note">${r.status==='available'?`${money(r.rate)} / night`:r.status==='cleaning'?'Being prepared':'Held by maintenance'}</span>`}
     <div class="rt-flags">${roomFlags(r)}</div>
   </button>`).join('')}</div></section>`;
 }).join('');
 $('roomGrid').innerHTML=html||`<div class="card">${empty('No rooms match these filters.','Clear the search or choose another status.',{icon:'search'})}</div>`;
 bindAll($('rooms'));
}
function openRoomDrawer(n){
 const r=rooms.find(x=>x.n===n);if(!r)return;
 const s=r.stay,role=currentUser.role;
 const task=openTaskFor(n),tk=openTicketFor(n);
 const inspTask=tasks.find(t=>t.room===n&&t.kind==='inspection'&&t.status!=='Completed');
 let body='';
 if(s){
   body+=`<section class="drawer-section"><h3>${icon('user','sm')}Current stay</h3>${kv([
     ['Guest',esc(s.guest),s.ref],['Guests',guestsText(s.adults,s.kids)],
     ['Checked in',fmtDay(s.checkIn)],['Checking out',fmtDay(s.checkOut),plural(nights(s.checkIn,s.checkOut),'night')],
     isRole('frontdesk','manager')&&['Room balance',`<span class="${roomBal(r)>0?'warn-text':'ok-text'}">${money(roomBal(r))}</span>`],
     isRole('frontdesk','manager')&&['Security deposit',money(s.deposit||0)],
     ['Checkout inspection',s.inspStatus==='pending'?'In progress':s.inspStatus==='done'?'Completed':'Not started','','full']
   ])}</section>`;
   if(role==='frontdesk'){
     const avail=rooms.filter(x=>x.status==='available');
     body+=`<section class="drawer-section"><h3>${icon('swap','sm')}Transfer guest</h3>
       ${avail.length?`<div class="input-group"><select id="transferTarget" aria-label="Transfer to room"><option value="">Choose an available room…</option>${avail.map(x=>`<option value="${x.n}">Room ${x.n} · ${x.type}</option>`).join('')}</select><button class="btn btn-secondary" type="button" data-transfer-from="${n}">Transfer</button></div><p class="field-hint mt-4">The guest's folio moves with them and Room ${n} is queued for turnover cleaning.</p>`:'<p class="text-3">No rooms are available for a transfer.</p>'}</section>`;
   }
 }else{
   body+=`<section class="drawer-section"><h3>${icon('bed','sm')}Room</h3>${kv([['Type',r.type,r.beds],['Sleeps',ROOM_TYPES[r.type].cap],['Rate',`${money(r.rate)} / night`],['Floor',r.floor]])}</section>`;
 }
 if(task)body+=`<section class="drawer-section"><h3>${icon('sparkle','sm')}Housekeeping</h3>${rows([['Task',esc(task.type)],['Housekeeper',esc(task.staff)],['Status',taskChip(task.status)],['Priority',prioTag(task.priority)]])}${task.inspection?`<div class="task-feedback ${task.inspection.result==='Approved'?'ok':'warn'} mt-4">${esc(task.inspection.result)} by ${esc(task.inspection.by)}${task.inspection.note?` — ${esc(task.inspection.note)}`:''}</div>`:''}</section>`;
 if(tk)body+=`<section class="drawer-section"><h3>${icon('tool','sm')}Maintenance</h3>${rows([['Issue',esc(tk.issue)],['Status',chip(tk.status,ticketTone(tk))],['Priority',prioTag(tk.priority)],['Technician',esc(tk.assignedTo)||'Not assigned'],tk.eta&&['ETA',fmtDT(tk.eta)]])}</section>`;
 const foot=[];
 if(role==='frontdesk'){
   if(s&&s.inspStatus!=='pending')foot.push(`<button class="btn btn-primary" data-checkout-room="${n}" type="button">${icon('door-out','sm')}${s.inspStatus==='done'?'Finish checkout':'Check out'}</button>`);
   if(r.status==='available')foot.push(`<button class="btn btn-primary" data-walkin-room="${n}" type="button">${icon('user-plus','sm')}Register walk-in here</button>`);
 }
 if(s&&s.inspStatus==='pending'&&isRole('housekeeper','supervisor'))foot.push(`<button class="btn btn-primary" data-inspect-room="${n}" type="button">${icon('clipboard','sm')}Start inspection</button>`);
 if(role==='supervisor'&&task&&task.status==='Ready for Inspection')foot.push(`<button class="btn btn-primary" data-inspect="${task.id}" type="button">Check cleaning</button>`);
 if(role==='supervisor'&&!s&&!task&&!inspTask&&['cleaning','available'].includes(r.status))foot.push(`<button class="btn btn-secondary" data-assign-room="${n}" type="button">${icon('plus','sm')}Assign task</button>`);
 if(role==='supervisor'&&task&&task.status!=='Completed')foot.push(`<button class="btn btn-secondary" data-reassign="${task.id}" type="button">${task.staff==='Unassigned'?'Assign housekeeper':'Reassign'}</button>`);
 if(role==='housekeeper'&&task&&task.staff===currentUser.name&&['Assigned','In Progress'].includes(task.status))foot.push(`<button class="btn btn-primary" data-task-advance="${task.id}" type="button">${task.status==='Assigned'?'Start cleaning':'Submit for inspection'}</button>`);
 if(role==='housekeeper')foot.push(`<button class="btn btn-secondary" data-report-room="${n}" type="button">${icon('flag','sm')}Report maintenance issue</button>`);
 if(role==='supervisor')foot.push(`<button class="btn btn-secondary" data-report-room="${n}" type="button">${icon('tool','sm')}Create maintenance ticket</button>`);
 if(tk&&can('maintenance'))foot.push(`<button class="btn btn-secondary" data-open-ticket="${tk.id}" type="button">View work order</button>`);
 openDrawer({eyebrow:`Floor ${r.floor} · ${r.type}`,title:`Room ${n}`,meta:roomChip(r.status)+roomFlags(r),body,foot:foot.join('')});
}
async function transferFromDrawer(from){
 const to=$('transferTarget').value;
 if(!to){warn('Choose the room to transfer the guest to.');$('transferTarget').focus();return;}
 const a=rooms.find(r=>r.n===from);
 const ok=await confirmDialog({title:`Transfer ${a.stay.guest}?`,body:`<p>Move the guest from <strong>Room ${from}</strong> to <strong>Room ${to}</strong>. Room ${from} will be marked for turnover cleaning.</p>`,confirmLabel:'Transfer guest'});
 if(!ok)return;
 closeDrawer();transferGuest(from,to);
}
async function transferGuest(from,to){
 if(!to)return;
 const a=rooms.find(r=>r.n===from);const g=a&&a.stay?a.stay.guest:'Guest';
 await act(()=>API.post(`/api/rooms/${encodeURIComponent(from)}/transfer`,{toRoom:to}),{success:`${g} transferred from Room ${from} to Room ${to}.`});
}

/* ============================================================
   FRONT DESK — guided check-in · walk-in · check-out
   ============================================================ */
let lastCheckinRef=null,lastCheckoutRoom=null;
const CHECKIN_ELIGIBLE=['Confirmed','Pending payment','Needs review'];
function refreshTransactionForms(){
 const eligible=bookings.filter(r=>CHECKIN_ELIGIBLE.includes(r.status));
 const prevRes=$('checkinReservation').value;
 $('checkinReservation').innerHTML=eligible.map(r=>`<option value="${r.ref}">${r.ref} · ${r.guest} · ${fmdSafe(r.checkIn)}${r.isGroup?` · ${r.members.length} rooms`:''}</option>`).join('')||'<option value="">No reservations awaiting check-in</option>';
 if(eligible.some(r=>r.ref===prevRes))$('checkinReservation').value=prevRes;
 const avail=rooms.filter(r=>r.status==='available');
 const prevRoom=$('checkinRoom').value;
 $('checkinRoom').innerHTML=avail.map(r=>`<option value="${r.n}">Room ${r.n} · ${r.type} · ${r.beds}</option>`).join('')||'<option value="">No rooms available</option>';
 if(avail.some(r=>r.n===prevRoom))$('checkinRoom').value=prevRoom;
 if($('checkinReservation').value===lastCheckinRef)renderCheckinRooms(currentRes(),true);
 refreshWalkinRooms();
 const inHouse=rooms.filter(r=>r.stay);
 const prevOut=$('checkoutGuest').value;
 $('checkoutGuest').innerHTML=inHouse.map(r=>{const s=r.stay.inspStatus;const tag=s==='pending'?' · inspecting':s==='done'?' · inspected':'';return `<option value="${r.n}">Room ${r.n} · ${r.stay.guest}${tag}</option>`;}).join('')||'<option value="">No in-house guests</option>';
 if(inHouse.some(r=>r.n===prevOut))$('checkoutGuest').value=prevOut;
 // A newly selected reservation picks up its guest count and best room.
 if($('checkinReservation').value!==lastCheckinRef)applyCheckinReservation();
 $('countCheckin').textContent=(arrivalsToday().length+overdueArrivals().length)||'';
 $('countCheckout').textContent=inHouse.filter(r=>r.stay.checkOut===T||r.stay.inspStatus!=='none').length||'';
 renderCheckinQueue();renderCheckoutQueue();
 updateCheckinSummary();updateWalkinSummary();updateCheckoutSummary();
}
const fmdSafe=s=>s?fmtDay(s):'';
/* Cancel a booking that has not checked in (front desk). The server records the
   reason, writes any refund to the ledger, and notifies the manager. */
async function cancelBooking(ref){
 const r=bookingOf(ref);if(!r)return warn('Select a reservation first.');
 if(!CHECKIN_ELIGIBLE.includes(r.status))return warn(`${r.guest} is no longer awaiting check-in.`);
 const paid=r.paid||0;
 const reasons=r.checkIn<T?['Guest did not arrive (no-show)','Guest cancelled','Duplicate booking','Booking entered by mistake','Other']:['Guest cancelled','Duplicate booking','Booking entered by mistake','Guest did not arrive (no-show)','Other'];
 const pending=confirmDialog({title:`Cancel booking ${r.ref}?`,
   body:`<p>${esc(r.guest)}’s booking${r.isGroup?` and all ${r.members.length} of its rooms`:''} will be cancelled and removed from the check-in queue. This cannot be undone.</p>
   ${rows([['Stay',`${fmtDay(r.checkIn)} – ${fmtDay(r.checkOut)} · ${roomsText(r)}`],['Amount paid',money(paid)]])}
   <label class="field mt-4"><span class="field-label">Reason</span><select id="cancelReason">${reasons.map(x=>`<option>${x}</option>`).join('')}</select></label>
   <label class="field mt-4" id="cancelOtherWrap" hidden><span class="field-label">Describe the reason</span><input id="cancelOther" maxlength="150" placeholder="e.g. Guest changed travel dates"></label>
   ${paid>0?`<div class="form-grid mt-4">
     <label class="field"><span class="field-label">Refund to guest <span class="field-hint">₱0 to ${money(paid)}</span></span><input id="cancelRefund" type="number" min="0" max="${paid}" step="50" value="0" inputmode="decimal"></label>
     <label class="field"><span class="field-label">Refund method</span><select id="cancelMethod"><option>Cash</option><option>Card</option><option>GCash</option><option>Maya</option><option>Bank transfer</option></select></label>
   </div><p class="field-hint mt-4">Any amount not refunded is kept by the hotel and noted on the booking.</p>`:''}`,
   confirmLabel:'Cancel booking',cancelLabel:'Keep booking',danger:true,focus:'cancelReason',
   validate:()=>{
     if($('cancelReason').value==='Other'&&($('cancelOther').value||'').trim().length<3){warn('Describe the reason for cancelling.');$('cancelOther').focus();return false;}
     if(paid>0){const v=$('cancelRefund').value.trim(),n=Number(v);
       if(v===''||!Number.isInteger(n)||n<0||n>paid){warn(`Enter a whole-peso refund from ₱0 to ${money(paid)}.`);$('cancelRefund').focus();return false;}}
     return true;
   }});
 $('cancelReason').onchange=()=>{const other=$('cancelReason').value==='Other';$('cancelOtherWrap').hidden=!other;if(other)$('cancelOther').focus();};
 if(!await pending)return;
 const sel=$('cancelReason').value;
 const reason=sel==='Other'?$('cancelOther').value.trim():sel;
 const refund=paid>0?Number($('cancelRefund').value):0;
 const body={reason,refund};if(refund>0)body.method=$('cancelMethod').value;
 const ok=await act(()=>API.post(`/api/reservations/${encodeURIComponent(r.ref)}/cancel`,body),
   {button:$('checkinCancelBtn'),success:`Booking ${r.ref} for ${r.guest} cancelled${refund>0?` · ${money(refund)} refunded`:''}.`});
 if(ok){lastCheckinRef=null;refreshTransactionForms();}
}
function renderCheckinQueue(){
 const q=($('checkinQueueSearch').value||'').trim().toLowerCase();
 const sel=$('checkinReservation').value;
 const eligible=bookings.filter(r=>CHECKIN_ELIGIBLE.includes(r.status)&&(!q||`${r.guest} ${r.ref} ${r.room}`.toLowerCase().includes(q)));
 const groups=[['Overdue',eligible.filter(r=>r.checkIn<T)],['Arriving today',eligible.filter(r=>r.checkIn===T)],['Upcoming',eligible.filter(r=>r.checkIn>T)]];
 $('checkinQueue').innerHTML=eligible.length?groups.filter(g=>g[1].length).map(([label,items])=>`<p class="queue-group">${label} · ${items.length}</p>`+items.map(r=>`<button type="button" class="queue-item${r.ref===sel?' active':''}" data-pick-checkin="${r.ref}" aria-pressed="${r.ref===sel}">
   <span class="li-lead">${resLead(r)!=='—'?resLead(r):initials(r.guest)}</span>
   <span class="qi-main"><span class="qi-title">${esc(r.guest)}${roomCount_(r)>1?` ${chip(`${r.members.length} rooms`,'info',{sm:true})}`:''}</span><span class="qi-sub">${r.ref} · ${r.checkIn<T?`<span class="warn-text">expected ${fmtDay(r.checkIn)} · ${lateText(r)}</span>`:fmtDay(r.checkIn)} · ${roomsText(r)}</span></span>
   ${resBal(r)>0?chip(money(resBal(r)),'warning',{sm:true}):chip('Paid','success',{sm:true})}
 </button>`).join('')).join(''):empty(q?'No matches.':'No reservations awaiting check-in.',q?'Try another name or reference.':'Imported and manual bookings appear here.',{compact:true,ok:!q});
 bindAll($('checkinQueue'));
}
function checkoutStage(r){const s=r.stay.inspStatus;return s==='done'?(depositMath(r.stay).extra>0?['Damage payment','danger']:['Ready to finish','info']):s==='pending'?['Inspecting','warning']:r.stay.checkOut===T?['Due out','neutral']:['In house','neutral'];}
function renderCheckoutQueue(){
 const q=($('checkoutQueueSearch').value||'').trim().toLowerCase();
 const sel=$('checkoutGuest').value;
 const inHouse=rooms.filter(r=>r.stay&&(!q||`${r.n} ${r.stay.guest}`.toLowerCase().includes(q)));
 const groups=[
   ['Ready to finish',inHouse.filter(r=>r.stay.inspStatus==='done')],
   ['Being inspected',inHouse.filter(r=>r.stay.inspStatus==='pending')],
   ['Due out today',inHouse.filter(r=>r.stay.inspStatus==='none'&&r.stay.checkOut===T)],
   ['Other in-house guests',inHouse.filter(r=>r.stay.inspStatus==='none'&&r.stay.checkOut!==T)]
 ];
 $('checkoutQueue').innerHTML=inHouse.length?groups.filter(g=>g[1].length).map(([label,items])=>`<p class="queue-group">${label} · ${items.length}</p>`+items.map(r=>{const [st,tone]=checkoutStage(r);return `<button type="button" class="queue-item${r.n===sel?' active':''}" data-pick-checkout="${r.n}" aria-pressed="${r.n===sel}">
   <span class="li-lead">${r.n}</span>
   <span class="qi-main"><span class="qi-title">${esc(r.stay.guest)}</span><span class="qi-sub">Out ${fmtDay(r.stay.checkOut)} · ${r.type}${r.stay.groupSize>1?` · room ${r.stay.groupIndex} of ${r.stay.groupSize}`:''}</span></span>
   ${chip(st,tone,{sm:true})}
 </button>`;}).join('')).join(''):empty(q?'No matches.':'No in-house guests.','',{compact:true});
 bindAll($('checkoutQueue'));
}
function selectCheckinReservation(ref){
 $('checkinReservation').value=ref;$('checkinPaid').value=0;
 applyCheckinReservation();renderCheckinQueue();updateCheckinSummary();
}
function selectCheckoutRoom(n){
 $('checkoutGuest').value=n;$('checkoutPaid').value=0;
 renderCheckoutQueue();updateCheckoutSummary();
}
// Room selects for a multi-room booking: the first room uses #checkinRoom,
// the others get one select each (any available room; capacity is checked).
const availRoomOptions=()=>rooms.filter(r=>r.status==='available').map(r=>`<option value="${r.n}">Room ${r.n} · ${r.type} · ${r.beds}</option>`).join('')||'<option value="">No rooms available</option>';
function renderCheckinRooms(r,keep){
 const box=$('checkinExtraRooms'),ms=r&&r.isGroup?r.members:[];
 const prev=Object.fromEntries([...box.querySelectorAll('select')].map(x=>[x.dataset.checkinMember,x.value]));
 $('checkinRoomText').textContent=ms.length?`Room 1 · ${ms[0].roomType} booked`:'Assign room';
 box.innerHTML=ms.slice(1).map((m,i)=>`<label><span>Room ${i+2} · ${m.roomType} booked</span><select data-checkin-member="${m.ref}">${availRoomOptions()}</select></label>`).join('');
 box.hidden=ms.length<2;
 box.querySelectorAll('select').forEach(x=>{
   if(keep&&prev[x.dataset.checkinMember]&&[...x.options].some(o=>o.value===prev[x.dataset.checkinMember]))x.value=prev[x.dataset.checkinMember];
   x.onchange=updateCheckinSummary;
 });
}
const checkinRoomSelects=()=>[$('checkinRoom'),...$('checkinExtraRooms').querySelectorAll('select')];
// When the reservation changes: carry over guest counts and preselect the
// reserved room (or the first available room of the booked type) for every room.
function applyCheckinReservation(){
 const r=currentRes();lastCheckinRef=$('checkinReservation').value;
 renderCheckinRooms(r,false);
 if(!r)return;
 $('checkinAdults').value=r.adults;$('checkinKids').value=r.kids;
 const sels=checkinRoomSelects(),taken=new Set();
 (r.isGroup?r.members:[r]).forEach((m,i)=>{
   const sel=sels[i];if(!sel)return;
   const opts=[...sel.options].map(o=>o.value);
   const reserved=opts.includes(m.room)&&!taken.has(m.room)?m.room:null;
   const fits=x=>x.status==='available'&&x.type===m.roomType&&!taken.has(x.n)&&opts.includes(x.n);
   // For a multi-room booking, prefer rooms no other booking holds for these dates.
   const sameType=(r.isGroup&&rooms.find(x=>fits(x)&&!heldByOther(x.n,r)))||rooms.find(fits);
   const pick=reserved||(sameType&&sameType.n);
   if(pick){sel.value=pick;taken.add(pick);}
 });
}
function currentRes(){return bookings.find(r=>r.ref===$('checkinReservation').value);}
// Is the room promised to another booking on overlapping dates?
function heldByOther(n,b){
 const mine=new Set((b.members||[b]).map(m=>m.ref));
 return reservations.some(o=>PRE_ARRIVAL.includes(o.status)&&o.room===n&&!mine.has(o.ref)&&o.checkIn<b.checkOut&&o.checkOut>b.checkIn);
}
function guestHead(name,subs,chips){
 return `<div class="guest-head"><span class="guest-avatar">${initials(name)}</span><div class="gh-main"><h2>${esc(name)}</h2><div class="gh-sub">${subs.filter(Boolean).map(s=>`<span>${s}</span>`).join('')}</div></div><div>${chips||''}</div></div>`;
}
function setPayBox(boxId,amountId,amount,o={}){
 const box=$(boxId);
 box.className=`pay-summary mt-4 ${o.tone||(amount>0?'due':'settled')}`;
 $(amountId).textContent=money(amount);
 $(amountId).className='';
}
function updateCheckinSummary(){
 const r=currentRes(),box=$('checkinSummary'),btn=$('checkinSubmitBtn');
 const form=$('checkinForm');
 if(!r){
   box.innerHTML=empty('No reservation selected.','Choose a guest from the list on the left.',{icon:'door-in'});
   form.style.display='none';return;
 }
 form.style.display='';
 const due=resBal(r),paid=+$('checkinPaid').value||0;
 const left=Math.max(0,due-paid);
 box.innerHTML=guestHead(r.guest,[`${icon('tag','xs')}<span class="ref">${r.ref}</span>`,`<span class="source-pill">${r.source}</span>`,`${icon('phone','xs')}${esc(r.contact)}`],statusBadge(r.status))
   +`<div class="facts">
     <div class="fact"><span>Stay</span><strong>${fmtDay(r.checkIn)} – ${fmtDay(r.checkOut)}</strong></div>
     <div class="fact"><span>Booked</span><strong>${r.isGroup?`${r.members.length} rooms`:r.roomType} · ${plural(nights(r.checkIn,r.checkOut),'night')}</strong></div>
     <div class="fact"><span>Total · paid</span><strong>${money(r.total)} · ${money(r.paid)}</strong></div>
     <div class="fact ${due>0?'due':'ok'}"><span>Balance due</span><strong>${money(due)}</strong></div>
   </div>`
   +(r.status==='Needs review'?`<div style="padding:0 20px 16px"><div class="callout warning">${icon('alert-circle','sm')}<span><strong>Needs review.</strong> Confirm the booking details with the guest before taking payment.</span></div></div>`:'')
   +(r.checkIn>T?`<div style="padding:0 20px 16px"><div class="callout info">${icon('info','sm')}<span>This booking arrives on <strong>${fmtDay(r.checkIn)}</strong>.</span></div></div>`:'')
   +(r.checkIn<T?`<div style="padding:0 20px 16px"><div class="callout warning">${icon('alert-circle','sm')}<span><strong>Overdue.</strong> This guest was expected on ${fmtDay(r.checkIn)} (${lateText(r)}). Check them in if they have arrived, or cancel the booking.</span></div></div>`:'');
 setPayBox('checkinPayBox','checkinBalance',left);
 $('checkinFill').disabled=due<=0;
 $('checkinFill').textContent=due>0?`Full balance ${money(due)}`:'No balance';
 if(r.isGroup){
   // Multi-room booking: every room needs its own available room, and the guests must fit them all.
   const ms=r.members,picked=checkinRoomSelects().map(x=>rooms.find(y=>y.n===x.value)||null);
   const nums=picked.filter(Boolean).map(x=>x.n),dup=nums.find((n,i)=>nums.indexOf(n)!==i);
   const adults=+$('checkinAdults').value||0,kids=+$('checkinKids').value||0;
   const prob=picked.every(Boolean)?capacityProblem(adults,kids,picked.map(x=>x.type)):null;
   const hint=[];
   if(!picked.every(Boolean))hint.push('<span class="warn-text">Not enough rooms are available — approve a cleaned room first.</span>');
   if(dup)hint.push(`<span class="warn-text">Room ${dup} is selected twice. Choose a different room.</span>`);
   picked.forEach((x,i)=>{if(x&&x.type!==ms[i].roomType)hint.push(`<span class="warn-text">Room ${i+1}: booked ${ms[i].roomType}; Room ${x.n} is ${x.type}.</span>`);});
   if(picked.every(Boolean)&&!dup)hint.push(prob?`<span class="warn-text">${prob.text}</span>`:`${nums.length} rooms sleep ${capOf(picked.map(x=>x.type))} · ${plural(adults+kids,'guest')}.`);
   $('checkinRoomHint').innerHTML=hint.join(' ');
   const list=nums.join(', ');
   if(!picked.every(Boolean)){btn.disabled=true;btn.textContent='Not enough rooms available';}
   else if(dup){btn.disabled=true;btn.textContent='Choose a different room';}
   else if(prob){btn.disabled=true;btn.textContent=prob.kind==='over'?'Guests exceed room capacity':'Each room needs an adult';}
   else if(left>0){btn.disabled=true;btn.textContent=`Collect ${money(left)} more to check in`;}
   else{btn.disabled=false;btn.textContent=paid>0?`Confirm ${money(paid)} payment & check in`:`Check in to Rooms ${list}`;}
   $('checkinFootNote').innerHTML=picked.every(Boolean)?`${icon('info','sm')}Rooms ${list} will be marked Occupied.`:'';
   return;
 }
 const room=rooms.find(x=>x.n===$('checkinRoom').value);
 // Room hint: type and capacity checks are advisory only.
 const hint=[];
 if(!room)hint.push('<span class="warn-text">No rooms are available — approve a cleaned room first.</span>');
 else{
   if(room.type!==r.roomType)hint.push(`<span class="warn-text">Booked ${r.roomType}; Room ${room.n} is ${room.type}.</span>`);
   else if(r.room===room.n)hint.push(`Room ${room.n} was reserved for this booking.`);
   const ppl=(+$('checkinAdults').value||0)+(+$('checkinKids').value||0);
   if(ppl>ROOM_TYPES[room.type].cap)hint.push(`<span class="warn-text">${ppl} guests exceed this room's capacity of ${ROOM_TYPES[room.type].cap}.</span>`);
 }
 $('checkinRoomHint').innerHTML=hint.join(' ');
 if(!room){btn.disabled=true;btn.textContent='No room available';}
 else if(left>0){btn.disabled=true;btn.textContent=`Collect ${money(left)} more to check in`;}
 else{btn.disabled=false;btn.textContent=paid>0?`Confirm ${money(paid)} payment & check in`:`Check in to Room ${room.n}`;}
 $('checkinFootNote').innerHTML=room?`${icon('info','sm')}Room ${room.n} will be marked Occupied.`:'';
}
// Walk-in rooms: the first row is #walkinType / #walkinRoom; "Add another room" adds rows.
function walkinRows(){
 return [{type:$('walkinType'),room:$('walkinRoom')},...[...$('walkinExtraRooms').querySelectorAll('[data-walkin-row]')].map(row=>({row,type:row.querySelector('[data-wtype]'),room:row.querySelector('[data-wroom]')}))];
}
function refreshWalkinRooms(){
 const rs=walkinRows(),chosen=[];
 // Earlier rows keep their room; a later row moves off a room already chosen above.
 rs.forEach(x=>{
   x.avail=rooms.filter(r=>r.status==='available'&&r.type===x.type.value);
   const prev=x.room.value,free=x.avail.filter(r=>!chosen.includes(r.n));
   chosen.push(free.some(r=>r.n===prev)?prev:(free[0]||{}).n||'');
 });
 rs.forEach((x,i)=>{
   const others=new Set(chosen.filter((n,j)=>j!==i&&n));
   x.room.innerHTML=x.avail.map(r=>`<option value="${r.n}"${others.has(r.n)?' disabled':''}>Room ${r.n} · ${r.beds}${others.has(r.n)?' · already selected':''}</option>`).join('')||`<option value="">No ${x.type.value} rooms available</option>`;
   x.room.value=chosen[i];
   if(x.row){x.row.querySelector('[data-wlabel]').textContent=`Room ${i+1} type`;x.row.querySelector('[data-wremove]').setAttribute('aria-label',`Remove room ${i+1}`);}
 });
 $('walkinTypeText').textContent=rs.length>1?'Room 1 type':'Room type';
 $('walkinAddRoom').disabled=rs.length>=MAX_ROOMS;
 $('walkinAddRoom').title=rs.length>=MAX_ROOMS?`A booking can hold up to ${MAX_ROOMS} rooms.`:'';
}
function addWalkinRoom(type){
 if(walkinRows().length>=MAX_ROOMS)return warn(`A booking can hold up to ${MAX_ROOMS} rooms.`);
 if(!type){const p=walkinCapacity();type=p.prob&&p.prob.kind==='over'?nextRoomType(p.prob.short):'Standard';}
 const row=document.createElement('div');row.className='form-grid cols-3 room-row';row.dataset.walkinRow='';
 row.innerHTML=`<label><span data-wlabel>Room type</span><select data-wtype>${Object.keys(ROOM_TYPES).map(t=>`<option value="${t}"${t===type?' selected':''}>${t} · ${ROOM_TYPES[t].beds}</option>`).join('')}</select></label>
   <label>Available room<select data-wroom></select></label>
   <div class="room-row-remove"><button type="button" class="btn btn-ghost btn-sm danger-text" data-wremove>${icon('x','sm')}Remove</button></div>`;
 $('walkinExtraRooms').appendChild(row);
 row.querySelector('[data-wtype]').onchange=()=>{refreshWalkinRooms();updateWalkinSummary();};
 row.querySelector('[data-wroom]').onchange=()=>{refreshWalkinRooms();updateWalkinSummary();};
 row.querySelector('[data-wremove]').onclick=()=>{row.remove();refreshWalkinRooms();updateWalkinSummary();$('walkinAddRoom').focus();};
 refreshWalkinRooms();updateWalkinSummary();row.querySelector('[data-wtype]').focus();
}
function clearWalkinRooms(){$('walkinExtraRooms').innerHTML='';}
// Selected rooms and whether the guests fit them.
function walkinCapacity(){
 const picked=walkinRows().map(x=>rooms.find(r=>r.n===x.room.value)||null);
 const adults=+$('walkinAdults').value||0,kids=+$('walkinKids').value||0;
 const ok=picked.every(Boolean),types=ok?picked.map(r=>r.type):walkinRows().map(x=>x.type.value);
 return {picked,ok,adults,kids,types,prob:capacityProblem(adults,kids,types)};
}
function updateWalkinSummary(){
 const {picked,ok,adults,kids,types,prob}=walkinCapacity();
 const n=+$('walkinNights').value||1,many=picked.length>1;
 const box=$('walkinRoomSummary'),btn=$('walkinSubmitBtn');
 const ppl=adults+kids,cap=capOf(types);
 $('walkinCapacityHint').innerHTML=`${many?`${picked.length} rooms · `:''}sleeps ${cap} · ${plural(ppl,'guest')}`;
 $('walkinCapacityHint').className=`field-hint${prob?' warn-text':''}`;
 const addLink=prob&&prob.kind==='over'&&picked.length<MAX_ROOMS?` <button type="button" class="link-btn" data-walkin-add>Add another room</button>`:'';
 const capWarn=prob?`<div class="callout warning mt-4">${icon('alert-circle','sm')}<div class="grow">${prob.text}${addLink}</div></div>`:'';
 if(!ok){
   const i=picked.findIndex(x=>!x);
   setHTML(box,many?`${empty(`No free ${types[i]} room for room ${i+1}.`,'Choose another room type for it, or remove it.',{icon:'bed'})}`:empty(`No ${$('walkinType').value} room is available.`,'Try the other room type, or wait for a room to pass inspection.',{icon:'bed'}));
   setPayBox('walkinPayBox','walkinBalance',0,{tone:''});btn.disabled=true;btn.textContent='No room available';$('walkinFill').disabled=true;$('walkinFootNote').innerHTML='';return;
 }
 const charges=picked.map(r=>r.rate*n),deposits=DEPOSIT*picked.length;
 const total=charges.reduce((a,c)=>a+c,0)+deposits,paid=+$('walkinPaid').value||0;
 const left=Math.max(0,total-paid);
 setPayBox('walkinPayBox','walkinBalance',left);
 $('walkinFill').disabled=false;$('walkinFill').textContent=`Full amount ${money(total)}`;
 if(!many){
   const r=picked[0];
   setHTML(box,`<div class="guest-head" style="padding:0 0 16px"><span class="li-lead" style="width:48px;height:48px;font-size:var(--fs-md)">${r.n}</span><div class="gh-main"><h2>Room ${r.n}</h2><div class="gh-sub"><span>${r.type} · ${r.beds}</span><span>Sleeps ${ROOM_TYPES[r.type].cap}</span></div></div>${roomChip(r.status)}</div>
   ${rows([[`Rate × nights`,`${money(r.rate)} × ${n}`],['Room charge',money(r.rate*n)],['Security deposit <small class="cell-sub">Refunded after the checkout inspection</small>',money(DEPOSIT)],['Total due now',money(total),'total']])}
   ${capWarn}`);
 }else{
   const split=prob?null:splitGuests(adults,kids,types);
   setHTML(box,`<div class="guest-head" style="padding:0 0 16px"><span class="li-lead" style="width:48px;height:48px;font-size:var(--fs-md)">${picked.length}</span><div class="gh-main"><h2>${picked.length} rooms</h2><div class="gh-sub"><span>${picked.map(r=>r.n).join(' · ')}</span><span>Sleeps ${cap}</span></div></div></div>
   ${rows([
     ...picked.map((r,i)=>[`Room ${r.n} · ${r.type} <small class="cell-sub">${money(r.rate)} × ${plural(n,'night')}${split?` · ${guestsText(split[i].adults,split[i].kids)}`:''}</small>`,money(charges[i])]),
     ['Room charges',money(charges.reduce((a,c)=>a+c,0))],
     [`Security deposits <small class="cell-sub">${money(DEPOSIT)} × ${picked.length} rooms · each refunded after that room's checkout inspection</small>`,money(deposits)],
     ['Total due now',money(total),'total']])}
   ${capWarn}`);
 }
 const add=box.querySelector('[data-walkin-add]');if(add)add.onclick=()=>addWalkinRoom();
 const list=picked.map(r=>r.n).join(', ');
 if(prob){btn.disabled=true;btn.textContent=prob.kind==='over'?`Add a room for ${plural(prob.short,'more guest')}`:'Each room needs an adult';}
 else if(left>0){btn.disabled=true;btn.textContent=`Collect ${money(left)} more to register`;}
 else{btn.disabled=false;btn.textContent=`Confirm payment & register`;}
 $('walkinFootNote').innerHTML=many?`${icon('info','sm')}Guests go straight into Rooms ${list}.`:`${icon('info','sm')}Guest goes straight into Room ${picked[0].n}.`;
}
// Deductions from a stay's incidents (missing items scale by qty).
// Waived incidents no longer count against the deposit (v12 fix).
const stayDeductions=s=>(s.incidents||[]).filter(i=>i.status!=='Waived').reduce((a,i)=>a+incidentCost(i),0);
// Security-deposit settlement math for a completed inspection.
function depositMath(s){
 const deposit=s.deposit||0, damages=stayDeductions(s);
 const applied=Math.min(deposit,damages);       // taken from the deposit
 const refund=Math.max(0,deposit-damages);       // returned to guest
 const extra=Math.max(0,damages-deposit);        // guest still owes
 return {deposit,damages,applied,refund,extra};
}
function depositBlock(m,title='Security deposit settlement'){
 const outcome=m.extra>0?`<div class="deposit-outcome owed"><span>Additional amount due from guest</span><strong>${money(m.extra)}</strong></div>`:m.refund>0?`<div class="deposit-outcome refund"><span>Deposit to refund</span><strong>${money(m.refund)}</strong></div>`:`<div class="deposit-outcome zero"><span>Deposit fully applied — nothing to refund</span><strong>${money(0)}</strong></div>`;
 return `<div class="deposit"><div class="deposit-head">${icon('shield','sm')}${title}</div>${rows([['Security deposit',money(m.deposit)],['Total damages / deductions',money(m.damages)],['Deducted from deposit',`− ${money(m.applied)}`]])}${outcome}</div>`;
}
function stepper(steps){return steps.map((s,i)=>`<li class="step ${s.state}" ${s.state==='current'||s.state==='waiting'?'aria-current="step"':''}><span class="step-dot">${s.state==='done'?icon('check'):i+1}</span>${s.label}</li>`).join('');}
function updateCheckoutSummary(){
 const r=rooms.find(x=>x.n===$('checkoutGuest').value);
 const box=$('guestActivitySummary'),stageBox=$('checkoutStageBox'),btn=$('checkoutSubmitBtn');
 const show=(id,on)=>{$(id).style.display=on?'':'none';};
 if(!r||!r.stay){
   $('checkoutHeader').innerHTML=`<div class="card-body">${empty('No guest selected.','Choose an in-house guest from the list on the left.',{icon:'door-out'})}</div>`;
   $('checkoutStepper').innerHTML='';stageBox.innerHTML='';box.innerHTML=empty('No folio to show.','',{compact:true});
   show('checkoutStepper',false);show('checkoutStageBox',false);show('checkoutPaySection',false);
   $('checkoutBalance').textContent=money(0);btn.disabled=true;btn.textContent='Start room inspection';$('checkoutFootNote').innerHTML='';return;
 }
 show('checkoutStepper',true);show('checkoutStageBox',true);show('checkoutPaySection',true);
 lastCheckoutRoom=r.n;
 const s=r.stay,roomBalance=roomBal(r),paidIn=+$('checkoutPaid').value||0;
 const reqs=guestRequests.filter(x=>x.room===r.n);
 const res=resFor(s.ref,r.n);
 $('checkoutHeader').innerHTML=guestHead(s.guest,[`${icon('bed','xs')}Room ${r.n} · ${r.type}`,`${icon('tag','xs')}<span class="ref">${s.ref}</span>`,s.groupSize>1?`${icon('grid','xs')}Room ${s.groupIndex} of ${s.groupSize} · booking ${s.groupRef}`:'',`${icon('calendar','xs')}${fmtDay(s.checkIn)} – ${fmtDay(s.checkOut)}`],res?statusBadge(res.status):'');
 box.innerHTML=`${rows([
   ...s.folio.map(f=>[esc(f[0]),money(f[1])]),
   ['Paid',`− ${money(s.paid)}`,'sub'],
   ['Room balance',`<span class="${roomBalance>0?'warn-text':'ok-text'}">${money(roomBalance)}</span>`,'total']
 ])}
 <div class="mt-4">${kv([['Guests',guestsText(s.adults,s.kids)],['Nights',nights(s.checkIn,s.checkOut)],['Security deposit',money(s.deposit||0)],['Guest requests',reqs.length?reqs.flatMap(x=>x.items.map(i=>`${esc(i.name)} ×${i.qty}`)).join(', '):'None']])}</div>`;

 const methodText=$('checkoutMethodText');
 if(s.inspStatus!=='done'){
   // ----- Step 1: before inspection -----
   const bal=roomBalance,due=Math.max(0,bal-paidIn);
   if(s.inspStatus==='pending'){
     $('checkoutStepper').innerHTML=stepper([{label:'Room balance',state:'done'},{label:'Room inspection',state:'waiting'},{label:'Deposit settlement',state:''},{label:'Checked out',state:''}]);
     const t=tasks.find(x=>x.room===r.n&&x.kind==='inspection'&&x.status!=='Completed');
     stageBox.innerHTML=`<div class="callout warning">${icon('clock','sm')}<div class="grow"><strong>Room ${r.n} is with housekeeping for inspection.</strong><br>Checkout can be completed once the inspection is submitted${t?` · requested ${fmtTime(t.assignedAt)}`:''}.</div></div>${s.checkoutNote?`<p class="field-hint mt-4">Desk note: “${esc(s.checkoutNote)}”</p>`:''}`;
     show('checkoutPaySection',false);
     btn.textContent='Awaiting inspection';btn.disabled=true;
     $('checkoutFootNote').innerHTML=`${icon('info','sm')}You'll be notified when the inspection is submitted.`;
   }else{
     $('checkoutStepper').innerHTML=stepper([{label:'Room balance',state:'current'},{label:'Room inspection',state:''},{label:'Deposit settlement',state:''},{label:'Checked out',state:''}]);
     stageBox.innerHTML=`<div class="callout info">${icon('info','sm')}<span>Settle any outstanding room balance, then send the room to housekeeping for a checkout inspection. The guest can be checked out once the inspection is submitted.</span></div>`;
     $('checkoutPayTitle').textContent=bal>0?'Settle room balance':'Room balance';
     methodText.textContent='Payment method';
     show('checkoutMethodLabel',bal>0);show('checkoutPaidLabel',bal>0);show('checkoutNotesLabel',true);
     $('checkoutBalanceLabel').textContent=bal>0?'Room balance left to settle':'No room balance outstanding';
     setPayBox('checkoutPayBox','checkoutBalance',due);
     $('checkoutFill').textContent=`Full balance ${money(bal)}`;$('checkoutFill').dataset.amount=bal;
     if(due>0){btn.disabled=true;btn.textContent=`Collect ${money(due)} to start inspection`;}
     else{btn.disabled=false;btn.textContent=bal>0?'Settle balance & start inspection':'Start room inspection';}
     $('checkoutFootNote').innerHTML=`${icon('info','sm')}Housekeeping will be asked to inspect Room ${r.n}.`;
   }
 }else{
   // ----- Step 2: inspection complete, settle deposit -----
   const m=depositMath(s);
   $('checkoutStepper').innerHTML=stepper([{label:'Room balance',state:'done'},{label:'Room inspection',state:'done'},{label:'Deposit settlement',state:m.extra>0?'waiting':'current'},{label:'Checked out',state:''}]);
   const findings=s.incidents||[];
   stageBox.innerHTML=`<div class="callout ${m.damages>0?'warning':'success'}">${icon(m.damages>0?'alert-circle':'check-circle','sm')}<div class="grow"><strong>${m.damages>0?'Damages found during inspection':'No issues found'}</strong> · inspected by ${esc(s.inspBy||'Housekeeping')}
     ${findings.length?`<ul class="finding-list mt-4">${findings.map(i=>`<li><span>${esc(i.item)} · ${i.category}${i.category==='Missing Item'?` ×${i.qty}`:''}${i.status==='Waived'?' · <em>waived</em>':''}</span><span>${money(incidentCost(i))}</span></li>`).join('')}</ul>`:'<p style="margin-top:4px">The room passed inspection with no damages or missing items.</p>'}
     ${s.inspRemarks?`<p class="field-hint" style="margin-top:6px">Remarks: “${esc(s.inspRemarks)}”</p>`:''}</div></div>
   <div class="mt-4">${depositBlock(m)}</div>`;
   show('checkoutNotesLabel',false);
   const owed=Math.max(0,m.extra-paidIn);
   if(m.extra>0){
     $('checkoutPayTitle').textContent='Collect additional charges';methodText.textContent='Payment method';
     show('checkoutMethodLabel',true);show('checkoutPaidLabel',true);
     $('checkoutBalanceLabel').textContent='Additional charges left to collect';
     setPayBox('checkoutPayBox','checkoutBalance',owed);
     $('checkoutFill').textContent=`Full amount ${money(m.extra)}`;$('checkoutFill').dataset.amount=m.extra;
   }else if(m.refund>0){
     $('checkoutPayTitle').textContent='Refund deposit';methodText.textContent='Refund method';
     show('checkoutMethodLabel',true);show('checkoutPaidLabel',false);
     $('checkoutBalanceLabel').textContent='Deposit to return to the guest';
     setPayBox('checkoutPayBox','checkoutBalance',m.refund,{tone:'settled'});
   }else{
     $('checkoutPayTitle').textContent='Deposit settlement';
     show('checkoutMethodLabel',false);show('checkoutPaidLabel',false);
     $('checkoutBalanceLabel').textContent='Deposit fully applied to damages';
     setPayBox('checkoutPayBox','checkoutBalance',0);
   }
   if(owed>0){btn.disabled=true;btn.textContent=`Collect ${money(owed)} to complete checkout`;}
   else{btn.disabled=false;btn.textContent=m.extra>0?'Collect charges & complete checkout':(m.refund>0?`Refund ${money(m.refund)} & complete checkout`:'Complete checkout');}
   $('checkoutFootNote').innerHTML=`${icon('info','sm')}Room ${r.n} will be marked for cleaning.`;
 }
}
function wireTransactionForms(){
 $('checkinReservation').onchange=()=>{$('checkinPaid').value=0;applyCheckinReservation();updateCheckinSummary();};
 $('checkinPaid').oninput=updateCheckinSummary;
 ['checkinRoom','checkinAdults','checkinKids'].forEach(id=>$(id).oninput=$(id).onchange=updateCheckinSummary);
 $('checkinFill').onclick=()=>{const r=currentRes();if(r){$('checkinPaid').value=resBal(r);updateCheckinSummary();}};
 $('checkinQueueSearch').oninput=renderCheckinQueue;
 $('walkinType').onchange=()=>{refreshWalkinRooms();updateWalkinSummary();};
 ['walkinRoom','walkinNights','walkinPaid','walkinAdults','walkinKids'].forEach(id=>$(id).oninput=$(id).onchange=updateWalkinSummary);
 $('walkinRoom').onchange=()=>{refreshWalkinRooms();updateWalkinSummary();};
 $('walkinFill').onclick=()=>{const c=walkinCapacity();if(c.ok){$('walkinPaid').value=c.picked.reduce((a,r)=>a+r.rate*(+$('walkinNights').value||1)+DEPOSIT,0);updateWalkinSummary();}};
 $('walkinAddRoom').onclick=()=>addWalkinRoom();
 $('checkoutGuest').onchange=()=>{$('checkoutPaid').value=0;updateCheckoutSummary();};
 $('checkoutPaid').oninput=updateCheckoutSummary;
 $('checkoutFill').onclick=()=>{$('checkoutPaid').value=+$('checkoutFill').dataset.amount||0;updateCheckoutSummary();};
 $('checkoutQueueSearch').oninput=renderCheckoutQueue;

 $('checkinCancelBtn').onclick=()=>{const r=currentRes();if(r)cancelBooking(r.ref);else warn('Select a reservation first.');};
 $('checkinForm').onsubmit=async e=>{
   e.preventDefault();
   const r=currentRes();if(!r)return warn('Select a reservation first.');
   const due=resBal(r),paid=+$('checkinPaid').value||0;
   if(paid<due)return warn(`Outstanding balance of ${money(due-paid)} must be settled first.`);
   const adults=+$('checkinAdults').value||1,kids=+$('checkinKids').value||0;
   if(r.isGroup){
     // Every room of the booking is checked in together, each into its own room.
     const sels=checkinRoomSelects(),picks=r.members.map((m,i)=>({ref:m.ref,roomNumber:sels[i]?sels[i].value:''}));
     if(picks.some(p=>!p.roomNumber))return warn('Assign an available room to every room in this booking.');
     const nums=picks.map(p=>p.roomNumber),dup=nums.find((n,i)=>nums.indexOf(n)!==i);
     if(dup)return warn(`Room ${dup} is selected twice. Choose a different room.`);
     const prob=capacityProblem(adults,kids,nums.map(n=>(rooms.find(x=>x.n===n)||{}).type));
     if(prob)return warn(prob.text);
     const ok=await act(()=>API.post(`/api/reservations/${encodeURIComponent(r.ref)}/check-in`,{rooms:picks,adults,kids,method:$('checkinMethod').value,amount:paid}),
       {button:$('checkinSubmitBtn'),success:`${r.guest} checked into Rooms ${nums.join(', ')}.`});
     if(ok){$('checkinPaid').value=0;lastCheckinRef=null;refreshTransactionForms();}
     return;
   }
   const roomNo=$('checkinRoom').value;
   if(!roomNo)return warn('Select an available room.');
   const ok=await act(()=>API.post(`/api/reservations/${encodeURIComponent(r.ref)}/check-in`,{
     roomNumber:roomNo,adults,kids,method:$('checkinMethod').value,amount:paid
   }),{button:$('checkinSubmitBtn'),success:`${r.guest} checked into Room ${roomNo}.`});
   if(ok){$('checkinPaid').value=0;lastCheckinRef=null;refreshTransactionForms();}
 };
 $('walkinForm').onsubmit=async e=>{
   e.preventDefault();
   if(!validateRequired(e.target))return;
   const c=walkinCapacity();
   if(!c.ok)return warn('No room available for that type.');
   const nums=c.picked.map(r=>r.n),dup=nums.find((n,i)=>nums.indexOf(n)!==i);
   if(dup)return warn(`Room ${dup} is selected twice. Choose a different room.`);
   if(c.prob)return warn(c.prob.kind==='over'?`${c.prob.text} Add another room.`:c.prob.text);
   const n=+$('walkinNights').value||1,total=c.picked.reduce((a,r)=>a+r.rate*n+DEPOSIT,0),paid=+$('walkinPaid').value||0;
   if(paid<total)return warn(`${c.picked.length>1?'Room charges and deposits':'Room charge and deposit'} (${money(total)}) must be settled first.`);
   const form=e.target;form.dataset.rid=form.dataset.rid||API.newRequestId();
   const g=$('walkinGuest').value.trim();
   // One room keeps the original single-room request.
   const roomsBody=c.picked.length===1?{roomType:c.picked[0].type,roomNumber:c.picked[0].n}:{rooms:c.picked.map(r=>({roomType:r.type,roomNumber:r.n}))};
   const ok=await act(()=>API.post('/api/reservations/walk-in',{
     guest:g,contact:$('walkinContact').value.trim(),adults:c.adults||1,kids:c.kids,
     ...roomsBody,nights:n,method:$('walkinMethod').value,amount:paid,clientRequestId:form.dataset.rid
   }),{button:$('walkinSubmitBtn'),success:r=>c.picked.length>1?`${g} registered into Rooms ${nums.join(', ')} (${r.groupRef||r.ref}).`:`${g} registered into Room ${nums[0]} (${r.ref}).`});
   if(ok){form.reset();delete form.dataset.rid;clearValidation(form);clearWalkinRooms();$('walkinNights').value=1;$('walkinPaid').value=0;refreshWalkinRooms();updateWalkinSummary();}
 };
 $('checkoutForm').onsubmit=async e=>{
   e.preventDefault();
   const room=rooms.find(x=>x.n===$('checkoutGuest').value);
   if(!room||!room.stay)return warn('Select an in-house guest.');
   const s=room.stay,g=s.guest,paid=+$('checkoutPaid').value||0,ref=encodeURIComponent(s.ref);
   if(s.inspStatus==='pending')return warn(`Room ${room.n} is still being inspected by housekeeping.`);
   if(s.inspStatus!=='done'){
     // Step 1: settle the room balance, then send the room for inspection.
     const bal=roomBal(room);
     if(paid<bal)return warn(`Room balance of ${money(bal-paid)} must be settled before inspection.`);
     const ok=await act(()=>API.post(`/api/reservations/${ref}/checkout/start`,{method:$('checkoutMethod').value,amount:paid,note:$('checkoutNotes').value.trim()}),
       {button:$('checkoutSubmitBtn'),success:`Room ${room.n} sent to housekeeping for a checkout inspection.`});
     if(ok){$('checkoutPaid').value=0;$('checkoutNotes').value='';updateCheckoutSummary();}
     return;
   }
   // Step 2: inspection done — the server settles the deposit and completes checkout.
   const m=depositMath(s);
   if(Math.max(0,m.extra-paid)>0)return warn(`Additional charges of ${money(m.extra-paid)} must be settled to complete checkout.`);
   const out=await act(()=>API.post(`/api/reservations/${ref}/checkout/complete`,{method:$('checkoutMethod').value,amount:m.extra>0?paid:0}),
     {button:$('checkoutSubmitBtn'),success:d=>{const x=d.settlement;return `${g} checked out — ${x.refund>0?`refunded ${money(x.refund)} deposit`:x.extra>0?`collected ${money(x.extra)} in damages`:'deposit fully applied'}. Room ${room.n} is now Dirty for cleaning.`;}});
   if(out){$('checkoutPaid').value=0;updateCheckoutSummary();}
 };
}

/* ============================================================
   HOUSEKEEPING — Assigned → In Progress → Ready for Inspection → Completed
   ============================================================ */
function taskActions(t,size='btn-sm'){
 const r=currentUser.role;
 // Checkout-inspection tasks open the inspection form directly (for HK & supervisor).
 if(t.kind==='inspection'){
   if(['housekeeper','supervisor'].includes(r)&&t.status!=='Completed'){
     const room=rooms.find(x=>x.n===t.room);
     if(room&&room.stay)return `<button class="btn btn-primary ${size}" data-inspect-room="${t.room}" type="button">${icon('clipboard','sm')}Inspect room</button>`;
   }
   return `<span class="await-note ${t.status==='Completed'?'ok-text':''}">${icon(t.status==='Completed'?'check-circle':'clipboard','sm')}${t.status==='Completed'?'Inspected':'Checkout inspection'}</span>`;
 }
 if(r==='housekeeper'&&t.staff===currentUser.name){
   if(t.status==='Assigned')return `<button class="btn btn-primary ${size}" data-task-advance="${t.id}" type="button">${icon('sparkle','sm')}Start cleaning</button>`;
   if(t.status==='In Progress')return `<button class="btn btn-primary ${size}" data-task-advance="${t.id}" type="button">${icon('check','sm')}Submit for inspection</button>`;
   if(t.status==='Ready for Inspection')return `<span class="await-note">${icon('clock','sm')}Waiting for supervisor</span>`;
   return `<span class="await-note ok-text">${icon('check-circle','sm')}Approved</span>`;
 }
 if(r==='supervisor'){
   let out='';
   if(t.status==='Ready for Inspection')out+=`<button class="btn btn-primary ${size}" data-inspect="${t.id}" type="button">Check cleaning</button>`;
   if(t.status!=='Completed')out+=`<button class="btn btn-secondary ${size}" data-reassign="${t.id}" type="button">${t.staff==='Unassigned'?'Assign':'Reassign'}</button>`;
   return out||`<span class="await-note ok-text">${icon('check-circle','sm')}Approved</span>`;
 }
 return `<span class="await-note">${t.status}</span>`;
}
function taskFeedback(t){return t.inspection?`<div class="task-feedback ${t.inspection.result==='Approved'||t.inspection.result==='No issues found'?'ok':'warn'}">${esc(t.inspection.result)} by ${esc(t.inspection.by)}${t.inspection.note?` — ${esc(t.inspection.note)}`:''}</div>`:'';}
// Room-by-room row used on the housekeeper's dashboard and task page (touch friendly).
function myTaskRow(t){
 return `<div class="my-task${t.reworked&&t.status==='In Progress'?' returned':''}">
   <span class="li-lead">${t.room}</span>
   <div style="min-width:0"><div class="task-top" style="justify-content:flex-start;flex-wrap:wrap"><strong>${esc(t.type)}</strong>${taskChip(t.status)}${/high|urgent/i.test(t.priority)?prioTag(t.priority):''}</div>
     <p class="task-note" style="margin-top:4px">${esc(t.note||'No special instructions.')}</p>
     ${t.status==='In Progress'&&t.inspection?taskFeedback(t):''}</div>
   <div class="mt-actions">${taskActions(t,'btn-lg')}</div>
   ${t.status==='In Progress'?`<details class="checks-ref"><summary>${icon('clipboard','sm')}What the supervisor will check</summary><ul>${INSPECT_CHECKS.map(c=>`<li>${icon('check','xs')}${c}</li>`).join('')}</ul></details>`:''}
 </div>`;
}
function taskCard(t){
 return `<article class="task${t.reworked&&t.status==='In Progress'?' returned':''}">
   <div class="task-top"><span class="task-room">Room ${t.room}</span>${prioTag(t.priority)}</div>
   <div class="task-type">${esc(t.type)}</div>
   ${t.note?`<p class="task-note">${esc(t.note)}</p>`:''}
   <div class="task-meta"><span class="avatar sm">${t.staff==='Unassigned'?'?':initials(t.staff)}</span>${t.staff==='Unassigned'?'<span class="warn-text">Unassigned</span>':esc(t.staff)}</div>
   ${taskFeedback(t)}
   <div class="task-actions">${taskActions(t)}</div>
 </article>`;
}
function renderTasks(){
 const isHk=currentUser.role==='housekeeper';
 setPageSubtitle('housekeeping',isHk?`Your assigned rooms, ${firstName(currentUser.name)}. Move each one through the workflow as you go.`:'Cleaning tasks, from assignment to the supervisor\'s cleaning check. Only the supervisor can approve a room.');
 // Checkout inspections live on the Checkout Inspections page; this page is cleaning only.
 const visible=(isHk?myTasks():tasks).filter(t=>t.kind!=='inspection');
 const hint={Assigned:'not started','In Progress':'being cleaned','Ready for Inspection':'awaiting approval',Completed:'approved'};
 const label={Assigned:'Assigned','In Progress':'In progress','Ready for Inspection':'Ready for inspection',Completed:'Completed'};
 $('hkStats').innerHTML=`<div class="pipeline">${TASK_FLOW.map(s=>{const n=visible.filter(t=>t.status===s).length;return `<div class="pipe${s==='Ready for Inspection'&&n&&currentUser.role==='supervisor'?' attn':''}"><span class="pipe-label">${label[s]}</span><span class="pipe-value">${n}</span><span class="pipe-sub">${hint[s]}</span></div>`;}).join('')}</div>`;
 $('workloadPanel').innerHTML=currentUser.role==='supervisor'||currentUser.role==='manager'
   ? `<div style="margin-bottom:16px">${card('Team workload','Assign new rooms to whoever has the lightest load',workloadBars(),currentUser.role==='supervisor'?`<button class="btn btn-secondary btn-sm" data-dash-assign="1" type="button">${icon('plus','sm')}Assign</button>`:'',{icon:'users'})}</div>`
   :'';
 // Pointer to checkout inspections waiting elsewhere, so nobody misses them.
 const waitingCheckout=can('inspection')?inspectionRooms().length:0;
 const checkoutNote=waitingCheckout?`<div class="callout info" style="margin-bottom:16px;align-items:center">${icon('clipboard','sm')}<span class="grow">${plural(waitingCheckout,'guest')} checking out ${waitingCheckout===1?'needs':'need'} a room inspection. Checkout inspections are on their own page.</span><button class="btn btn-secondary btn-sm" data-go="inspection" type="button">Open Checkout Inspections</button></div>`:'';
 if(isHk){
   const groups=[['Assigned','To do'],['In Progress','In progress'],['Ready for Inspection','Waiting for inspection'],['Completed','Approved']];
   $('housekeepingBoard').innerHTML=checkoutNote+(visible.length?groups.map(([s,l])=>{const items=visible.filter(t=>t.status===s);if(!items.length)return '';return `<h2 class="section-title">${l} <span class="card-count">${items.length}</span></h2><div class="my-tasks">${items.map(myTaskRow).join('')}</div>`;}).join(''):`<div class="card">${empty('No rooms assigned to you yet.','Your supervisor assigns rooms after checkouts.',{icon:'sparkle'})}</div>`);
 }else{
   $('housekeepingBoard').innerHTML=checkoutNote+`<div class="board">${TASK_FLOW.map(col=>{
     const items=visible.filter(t=>t.status===col);
     return `<section class="board-col" aria-label="${label[col]}"><div class="board-col-head"><h2>${taskChip(col)}</h2><span class="card-count">${items.length}</span></div>${items.map(taskCard).join('')||`<div class="board-empty">No rooms here.</div>`}</section>`;
   }).join('')}</div>`;
 }
 bindAll($('housekeeping'));
}
function bindTaskActions(){bindAll();}
async function advanceTask(id,btn){
 const t=tasks.find(x=>x.id===id);if(!t)return;
 const step=t.status==='Assigned'?'start':t.status==='In Progress'?'submit':null;
 if(!step)return;
 if(step==='submit')return openSubmitTask(id);
 const ok=await act(()=>API.post(`/api/housekeeping/tasks/${encodeURIComponent(id)}/${step}`),
   {button:btn,success:step==='start'?`Room ${t.room} marked as currently cleaning.`:`Room ${t.room} submitted for inspection.`});
 if(ok)closeDrawer();
}
// Housekeeper: submit a cleaning task for inspection. If something is damaged or
// broken, each item becomes a maintenance work order in the same request; the
// room comes from the task and the reporter from the session.
const DAMAGE_CATS=['Plumbing','Air-conditioning','Electrical','Furniture / Fixture','Appliance','Other'];
// Damage rows are shared by the housekeeper's submit dialog (damageItems) and the
// supervisor's inspection (inspectDamageItems). Same fields, same validation.
const DAMAGE_UI={submit:{box:'damageItems',add:'damageAddBtn',radio:'submitDamage'},inspect:{box:'inspectDamageItems',add:'inspectDamageAddBtn',radio:'inspectDamage'},
 checkout:{box:'roomInspectDamageItems',add:'roomInspectDamageAddBtn',radio:'roomInspectDamage',charge:true}};
// The room a damage form is about: the task's room, or the room being checked out.
function damageRoom(kind){
 if(kind==='checkout')return $('roomInspectForm').dataset.room;
 const t=tasks.find(x=>x.id===$(kind==='submit'?'submitTaskId':'inspectTaskId').value);return t?t.room:'';
}
function addDamageRow(kind='submit'){
 const ui=DAMAGE_UI[kind],box=$(ui.box);if(box.children.length>=5)return null;
 // If the room already has open work orders, staff can say this is the same problem;
 // the report is then added to that work order instead of opening a new one.
 const open=openTicketsForRoom(damageRoom(kind));
 const el=document.createElement('div');el.className='damage-item';
 el.innerHTML=`<div class="damage-item-head"><span><span class="dmg-n"></span><span class="dmg-for"></span></span><button type="button" class="btn btn-ghost btn-sm dmg-remove">${icon('x','sm')}Remove</button></div>
   <div class="form-grid">
     ${open.length?`<label class="full">Already reported? <span class="field-hint">Choose the open work order if it's the same problem</span><select class="dmg-existing"><option value="">No — this is a new problem</option>${open.map(t=>`<option value="${t.id}">Same problem as ${esc(t.ticketNo||'work order')} · ${esc(t.issue)}</option>`).join('')}</select></label>`:''}
     <label>Damaged item or equipment<input class="dmg-item" maxlength="80" placeholder="e.g. Bathroom faucet" autocomplete="off"></label>
     <label>Issue category<select class="dmg-cat">${DAMAGE_CATS.map(c=>`<option>${c}</option>`).join('')}</select></label>
     <label class="full">What is wrong?<textarea class="dmg-desc" maxlength="1000" placeholder="e.g. Loose bathroom faucet requiring maintenance assessment."></textarea></label>
     <label>Urgency <span class="field-hint">Your suggestion</span><select class="dmg-pr"><option value="">Let the supervisor decide</option><option>High</option><option>Medium</option><option>Low</option></select></label>
     <label>Notes <span class="field-hint">Optional</span><input class="dmg-notes" maxlength="500" autocomplete="off"></label>
     ${ui.charge?`<label class="full">Charge the guest <span class="field-hint">Leave ₱0 if the guest didn't cause it</span><div class="input-prefix"><span>₱</span><input type="number" min="0" step="50" class="dmg-charge" value="0" inputmode="numeric"></div></label>`:''}
   </div>`;
 const ex=el.querySelector('.dmg-existing');
 if(ex)ex.onchange=()=>{const t=tickets.find(x=>x.id===ex.value);if(!t)return;
   const it=el.querySelector('.dmg-item');if(!it.value.trim())it.value=(t.item||t.issue||'').slice(0,80);
   el.querySelector('.dmg-cat').value=t.category;};
 el.querySelector('.dmg-remove').onclick=()=>{const check=el.dataset.check;el.remove();numberDamageRows(kind);if(check)repairRowRemoved(kind,check);if(ui.charge)updateDepositSettlement();};
 box.appendChild(el);numberDamageRows(kind);
 return el;
}
function numberDamageRows(kind='submit'){
 const ui=DAMAGE_UI[kind],rowsEl=[...$(ui.box).children];
 rowsEl.forEach((r,i)=>{r.querySelector('.dmg-n').textContent=`Item ${i+1}`;r.querySelector('.dmg-remove').hidden=rowsEl.length===1;});
 $(ui.add).hidden=$(ui.box).hidden||rowsEl.length>=5;
}
// Show or hide the rows to match the Yes/No choice; returns whether damage is being reported.
function syncDamageChoice(kind){
 const ui=DAMAGE_UI[kind];
 const radios=[...document.querySelectorAll(`input[name=${ui.radio}]`)];
 radios.forEach(r=>r.closest('label').classList.toggle('is-on',r.checked));
 const on=(radios.find(r=>r.checked)||{}).value==='yes';
 $(ui.box).hidden=!on;
 if(on&&!$(ui.box).children.length)addDamageRow(kind);
 numberDamageRows(kind);
 if(on)setTimeout(()=>{const f=$(ui.box).querySelector('.dmg-item');f&&!f.value&&f.focus();},40);
 return on;
}
function resetDamage(kind){
 const ui=DAMAGE_UI[kind];
 document.querySelector(`input[name=${ui.radio}][value=no]`).checked=true;
 $(ui.box).innerHTML='';syncDamageChoice(kind);
}
// Read and validate the rows; returns the list, or null after warning about the first problem.
function collectDamages(kind){
 const out=[];
 for(const row of $(DAMAGE_UI[kind].box).querySelectorAll('.damage-item')){
   const item=row.querySelector('.dmg-item').value.trim(),desc=row.querySelector('.dmg-desc').value.trim();
   if(item.length<2){warn('Name the damaged item or equipment.');row.querySelector('.dmg-item').focus();return null;}
   if(desc.length<5){warn(`Describe what is wrong with the ${item.toLowerCase()} in a few words.`);row.querySelector('.dmg-desc').focus();return null;}
   const d={item,category:row.querySelector('.dmg-cat').value,description:desc};
   const pr=row.querySelector('.dmg-pr').value,notes=row.querySelector('.dmg-notes').value.trim();
   if(pr)d.priority=pr;if(notes)d.notes=notes;
   const ch=row.querySelector('.dmg-charge');if(ch)d.charge=Math.max(0,Math.round(+ch.value)||0);
   const ex=row.querySelector('.dmg-existing');if(ex&&ex.value)d.existingTicketId=ex.value;
   if(row.dataset.check)d.check=row.dataset.check;
   out.push(d);
 }
 if(!out.length){warn('Add the damaged item, or choose “No, nothing to report”.');return null;}
 return out;
}
/* Unticked equipment / damage checks (cleaning and checkout inspections).
   Unticking one never sends anything to maintenance by itself: staff say whether
   it needs repair. "Report to maintenance" adds a damage row for that check (the
   work order is created when the form is sent); "No repair needed" is recorded
   on the inspection. The server applies the same rule. */
const REPAIR_UI={inspect:{cls:'inspect-check',list:'cleaning',checks:()=>INSPECT_CHECKS},checkout:{cls:'ri-check',list:'checkout',checks:()=>CHECKOUT_INSPECT_CHECKS}};
let repairState={inspect:{},checkout:{}}; // per form: check label → 'report' | 'none'
const isRepairCheck=(kind,label)=>Object.prototype.hasOwnProperty.call(REPAIR_CHECKS[REPAIR_UI[kind].list]||{},label);
const repairAskHtml=(kind,label,i)=>isRepairCheck(kind,label)?`<div class="repair-ask hidden" data-kind="${kind}" data-ask="${i}" role="group" aria-label="${esc(label)}: does it need repair?"></div>`:'';
const damageYes=kind=>(document.querySelector(`input[name=${DAMAGE_UI[kind].radio}]:checked`)||{}).value==='yes';
function renderRepairAsk(kind,i,show=true){
 const label=REPAIR_UI[kind].checks()[i],box=document.querySelector(`.repair-ask[data-kind="${kind}"][data-ask="${i}"]`);if(!box)return;
 if(!show){box.classList.add('hidden');box.innerHTML='';return;}
 const st=repairState[kind][label];
 box.className=`repair-ask${st?' is-set':''}`;
 box.innerHTML=st==='report'?`${icon('tool','sm')}<span class="grow">Will be reported to maintenance — describe it under “Damaged or not working”.</span><button type="button" class="link-btn" data-repair-undo>Change</button>`
  :st==='none'?`${icon('check','sm')}<span class="grow">No repair needed — noted on the inspection.</span><button type="button" class="link-btn" data-repair-undo>Change</button>`
  :`<span class="grow"><strong>Does this need repair?</strong> Unticking it doesn't notify maintenance on its own.</span><span class="repair-ask-actions"><button type="button" class="btn btn-secondary btn-sm" data-repair="report">${icon('tool','sm')}Report to maintenance</button><button type="button" class="btn btn-ghost btn-sm" data-repair="none">No repair needed</button></span>`;
 box.querySelectorAll('[data-repair]').forEach(b=>b.onclick=()=>chooseRepair(kind,i,b.dataset.repair));
 const undo=box.querySelector('[data-repair-undo]');if(undo)undo.onclick=()=>undoRepair(kind,i);
}
// Find (or add) the damage row for a check and label it with that check.
function repairRow(kind,label){
 const ui=DAMAGE_UI[kind],box=$(ui.box);
 let row=[...box.querySelectorAll('.damage-item')].find(r=>r.dataset.check===label)
   ||[...box.querySelectorAll('.damage-item')].find(r=>!r.dataset.check&&!r.querySelector('.dmg-item').value.trim()&&!r.querySelector('.dmg-desc').value.trim());
 if(!row)row=addDamageRow(kind);
 if(!row)return null;
 row.dataset.check=label;row.querySelector('.dmg-for').textContent=` · for “${label}”`;
 const cat=REPAIR_CHECKS[REPAIR_UI[kind].list][label];if(cat&&!row.querySelector('.dmg-item').value.trim())row.querySelector('.dmg-cat').value=cat;
 return row;
}
function chooseRepair(kind,i,choice){
 const label=REPAIR_UI[kind].checks()[i];
 if(choice==='report'){
   const yes=document.querySelector(`input[name=${DAMAGE_UI[kind].radio}][value=yes]`);
   if(!yes.checked){yes.checked=true;yes.dispatchEvent(new Event('change'));}
   const row=repairRow(kind,label);
   if(!row)return warn('Up to 5 damaged items can be reported at once. Remove one or confirm the others need no repair.');
   repairState[kind][label]='report';
   renderRepairAsk(kind,i);
   row.scrollIntoView({block:'nearest',behavior:'smooth'});setTimeout(()=>row.querySelector('.dmg-item').focus(),200);
 }else{repairState[kind][label]='none';renderRepairAsk(kind,i);}
 if(kind==='checkout')updateDepositSettlement();
}
// Drop an untouched row that was added for this check. If it was the only row,
// the damage question goes back to "No" so the form doesn't ask for an empty item.
function dropRepairRow(kind,label){
 const ui=DAMAGE_UI[kind],box=$(ui.box);
 const row=[...box.querySelectorAll('.damage-item')].find(r=>r.dataset.check===label);if(!row)return;
 const untouched=!row.querySelector('.dmg-item').value.trim()&&!row.querySelector('.dmg-desc').value.trim();
 if(untouched&&box.children.length>1){row.remove();numberDamageRows(kind);}
 else if(untouched){box.innerHTML='';const no=document.querySelector(`input[name=${ui.radio}][value=no]`);no.checked=true;no.dispatchEvent(new Event('change'));}
 else{delete row.dataset.check;row.querySelector('.dmg-for').textContent='';}
}
function undoRepair(kind,i){
 const label=REPAIR_UI[kind].checks()[i];
 if(repairState[kind][label]==='report')dropRepairRow(kind,label);
 delete repairState[kind][label];renderRepairAsk(kind,i);
 if(kind==='checkout')updateDepositSettlement();
}
function repairRowRemoved(kind,label){
 if(repairState[kind][label]!=='report')return;
 delete repairState[kind][label];
 const i=REPAIR_UI[kind].checks().indexOf(label),cb=document.querySelector(`.${REPAIR_UI[kind].cls}[data-c="${i}"]`);
 renderRepairAsk(kind,i,!!cb&&!cb.checked);
}
// A repair check was ticked or unticked.
function repairCheckChanged(kind,i,checked){
 const label=REPAIR_UI[kind].checks()[i];if(!isRepairCheck(kind,label))return;
 if(checked){if(repairState[kind][label]==='report')dropRepairRow(kind,label);delete repairState[kind][label];renderRepairAsk(kind,i,false);}
 else renderRepairAsk(kind,i);
}
// Switching "Did you find anything damaged?" to No clears the "report" answers.
function repairDamageChoiceChanged(kind){
 if(damageYes(kind))return;
 REPAIR_UI[kind].checks().forEach((label,i)=>{if(repairState[kind][label]==='report'){delete repairState[kind][label];const cb=document.querySelector(`.${REPAIR_UI[kind].cls}[data-c="${i}"]`);renderRepairAsk(kind,i,!!cb&&!cb.checked);}});
 $(DAMAGE_UI[kind].box).querySelectorAll('.damage-item').forEach(r=>{delete r.dataset.check;r.querySelector('.dmg-for').textContent='';});
}
// Unticked repair checks nobody has answered yet. `covered` says whether other reports
// already cover them (damage rows not tied to a check, an "Other incident" sent to
// maintenance, or damage the housekeeper already reported for this task).
function unansweredRepairChecks(kind,covered=false){
 const out=[];
 document.querySelectorAll(`.${REPAIR_UI[kind].cls}`).forEach(cb=>{
   const i=+cb.dataset.c,label=REPAIR_UI[kind].checks()[i];
   if(cb.checked||!isRepairCheck(kind,label))return;
   const st=repairState[kind][label];
   if(st==='none'||(st==='report'&&damageYes(kind))||covered)return;
   out.push(i);
 });
 return out;
}
function askAboutRepairs(kind,idx){
 idx.forEach(i=>renderRepairAsk(kind,i));
 const first=document.querySelector(`.repair-ask[data-kind="${kind}"][data-ask="${idx[0]}"]`);
 if(first)first.scrollIntoView({block:'center',behavior:'smooth'});
 const labels=idx.map(i=>`“${REPAIR_UI[kind].checks()[i]}”`);
 warn(`${labels.join(' and ')} ${idx.length>1?'are':'is'} unticked. Say whether ${idx.length>1?'they need':'it needs'} repair.`);
}
const noRepairList=kind=>[...document.querySelectorAll(`.${REPAIR_UI[kind].cls}`)].map(cb=>!cb.checked&&repairState[kind][REPAIR_UI[kind].checks()[+cb.dataset.c]]==='none'?REPAIR_UI[kind].checks()[+cb.dataset.c]:null).filter(Boolean);
function setDamageMode(){
 const on=syncDamageChoice('submit');
 $('submitTaskBtn').innerHTML=`${icon('check','sm')}${on?'Submit and report to maintenance':'Submit for inspection'}`;
}
function openSubmitTask(id){
 const t=tasks.find(x=>x.id===id);if(!t)return;
 closeDrawer();
 $('submitTaskId').value=id;
 $('submitTaskTitle').textContent=`Submit Room ${t.room} for inspection`;
 $('submitTaskDesc').textContent=`${t.type}. Your supervisor inspects the room next.`;
 const open=openTicketsForRoom(t.room),box=$('submitTaskExisting');
 if(open.length){box.innerHTML=`${icon('info','sm')}<div>Already reported for Room ${esc(t.room)}: ${open.map(ticketLine).join('; ')}. You don't need to report ${open.length>1?'these':'this'} again.</div>`;box.classList.remove('hidden');}
 else{box.classList.add('hidden');box.innerHTML='';}
 resetDamage('submit');setDamageMode();
 $('submitTaskReporter').innerHTML=reporterLine();
 openBackdrop('submitTaskBackdrop');
}
async function submitTaskForInspection(e){
 e.preventDefault();
 const id=$('submitTaskId').value;const t=tasks.find(x=>x.id===id);if(!t)return;
 const yes=(document.querySelector('input[name=submitDamage]:checked')||{}).value==='yes';
 let damages=[];
 if(yes){damages=collectDamages('submit');if(!damages)return;}
 // On failure the form stays open with what was typed; sending it again is safe
 // because the server keys each item to this task and submission.
 const out=await act(()=>API.post(`/api/housekeeping/tasks/${encodeURIComponent(id)}/submit`,{damages}),{
   button:$('submitTaskBtn'),
   success:d=>{const k=d.tickets||[];return k.length?`Room ${t.room} submitted for inspection — ${ticketSummary(k)}.`:`Room ${t.room} submitted for inspection.`;}
 });
 if(out)closeBackdrop('submitTaskBackdrop');
}
// Supervisor cleaning inspection. Items start unticked so each one is a
// deliberate check; approval stays blocked until every item passes.
// When the supervisor leaves an inspection to assess work orders, their ticks and
// note are kept and the inspection reopens after the last assessment.
let inspectResume=null,assessQueue=[];
function leaveInspectionToAssess(ids){
 const id=$('inspectTaskId').value;
 inspectResume={taskId:id,checks:[...document.querySelectorAll('.inspect-check')].map(c=>c.checked),note:$('inspectNote').value,repair:{...repairState.inspect}};
 assessQueue=ids.slice(1);
 closeBackdrop('inspectBackdrop');
 openAssess(ids[0]);
}
// Called when an assessment is saved: returns what to open next (the next queued
// work order, or the inspection being resumed). Closing the assessment without
// saving drops the queue (see closeBackdrop).
function afterAssessment(){
 if(assessQueue.length){const next=assessQueue.shift(),resume=inspectResume;return ()=>{inspectResume=resume;setTimeout(()=>openAssess(next),150);};}
 if(inspectResume){
   const r=inspectResume;
   const t=tasks.find(x=>x.id===r.taskId);
   return t&&t.status==='Ready for Inspection'?()=>setTimeout(()=>openInspect(r.taskId,r),150):null;
 }
 return null;
}
function openInspect(id,resume){
 const t=tasks.find(x=>x.id===id);if(!t)return;
 if(typeof resume!=='object'||!resume)resume=null;
 $('inspectTaskId').value=id;
 $('inspectTitle').textContent=`Check cleaning · Room ${t.room}`;
 $('inspectDesc').innerHTML=`${esc(t.type)} by <strong>${esc(t.staff)}</strong>${t.reworked?' · re-submitted after recleaning':''}. Tick each item as you verify it — approval needs every item to pass.`;
 $('inspectChecklist').innerHTML=INSPECT_CHECKS.map((c,i)=>`<label class="check-row"><input type="checkbox" class="inspect-check" data-c="${i}"> ${c}</label>${repairAskHtml('inspect',c,i)}`).join('');
 $('inspectNote').value=resume?resume.note:'';
 if(resume)document.querySelectorAll('.inspect-check').forEach((c,i)=>{c.checked=!!resume.checks[i];});
 resetDamage('inspect');
 // Answers about unticked damage checks survive a detour to assess a work order;
 // a "report" answer was sent with that report, so it no longer needs a row.
 repairState.inspect={};
 if(resume&&resume.repair)Object.entries(resume.repair).forEach(([k,v])=>{if(v==='none')repairState.inspect[k]=v;});
 document.querySelectorAll('.inspect-check').forEach((c,i)=>{if(!c.checked&&repairState.inspect[INSPECT_CHECKS[i]])renderRepairAsk('inspect',i);});
 $('inspectDamageReporter').innerHTML=reporterLine();
 const pending=tickets.filter(x=>x.room===t.room&&x.stage==='assessment');
 const note=$('inspectMaintNote');
 if(pending.length){
   note.className='callout warning';
   note.innerHTML=`${icon('alert-circle','sm')}<div><strong>Maintenance issue not assessed yet.</strong> ${pending.map(ticketLine).join('; ')}. Assess it first so you decide whether the room must go offline; you can still return the room for recleaning.<div class="mt-4">${pending.map(x=>`<button class="btn btn-secondary btn-sm" type="button" data-assess-first="${x.id}">Assess ${esc(x.ticketNo||'issue')}</button>`).join(' ')}</div></div>`;
   note.classList.remove('hidden');
   note.querySelectorAll('[data-assess-first]').forEach(b=>b.onclick=()=>leaveInspectionToAssess([b.dataset.assessFirst]));
 }else{
   const sent=tickets.filter(x=>x.taskId===id&&x.stage==='assigned');
   if(sent.length){
     note.className='callout info';
     note.innerHTML=`${icon('info','sm')}<div>Damage found in this room is already with maintenance: ${sent.map(ticketLine).join('; ')}. Once everything you found has been reported, you can tick “No damage or maintenance issues” and approve.</div>`;
   }else{note.className='callout warning hidden';note.innerHTML='';}
 }
 const sync=()=>{
   const boxes=[...document.querySelectorAll('.inspect-check')],done=boxes.filter(b=>b.checked).length;
   const damage=syncDamageChoice('inspect');
   $('inspectDamageReporter').hidden=!damage;
   $('inspectProgress').innerHTML=`<span>${done} of ${boxes.length} checked</span><div class="progress success"><span style="width:${done/boxes.length*100}%"></span></div>`;
   // Reporting damage comes first: the new work orders are assessed before the room can be approved.
   $('inspectApprove').innerHTML=damage?`${icon('tool','sm')}Report to maintenance &amp; assess`:`${icon('check','sm')}Approve — make available`;
   $('inspectApprove').disabled=!damage&&(done<boxes.length||pending.length>0);
   $('inspectApprove').title=damage?'':pending.length?'Assess the reported maintenance issue first':done<boxes.length?'Tick every item to approve':'';
 };
 document.querySelectorAll('.inspect-check').forEach(b=>b.onchange=()=>{repairCheckChanged('inspect',+b.dataset.c,b.checked);sync();});
 document.querySelectorAll('input[name=inspectDamage]').forEach(r=>r.onchange=()=>{sync();repairDamageChoiceChanged('inspect');});
 sync();
 openBackdrop('inspectBackdrop');
}
// Supervisor reports damage found during the inspection. Returns the new work
// orders (reported by the supervisor, linked to this task), or null on failure.
async function reportInspectionDamage(t,btn){
 const damages=collectDamages('inspect');if(!damages)return null;
 const out=await act(()=>API.post(`/api/housekeeping/tasks/${encodeURIComponent(t.id)}/damage`,{damages}),{
   button:btn,success:d=>`Room ${t.room}: ${ticketSummary(d.tickets||[])}.`});
 return out?out.tickets||[]:null;
}
async function finishInspection(approved){
 const id=$('inspectTaskId').value;const t=tasks.find(x=>x.id===id);if(!t)return;
 const checklist=[...document.querySelectorAll('.inspect-check')].map(c=>c.checked);
 const damage=(document.querySelector('input[name=inspectDamage]:checked')||{}).value==='yes';
 // Returning the room with "No damage or maintenance issues" unticked: say whether it needs
 // repair, unless damage is being reported now or was already reported for this task.
 if(!approved){
   const already=tickets.some(x=>x.taskId===id&&x.stage!=='resolved');
   const ask=unansweredRepairChecks('inspect',already||damage);
   if(ask.length)return askAboutRepairs('inspect',ask);
 }
 const noRepairNeeded=noRepairList('inspect');
 if(damage){
   const made=await reportInspectionDamage(t,approved?$('inspectApprove'):$('inspectReject'));
   if(!made)return;
   resetDamage('inspect');
   if(approved){
     // Assess the new work orders now; the inspection reopens afterwards with the ticks kept.
     const ids=made.filter(k=>tickets.some(x=>x.id===k.id&&x.stage==='assessment')).map(k=>k.id);
     if(ids.length)return leaveInspectionToAssess(ids);
     return openInspect(id,{checks:checklist,note:$('inspectNote').value});
   }
 }
 if(approved){
   const unchecked=checklist.filter(c=>!c).length;
   if(unchecked)return warn(`${unchecked} checklist item${unchecked>1?'s are':' is'} unticked. Approve only a fully passed room.`);
 }
 const ok=await act(()=>API.post(`/api/housekeeping/tasks/${encodeURIComponent(id)}/review`,{decision:approved?'approve':'reclean',checklist,note:$('inspectNote').value.trim(),...(approved?{}:{noRepairNeeded})}),{
   button:approved?$('inspectApprove'):$('inspectReject'),
   success:d=>approved?(d.roomStatus==='available'?`Room ${t.room} approved and now available.`:`Room ${t.room} approved. It stays ${ROOM_LABEL[d.roomStatus]||'unavailable'} until its guest or maintenance hold clears.`):`Room ${t.room} returned to ${t.staff} for recleaning.`
 });
 if(ok)closeBackdrop('inspectBackdrop');
 else{const all=[...document.querySelectorAll('.inspect-check')];$('inspectApprove').disabled=all.some(c=>!c.checked)||tickets.some(x=>x.room===t.room&&x.stage==='assessment');}
}
function openAssignModal(taskId,roomNo){
 if(typeof taskId!=='string'||!taskId)taskId=null; // guard: never treat a click event as a task id
 const busy=housekeepers.map(h=>[h,tasks.filter(t=>t.staff===h&&t.status!=='Completed').length]).sort((a,b)=>a[1]-b[1]);
 $('assignWorkloadHint').innerHTML=`Lightest load right now: <strong>${busy[0][0]}</strong> (${busy[0][1]} active task${busy[0][1]===1?'':'s'}). They're preselected below.`;
 $('assignStaff').innerHTML=busy.map(([h,c])=>`<option value="${esc(staffIds[h]||'')}">${esc(h)} — ${c} active</option>`).join('');
 const dirty=rooms.filter(r=>r.status==='cleaning'||r.status==='available');
 // Rooms that still need a cleaning task are listed first.
 dirty.sort((a,b)=>(a.status==='cleaning'?0:1)-(b.status==='cleaning'?0:1));
 $('assignRoom').innerHTML=dirty.map(r=>`<option value="${r.n}">Room ${r.n} · ${r.type} · ${ROOM_LABEL[r.status]}</option>`).join('');
 $('assignRoom').disabled=false;
 $('assignTaskForm').dataset.taskId=taskId||'';
 $('assignTitle').textContent='Assign housekeeping task';$('assignSubmitBtn').textContent='Assign task';
 if(roomNo&&dirty.some(r=>r.n===roomNo))$('assignRoom').value=roomNo;
 if(taskId){const t=tasks.find(x=>x.id===taskId);if(t){
   $('assignRoom').innerHTML=`<option value="${t.room}">Room ${t.room}</option>`;$('assignRoom').disabled=true;
   $('assignType').value=t.type;$('assignPriority').value=t.priority==='Normal'?'Normal':t.priority;
   $('assignTitle').textContent=t.staff==='Unassigned'?`Assign Room ${t.room}`:`Reassign Room ${t.room}`;
   $('assignSubmitBtn').textContent=t.staff==='Unassigned'?'Assign housekeeper':'Save reassignment';
 }}
 openBackdrop('assignTaskModalBackdrop');
}
function showCleaningHistory(){
 $('modalTitle').textContent='Cleaning history';
 $('modalDesc').textContent='Rooms approved by the housekeeping supervisor.';$('modalDesc').classList.remove('hidden');
 const done=tasks.filter(t=>t.status==='Completed'&&t.kind!=='inspection');
 $('modalContent').innerHTML=done.length?`<div class="card flush"><div class="table-wrap"><table class="data responsive"><thead><tr><th>Room</th><th>Task</th><th>Housekeeper</th><th>Inspection</th><th>Notes</th></tr></thead><tbody>${done.map(t=>`<tr><td class="primary-cell" data-label="Room"><span class="cell-main">Room ${t.room}</span></td><td data-label="Task">${esc(t.type)}</td><td data-label="Housekeeper">${esc(t.staff)}</td><td data-label="Inspection">${chip(t.inspection?.reworked?'Passed after recleaning':'Passed first time',t.inspection?.reworked?'warning':'success',{dot:true})}</td><td data-label="Notes">${esc(t.inspection?.note)||'—'}</td></tr>`).join('')}</tbody></table></div></div>`:empty('No completed rooms yet.');
 openBackdrop('modalBackdrop');
}

/* ============================================================
   CHECKOUT ROOM INSPECTIONS
   ============================================================ */
const CHECKOUT_INSPECT_CHECKS=['Walls, furniture and fixtures undamaged','Bathroom fittings intact','TV, aircon and appliances working','Towels, linen and amenities complete','No missing room items','Room keys / access cards returned'];
// Rooms currently awaiting or undergoing a checkout inspection.
const inspectionRooms=()=>rooms.filter(r=>r.stay&&r.stay.inspStatus==='pending');
let inspectFindings=[]; // working set while the modal is open

function renderInspections(){
 const sf=$('inspStatusFilter').value;
 const active=inspectionRooms(),inspected=roomsInspected();
 const doneToday=incidents.filter(i=>i.date.slice(0,10)===T);
 const canInspect=['housekeeper','supervisor'].includes(currentUser.role);
 const checkedOut=reservations.filter(r=>r.status==='Checked Out');
 setPageSubtitle('inspection',canInspect
   ?'Inspect each room before its guest checks out. Record any damages, missing items or incidents.'
   :'Rooms awaiting a checkout inspection by housekeeping, and inspections ready for the front desk.');
 $('inspStats').innerHTML=statStrip([
   {label:'Awaiting inspection',value:active.length,sub:'guests pending checkout',attn:active.length>0},
   {label:'Inspected',value:inspected.length,sub:'waiting for front desk checkout'},
   {label:'Incidents today',value:doneToday.length,sub:'raised during inspections'},
   {label:'Damage charges today',value:money(doneToday.reduce((a,i)=>a+incidentCost(i),0)),sub:'recorded against deposits'}
 ]);
 $('inspSeg').innerHTML=segmented('inspStatusFilter',[{value:'active',label:'In progress',count:active.length+inspected.length},{value:'Completed',label:'Checked out',count:checkedOut.length},{value:'all',label:'All'}],sf,'inspection');
 const tsk=n=>tasks.find(t=>t.room===n&&t.kind==='inspection');
 const awaitingCard=card('Awaiting inspection','Housekeeping inspects these rooms before checkout can finish',
   active.length?listOf(active.map(r=>{const s=r.stay,t=tsk(r.n);return listItem({lead:r.n,leadTone:'warning',title:`${esc(s.guest)} <span class="ref" style="margin-left:6px">${s.ref}</span>`,
     sub:`Requested ${t?fmtTime(t.assignedAt):'by front desk'} · ${plural(s.adults+s.kids,'guest')} · deposit ${money(s.deposit||0)}${s.checkoutNote?` · “${esc(s.checkoutNote)}”`:''}`,
     meta:chip('Inspection in progress','warning',{dot:true}),
     actions:canInspect?`<button class="btn btn-primary btn-sm" data-inspect-room="${r.n}" type="button">${icon('clipboard','sm')}Start inspection</button>`:''});})):empty('No rooms are awaiting inspection.','Rooms appear here when the front desk starts a checkout.',{compact:true,ok:true}),
   '',{flush:active.length>0,icon:'clipboard',count:active.length,attn:true});
 const inspectedCard=card('Inspected — awaiting checkout','The front desk reviews findings and settles the deposit',
   inspected.length?listOf(inspected.map(r=>{const s=r.stay,m=depositMath(s);return listItem({lead:r.n,leadTone:m.extra>0?'danger':'info',title:esc(s.guest),
     sub:`Inspected by ${esc(s.inspBy||'Housekeeping')} · ${s.incidents.length?`${plural(s.incidents.length,'finding')} · ${money(m.damages)}`:'no issues found'}`,
     meta:m.extra>0?chip('Damage payment pending','danger',{dot:true}):chip('Inspection completed','info',{dot:true}),
     actions:can('checkin')?`<button class="btn btn-primary btn-sm" data-checkout-room="${r.n}" type="button">Finish checkout</button>`:''});})):empty('No completed inspections are waiting for checkout.','',{compact:true}),
   '',{flush:inspected.length>0,icon:'check-circle',count:inspected.length});
 const doneCard=card('Checked out','Inspection outcome and the room’s next step',
   checkedOut.length?listOf(checkedOut.slice(0,12).map(r=>{const inc=incidents.filter(i=>i.booking===r.ref);const rm=rooms.find(x=>x.n===r.room);const next=rm?(rm.status==='available'?chip('Available','success',{dot:true}):rm.status==='cleaning'?chip('Awaiting cleaning','warning',{dot:true}):roomChip(rm.status)):'';return listItem({lead:r.room,title:esc(r.guest),sub:`${r.ref} · ${inc.length?`${plural(inc.length,'incident')} · ${money(inc.reduce((a,i)=>a+incidentCost(i),0))}`:'No issues found'}`,meta:next});})):empty('No completed checkouts yet.','Rooms appear here once the front desk completes checkout.',{compact:true}),
   '',{flush:checkedOut.length>0,icon:'door-out',count:checkedOut.length});
 $('inspectionGrid').innerHTML=`<div class="stack">${sf==='Completed'?doneCard:sf==='all'?awaitingCard+inspectedCard+doneCard:awaitingCard+inspectedCard}</div>`;
 bindAll($('inspection'));
}

function openRoomInspection(roomNo){
 const r=rooms.find(x=>x.n===roomNo);if(!r||!r.stay)return;
 if(!['housekeeper','supervisor'].includes(currentUser.role))return warn('Only housekeeping can carry out a checkout inspection.');
 closeDrawer();
 const s=r.stay;
 $('roomInspectForm').dataset.room=roomNo;
 $('roomInspectTitle').textContent=`Inspect Room ${roomNo}`;
 $('roomInspectMeta').innerHTML=`<div><span>Room</span><strong>${roomNo} · ${r.type}</strong></div><div><span>Guest</span><strong>${esc(s.guest)}</strong></div><div><span>Booking</span><strong>${s.ref}</strong></div><div><span>Security deposit</span><strong>${money(s.deposit||0)}</strong></div>`;
 $('roomInspectChecklist').innerHTML=CHECKOUT_INSPECT_CHECKS.map((c,i)=>`<label class="check-row"><input type="checkbox" class="ri-check" checked data-c="${i}"> ${c}</label>${repairAskHtml('checkout',c,i)}`).join('');
 // Unticking an equipment check asks whether it needs repair (see renderRepairAsk).
 repairState.checkout={};
 document.querySelectorAll('.ri-check').forEach(b=>b.onchange=()=>repairCheckChanged('checkout',+b.dataset.c,b.checked));
 inspectFindings=[];
 resetDamage('checkout');
 $('roomInspectDamageReporter').innerHTML=reporterLine();$('roomInspectDamageReporter').hidden=true;
 renderInspectFindings();
 $('roomInspectRemarks').value='';
 openBackdrop('roomInspectBackdrop');
}
function renderInspectFindings(){
 const box=$('inspectFindings');
 if(!inspectFindings.length){box.innerHTML=`<div class="no-findings" id="noFindings">${icon('check-circle','sm')}<span>No missing items or other charges added.</span></div>`;updateDepositSettlement();return;}
 box.innerHTML=inspectFindings.map((f,i)=>`<div class="finding">
   <div class="finding-head"><span class="fh-left">${chip(f.category,CAT_TONE[f.category],{dot:true})}Finding ${i+1}</span><button type="button" class="icon-btn plain" data-remove-finding="${i}" aria-label="Remove finding ${i+1}" title="Remove">${icon('x','sm')}</button></div>
   <div class="finding-grid">
     <label>Item / facility affected<input data-f-item="${i}" value="${esc(f.item)}" placeholder="${f.category==='Other Incident'?'Incident subject':'e.g. Bathroom mirror'}"></label>
     <label>Quantity<input type="number" min="1" data-f-qty="${i}" value="${f.qty}"></label>
     <label>${f.category==='Missing Item'?'Cost per item':'Estimated cost'}<div class="input-prefix"><span>₱</span><input type="number" min="0" step="50" data-f-cost="${i}" value="${f.cost}"></div></label>
     <label class="photo-cell">Photos<button type="button" class="photo-upload" data-f-photo="${i}">${icon('camera','sm')} ${f.photos?`${f.photos} attached · add`:'Add photo'}</button></label>
     <label class="full">Description<textarea data-f-desc="${i}" placeholder="Describe the ${f.category.toLowerCase()}.">${esc(f.desc)}</textarea></label>
     <label class="full">Remarks<input data-f-remarks="${i}" value="${esc(f.remarks)}" placeholder="Optional remarks"></label>
     ${f.category==='Other Incident'?`<div class="full finding-repair">
       <label class="check-row"><input type="checkbox" data-f-repair="${i}"${f.repair?' checked':''}> Needs repair — also send to maintenance</label>
       ${f.repair?`<div class="finding-repair-fields"><label><span>Issue category</span><select data-f-rcat="${i}">${DAMAGE_CATS.map(c=>`<option${f.repair.category===c?' selected':''}>${c}</option>`).join('')}</select></label>
       <label><span>Urgency <span class="field-hint">Your suggestion</span></span><select data-f-rpr="${i}"><option value="">Let the supervisor decide</option>${['High','Medium','Low'].map(p=>`<option${f.repair.priority===p?' selected':''}>${p}</option>`).join('')}</select></label></div>
       <p class="field-hint">A work order is created for Room ${esc($('roomInspectForm').dataset.room||'')} under your name, linked to this incident. If the room already has an open work order for it, the report is added there.</p>`:''}
     </div>`:''}
   </div>
 </div>`).join('');
 box.querySelectorAll('[data-f-item]').forEach(el=>el.oninput=()=>{inspectFindings[+el.dataset.fItem].item=el.value;el.setAttribute('aria-invalid','false');});
 box.querySelectorAll('[data-f-qty]').forEach(el=>el.oninput=()=>{inspectFindings[+el.dataset.fQty].qty=Math.max(1,+el.value||1);updateDepositSettlement();});
 box.querySelectorAll('[data-f-cost]').forEach(el=>el.oninput=()=>{inspectFindings[+el.dataset.fCost].cost=Math.max(0,+el.value||0);updateDepositSettlement();});
 box.querySelectorAll('[data-f-desc]').forEach(el=>el.oninput=()=>{inspectFindings[+el.dataset.fDesc].desc=el.value;});
 box.querySelectorAll('[data-f-remarks]').forEach(el=>el.oninput=()=>{inspectFindings[+el.dataset.fRemarks].remarks=el.value;});
 box.querySelectorAll('[data-remove-finding]').forEach(b=>b.onclick=()=>{inspectFindings.splice(+b.dataset.removeFinding,1);renderInspectFindings();});
 box.querySelectorAll('[data-f-repair]').forEach(el=>el.onchange=()=>{const f=inspectFindings[+el.dataset.fRepair];f.repair=el.checked?{category:'Other',priority:''}:null;renderInspectFindings();});
 box.querySelectorAll('[data-f-rcat]').forEach(el=>el.onchange=()=>{inspectFindings[+el.dataset.fRcat].repair.category=el.value;});
 box.querySelectorAll('[data-f-rpr]').forEach(el=>el.onchange=()=>{inspectFindings[+el.dataset.fRpr].repair.priority=el.value;});
 box.querySelectorAll('[data-f-photo]').forEach(el=>el.onclick=()=>{const i=+el.dataset.fPhoto;inspectFindings[i].photos=(inspectFindings[i].photos||0)+1;renderInspectFindings();});
 updateDepositSettlement();
}
const findingCost=f=>f.cost*(f.category==='Missing Item'?f.qty:1);
// Damage rows in the checkout inspection (only while "Yes" is chosen).
function checkoutDamageRows(){
 if((document.querySelector('input[name=roomInspectDamage]:checked')||{}).value!=='yes')return [];
 return [...$('roomInspectDamageItems').querySelectorAll('.damage-item')].map(r=>Math.max(0,Math.round(+r.querySelector('.dmg-charge').value)||0));
}
function updateDepositSettlement(){
 const room=rooms.find(x=>x.n===$('roomInspectForm').dataset.room);
 const deposit=room?.stay?.deposit||0;
 const dmg=checkoutDamageRows();
 const damages=inspectFindings.reduce((a,f)=>a+findingCost(f),0)+dmg.reduce((a,c)=>a+c,0);
 const applied=Math.min(deposit,damages),refund=Math.max(0,deposit-damages),extra=Math.max(0,damages-deposit);
 $('depositSettlement').innerHTML=depositBlock({deposit,damages,applied,refund,extra},'Calculated from the charges above');
 const charges=inspectFindings.length+dmg.filter(c=>c>0).length;
 const toMaint=dmg.length+inspectFindings.filter(f=>f.category==='Other Incident'&&f.repair).length;
 const parts=[];
 if(toMaint)parts.push(`${plural(toMaint,'item')} to maintenance`);
 parts.push(charges?`${plural(charges,'charge')} · ${money(damages)}`:'no charges · full deposit refunded');
 $('roomInspectFootNote').innerHTML=parts.join(' · ')+(extra>0?` · <span class="warn-text">booking moves to Pending Damage Payment</span>`:'');
 $('submitInspectionBtn').textContent=dmg.length||inspectFindings.length?'Submit inspection':'Submit — no issues found';
}
async function submitRoomInspection(){
 const roomNo=$('roomInspectForm').dataset.room;
 const room=rooms.find(x=>x.n===roomNo);if(!room||!room.stay)return;
 // Validate findings have an item name.
 const missing=inspectFindings.map((f,i)=>!f.item.trim()?i:-1).filter(i=>i>-1);
 if(missing.length){missing.forEach(i=>{const el=document.querySelector(`[data-f-item="${i}"]`);el&&el.setAttribute('aria-invalid','true');});document.querySelector(`[data-f-item="${missing[0]}"]`)?.focus();return warn('Every finding needs an item or facility name.');}
 const id=room.stay.inspectionId;
 if(!id)return warn('This room has no open checkout inspection.');
 const checklist=[...document.querySelectorAll('.ri-check')].map(c=>c.checked);
 const findings=inspectFindings.map(f=>({category:f.category,item:f.item.trim(),description:f.desc||'',qty:Math.max(1,Math.round(+f.qty)||1),cost:Math.max(0,Math.round(+f.cost)||0),photos:f.photos||0,remarks:f.remarks||'',
   ...(f.category==='Other Incident'&&f.repair?{repair:{category:f.repair.category,...(f.repair.priority?{priority:f.repair.priority}:{})}}:{})}));
 const damageOn=(document.querySelector('input[name=roomInspectDamage]:checked')||{}).value==='yes';
 // Unticked equipment checks must be reported or confirmed as needing no repair.
 const covered=(damageOn&&[...$('roomInspectDamageItems').querySelectorAll('.damage-item')].some(r=>!r.dataset.check))||findings.some(f=>f.repair);
 const ask=unansweredRepairChecks('checkout',covered);
 if(ask.length)return askAboutRepairs('checkout',ask);
 let damages=[];
 if(damageOn){damages=collectDamages('checkout');if(!damages)return;}
 const noRepairNeeded=noRepairList('checkout');
 const ok=await act(()=>API.post(`/api/inspections/${encodeURIComponent(id)}/submit`,{checklist,findings,damages,noRepairNeeded,remarks:$('roomInspectRemarks').value.trim()}),
   {button:$('submitInspectionBtn'),success:d=>{
     const k=d.tickets||[],parts=[];
     if(d.settlement.damages>0)parts.push(`${money(d.settlement.damages)} charged to the guest`);
     if(k.length)parts.push(ticketSummary(k));
     return parts.length?`Room ${roomNo} inspected — ${parts.join('; ')}.`:`Inspection submitted — no issues found for Room ${roomNo}.`;
   }});
 if(ok){
   closeBackdrop('roomInspectBackdrop');go('inspection');
   // The supervisor assesses the new work orders she just reported, one after another.
   if(currentUser.role==='supervisor'){
     const ids=(ok.tickets||[]).filter(k=>!k.reused&&tickets.some(x=>x.id===k.id&&x.stage==='assessment')).map(k=>k.id);
     if(ids.length){inspectResume=null;assessQueue=ids.slice(1);setTimeout(()=>openAssess(ids[0]),150);}
   }
 }
 else updateDepositSettlement();
}

/* ============================================================
   INCIDENT REPORTS
   ============================================================ */
function renderIncidents(){
 const sf=$('incidentStatusFilter').value,cf=$('incidentCategoryFilter').value;
 const list=incidents.filter(i=>(sf==='all'||i.status===sf)&&(cf==='all'||i.category===cf));
 const totalCost=incidents.reduce((a,i)=>a+incidentCost(i),0);
 const pending=incidents.filter(i=>i.status==='Pending');
 $('incidentStats').innerHTML=statStrip([
   {label:'Total incidents',value:incidents.length,sub:'all time'},
   {label:'Pending settlement',value:pending.length,sub:money(pending.reduce((a,i)=>a+incidentCost(i),0))+' outstanding',attn:pending.length>0},
   {label:'Damaged items',value:incidents.filter(i=>i.category==='Damaged Item').length,sub:`${incidents.filter(i=>i.category==='Missing Item').length} missing items`},
   {label:'Recovered value',value:money(incidents.filter(i=>i.status==='Paid').reduce((a,i)=>a+incidentCost(i),0)),sub:`of ${money(totalCost)} charged`}
 ]);
 $('incidentSeg').innerHTML=segmented('incidentStatusFilter',[{value:'all',label:'All',count:incidents.length},...['Pending','Paid','Waived'].map(s=>({value:s,label:s,count:incidents.filter(i=>i.status===s).length}))],sf,'incidents');
 $('incidentTable').innerHTML=list.length?list.map(i=>`<tr class="clickable" data-incident="${i.id}" data-rowclick tabindex="0" aria-label="Open incident ${i.id}">
   <td class="primary-cell" data-label="Item"><span class="cell-main">${esc(i.item)}</span><small><span class="ref">${i.id}</span> · ${fmtDT(i.date)}</small></td>
   <td data-label="Room"><strong>${i.room}</strong><small class="ref">${i.booking}</small></td>
   <td data-label="Guest">${esc(i.guest)}</td>
   <td data-label="Category">${chip(i.category,CAT_TONE[i.category],{dot:true})}</td>
   <td class="num" data-label="Qty">${i.qty}</td>
   <td class="num" data-label="Cost"><strong>${money(incidentCost(i))}</strong></td>
   <td data-label="Status">${chip(i.status,INC_TONE[i.status],{dot:true})}</td>
   <td class="actions" data-label=""><button class="btn btn-secondary btn-sm" data-incident="${i.id}" type="button">View</button></td>
 </tr>`).join(''):`<tr><td colspan="8" class="table-empty">${empty('No incidents match these filters.','Incidents are raised during checkout inspections.',{icon:'search'})}</td></tr>`;
 bindAll($('incidents'));
}
function showIncident(id){
 const i=incidents.find(x=>x.id===id);if(!i)return;
 const isFront=currentUser.role==='frontdesk'||currentUser.role==='manager';
 const res=reservations.find(r=>r.ref===i.booking);
 const body=`
   <div class="pay-summary ${i.status==='Pending'?'due':i.status==='Paid'?'settled':''}" style="margin:0"><span>${i.category==='Missing Item'?`${i.qty} × ${money(i.cost)}`:'Estimated cost'}</span><strong>${money(incidentCost(i))}</strong></div>
   <section class="drawer-section"><h3>${icon('file','sm')}Details</h3>${kv([
     ['Room',i.room],['Booking',`<span class="ref">${i.booking}</span>`],['Guest',esc(i.guest)],['Date',fmtDT(i.date)],
     ['Reported by',esc(i.reportedBy)],['Quantity',i.qty],['Description',esc(i.description)||'—','','full'],['Remarks',esc(i.remarks)||'—','','full']
   ])}</section>
   <section class="drawer-section"><h3>${icon('camera','sm')}Photos</h3>${i.photos?`<div class="photo-strip">${Array.from({length:i.photos}).map(()=>`<div class="photo-thumb">${icon('camera')}</div>`).join('')}</div><p class="field-hint" style="margin-top:8px">Photo placeholders — the prototype records how many photos were attached.</p>`:'<p class="text-3">No photos attached.</p>'}</section>
   <div class="callout info">${icon('shield','sm')}<span>Raised during the checkout inspection of Room ${i.room}. Charges are deducted from the guest's security deposit at checkout; anything above the deposit is collected as a damage charge. ${res?`Booking status: <strong>${res.status}</strong>.`:''}</span></div>`;
 const foot=[];
 if(isFront&&i.status==='Pending')foot.push(`<button class="btn btn-secondary" id="incWaive" type="button">Waive charge</button><button class="btn btn-primary" id="incPaid" type="button">${icon('check','sm')}Mark as paid</button>`);
 if(res&&can('reservations'))foot.unshift(`<button class="btn btn-ghost" data-view-res="${res.ref}" type="button">Open booking</button>`);
 openDrawer({eyebrow:`${i.id} · Room ${i.room}`,title:i.item,meta:chip(i.category,CAT_TONE[i.category],{dot:true})+chip(i.status,INC_TONE[i.status],{dot:true}),body,foot:foot.join('')});
 const waive=$('drawerFoot').querySelector('#incWaive'),paid=$('drawerFoot').querySelector('#incPaid');
 if(waive)waive.onclick=async()=>{
   const ok=await confirmDialog({title:`Waive ${money(incidentCost(i))}?`,body:`<p>The ${esc(i.item.toLowerCase())} charge for ${esc(i.guest)} will no longer be deducted from the deposit or billed at checkout.</p>`,confirmLabel:'Waive charge',danger:true});
   if(!ok)return;
   const done=await act(()=>API.patch(`/api/incidents/${encodeURIComponent(i.id)}/status`,{status:'Waived'}),{button:waive,success:`${i.id} waived.`});
   if(done)closeDrawer();
 };
 if(paid)paid.onclick=async()=>{
   const done=await act(()=>API.patch(`/api/incidents/${encodeURIComponent(i.id)}/status`,{status:'Paid'}),{button:paid,success:`${i.id} marked as paid.`});
   if(done)closeDrawer();
 };
}
// (Booking status after a waiver is now re-evaluated on the server.)

/* ============================================================
   MAINTENANCE
   ============================================================ */
function issueExistingNote(n){
 const open=openTicketsForRoom(n),box=$('issueExisting');
 if(!open.length){box.classList.add('hidden');box.innerHTML='';return;}
 box.innerHTML=`${icon('info','sm')}<div>Room ${esc(n)} already has ${plural(open.length,'open work order')}: ${open.map(ticketLine).join('; ')}. Report only a different problem.</div>`;
 box.classList.remove('hidden');
}
// Housekeeper: "Report maintenance issue". Supervisor: "Create maintenance ticket".
// Both create the same kind of work order through POST /api/maintenance.
function openIssueModal(roomNo){
 const sup=currentUser.role==='supervisor';
 $('issueTitle').textContent=sup?'Create maintenance ticket':'Report a maintenance issue';
 $('issueDesc').textContent=sup?'The ticket is recorded under your name. Assess it next to set its priority and room impact and forward it to a technician.':'This goes to the housekeeping supervisor first. They assess the room impact before it reaches maintenance.';
 $('issueSubmitBtn').textContent=sup?'Create ticket':'Send to supervisor';
 $('issueRoom').innerHTML=rooms.map(r=>`<option value="${r.n}"${roomNo&&r.n===roomNo?' selected':''}>Room ${r.n}</option>`).join('');
 ['issueDescription','issueItem','issueNotes'].forEach(id=>{$(id).value='';});$('issuePriority').value='';
 clearValidation($('issueForm'));delete $('issueForm').dataset.rid;
 $('issueReporter').innerHTML=reporterLine();
 issueExistingNote($('issueRoom').value);
 $('issueRoom').onchange=()=>issueExistingNote($('issueRoom').value);
 closeDrawer();
 openBackdrop('issueModalBackdrop');
}
function openAssess(id){
 const t=tickets.find(x=>x.id===id);if(!t)return;
 closeDrawer();
 $('assessTicketId').value=id;
 $('assessTitle').textContent=`Room ${t.room} · ${t.issue}`;
 $('assessContext').innerHTML=kv([['Work order',esc(t.ticketNo||'—'),ticketSource(t)],['Category',t.category],t.item&&['Item',esc(t.item)],['What is wrong',esc(t.description||t.issue)],t.notes&&['Notes',esc(t.notes)],['Reported by',esc(t.reportedBy),fmtDT(t.reportedAt)],t.suggestedPriority&&['Suggested urgency',esc(t.suggestedPriority)],['Room status',ROOM_LABEL[rooms.find(r=>r.n===t.room)?.status]||'—',rooms.find(r=>r.n===t.room)?.stay?'Guest in room':'']]);
 $('assessTechnician').innerHTML=technicians.map(n=>`<option value="${esc(staffIds[n]||'')}">${esc(n)}</option>`).join('');
 $('assessNotes').value='';
 $('assessPriority').value=t.suggestedPriority||'Medium';
 openBackdrop('assessBackdrop');
}
function openTicketUpdate(id){
 const t=tickets.find(x=>x.id===id);if(!t)return;
 closeDrawer();
 $('maintenanceTicketId').value=id;
 $('maintenanceUpdateTitle').textContent=`Room ${t.room} · ${t.issue}`;
 $('maintenanceStatus').value=TICKET_ACTIVE.includes(t.status)?t.status:'Accepted';
 $('maintenanceEta').value=t.eta||isoLocal(new Date(Date.now()+864e5));
 $('maintenanceParts').value=t.parts||'';
 $('maintenanceNotes').value='';clearValidation($('maintenanceUpdateForm'));
 // "No change" keeps the room as it is, so a progress update never takes a room in
 // service offline by accident. Marking the repair Resolved on a room that is still
 // offline suggests sending it to housekeeping (it can be changed).
 $('maintenanceAvailability').value='No change';delete $('maintenanceAvailability').dataset.touched;
 $('maintenanceAvailability').onchange=()=>{$('maintenanceAvailability').dataset.touched='1';syncAvailHint(t);};
 $('maintenanceStatus').onchange=()=>{
   const r=rooms.find(x=>x.n===t.room);
   if(!$('maintenanceAvailability').dataset.touched)$('maintenanceAvailability').value=$('maintenanceStatus').value==='Resolved'&&r&&!r.stay&&r.status==='maintenance'?'Send to housekeeping':'No change';
   syncAvailHint(t);
 };
 syncAvailHint(t);
 openBackdrop('maintenanceUpdateBackdrop');
}
const SOURCE_SHORT={cleaning:' while cleaning',inspection:' at the cleaning inspection',checkout:' at the checkout inspection'};
function syncAvailHint(t){
 const r=rooms.find(x=>x.n===t.room),a=$('maintenanceAvailability').value;
 const now=ROOM_LABEL[r?.status]||'—';
 $('maintenanceAvailHint').textContent=r&&r.stay?`Room ${t.room} has a guest in it, so its availability won't change.`
   :a==='No change'?`Room ${t.room} stays ${now}.${$('maintenanceStatus').value==='Resolved'&&r&&r.status==='maintenance'?' It is still offline: choose Send to housekeeping or Return to available if the repair is done.':''}`
   :a==='Keep room offline'?`Room ${t.room} (now ${now}) is taken offline for maintenance until a later update.`
   :a==='Send to housekeeping'?`Room ${t.room} (now ${now}) goes to housekeeping for cleaning and becomes available once the supervisor approves it.`
   :`Room ${t.room} (now ${now}) becomes available straight away.`;
}
function ticketCard(t){
 const step=TICKET_ACTIVE.indexOf(t.status);
 const late=t.eta&&t.stage!=='resolved'&&new Date(t.eta)<new Date();
 const mine=t.assignedTo===currentUser.name;
 const actions=[];
 if(currentUser.role==='supervisor'&&t.stage==='assessment')actions.push(`<button class="btn btn-primary btn-sm" data-assess="${t.id}" type="button">Assess</button>`);
 if(currentUser.role==='maintenance'&&t.stage==='assigned')actions.push(`<button class="btn btn-primary btn-sm" data-ticket="${t.id}" type="button">${icon('edit','sm')}Update</button>`);
 actions.push(`<button class="btn btn-secondary btn-sm" data-ticket-log="${t.id}" type="button">${icon('history','sm')}History</button>`);
 return `<article class="wo${t.priority==='High'&&t.stage!=='resolved'?' urgent':''}">
   <span class="li-lead${t.stage==='resolved'?' tone-success':t.priority==='High'?' tone-danger':''}">${t.room}</span>
   <div style="min-width:0">
     <div class="wo-title">${esc(t.issue)}</div>
     <p class="wo-sub">${esc(t.ticketNo||'')} · ${t.category} · reported by ${esc(t.reportedBy)}${SOURCE_SHORT[t.source]||''} on ${fmtDT(t.reportedAt)}${t.reports>1?` · reported ${t.reports}×`:''}</p>
     <div class="wo-tags">
       ${prioTag(t.priority)}
       ${chip(t.status,ticketTone(t),{dot:true})}
       ${t.assignedTo?`<span>${icon('user','sm')}${mine?'<strong>You</strong>':esc(t.assignedTo)}</span>`:''}
       ${t.eta?`<span class="${late?'warn-text':''}">${icon('clock','sm')}${t.stage==='resolved'?'Resolved '+fmtDT(t.resolvedAt):'ETA '+fmtDT(t.eta)}${late?' · past ETA':''}</span>`:''}
       ${t.parts?`<span>${icon('box','sm')}${esc(t.parts)}</span>`:''}
     </div>
     ${t.stage==='assessment'&&currentUser.role!=='supervisor'?`<p class="wo-impact">${icon('clock','sm')}Awaiting the supervisor's assessment — it can be worked on once it is forwarded.</p>`:''}
     ${t.impact&&t.stage!=='resolved'?`<p class="wo-impact">${icon(t.impact==='Room must be taken offline'?'alert':'info','sm')}${t.impact}</p>`:''}
     ${t.stage==='assigned'?`<div class="wo-progress" aria-label="Repair stage ${step+1} of ${TICKET_ACTIVE.length}">${TICKET_ACTIVE.map((s,i)=>`<i class="${i<step?'on':i===step?'cur':''}" title="${s}"></i>`).join('')}</div>`:''}
   </div>
   <div class="wo-actions">${actions.join('')}</div>
 </article>`;
}
function renderTickets(){
 const cats=[...new Set(tickets.map(t=>t.category))];
 if($('ticketCategoryFilter').options.length!==cats.length+1){
   const keep=$('ticketCategoryFilter').value;
   $('ticketCategoryFilter').innerHTML='<option value="all">All categories</option>'+cats.map(c=>`<option>${c}</option>`).join('');
   $('ticketCategoryFilter').value=cats.includes(keep)?keep:'all';
 }
 let sf=$('ticketStatusFilter').value;const pf=$('ticketPriorityFilter').value,cf=$('ticketCategoryFilter').value;
 const isSup=currentUser.role==='supervisor',isTech=currentUser.role==='maintenance';
 setPageSubtitle('maintenance',isSup?'Create tickets, assess reported issues, then forward them to a technician.':isTech?'Work orders forwarded by the housekeeping supervisor, and newly reported issues waiting for assessment.':'Work orders assessed by the supervisor and assigned to technicians.');
 const assessN=tickets.filter(t=>t.stage==='assessment').length;
 $('maintenanceStats').innerHTML=statStrip([
   {label:'Awaiting assessment',value:assessN,sub:'with the supervisor',attn:assessN>0&&isSup},
   {label:'Active work orders',value:tickets.filter(t=>t.stage==='assigned').length,sub:'being worked on'},
   {label:'High priority',value:tickets.filter(t=>t.stage!=='resolved'&&t.priority==='High').length,sub:'urgent repairs',attn:tickets.some(t=>t.stage!=='resolved'&&t.priority==='High')},
   {label:'Waiting for parts',value:tickets.filter(t=>t.status==='Waiting for parts').length,sub:'blocked'},
   {label:'Resolved',value:tickets.filter(t=>t.stage==='resolved').length,sub:'all time'}
 ].filter(Boolean));
 // Supervisor assessment queue
 const assess=tickets.filter(t=>t.stage==='assessment');
 // The queue above the list is where the supervisor assesses; the list below then shows
 // the other open work orders so nothing appears twice. The "Awaiting assessment"
 // filter shows them in the list instead (and hides the queue).
 const showQueue=isSup&&assess.length>0&&sf!=='open';
 $('assessmentQueue').innerHTML=showQueue?`<div style="margin-bottom:16px">${card('Awaiting your assessment','Set priority and room impact before forwarding to maintenance',
   listOf(assess.map(t=>listItem({lead:t.room,leadTone:'warning',title:esc(t.issue),sub:`${t.category} · reported by ${esc(t.reportedBy)} · ${fmtDT(t.reportedAt)}`,actions:`<button class="btn btn-primary btn-sm" data-assess="${t.id}" type="button">Assess</button>`}))),'',{flush:true,icon:'alert-circle',count:assess.length,attn:true})}</div>`:'';
 const segOpts=[{value:'all',label:'All open',count:openTickets().length},{value:'open',label:'Awaiting assessment',count:assessN}];
 segOpts.push({value:'active',label:'In progress',count:tickets.filter(t=>t.stage==='assigned').length},{value:'Resolved',label:'Resolved',count:tickets.filter(t=>t.stage==='resolved').length});
 $('ticketSeg').innerHTML=segmented('ticketStatusFilter',segOpts,sf,'maintenance');
 // Main queue — maintenance staff see everything reported; they can only update forwarded work orders
 let list=tickets.filter(t=>t.stage!=='resolved');
 if(sf==='open')list=list.filter(t=>t.stage==='assessment');
 else if(sf==='all'&&showQueue)list=list.filter(t=>t.stage!=='assessment');
 else if(sf==='active')list=list.filter(t=>t.stage==='assigned');
 else if(sf==='Resolved')list=tickets.filter(t=>t.stage==='resolved');
 if(pf!=='all')list=list.filter(t=>t.priority===pf);
 if(cf!=='all')list=list.filter(t=>t.category===cf);
 list=[...list].sort(pri);
 $('ticketList').innerHTML=list.map(ticketCard).join('')||`<div class="card">${showQueue&&sf==='all'&&pf==='all'&&cf==='all'?empty('No other open work orders.','Issues awaiting your assessment are listed above.',{icon:'tool'}):empty('No work orders match these filters.','Resolved work orders are under the Resolved filter.',{icon:'tool'})}</div>`;
 // Repair history
 const resolved=tickets.filter(t=>t.stage==='resolved');
 $('repairHistoryPanel').innerHTML=`<div class="card-head"><div><div class="card-title">${icon('history','sm')}Repair history</div><p class="card-sub">Completed work orders and the parts used</p></div></div>`+
  (resolved.length?`<div class="table-wrap"><table class="data responsive"><thead><tr><th>Room</th><th>Issue</th><th>Category</th><th>Technician</th><th>Parts</th><th>Resolved</th></tr></thead><tbody>${resolved.map(t=>`<tr class="clickable" data-ticket-log="${t.id}" data-rowclick tabindex="0"><td data-label="Room"><strong>${t.room}</strong></td><td class="primary-cell" data-label="Issue"><span class="cell-main">${esc(t.issue)}</span></td><td data-label="Category">${t.category}</td><td data-label="Technician">${esc(t.assignedTo)}</td><td data-label="Parts">${esc(t.parts)||'—'}</td><td data-label="Resolved">${fmtDT(t.resolvedAt)}</td></tr>`).join('')}</tbody></table></div>`:`<div class="card-body">${empty('No completed repairs yet.','',{compact:true})}</div>`);
 bindAll($('maintenance'));
}
function bindTicketActions(){bindAll();}
function showTicketLog(id){
 const t=tickets.find(x=>x.id===id);if(!t)return;
 const foot=[];
 if(currentUser.role==='supervisor'&&t.stage==='assessment')foot.push(`<button class="btn btn-primary" data-assess="${t.id}" type="button">Assess &amp; forward</button>`);
 if(currentUser.role==='maintenance'&&t.stage==='assigned')foot.push(`<button class="btn btn-primary" data-ticket="${t.id}" type="button">${icon('edit','sm')}Update progress</button>`);
 openDrawer({eyebrow:`Work order · Room ${t.room}`,title:t.issue,meta:prioTag(t.priority)+chip(t.status,ticketTone(t),{dot:true}),
   body:`<section class="drawer-section"><h3>${icon('file','sm')}Details</h3>${kv([
     ['Work order',esc(t.ticketNo||'—')],['Reported by',esc(t.reportedBy),fmtDT(t.reportedAt)],['How it was reported',ticketSource(t)],
     t.reports>1&&['Reports',`${t.reports} reports of the same problem`,'See the activity log'],
     t.item&&['Item',esc(t.item)],['What is wrong',esc(t.description||t.issue),'','full'],t.notes&&['Notes',esc(t.notes),'','full'],
     t.suggestedPriority&&['Suggested urgency',esc(t.suggestedPriority)],
     ['Category',t.category],['Room impact',t.impact||'Not assessed yet'],
     ['Assigned to',esc(t.assignedTo)||'Unassigned'],['Estimated completion',t.eta?fmtDT(t.eta):'—'],
     ['Parts used',esc(t.parts)||'None recorded']
   ])}</section>
   <section class="drawer-section"><h3>${icon('history','sm')}Activity log</h3><div class="timeline">${t.history.map((h,i)=>`<div class="tl-item ${i===t.history.length-1&&t.stage==='resolved'?'done':''}"><span class="tl-dot"></span><div class="tl-body"><strong>${esc(h.what)}</strong><small>${esc(h.who)} · ${fmtDT(h.when)}</small></div></div>`).join('')}</div></section>`,
   foot:foot.join('')});
}
function showRoomLogs(){
 $('modalTitle').textContent='Room maintenance logs';
 $('modalDesc').textContent='Every work order, grouped by room.';$('modalDesc').classList.remove('hidden');
 const byRoom={};
 tickets.forEach(t=>{(byRoom[t.room]=byRoom[t.room]||[]).push(t);});
 $('modalContent').innerHTML=`<div class="stack">${Object.keys(byRoom).sort().map(r=>card(`Room ${r}`,'',listOf(byRoom[r].map(t=>listItem({title:esc(t.issue),sub:`${t.category} · ${fmtDT(t.reportedAt)}`,meta:chip(t.status,ticketTone(t),{dot:true})}))),'',{flush:true,count:byRoom[r].length})).join('')}</div>`;
 openBackdrop('modalBackdrop');
}

/* ============================================================
   GUEST REQUESTS
   ============================================================ */
let requestItems=[{name:'Extra pillow',qty:1,price:0,custom:''}];
function renderRequestItems(){
 $('requestItems').innerHTML=requestItems.map((r,i)=>`<div class="request-item-row">
   <select data-r-item="${i}" aria-label="Item ${i+1}">${REQUEST_CATALOG.map(c=>`<option value="${c.name}" data-price="${c.price}" ${r.name===c.name?'selected':''}>${c.name}${c.price?` · ${money(c.price)}`:''}</option>`).join('')}</select>
   <input type="number" min="1" value="${r.qty}" data-r-qty="${i}" aria-label="Quantity for item ${i+1}">
   <button type="button" class="icon-remove" data-r-remove="${i}" aria-label="Remove item ${i+1}" title="Remove">${icon('x','sm')}</button>
   ${r.name==='Other'?`<input class="custom-item" placeholder="Describe the requested item" value="${esc(r.custom)}" data-r-custom="${i}" aria-label="Describe custom item"><div class="input-prefix custom-price"><span>₱</span><input type="number" min="0" step="10" value="${r.price}" data-r-price="${i}" aria-label="Charge for custom item" title="Charge"></div>`:''}
 </div>`).join('');
 document.querySelectorAll('[data-r-item]').forEach(s=>s.onchange=()=>{
   const i=+s.dataset.rItem;requestItems[i].name=s.value;
   requestItems[i].price=+s.selectedOptions[0].dataset.price||0;
   renderRequestItems();
 });
 document.querySelectorAll('[data-r-qty]').forEach(q=>q.oninput=()=>{requestItems[+q.dataset.rQty].qty=Math.max(1,+q.value||1);updateCharge();});
 document.querySelectorAll('[data-r-custom]').forEach(c=>c.oninput=()=>{requestItems[+c.dataset.rCustom].custom=c.value;c.setAttribute('aria-invalid','false');});
 document.querySelectorAll('[data-r-price]').forEach(p=>p.oninput=()=>{requestItems[+p.dataset.rPrice].price=+p.value||0;updateCharge();});
 document.querySelectorAll('[data-r-remove]').forEach(b=>b.onclick=()=>{
   if(requestItems.length===1)return warn('A request needs at least one item.');
   requestItems.splice(+b.dataset.rRemove,1);renderRequestItems();
 });
 updateCharge();
}
const updateCharge=()=>$('chargePreview').textContent=money(requestItems.reduce((a,r)=>a+r.price*r.qty,0));
function renderRequests(){
 const occ=rooms.filter(r=>r.stay);
 const prev=$('requestRoom').value;
 $('requestRoom').innerHTML=occ.map(r=>`<option value="${r.n}">Room ${r.n} · ${r.stay.guest}</option>`).join('')||'<option value="">No in-house guests</option>';
 if(occ.some(r=>r.n===prev))$('requestRoom').value=prev;
 syncRequestGuest();
 const sf=$('requestStatusFilter').value;
 const canAdvance=['housekeeper','supervisor','frontdesk'].includes(currentUser.role);
 $('requestSeg').innerHTML=segmented('requestStatusFilter',[{value:'open',label:'Open',count:guestRequests.filter(r=>r.status!=='Delivered').length},{value:'Delivered',label:'Delivered',count:guestRequests.filter(r=>r.status==='Delivered').length},{value:'all',label:'All'}],sf,'requests');
 const shown=guestRequests.filter(r=>sf==='all'||(sf==='open'?r.status!=='Delivered':r.status===sf));
 $('activeRequests').innerHTML=shown.length?shown.map(r=>{const charge=r.items.reduce((a,i)=>a+i.price*i.qty,0);return listItem({lead:r.room,
   title:`<span class="req-items">${r.items.map(i=>`${esc(i.name)} ×${i.qty}`).join(', ')}</span>`,
   sub:`${esc(r.guest)} · logged by ${esc(r.by)} · ${fmtDT(r.createdAt)}${r.notes?` · “${esc(r.notes)}”`:''}`,
   meta:`${chip(r.status,REQ_TONE[r.status],{dot:true})}<small>${charge?money(charge)+' to room':'Free'}</small>`,
   actions:r.status!=='Delivered'&&canAdvance?`<button class="btn ${r.status==='Pending'?'btn-secondary':'btn-primary'} btn-sm" data-req-advance="${r.id}" type="button">${r.status==='Pending'?'Start delivery':'Mark delivered'}</button>`:''});}).join(''):`<div class="card-body">${empty(sf==='open'?'No open requests.':'No requests to show.',sf==='open'?'Everything requested has been delivered.':'',{compact:true,ok:sf==='open'})}</div>`;
 const noGuests=!occ.length;
 $('requestForm').querySelectorAll('button,select,textarea,input:not([readonly])').forEach(el=>el.disabled=noGuests);
 bindAll($('requests'));
}
function syncRequestGuest(){
 const r=rooms.find(x=>x.n===$('requestRoom').value);
 $('requestGuest').value=r&&r.stay?r.stay.guest:'—';
}

/* ============================================================
   LOST & FOUND
   ============================================================ */
const LF_ICON={'Electronics':'phone','Documents':'file','Jewelry / Accessories':'clock','Clothing':'tag','Bag / Wallet':'briefcase','Keys':'key','Other':'box'};
function renderLostFound(){
 const q=($('lostSearch').value||'').toLowerCase(),sf=$('lostStatusFilter').value;
 $('lostSeg').innerHTML=segmented('lostStatusFilter',[{value:'all',label:'All',count:lostItems.length},...['Stored','Claim pending','Released'].map(s=>({value:s,label:s,count:lostItems.filter(x=>x.status===s).length}))],sf,'lostfound');
 const list=lostItems.filter(x=>(`${x.item} ${x.location} ${x.reporter} ${x.category}`.toLowerCase().includes(q))&&(sf==='all'||x.status===sf));
 const canRelease=currentUser.role==='frontdesk';
 $('lostFoundGrid').innerHTML=list.map(x=>`<article class="lf-card">
   <div class="lf-thumb">${chip(x.status,LF_TONE[x.status],{dot:true})}${icon(LF_ICON[x.category]==='key'?'tag':(LF_ICON[x.category]||'box'))}</div>
   <div class="lf-body">
     <div><h3>${esc(x.item)}</h3><p class="text-3" style="font-size:var(--fs-sm)">${esc(x.category)} · ${esc(x.condition)}</p></div>
     <div class="lf-meta"><span>${icon('pin','sm')}<span class="truncate">Found in ${esc(x.location)}</span></span><span>${icon('clock','sm')}${fmtDT(x.when)}</span><span>${icon('user','sm')}Logged by ${esc(x.reporter)}</span></div>
   </div>
   <div class="lf-foot">
     <button class="btn btn-secondary btn-sm" data-lf-view="${x.id}" type="button">Details</button>
     ${canRelease&&x.status!=='Released'?`<button class="btn btn-primary btn-sm" data-release="${x.id}" type="button">${icon('shield','sm')}Verify &amp; release</button>`:''}
   </div>
 </article>`).join('')||`<div class="card" style="grid-column:1/-1">${empty(q?'No items match your search.':'No items in this status.',q?'Search by item, location or the staff member who logged it.':'',{icon:'briefcase'})}</div>`;
 bindAll($('lostfound'));
}
function showLostItem(id){
 const x=lostItems.find(i=>i.id===id);if(!x)return;
 const canRelease=currentUser.role==='frontdesk'&&x.status!=='Released';
 openDrawer({eyebrow:`Lost & found · ${x.category}`,title:x.item,meta:chip(x.status,LF_TONE[x.status],{dot:true}),
   body:`<section class="drawer-section"><h3>${icon('file','sm')}Record</h3>${kv([
     ['Found at',esc(x.location)],['Date found',fmtDT(x.when)],['Condition',esc(x.condition)],['Logged by',esc(x.reporter)],
     ['Stored at','Front Desk Lost &amp; Found Cabinet','','full'],['Description',esc(x.description),'','full']
   ])}</section>
   ${x.status==='Claim pending'&&x.claimant?`<section class="drawer-section"><h3>${icon('user','sm')}Claim</h3>${kv([['Claimant',esc(x.claimant)]])}</section>`:''}
   ${x.status==='Released'&&x.releasedBy?`<section class="drawer-section"><h3>${icon('shield','sm')}Release</h3>${kv([['Released to',esc(x.releasedTo||'Owner')],['Released by',esc(x.releasedBy),x.releasedAt?fmtDT(x.releasedAt):'']])}</section>`:''}
   ${currentUser.role!=='frontdesk'?`<div class="callout info">${icon('info','sm')}<span>Only the front desk can verify ownership and release an item to a guest.</span></div>`:''}`,
   foot:canRelease?`${x.status==='Stored'?`<button class="btn btn-secondary" data-claim="${x.id}" type="button">${icon('user','sm')}Record claim</button>`:''}<button class="btn btn-primary" data-release="${x.id}" type="button">${icon('shield','sm')}Verify &amp; release</button>`:''});
}
// Release is consequential and front-desk only, so it asks for confirmation.
async function releaseLostItem(id){
 const x=lostItems.find(i=>i.id===id);if(!x)return;
 if(currentUser.role!=='frontdesk')return warn('Only the front desk can verify and release an item.');
 const ok=await confirmDialog({title:`Release ${x.item}?`,
   body:`<p>Confirm you have checked the claimant's identity and that they described the item correctly.</p>${rows([['Item',esc(x.item)],['Found',`${esc(x.location)} · ${fmtDT(x.when)}`]])}
   <label class="field mt-4"><span class="field-label">Claimant name <span class="field-hint">Optional, kept on the record</span></span><input id="releaseClaimant" placeholder="Full name" value="${esc(x.claimant||'')}"></label>
   <label class="check-row mt-4"><input type="checkbox" id="releaseVerified"> Ownership verified</label>`,
   confirmLabel:'Release item',focus:'releaseClaimant',
   validate:()=>{if(!$('releaseVerified').checked){warn('Tick “Ownership verified” to release the item.');$('releaseVerified').focus();return false;}return true;}});
 if(!ok)return;
 const releasedTo=($('releaseClaimant').value||'').trim();
 const done=await act(()=>API.post(`/api/lost-and-found/${encodeURIComponent(id)}/release`,{ownershipVerified:true,releasedTo}),{success:`${x.item} released to its owner and logged.`});
 if(done)closeDrawer();
}
/* Front desk: record that a guest has claimed an item (Stored → Claim pending). */
async function claimLostItem(id){
 const x=lostItems.find(i=>i.id===id);if(!x)return;
 if(currentUser.role!=='frontdesk')return warn('Only the front desk can record a claim.');
 const ok=await confirmDialog({title:`Record a claim for ${x.item}?`,
   body:`<p>Use this when a guest says the item is theirs. Release it only after verifying ownership.</p>
   <label class="field mt-4"><span class="field-label">Claimant name</span><input id="claimName" placeholder="Full name"></label>
   <label class="field mt-4"><span class="field-label">Note <span class="field-hint">Optional</span></span><input id="claimNote" placeholder="How they described it, contact number…"></label>`,
   confirmLabel:'Record claim',focus:'claimName'});
 if(!ok)return;
 const done=await act(()=>API.post(`/api/lost-and-found/${encodeURIComponent(id)}/claim`,{claimantName:($('claimName').value||'').trim(),note:($('claimNote').value||'').trim()}),{success:`Claim recorded for ${x.item}.`});
 if(done)closeDrawer();
}

/* ============================================================
   INVENTORY  (supervisor / manager only for writes)
   ============================================================ */
function renderInventory(){
 const canEdit=canManageInventory();
 setPageSubtitle('inventory',canEdit
  ?'Add items, record stock movements, and keep levels above the reorder point.'
  :'View-only. Ask your supervisor to record a stock movement, or send a restock request.');
 document.querySelectorAll('.inventory-manage').forEach(e=>e.style.display=canEdit?'':'none');
 const f=$('inventoryFilter').value,q=($('inventorySearch').value||'').trim().toLowerCase();
 const open=restockRequests.filter(r=>r.status==='Open');
 $('inventoryStats').innerHTML=statStrip([
   {label:'Tracked items',value:inventory.length,sub:'in the store room'},
   {label:'Low stock',value:lowStock().length,sub:'at or below reorder',attn:lowStock().length>0,attr:'data-seg="inventoryFilter" data-value="low" data-render="inventory"',active:f==='low'},
   {label:'Movements logged',value:inventoryLog.length,sub:'recent activity'},
   {label:'Restock requests',value:open.length,sub:'from housekeepers',attn:open.length>0&&canEdit}
 ]);
 $('inventorySeg').innerHTML=segmented('inventoryFilter',[{value:'all',label:'All items',count:inventory.length},{value:'low',label:'Low stock',count:lowStock().length,dot:'bg-cleaning'}],f,'inventory');
 const shown=inventory.filter(x=>(f==='all'||x.stock<=x.reorder)&&(!q||`${x.item} ${x.category}`.toLowerCase().includes(q)));
 $('inventoryTable').innerHTML=shown.map(x=>{
   const i=inventory.indexOf(x);
   const low=x.stock<=x.reorder;
   const pct=Math.min(100,Math.round(x.stock/Math.max(1,x.reorder*2)*100));
   return `<tr class="${low?'row-warn':''}">
     <td class="primary-cell" data-label="Item"><span class="cell-main">${esc(x.item)}</span></td><td data-label="Category">${esc(x.category)}</td>
     <td data-label="Stock"><div class="stock-cell"><strong>${x.stock}</strong><span class="stock-bar${low?' low':''}" aria-hidden="true"><i style="width:${pct}%"></i></span></div></td>
     <td class="num" data-label="Reorder at">${x.reorder}</td>
     <td data-label="Status">${low?chip('Low stock','warning',{dot:true}):chip('In stock','success',{dot:true})}</td>
     <td data-label="Last updated">${fmtDT(x.lastUpdated)}<small>by ${esc(x.lastBy)}</small></td>
     <td class="actions inv-action-cell" data-label="">${canEdit?`<button class="btn btn-secondary btn-sm" data-stock="${i}" type="button">Update</button>`:'<span class="text-3" style="font-size:var(--fs-sm)">View only</span>'}</td>
   </tr>`;
 }).join('')||`<tr><td colspan="7" class="table-empty">${empty('No items match.','',{compact:true,icon:'search'})}</td></tr>`;
 $('restockRequestPanel').innerHTML=open.length?`<div style="margin-bottom:16px">${card('Restock requests','Raised by housekeepers on the floor',
   listOf(open.map(r=>listItem({lead:icon('refresh','sm'),leadTone:'warning',title:esc(r.item),sub:`Requested by ${esc(r.by)} · ${fmtDT(r.when)}${r.note?` · “${esc(r.note)}”`:''}`,actions:canEdit?`<button class="btn btn-primary btn-sm" data-fulfil="${r.id}" type="button">Record restock</button>`:chip('Open','warning',{dot:true})}))),
   '',{flush:true,icon:'refresh',count:open.length,attn:true})}</div>`:'';
 $('inventoryLogPanel').innerHTML=`<div class="card-head"><div><div class="card-title">${icon('history','sm')}Stock movement log</div><p class="card-sub">Every change is recorded against the staff member who made it</p></div></div>`+
  (inventoryLog.length?`<div class="table-wrap"><table class="data responsive"><thead><tr><th>Date</th><th>Item</th><th>Movement</th><th class="num">Qty</th><th>Recorded by</th><th>Reason</th></tr></thead><tbody>${inventoryLog.slice(0,12).map(l=>`<tr><td data-label="Date">${fmtDT(l.when)}</td><td class="primary-cell" data-label="Item"><span class="cell-main">${esc(l.item)}</span></td><td data-label="Movement">${chip(l.movement,/received|added/i.test(l.movement)?'success':/used|damaged/i.test(l.movement)?'neutral':'info')}</td><td class="num" data-label="Qty">${l.qty}</td><td data-label="Recorded by">${esc(l.by)}</td><td data-label="Reason">${esc(l.reason)}</td></tr>`).join('')}</tbody></table></div>`:`<div class="card-body">${empty('No stock movements recorded.','',{compact:true})}</div>`);
 bindAll($('inventory'));
}
function openStockModal(i){
 if(!canManageInventory())return warn('Only supervisors and managers can change stock levels.');
 delete $('inventoryUpdateForm').dataset.restock;
 $('inventoryItem').innerHTML=inventory.map((x,idx)=>`<option value="${idx}">${x.item} · current ${x.stock}</option>`).join('');
 $('inventoryItem').value=String(i);
 $('inventoryQty').value=1;$('inventoryReason').value='';clearValidation($('inventoryUpdateForm'));
 $('inventoryActor').textContent=`${currentUser.name} · ${currentUser.label}`;
 updateStockPreview();
 openBackdrop('inventoryUpdateBackdrop');
}
// Mirrors the movement maths in the submit handler, for live feedback only.
function updateStockPreview(){
 const item=inventory[+$('inventoryItem').value];if(!item)return;
 const qty=Math.max(0,+$('inventoryQty').value||0),mv=$('inventoryMovement').value;
 const after=mv==='Stock received'?item.stock+qty:(mv==='Stock used'||mv==='Damaged / written off')?Math.max(0,item.stock-qty):qty;
 $('inventoryQtyLabel').textContent=mv==='Physical count'?'Counted quantity':'Quantity';
 const low=after<=item.reorder;
 $('inventoryPreview').className=`full pay-summary ${low?'due':'settled'}`;
 $('inventoryPreview').innerHTML=`<span>${item.item}: ${item.stock} → after this movement${low?` · <strong>at or below reorder level (${item.reorder})</strong>`:''}</span><strong>${after}</strong>`;
}

/* ============================================================
   PAYMENTS LEDGER
   ============================================================ */
function filteredTransactions(){
 const range=$('transactionRange').value,m=$('transactionMethod').value,ty=$('transactionType').value;
 const from=$('transactionFrom').value,to=$('transactionTo').value;
 return transactions.filter(t=>{
   let ok=true;
   if(range==='today')ok=t.when.slice(0,10)===T;
   else if(range==='7')ok=new Date(t.when)>=dayOff(-6);
   else if(range==='30')ok=new Date(t.when)>=dayOff(-29);
   else if(range==='custom')ok=(!from||t.when>=from)&&(!to||t.when<=to);
   return ok&&(m==='all'||t.method===m)&&(ty==='all'||t.type===ty);
 }).sort((a,b)=>b.when.localeCompare(a.when));
}
const TX_TONE=t=>t.amount<0?'danger':/deposit forfeited/i.test(t.type)?'neutral':/damage|additional/i.test(t.type)?'warning':/deposit/i.test(t.type)?'info':'success';
function renderTransactions(){
 const types=[...new Set(transactions.map(t=>t.type))];
 if($('transactionType').options.length!==types.length+1){
   const keep=$('transactionType').value;
   $('transactionType').innerHTML='<option value="all">All types</option>'+types.map(t=>`<option>${t}</option>`).join('');
   $('transactionType').value=types.includes(keep)?keep:'all';
 }
 const custom=$('transactionRange').value==='custom';
 $('transactionFrom').classList.toggle('hidden-filter',!custom);
 $('transactionTo').classList.toggle('hidden-filter',!custom);
 const list=filteredTransactions();
 const inflow=list.filter(t=>t.amount>0).reduce((a,t)=>a+t.amount,0);
 const outflow=list.filter(t=>t.amount<0).reduce((a,t)=>a+t.amount,0);
 $('transactionStats').innerHTML=statStrip([
   {label:'Transactions',value:list.length,sub:'in this period'},
   {label:'Collected',value:money(inflow),sub:'payments received'},
   {label:'Refunds',value:money(outflow),sub:'returned to guests'},
   {label:'Net total',value:money(inflow+outflow),sub:'collected minus refunds'}
 ]);
 $('transactionTable').innerHTML=list.map(t=>{const res=reservations.find(r=>r.ref===t.ref);return `<tr>
   <td data-label="Date">${fmtDT(t.when)}</td>
   <td class="primary-cell" data-label="Guest"><span class="cell-main">${esc(t.guest)}</span></td>
   <td data-label="Reference">${res&&can('reservations')?`<button class="link-btn ref" data-view-res="${t.ref}" type="button">${t.booking||t.ref}</button>`:`<span class="ref">${t.booking||t.ref}</span>`}${t.booking&&t.booking!==t.ref?`<small>${t.ref}</small>`:''}</td>
   <td data-label="Room">${t.room}</td>
   <td data-label="Type">${chip(t.type,TX_TONE(t))}</td><td data-label="Method">${t.method}</td><td data-label="Processed by">${esc(t.staff)}</td>
   <td class="amt num ${t.amount<0?'neg':''}" data-label="Amount">${money(t.amount)}</td>
 </tr>`;}).join('')||`<tr><td colspan="8" class="table-empty">${empty('No transactions in this period.','Try a wider date range.',{icon:'card'})}</td></tr>`;
 bindAll($('transactions'));
}

/* ============================================================
   REPORTS
   ============================================================ */
let reportTab='overview';
const REPORT_TABS=[['overview','Overview','chart'],['reservations','Reservations','calendar'],['revenue','Revenue','wallet'],['housekeeping','Housekeeping','sparkle'],['maintenance','Maintenance & inventory','tool'],['requests','Guest requests','bell-desk'],['inspections','Inspections & damages','shield'],['pdf','PDF reports','download']];
function renderReports(){
 const days=+$('reportPeriod').value;
 const since=dayOff(-(days-1));
 const inRange=transactions.filter(t=>new Date(t.when)>=since);
 const revenue=inRange.filter(t=>t.amount>0).reduce((a,t)=>a+t.amount,0);
 const refunds=inRange.filter(t=>t.amount<0).reduce((a,t)=>a+t.amount,0);
 const byMethod={},byType={};
 inRange.forEach(t=>{byMethod[t.method]=(byMethod[t.method]||0)+t.amount;byType[t.type]=(byType[t.type]||0)+t.amount;});

 // Earlier days: rooms covered by a recorded stay (checked in, by booked dates). Today: live room status.
 const STAYED=['Checked in','Pending Room Inspection','Inspection Completed','Pending Damage Payment','Checked Out'];
 const occSeries=[];
 for(let i=days-1;i>=0;i--){
   const d=dayOff(-i),ymd=isoDate(d);
   const used=new Set(reservations.filter(r=>STAYED.includes(r.status)&&r.room&&r.room!=='—'&&r.checkIn<=ymd&&ymd<r.checkOut).map(r=>r.room));
   occSeries.push([days>7?d.getDate():d.toLocaleDateString('en-PH',{weekday:'short'}),i===0?occupancyRate():(rooms.length?Math.round(used.size/rooms.length*100):0)]);
 }

 const completed=tasks.filter(t=>t.status==='Completed');
 const hkPerf=housekeepers.map(h=>{
   const mine=tasks.filter(t=>t.staff===h);
   const done=mine.filter(t=>t.status==='Completed');
   const rework=done.filter(t=>t.inspection?.reworked).length;
   return {name:h,assigned:mine.length,done:done.length,rework,pass:done.length?Math.round((done.length-rework)/done.length*100):0};
 });
 const resolved=tickets.filter(t=>t.stage==='resolved');
 const byCat={};tickets.forEach(t=>byCat[t.category]=(byCat[t.category]||0)+1);
 const usage={};inventoryLog.filter(l=>l.movement==='Stock used').forEach(l=>usage[l.item]=(usage[l.item]||0)+l.qty);
 const reqItems={};guestRequests.forEach(r=>r.items.forEach(i=>reqItems[i.name]=(reqItems[i.name]||0)+i.qty));
 const reqDone=guestRequests.filter(r=>r.status==='Delivered').length;
 const metrics=list=>`<div class="metric-rows">${list.map(m=>`<div><span>${m[0]}</span><strong>${m[1]}</strong></div>`).join('')}</div>`;
 const bs=bookingStats(days),byRes=revenueByBooking(inRange);
 const groups=bs.list.filter(b=>roomCount_(b)>1);
 const groupRows=groups.map(b=>`<tr class="clickable" data-view-res="${b.ref}" data-rowclick tabindex="0"><td class="primary-cell" data-label="Booking"><span class="cell-main">${esc(b.guest)}</span><small><span class="ref">${b.ref}</span> · ${b.source}</small></td>
   <td data-label="Rooms">${b.members.map(m=>m.room&&m.room!=='—'?m.room:m.roomType).join(' · ')}<small>${plural(b.members.length,'room')}</small></td>
   <td data-label="Guests">${b.adults+b.kids} of ${capOf(b.members.map(m=>m.roomType))} beds</td>
   <td class="num" data-label="Room charges">${money(b.total)}</td><td class="num" data-label="Paid">${money(b.paid)}</td>
   <td class="num" data-label="Balance">${resBal(b)>0?`<span class="warn-text">${money(resBal(b))}</span>`:'<span class="ok-text">Paid</span>'}</td><td data-label="Status">${statusBadge(b.status)}</td></tr>`).join('');
 const resRows=byRes.slice(0,12).map(e=>`<tr><td class="primary-cell" data-label="Booking"><span class="cell-main">${esc(e.guest)}</span><small><span class="ref">${e.ref}</span>${e.rooms>1?` · ${plural(e.rooms,'room')}`:''}</small></td>
   <td class="num" data-label="Collected">${money(e.collected)}</td><td class="num" data-label="Refunds">${e.refunds?money(e.refunds):'—'}</td><td class="num" data-label="Net">${money(e.net)}</td></tr>`).join('');
 const roomDist=distBars([['Available',roomCount('available'),'available'],['Occupied',roomCount('occupied'),'occupied'],['Cleaning',roomCount('cleaning'),'cleaning'],['Maintenance',roomCount('maintenance'),'maintenance']]);

 const sections={
   overview:kpis([
     {label:'Occupancy rate',value:occupancyRate()+'%',sub:`${roomCount('occupied')} of ${rooms.length} rooms`,icon:'bed'},
     {label:'Revenue',value:money(revenue),sub:`last ${days} days`,icon:'wallet'},
     {label:'Rooms cleaned',value:completed.length,sub:'approved by supervisor',icon:'sparkle'},
     {label:'Repairs resolved',value:resolved.length,sub:'all time',icon:'tool'}
   ])+`<div class="report-grid">
     ${card('Occupancy trend',`Daily occupancy, last ${days} days`,rooms.length?barChart(occSeries.map(d=>[d[0],d[1],d[1]+'%']))+`<p class="chart-note">${icon('info','xs')}Earlier days are calculated from recorded stays using their booked dates. Today's bar is live room status.</p>`:empty('No rooms recorded yet.','Occupancy appears once rooms are added.'),'',{icon:'trend'})}
     ${card('Room status distribution','Current state of every room',roomDist,`<button class="btn btn-secondary btn-sm" type="button" data-export-pdf="occupancy">${icon('download','sm')}Occupancy PDF</button>`,{icon:'grid'})}
   </div>`,
   reservations:kpis([
     {label:'Reservations',value:bs.reservations,sub:`bookings with a stay in the last ${days} days`,icon:'calendar'},
     {label:'Rooms booked',value:bs.roomsBooked,sub:'rooms in those bookings',icon:'bed'},
     {label:'Group reservations',value:bs.groupReservations,sub:`${plural(bs.roomsInGroups,'room')} · two or more rooms each`,icon:'users'},
     {label:'Upcoming',value:bs.upcoming.reservations,sub:`arriving after today · ${plural(bs.upcoming.rooms,'room')}`,icon:'door-in'}
   ])+`<div class="report-grid">
     ${card('By booking source',`Reservations and rooms, last ${days} days`,Object.keys(bs.bySource).length?distBars(Object.entries(bs.bySource).sort((a,b)=>b[1].reservations-a[1].reservations).map(([k,v])=>[k,v.reservations,'',`${v.reservations} · ${plural(v.rooms,'room')}`])):empty('No reservations in this period.','',{compact:true}),'',{icon:'chart'})}
     ${card('How reservations are counted','',`<p class="chart-note" style="margin:0">${icon('info','xs')}A booking with several rooms is one reservation; each of its rooms counts under rooms booked. Rooms removed from a booking and cancelled bookings are not counted. A reservation is in the period when its stay overlaps it.</p>`,'',{icon:'info'})}
     ${card('Group reservations',`Bookings with two or more rooms, last ${days} days`,groups.length?`<div class="table-wrap"><table class="data responsive"><thead><tr><th>Booking</th><th>Rooms</th><th>Guests</th><th class="num">Room charges</th><th class="num">Paid</th><th class="num">Balance</th><th>Status</th></tr></thead><tbody>${groupRows}</tbody></table></div>`:`<div class="card-body">${empty('No group reservations in this period.','',{compact:true})}</div>`,'',{icon:'users',flush:true,cls:'span-2'})}
   </div>`,
   revenue:`<div class="report-grid">
     ${card('Revenue summary',`Payments received over the last ${days} days`,metrics([['Gross collected',money(revenue)],['Refunds',money(refunds)],['Net revenue',money(revenue+refunds)],['Average per transaction',money(inRange.length?revenue/inRange.length:0)]])+`<h3 class="sub-head">By payment method</h3>${distBars(Object.entries(byMethod).map(([k,v])=>[k,Math.abs(v),'',money(v)]))}`,`<button class="btn btn-secondary btn-sm" type="button" data-export-pdf="payments">${icon('download','sm')}Payments PDF</button>`,{icon:'wallet'})}
     ${card('Revenue by type','Where the money came from',distBars(Object.entries(byType).map(([k,v])=>[k,Math.abs(v),'',money(v)])),'',{icon:'chart'})}
     ${card('Revenue by reservation',`${plural(byRes.length,'reservation')} with payments in the last ${days} days · a multi-room booking is one row`,byRes.length?`<div class="table-wrap"><table class="data responsive"><thead><tr><th>Booking</th><th class="num">Collected</th><th class="num">Refunds</th><th class="num">Net</th></tr></thead><tbody>${resRows}</tbody></table></div>${byRes.length>12?`<p class="chart-note">${icon('info','xs')}Showing the 12 largest of ${byRes.length}. Every payment, deposit and refund of a booking's rooms is added up once under that booking.</p>`:`<p class="chart-note">${icon('info','xs')}Every payment, deposit and refund of a booking's rooms is added up once under that booking.</p>`}`:`<div class="card-body">${empty('No payments in this period.','',{compact:true})}</div>`,'',{icon:'wallet',flush:true,cls:'span-2'})}
     ${card(`Daily revenue · last ${Math.min(days,14)} days`,'Net of refunds, from the transaction ledger',barChart(revenueSeries(Math.min(days,14)).map(d=>[d.label,d.value,money(d.value)])),'',{icon:'trend',cls:'span-2'})}
   </div>`,
   housekeeping:`<div class="report-grid">
     ${card('Housekeeping performance','Task completion and inspection pass rate by staff',`<div class="table-wrap"><table class="data responsive"><thead><tr><th>Housekeeper</th><th class="num">Assigned</th><th class="num">Completed</th><th class="num">Returned for recleaning</th><th>First-pass rate</th></tr></thead><tbody>${hkPerf.map(h=>`<tr><td class="primary-cell" data-label="Housekeeper"><span class="cell-main">${h.name}</span></td><td class="num" data-label="Assigned">${h.assigned}</td><td class="num" data-label="Completed">${h.done}</td><td class="num" data-label="Recleaned">${h.rework}</td><td data-label="First-pass">${h.done?chip(h.pass+'%',h.pass>=90?'success':h.pass>=70?'warning':'danger'):'<span class="text-3">—</span>'}</td></tr>`).join('')}</tbody></table></div>`,`<button class="btn btn-secondary btn-sm" type="button" data-export-pdf="housekeeping">${icon('download','sm')}Performance PDF</button>`,{icon:'users',flush:true,cls:'span-2'})}
     ${card('Throughput','Current shift',progressRow('Rooms completed',completed.length,tasks.length)+progressRow('Awaiting inspection',readyForInspection().length,tasks.length)+progressRow('Passed first inspection',completed.filter(t=>!t.inspection?.reworked).length,completed.length||1),'',{icon:'trend'})}
     ${card('Workload','Active tasks per housekeeper',workloadBars(),'',{icon:'users'})}
   </div>`,
   maintenance:`<div class="report-grid">
     ${card('Maintenance statistics','Work order volume and outcomes',metrics([['Total work orders',tickets.length],['Resolved',resolved.length],['Still open',openTickets().length],['High priority open',openTickets().filter(t=>t.priority==='High').length]])+`<h3 class="sub-head">By category</h3>${distBars(Object.entries(byCat))}`,`<button class="btn btn-secondary btn-sm" type="button" data-export-pdf="maintenance">${icon('download','sm')}Maintenance PDF</button>`,{icon:'tool'})}
     ${card('Inventory usage','Consumption and items needing reorder',Object.keys(usage).length?`${distBars(Object.entries(usage))}<h3 class="sub-head">Below reorder level</h3>${lowStock().length?`<div class="card flush">${listOf(lowStock().map(i=>listItem({title:esc(i.item),sub:i.category,meta:`<span class="warn-text">${i.stock}</span><small>reorder at ${i.reorder}</small>`})))}</div>`:empty('All items are above reorder level.','',{compact:true,ok:true})}`:empty('No usage recorded yet.'),'',{icon:'package'})}
   </div>`,
   requests:`<div class="report-grid">
     ${card('Guest request summary','Volume and fulfilment rate',metrics([['Total requests',guestRequests.length],['Delivered',reqDone],['Fulfilment rate',`${guestRequests.length?Math.round(reqDone/guestRequests.length*100):0}%`]]),'',{icon:'bell-desk'})}
     ${card('Most requested items','Quantity requested',Object.keys(reqItems).length?distBars(Object.entries(reqItems).sort((a,b)=>b[1]-a[1])):empty('No requests logged.'),'',{icon:'chart'})}
   </div>`,
   inspections:incidentReports(),
   pdf:pdfReportsSection(days)
 };
 $('reportTabs').innerHTML=REPORT_TABS.map(([k,l,ic])=>`<button class="tab${k===reportTab?' active':''}" role="tab" aria-selected="${k===reportTab}" data-report-tab="${k}" type="button">${icon(ic,'sm')}${l}</button>`).join('');
 $('reportsContent').innerHTML=REPORT_TABS.map(([k])=>`<div data-report-section="${k}" role="tabpanel"${k===reportTab?'':' hidden'}>${sections[k]}</div>`).join('');
 bindAll($('reports'));
}
// Reports page tab listing the printable PDF reports.
function pdfReportsSection(days){
 return `<div class="report-grid">${card('Printable PDF reports',`A4 business reports in the SIROMS report style, built from the latest data when you export. Dated records are limited to the period selected above (last ${days} days); snapshot reports show the moment of export.`,
   `<div class="list pdf-list">${PDF_CATALOG.map(c=>listItem({lead:icon('file','sm'),title:c.name,sub:`${c.desc} <span class="pdf-meta">${c.layout}</span>`,actions:`<button class="btn btn-secondary btn-sm" type="button" data-export-pdf="${c.key}" aria-label="Export ${c.name} as PDF">${icon('download','sm')}Export PDF</button>`})).join('')}</div>
   <p class="chart-note pdf-foot">${icon('info','xs')}Every figure comes from records stored in SIROMS; nothing is estimated.</p>`,
   '',{icon:'download',flush:true,cls:'span-2'})}</div>`;
}
function incidentReports(){
 const damaged=incidents.filter(i=>i.category==='Damaged Item');
 const missing=incidents.filter(i=>i.category==='Missing Item');
 const totalCharged=incidents.reduce((a,i)=>a+incidentCost(i),0);
 const recovered=incidents.filter(i=>i.status==='Paid').reduce((a,i)=>a+incidentCost(i),0);
 const waived=incidents.filter(i=>i.status==='Waived').reduce((a,i)=>a+incidentCost(i),0);
 // Most frequently damaged rooms & items
 const byRoom={},byItem={};
 incidents.forEach(i=>{byRoom[i.room]=(byRoom[i.room]||0)+1;byItem[i.item]=(byItem[i.item]||0)+ (i.category==='Missing Item'?i.qty:1);});
 const topRooms=Object.entries(byRoom).sort((a,b)=>b[1]-a[1]).slice(0,6);
 const topItems=Object.entries(byItem).sort((a,b)=>b[1]-a[1]).slice(0,6);
 // Security deposit transactions
 const depositTx=transactions.filter(t=>['Deposit refund','Deposit forfeited','Damage charge'].includes(t.type));
 const metrics=list=>`<div class="metric-rows">${list.map(m=>`<div><span>${m[0]}</span><strong>${m[1]}</strong></div>`).join('')}</div>`;
 return `<div class="report-grid">
   ${card('Damage incidents','Damage reports and their financial recovery',metrics([['Total incidents',incidents.length],['Damaged items',damaged.length],['Total charged',money(totalCharged)],['Recovered',money(recovered)],['Waived',money(waived)]])+`<h3 class="sub-head">By status</h3>${distBars([['Pending',incidents.filter(i=>i.status==='Pending').length],['Paid',incidents.filter(i=>i.status==='Paid').length],['Waived',incidents.filter(i=>i.status==='Waived').length]])}`,'',{icon:'alert'})}
   ${card('Missing items','Items reported missing at checkout',missing.length?`<div class="table-wrap"><table class="data responsive"><thead><tr><th>Item</th><th>Room</th><th class="num">Qty</th><th class="num">Cost</th><th>Status</th></tr></thead><tbody>${missing.map(i=>`<tr><td class="primary-cell" data-label="Item"><span class="cell-main">${esc(i.item)}</span></td><td data-label="Room">${i.room}</td><td class="num" data-label="Qty">${i.qty}</td><td class="num" data-label="Cost">${money(incidentCost(i))}</td><td data-label="Status">${chip(i.status,INC_TONE[i.status],{dot:true})}</td></tr>`).join('')}</tbody></table></div>`:`<div class="card-body">${empty('No missing items reported.','',{compact:true,ok:true})}</div>`,'',{icon:'search',flush:true})}
   ${card('Most frequently damaged rooms','Rooms with the most incidents',topRooms.length?distBars(topRooms.map(([r,c])=>[`Room ${r}`,c])):empty('No incidents recorded.'),'',{icon:'grid'})}
   ${card('Most frequently damaged items','Items reported most often',topItems.length?distBars(topItems):empty('No incidents recorded.'),'',{icon:'box'})}
   ${card('Security deposit transactions','Refunds, forfeitures and damage charges',depositTx.length?`<div class="table-wrap"><table class="data responsive"><thead><tr><th>Date</th><th>Guest</th><th>Room</th><th>Type</th><th class="amt-head">Amount</th></tr></thead><tbody>${depositTx.map(t=>`<tr><td data-label="Date">${fmtDT(t.when)}</td><td class="primary-cell" data-label="Guest"><span class="cell-main">${esc(t.guest)}</span></td><td data-label="Room">${t.room}</td><td data-label="Type">${chip(t.type,TX_TONE(t))}</td><td class="amt num ${t.amount<0?'neg':''}" data-label="Amount">${money(t.amount)}</td></tr>`).join('')}</tbody></table></div>`:`<div class="card-body">${empty('No security deposit transactions yet.','They appear when the front desk completes a checkout.',{compact:true})}</div>`,'',{icon:'shield',flush:true,cls:'span-2'})}
 </div>`;
}

/* ============================================================
   NOTIFICATIONS
   The server stores a title, text and roles for each notification (no
   record link), so the destination is worked out from the notification's
   title plus the room number or booking reference in its text, and checked
   against current data before it is opened. Read state is per user on the
   server (POST /api/notifications/:id/read and /read-all).
   ============================================================ */
const myNotifications=()=>currentUser?notifications.filter(n=>n.roles.includes(currentUser.role)):[];
function setNotificationPanel(open,o={}){
 const p=$('notificationPanel'),b=$('notificationButton');
 p.classList.toggle('show',open);
 b.setAttribute('aria-expanded',String(open));
 if(open){
   renderNotifications();
   setTimeout(()=>{(p.querySelector('.notification-item.unread')||p.querySelector('.notification-item')||$('markAllRead')).focus({preventScroll:true});},20);
 }else if(o.returnFocus)b.focus({preventScroll:true});
}
const closeNotifications=o=>setNotificationPanel(false,o);
function renderNotifications(){
 if(!currentUser)return;
 const list=myNotifications();
 const unread=list.filter(n=>n.unread).length;
 const focusedId=document.activeElement&&document.activeElement.dataset?document.activeElement.dataset.notif:null;
 $('notificationList').innerHTML=list.length?`<ul class="np-list" role="list">${list.map(n=>{const hint=notificationHint(n);return `<li><button type="button" class="notification-item ${n.unread?'unread':''}" data-notif="${esc(n.id)}" aria-label="${esc(`${n.unread?'Unread: ':''}${n.title}. ${n.text}. ${hint}`)}"><span class="n-dot" aria-hidden="true"></span><span class="n-body"><strong>${esc(n.title)}</strong><p>${esc(n.text)}</p><small>${fmtTime(n.when)}${n.unread?' · New':''}<span class="n-open">${esc(hint)}${icon('arrow-right','xs')}</span></small></span></button></li>`;}).join('')}</ul>`:`<div class="card-body">${empty('You’re all caught up.','',{compact:true,ok:true})}</div>`;
 $('notificationDot').style.display=unread?'block':'none';
 $('notificationButton').setAttribute('aria-label',unread?`Notifications, ${unread} unread`:'Notifications');
 $('markAllRead').disabled=!unread;
 $('notificationList').querySelectorAll('[data-notif]').forEach(b=>{b.onclick=e=>{e.stopPropagation();openNotification(b.dataset.notif);};});
 if(focusedId){const f=[...$('notificationList').querySelectorAll('[data-notif]')].find(x=>x.dataset.notif===focusedId);if(f)f.focus({preventScroll:true});}
}
const notificationHint=n=>{const t=notificationTarget(n);return t?t.label:'Mark as read';};
// The page a notification belongs to, used when its record can no longer be opened.
const NOTIF_PAGE={'New online bookings':'reservations','Payment outstanding':'checkin','Room issue awaiting assessment':'maintenance','Room ready for inspection':'housekeeping','Low stock alert':'inventory','Restock requested':'inventory','Work order in progress':'maintenance','New work order':'maintenance','Repair completed':'maintenance','New task assigned':'housekeeping','Room returned':'housekeeping','Room needs turnover':'housekeeping','Room ready for cleaning':'housekeeping','Room available':'rooms','Room inspection needed':'inspection','Inspection completed':'checkin','New guest request':'requests'};
// Resolve a notification into an action the current user may take now, or null
// when the record has been handled, removed, or is not accessible to this role.
function notificationTarget(n){
 if(!currentUser)return null;
 const role=currentUser.role;
 const roomNo=(String(n.text).match(/\bRoom (\d{3})\b/)||[])[1];
 const room=roomNo?rooms.find(x=>x.n===roomNo):null;
 const later=fn=>()=>setTimeout(fn,60);
 const roomDrawer=()=>room&&can('rooms')?{label:`Open Room ${room.n}`,run:()=>{go('rooms');later(()=>openRoomDrawer(room.n))();}}:null;
 const openTask=()=>room&&tasks.find(t=>t.room===room.n&&t.status!=='Completed'&&t.kind!=='inspection');
 const openTicket=(stage)=>room&&tickets.find(t=>t.room===room.n&&t.stage!=='resolved'&&(!stage||t.stage===stage));
 switch(n.title){
   case 'New online bookings':
     return role==='frontdesk'&&onlineBookings.length?{label:'Review bookings',run:()=>{go('reservations');later(openReservationModal)();}}:null;
   case 'Payment outstanding':{
     const ref=(String(n.text).match(/\(([A-Z]+-[\w-]+)\)/)||[])[1];
     const r=ref&&(bookingOf(ref)||reservations.find(x=>x.ref===ref));
     return r&&resBal(r)>0&&['Confirmed','Pending payment','Needs review'].includes(r.status)&&can('checkin')?{label:'Collect payment',run:()=>openReservationContext(r.ref)}:null;
   }
   case 'Room issue awaiting assessment':{
     const t=openTicket('assessment');
     return t&&can('maintenance')?{label:'Assess work order',run:()=>openTicketContext(t.id)}:null;
   }
   case 'New work order':case 'Work order in progress':{
     const t=openTicket();
     return t&&can('maintenance')?{label:'Open work order',run:()=>openTicketContext(t.id)}:null;
   }
   case 'Repair completed':{
     const t=room&&[...tickets].filter(x=>x.room===room.n&&x.stage==='resolved').sort((a,b)=>String(b.resolvedAt).localeCompare(String(a.resolvedAt)))[0];
     if(t&&can('maintenance'))return {label:'View work order',run:()=>openTicketContext(t.id)};
     return roomDrawer();
   }
   case 'Room ready for inspection':{
     const t=room&&tasks.find(x=>x.room===room.n&&x.status==='Ready for Inspection'&&x.kind!=='inspection');
     return t&&role==='supervisor'?{label:'Inspect room',run:()=>{go('housekeeping');later(()=>openInspect(t.id))();}}:null;
   }
   case 'Room needs turnover':case 'Room ready for cleaning':{
     const t=openTask();
     if(!t)return null;
     if(role==='supervisor'&&t.staff==='Unassigned')return {label:'Assign housekeeper',run:()=>{go('housekeeping');later(()=>openAssignModal(t.id))();}};
     return can('housekeeping')?{label:'Open housekeeping',run:()=>go('housekeeping')}:null;
   }
   case 'New task assigned':case 'Room returned':{
     const t=openTask();
     return t&&can('housekeeping')&&(role!=='housekeeper'||t.staff===currentUser.name)?{label:'Open my tasks',run:()=>go('housekeeping')}:null;
   }
   case 'Room available':
     return room&&room.status==='available'?roomDrawer():null;
   case 'Room inspection needed':
     return room&&room.stay&&room.stay.inspStatus==='pending'&&can('inspection')?{label:'Open inspection',run:()=>openInspectionFor(room.n)}:null;
   case 'Inspection completed':
     return room&&room.stay&&room.stay.inspStatus==='done'&&can('checkin')?{label:'Open check-out',run:()=>openCheckoutFor(room.n,`${room.stay.guest}: review the inspection and finalise checkout.`)}:null;
   case 'New guest request':
     return room&&guestRequests.some(q=>q.room===room.n&&q.status!=='Delivered')&&can('requests')?{label:'Open guest requests',run:()=>go('requests')}:null;
   case 'Low stock alert':case 'Restock requested':
     return can('inventory')?{label:'Open inventory',run:()=>go('inventory')}:null;
 }
 return null;
}
// Click / Enter / Space: mark read on the server, close the panel and open the record.
async function openNotification(id){
 const n=notifications.find(x=>x.id===id);
 if(!n){renderNotifications();return;}
 const target=notificationTarget(n);
 closeNotifications();
 if(n.unread){
   n.unread=false;renderNotifications();            // update the dot immediately
   API.post(`/api/notifications/${encodeURIComponent(n.id)}/read`).catch(e=>{n.unread=true;renderNotifications();handleApiError(e);});
 }
 if(target){
   try{target.run();}catch(err){console.error('[SIROMS] notification link failed',err);showToast('Marked as read. The related record could not be opened.','info');}
   return;
 }
 // Missing or stale destination: show the most relevant page the user can open.
 const page=NOTIF_PAGE[n.title];
 if(page&&can(page)&&page!==currentPage){go(page);showToast(`Marked as read. That item has already been handled, so here is ${PAGE_META[page][0]} instead.`,'info');}
 else showToast('Marked as read. That item has already been handled.','info');
}

/* ============================================================
   EXPORTS
   ============================================================ */
function downloadCSV(name,rows){
 const csv=rows.map(r=>r.map(v=>`"${String(v).replaceAll('"','""')}"`).join(',')).join('\n');
 const a=document.createElement('a');
 a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));
 a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),500);
 showToast(`${name} downloaded.`);
}

/* ============================================================
   PDF REPORTS — engine
   A small, dependency-free PDF writer (A4, Helvetica) and a report
   layout engine. Everything runs in the browser: no network, no build.
   Text uses the PDF standard fonts with WinAnsi encoding, so the peso
   sign (not in that encoding) is written as "PHP" in reports.
   ============================================================ */
const PDF_W={R:[278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,350,556,350,222,556,333,1000,556,556,333,1000,667,333,1000,350,611,350,350,222,222,333,333,350,556,1000,333,1000,500,333,944,350,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500],B:[278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,350,556,350,278,556,500,1000,556,556,333,1000,667,333,1000,350,611,350,350,278,278,500,500,350,556,1000,333,1000,556,333,944,350,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556]};
const PDF_SPECIAL={'€':0x80,'‚':0x82,'ƒ':0x83,'„':0x84,'…':0x85,'†':0x86,'‡':0x87,'ˆ':0x88,'‰':0x89,'Š':0x8A,'‹':0x8B,'Œ':0x8C,'Ž':0x8E,'‘':0x91,'’':0x92,'“':0x93,'”':0x94,'•':0x95,'–':0x96,'—':0x97,'˜':0x98,'™':0x99,'š':0x9A,'›':0x9B,'œ':0x9C,'ž':0x9E,'Ÿ':0x9F};
// Unicode string -> one-byte-per-char WinAnsi string. Unsupported characters are replaced, never dropped silently.
function pdfText(s){
 let out='';
 for(const ch of String(s??'').replace(/₱\s?/g,'PHP ').replace(/[    ]/g,' ').replace(/→/g,'->').replace(/≥/g,'>=').replace(/≤/g,'<=')){
   const c=ch.codePointAt(0);
   if(c>=32&&c<127)out+=ch;
   else if(PDF_SPECIAL[ch])out+=String.fromCharCode(PDF_SPECIAL[ch]);
   else if(c>=0xA0&&c<=0xFF)out+=ch;
   else if(c===10||c===9)out+=' ';
   else out+='?';
 }
 return out;
}
const pdfWidth=(enc,size,bold)=>{const w=PDF_W[bold?'B':'R'];let t=0;for(let i=0;i<enc.length;i++){const c=enc.charCodeAt(i);t+=(c>=32&&c<=255?w[c-32]:556);}return t*size/1000;};
const pdfColor=hex=>{const h=hex.replace('#','');return [0,2,4].map(i=>(parseInt(h.slice(i,i+2),16)/255).toFixed(3)).join(' ');};
const pdfNum=n=>(Math.round(n*100)/100).toString();

class PdfDoc{
 constructor(orientation){
   this.W=orientation==='landscape'?841.89:595.28;
   this.H=orientation==='landscape'?595.28:841.89;
   this.pages=[];this.addPage();
 }
 addPage(){this.ops=[];this.pages.push(this.ops);return this.pages.length;}
 setPage(i){this.ops=this.pages[i];}
 rect(x,y,w,h,fill,stroke,lw=0.5){
   const Y=this.H-y-h;
   if(fill)this.ops.push(`${pdfColor(fill)} rg`);
   if(stroke)this.ops.push(`${pdfColor(stroke)} RG ${lw} w`);
   this.ops.push(`${pdfNum(x)} ${pdfNum(Y)} ${pdfNum(w)} ${pdfNum(h)} re ${fill&&stroke?'B':fill?'f':'S'}`);
 }
 line(x1,y1,x2,y2,color='#D9D6CE',lw=0.6){this.ops.push(`${pdfColor(color)} RG ${lw} w ${pdfNum(x1)} ${pdfNum(this.H-y1)} m ${pdfNum(x2)} ${pdfNum(this.H-y2)} l S`);}
 // y is the text baseline, measured from the top of the page.
 text(x,y,str,o={}){
   const size=o.size||9,bold=!!o.bold;
   let enc=pdfText(str);
   if(o.maxW&&pdfWidth(enc,size,bold)>o.maxW){
     const ell=String.fromCharCode(0x85);
     while(enc.length&&pdfWidth(enc+ell,size,bold)>o.maxW)enc=enc.slice(0,-1);
     enc=enc.replace(/\s+$/,'')+ell;
   }
   const w=pdfWidth(enc,size,bold);
   const X=o.align==='right'?x-w:o.align==='center'?x-w/2:x;
   const s=enc.replace(/\\/g,'\\\\').replace(/\(/g,'\\(').replace(/\)/g,'\\)');
   this.ops.push(`BT ${pdfColor(o.color||'#2B2B27')} rg /${bold?'F2':'F1'} ${size} Tf ${o.spacing?`${o.spacing} Tc `:''}${pdfNum(X)} ${pdfNum(this.H-y)} Td (${s}) Tj ${o.spacing?'0 Tc ':''}ET`);
   return w;
 }
 width(str,size=9,bold=false){return pdfWidth(pdfText(str),size,bold);}
 // Largest font size (down to min) at which str fits in maxW.
 fit(str,size,min,bold,maxW){while(size>min&&this.width(str,size,bold)>maxW)size-=0.5;return size;}
 wrap(str,size,bold,maxW){
   const words=String(str??'').split(/\s+/).filter(Boolean),lines=[];let cur='';
   words.forEach(w=>{const t=cur?cur+' '+w:w;if(cur&&this.width(t,size,bold)>maxW){lines.push(cur);cur=w;}else cur=t;});
   if(cur)lines.push(cur);return lines;
 }
 output(meta={}){
   const objs=[];const add=s=>{objs.push(s);return objs.length;};
   const catalog=add(''),pagesId=add('');
   const f1=add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
   const f2=add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
   const kids=[];
   this.pages.forEach(ops=>{
     const body=ops.join('\n');
     const cs=add(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
     kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pdfNum(this.W)} ${pdfNum(this.H)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${cs} 0 R >>`));
   });
   objs[catalog-1]=`<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
   objs[pagesId-1]=`<< /Type /Pages /Kids [${kids.map(k=>k+' 0 R').join(' ')}] /Count ${kids.length} >>`;
   const d=new Date(),p=n=>String(n).padStart(2,'0');
   const str=s=>'('+pdfText(s).replace(/\\/g,'\\\\').replace(/\(/g,'\\(').replace(/\)/g,'\\)')+')';
   const info=add(`<< /Title ${str(meta.title||'SIROMS report')} /Author ${str(meta.author||'SIROMS')} /Subject ${str(meta.subject||'')} /Creator (SIROMS prototype) /Producer (SIROMS browser PDF export) /CreationDate (D:${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}) >>`);
   let out='%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';const offs=[];
   objs.forEach((o,i)=>{offs.push(out.length);out+=`${i+1} 0 obj\n${o}\nendobj\n`;});
   const xref=out.length;
   out+=`xref\n0 ${objs.length+1}\n0000000000 65535 f \n`+offs.map(o=>String(o).padStart(10,'0')+' 00000 n \n').join('');
   out+=`trailer\n<< /Size ${objs.length+1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF`;
   const bytes=new Uint8Array(out.length);for(let i=0;i<out.length;i++)bytes[i]=out.charCodeAt(i)&255;
   return bytes;
 }
}

/* ---------- Report layout ---------- */
// Palette taken from the SIROMS brand tokens (styles.css) so printed reports match the app.
const RPT={ink:'#2B2B27',muted:'#6B6A63',faint:'#8C8A82',rule:'#D9D6CE',tile:'#F2F1EC',head:'#2C302A',zebra:'#F6F5F1',track:'#E9E7E1',
 available:'#72846F',occupied:'#6F7E89',cleaning:'#B18A52',maintenance:'#A86F65',accent:'#4B514A',warnBg:'#F7F0E3',warnRule:'#E2CFAE'};
const RPT_SERIES=[RPT.available,RPT.occupied,RPT.cleaning,RPT.maintenance,RPT.accent,'#8C8A82'];

class ReportPDF{
 constructor(spec){
   this.spec=spec;
   this.doc=new PdfDoc(spec.orientation);
   this.M=spec.orientation==='landscape'?40:50;
   this.L=this.M;this.R=this.doc.W-this.M;this.CW=this.R-this.L;
   this.bottom=this.doc.H-46;   // footer starts below this line
   this.firstHeader();
 }
 brand(){
   const d=this.doc,y=this.M+4;
   d.text(this.L,y,'SIESTA SPACES',{size:11,bold:true,spacing:0.6});
   d.text(this.R,y,'SIROMS  /  OPERATIONS REPORTS',{size:7.5,bold:true,color:RPT.muted,align:'right',spacing:0.4});
   d.line(this.L,y+9,this.R,y+9,RPT.rule,0.8);
   return y+9;
 }
 firstHeader(){
   const s=this.spec,d=this.doc;let y=this.brand()+34;
   d.text(this.L,y,s.title,{size:s.orientation==='landscape'?22:25,bold:true});y+=17;
   d.text(this.L,y,s.subtitle,{size:10.5,color:RPT.muted});y+=22;
   (s.meta||[]).forEach(([k,v])=>{const kw=d.text(this.L,y,k+': ',{size:9,bold:true,color:RPT.ink});d.text(this.L+kw,y,v,{size:9,color:RPT.ink,maxW:this.CW-kw});y+=13.5;});
   this.y=y+8;
 }
 newPage(contLabel){
   this.doc.addPage();
   let y=this.brand()+20;
   this.doc.text(this.L,y,`${this.spec.title} (continued)`,{size:10,bold:true,color:RPT.muted});
   this.y=y+(contLabel?14:16);
   if(contLabel){this.doc.text(this.L,this.y,contLabel,{size:9,bold:true});this.y+=10;}
 }
 ensure(h,contLabel){if(this.y+h>this.bottom){this.newPage(contLabel);return true;}return false;}
 section(title,sub,minBody=60){
   this.ensure(34+minBody);
   this.y+=14;
   this.doc.text(this.L,this.y,title,{size:13,bold:true});this.y+=13;
   if(sub){this.doc.text(this.L,this.y,sub,{size:8.5,color:RPT.muted,maxW:this.CW});this.y+=6;}
   this.y+=8;
 }
 // tiles: [{label,value,sub,na}] — na=true renders "Not tracked" styling
 tiles(list,perRow){
   const n=perRow||Math.min(list.length,4),gap=10,w=(this.CW-gap*(n-1))/n,h=62;
   for(let i=0;i<list.length;i+=n){
     this.ensure(h+gap);
     list.slice(i,i+n).forEach((t,j)=>{
       const x=this.L+j*(w+gap),y=this.y,d=this.doc;
       d.rect(x,y,w,h,RPT.tile);
       const lab=String(t.label).toUpperCase(),iw=w-20;
       d.text(x+10,y+15,lab,{size:d.fit(lab,6.8,5.6,true,iw-2),bold:true,color:RPT.muted,maxW:iw,spacing:0.3});
       if(t.na)d.text(x+10,y+38,t.value||'Not tracked',{size:d.fit(t.value||'Not tracked',11,8,true,iw),bold:true,color:RPT.faint,maxW:iw});
       else d.text(x+10,y+40,String(t.value),{size:d.fit(String(t.value),20,10,true,iw),bold:true,maxW:iw});
       d.text(x+10,y+54,t.sub||'',{size:d.fit(t.sub||'',7,6,false,iw),color:RPT.muted,maxW:iw});
     });
     this.y+=h+gap;
   }
   this.y+=2;
 }
 // rows: [{label,value,display,color}] — horizontal share bars like the sample report
 bars(rows,o={}){
   const d=this.doc,x0=o.x??this.L,cw=o.w??this.CW,labelW=o.labelW??Math.min(150,cw*0.3),valW=o.valW??Math.min(120,cw*0.28);
   const max=o.max??Math.max(1,...rows.map(r=>Math.abs(r.value)));
   const trackX=x0+labelW,trackW=cw-labelW-valW-10;
   if(!rows.length){this.ensure(20);d.text(x0,this.y+10,o.empty||'No records in this period.',{size:9,color:RPT.muted});this.y+=22;return;}
   rows.forEach((r,i)=>{
     if(!o.noBreak)this.ensure(24);
     const y=o.noBreak?o.y+i*24:this.y;
     d.text(x0,y+11,r.label,{size:9,maxW:labelW-8});
     d.rect(trackX,y+4,trackW,9,RPT.track);
     const w=Math.max(r.value?2:0,Math.abs(r.value)/max*trackW);
     if(w)d.rect(trackX,y+4,w,9,r.color||RPT_SERIES[i%RPT_SERIES.length]);
     d.text(x0+cw,y+11,r.display??String(r.value),{size:8.5,bold:true,align:'right',maxW:valW});
     if(!o.noBreak)this.y+=24;
   });
   if(!o.noBreak)this.y+=4;
 }
 // Two bar charts side by side (landscape reports).
 barPair(left,right){
   const gap=36,w=(this.CW-gap)/2,h=Math.max(left.rows.length||1,right.rows.length||1)*24+30;
   this.ensure(h+30);
   const d=this.doc,y0=this.y;
   [[left,this.L],[right,this.L+w+gap]].forEach(([c,x])=>{
     d.text(x,y0+10,c.title,{size:10.5,bold:true});
     if(c.sub)d.text(x,y0+22,c.sub,{size:7.8,color:RPT.muted,maxW:w});
     if(!c.rows.length)d.text(x,y0+42,c.empty||'No records in this period.',{size:9,color:RPT.muted});
     else this.bars(c.rows,{x,w,y:y0+30,noBreak:true,labelW:Math.min(130,w*0.36),valW:Math.min(110,w*0.3),max:c.max});
   });
   this.y=y0+h+6;
 }
 // cols: [{label,w (fraction),align}] ; rows: arrays of cell strings ; o.total: array ; o.sampleFlags: booleans per row
 table(cols,rows,o={}){
   const d=this.doc,fs=o.size||(this.spec.orientation==='landscape'?7.6:8.6),rh=o.rowH||(this.spec.orientation==='landscape'?16:20);let hh=o.headH||(this.spec.orientation==='landscape'?20:24);
   const tw=cols.reduce((a,c)=>a+c.w,0),xs=[];let x=this.L;
   cols.forEach(c=>{xs.push(x);x+=c.w/tw*this.CW;});
   const cellX=(i)=>cols[i].align==='right'?xs[i]+cols[i].w/tw*this.CW-6:xs[i]+6;
   // Long column labels wrap onto a second line instead of being cut off.
   const hfs=fs-1.2,labels=cols.map((c,i)=>d.wrap(String(c.label).toUpperCase(),hfs,true,c.w/tw*this.CW-12).slice(0,2));
   const two=labels.some(l=>l.length>1);if(two)hh+=hfs+2;
   const head=()=>{
     d.rect(this.L,this.y,this.CW,hh,RPT.head);
     labels.forEach((ls,i)=>{const top=this.y+hh/2+2.6-(ls.length-1)*(hfs+2)/2;ls.forEach((l,k)=>d.text(cellX(i),top+k*(hfs+2),l,{size:hfs,bold:true,color:'#FFFFFF',align:cols[i].align==='right'?'right':'left',maxW:cols[i].w/tw*this.CW-10}));});
     this.y+=hh;
   };
   this.ensure(hh+rh*Math.min(3,Math.max(1,rows.length)));
   head();
   if(!rows.length){d.text(this.L+6,this.y+rh/2+3,o.empty||'No records in this period.',{size:fs,color:RPT.muted});this.y+=rh;d.line(this.L,this.y,this.R,this.y,RPT.rule);this.y+=8;return;}
   rows.forEach((r,ri)=>{
     if(this.y+rh>this.bottom-(o.total&&ri===rows.length-1?rh:0)){this.newPage(o.contLabel);head();}
     if(ri%2===1)d.rect(this.L,this.y,this.CW,rh,RPT.zebra);
     r.forEach((v,i)=>{
       let s=String(v??'');if(i===0&&o.sampleFlags&&o.sampleFlags[ri])s+=' †';
       d.text(cellX(i),this.y+rh/2+3,s,{size:fs,align:cols[i].align==='right'?'right':'left',maxW:cols[i].w/tw*this.CW-12,color:/^(Not recorded|n\/r|—)$/.test(s)?RPT.faint:RPT.ink});
     });
     this.y+=rh;
   });
   if(o.total){
     d.line(this.L,this.y,this.R,this.y,RPT.ink,0.8);
     o.total.forEach((v,i)=>{
       // a label may run on into the empty cells to its right
       let span=cols[i].w;if(cols[i].align!=='right')for(let k=i+1;k<cols.length&&(o.total[k]===''||o.total[k]==null);k++)span+=cols[k].w;
       d.text(cellX(i),this.y+rh/2+3.5,v??'',{size:fs,bold:true,align:cols[i].align==='right'?'right':'left',maxW:span/tw*this.CW-12});
     });
     this.y+=rh;
   }else d.line(this.L,this.y,this.R,this.y,RPT.rule);
   this.y+=8;
 }
 para(text,o={}){
   const size=o.size||8.5,lh=size*1.45,lines=this.doc.wrap(text,size,!!o.bold,this.CW);
   if(lines.length<=8)this.ensure(lines.length*lh+2);   // keep short paragraphs together
   lines.forEach(l=>{this.ensure(lh);this.y+=lh;this.doc.text(this.L,this.y,l,{size,bold:o.bold,color:o.color||RPT.ink});});
   this.y+=o.after??4;
 }
 // Highlighted box listing metrics/fields the prototype cannot calculate.
 gaps(title,items){
   if(!items||!items.length)return;
   const d=this.doc,size=8.2,lh=11.5,pad=10,bw=this.CW-2*pad-12;
   const wrapped=items.map(t=>d.wrap(t,size,false,bw));
   const h=pad*2+14+wrapped.reduce((a,l)=>a+l.length*lh+3,0);
   this.ensure(Math.min(h,this.bottom-this.M-60)+12);
   this.y+=6;
   d.rect(this.L,this.y,this.CW,h,RPT.warnBg,RPT.warnRule,0.8);
   let y=this.y+pad+9;
   d.text(this.L+pad,y,title,{size:9,bold:true});y+=6;
   wrapped.forEach(ls=>{ls.forEach((l,i)=>{y+=lh;if(i===0)d.text(this.L+pad,y,'•',{size});d.text(this.L+pad+12,y,l,{size});});y+=3;});
   this.y+=h+8;
 }
 finish(footerLabel){
   const n=this.doc.pages.length,d=this.doc;
   for(let i=0;i<n;i++){
     d.setPage(i);
     const y=d.H-34;
     d.line(this.L,y,this.R,y,RPT.rule,0.8);
     d.text(this.L,y+14,footerLabel,{size:7,bold:true,color:RPT.muted,spacing:0.3,maxW:this.CW-90});
     d.text(this.R,y+14,`Page ${i+1} of ${n}`,{size:7.5,color:RPT.muted,align:'right'});
   }
   return d.output({title:this.spec.title,author:this.spec.author,subject:this.spec.subtitle});
 }
}

/* ============================================================
   PDF REPORTS — content
   Every figure is calculated from the role-scoped /api/state snapshot the
   page already holds (refreshed just before export). Nothing is estimated
   or simulated: where SIROMS does not record a value, the report says so.
   ============================================================ */
// PHP currency for print (the PDF standard fonts have no peso glyph).
const php=n=>`${n<0?'-':''}PHP ${Math.abs(n).toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
const pct=(a,b)=>b?`${(a/b*100).toFixed(1)}%`:'0.0%';
const fmtFull=d=>new Date(d).toLocaleString('en-PH',{month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'});
const fmtDateLong=d=>new Date(d).toLocaleDateString('en-PH',{month:'long',day:'numeric',year:'numeric'});
const fmtShortDT=s=>s?new Date(s).toLocaleString('en-PH',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'—';
const fmtDur=ms=>{if(ms==null||!isFinite(ms)||ms<0)return '—';const m=Math.round(ms/60000);if(m<1)return 'Under 1 min';if(m<60)return `${m} min`;const h=Math.floor(m/60),r=m%60;if(h<24)return `${h} h${r?` ${r} min`:''}`;const d=Math.floor(h/24);return `${d} d${h%24?` ${h%24} h`:''}`;};
// A duration is measured only when both timestamps exist. Times are stored to the
// minute, so two steps in the same minute read as "Under 1 min".
const durOf=(r,a,b)=>r[a]&&r[b]&&new Date(r[b])>=new Date(r[a])?new Date(r[b])-new Date(r[a]):null;
const durCell=(r,a,b)=>durOf(r,a,b)==null?'—':fmtDur(durOf(r,a,b));
const avg=list=>list.length?list.reduce((x,y)=>x+y,0)/list.length:null;

function reportPeriod(){
 const days=+($('reportPeriod').value||7);
 const since=dayOff(-(days-1)),now=new Date();
 const label=`Last ${days} days (${since.toLocaleDateString('en-PH',{month:'short',day:'numeric',year:'numeric'})} – ${now.toLocaleDateString('en-PH',{month:'short',day:'numeric',year:'numeric'})})`;
 return {days,since,now,label,inRange:iso=>!!iso&&new Date(iso)>=since&&new Date(iso)<=now};
}
const SOURCE_NOTE='Source: the SIROMS database, as provided to the signed-in Operations Manager when this report was generated. If the database was loaded with the demonstration seed data (npm run seed), those sample records are included. "—" marks a step that has not happened yet.';
function reportMeta(period,usedBy,scope){
 return [
   ['Reporting period',period],
   ['Prepared by','SIROMS - Operations Dashboard & Analytics'],
   ['Generated',`${fmtFull(new Date())} by ${currentUser.name} (${currentUser.label||'Staff'})`],
   ['Used by',usedBy],
   ...(scope?[['Scope',scope]]:[])
 ];
}
const isCollected=t=>t.amount>0&&t.method!=='Charge to room';

/* ---------- 1. Room occupancy (portrait) ---------- */
function rptOccupancy(){
 const total=rooms.length,c=s=>roomCount(s),now=new Date();
 const occ=c('occupied');
 const dist=[['Available','available'],['Occupied','occupied'],['Cleaning','cleaning'],['Maintenance','maintenance']].map(([l,k])=>({label:l,value:c(k),color:RPT[k],display:`${plural(c(k),'room')}  /  ${pct(c(k),total)}`}));
 return {
   key:'occupancy',file:'Room_Occupancy_Report',orientation:'portrait',title:'Room Occupancy Report',subtitle:'Room status snapshot',
   meta:reportMeta(`Snapshot as of ${fmtFull(now)}`,'Operations Manager and Front Desk Receptionist','All rooms in the property; the selected report period does not apply because occupancy history is not stored'),
   footer:'SIROMS  |  ROOM OCCUPANCY REPORT',
   build(r){
     r.tiles([
       {label:'Total rooms',value:total,sub:'Room inventory'},
       {label:'Occupied',value:occ,sub:'Currently occupied'},
       {label:'Available',value:c('available'),sub:'Ready for guests'},
       {label:'Being cleaned',value:c('cleaning'),sub:'Cleaning or awaiting approval'},
       {label:'Under maintenance',value:c('maintenance'),sub:'Offline for repairs'},
       {label:'Occupancy rate',value:pct(occ,total),sub:`${occ} of ${total} rooms`}
     ],3);
     r.section('Room status distribution','Share of total room inventory');
     r.bars(dist,{max:total});
     r.section('Room occupancy breakdown','Room count and share by status');
     r.table([{label:'Room status',w:3},{label:'Room count',w:1.4,align:'right'},{label:'Share',w:1.4,align:'right'}],
       dist.map(d=>[d.label,d.value,pct(d.value,total)]),{total:['Total',total,'100.0%']});
     r.para(`Occupancy rate = occupied rooms / total rooms x 100`,{bold:true,after:0});
     r.para(`${occ} / ${total} x 100 = ${pct(occ,total)} (rounded to one decimal place).`,{after:6});
     const types=Object.keys(ROOM_TYPES);
     r.section('Occupancy by room type','Rooms occupied out of each room type');
     r.table([{label:'Room type',w:2.2},{label:'Rooms',w:1,align:'right'},{label:'Occupied',w:1,align:'right'},{label:'Available',w:1,align:'right'},{label:'Cleaning',w:1,align:'right'},{label:'Maint.',w:1,align:'right'},{label:'Occupancy',w:1.2,align:'right'}],
       types.map(t=>{const rs=rooms.filter(x=>x.type===t),k=s=>rs.filter(x=>x.status===s).length;return [`${t} (${ROOM_TYPES[t].beds})`,rs.length,k('occupied'),k('available'),k('cleaning'),k('maintenance'),pct(k('occupied'),rs.length)];}));
     r.section('Room-by-room status','Current status of every room',80);
     r.table([{label:'Room',w:0.8},{label:'Floor',w:0.7},{label:'Type',w:1.1},{label:'Status',w:1.2},{label:'Guest',w:1.5},{label:'Check-out',w:1},{label:'Open work',w:2.4}],
       rooms.map(x=>{const t=openTaskFor(x.n),k=openTicketFor(x.n);return [x.n,x.floor,x.type,ROOM_LABEL[x.status],x.stay?x.stay.guest:'—',x.stay?fmtDay(x.stay.checkOut):'—',[t?`Cleaning: ${t.status==='Ready for Inspection'?'awaiting inspection':t.status.toLowerCase()}`:'',k?`Repair: ${k.status.toLowerCase()}`:''].filter(Boolean).join('; ')||'—'];}),
       {contLabel:'Room-by-room status (continued)'});
     r.para(SOURCE_NOTE,{size:7.5,color:RPT.muted});
   }
 };
}

/* ---------- 2. Housekeeping performance (landscape) ---------- */
function rptHousekeeping(){
 const P=reportPeriod();
 const list=tasks.filter(t=>t.kind!=='inspection'&&P.inRange(t.assignedAt));
 const rowsFor=name=>{
   const mine=list.filter(t=>t.staff===name),done=mine.filter(t=>t.status==='Completed');
   const rework=mine.filter(t=>t.reworked||t.inspection?.reworked).length;
   const reworkDone=done.filter(t=>t.inspection?.reworked).length;
   return {name,assigned:mine.length,done:done.length,prog:mine.filter(t=>t.status==='In Progress').length,ready:mine.filter(t=>t.status==='Ready for Inspection').length,waiting:mine.filter(t=>t.status==='Assigned').length,rework,pass:done.length?`${Math.round((done.length-reworkDone)/done.length*100)}%`:'—'};
 };
 const hk=housekeepers.map(rowsFor);
 const unassigned=list.filter(t=>t.staff==='Unassigned').length;
 const done=list.filter(t=>t.status==='Completed'),reworkDone=done.filter(t=>t.inspection?.reworked).length;
 const insp=tasks.filter(t=>t.kind!=='inspection'&&t.inspection&&P.inRange(t.completedAt||t.assignedAt));
 return {
   key:'housekeeping',file:'Housekeeping_Performance_Report',orientation:'landscape',title:'Housekeeping Performance Report',subtitle:'Task completion and supervisor inspection results by housekeeper',
   meta:reportMeta(P.label,'Operations Manager and Housekeeping Supervisor','Cleaning tasks queued in the period (checkout inspections excluded)'),
   footer:'SIROMS  |  HOUSEKEEPING PERFORMANCE REPORT',
   build(r){
     r.tiles([
       {label:'Tasks in period',value:list.length,sub:`${unassigned} still unassigned`},
       {label:'Completed',value:done.length,sub:'Approved by supervisor'},
       {label:'Awaiting inspection',value:list.filter(t=>t.status==='Ready for Inspection').length,sub:'Submitted by housekeepers'},
       {label:'First-pass rate',value:done.length?`${Math.round((done.length-reworkDone)/done.length*100)}%`:'—',sub:'Completed without recleaning'},
       {label:'Returned for recleaning',value:list.filter(t=>t.reworked||t.inspection?.reworked).length,sub:'Failed supervisor inspection'}
     ],5);
     r.barPair(
       {title:'Completed tasks by housekeeper',sub:'Approved cleaning tasks in the period',max:Math.max(1,...hk.map(h=>h.done)),rows:hk.map((h,i)=>({label:h.name,value:h.done,display:`${h.done} of ${h.assigned}`,color:RPT_SERIES[i%4]}))},
       {title:'Workload by housekeeper',sub:'Tasks not yet completed',max:Math.max(1,...hk.map(h=>h.assigned-h.done)),rows:hk.map((h,i)=>({label:h.name,value:h.assigned-h.done,display:plural(h.assigned-h.done,'open task'),color:RPT_SERIES[i%4]}))}
     );
     r.section('Performance by housekeeper','First-pass rate = completed tasks approved without recleaning / completed tasks',70);
     r.table([{label:'Housekeeper',w:1.6},{label:'Assigned',w:0.8,align:'right'},{label:'Not started',w:0.9,align:'right'},{label:'In progress',w:0.9,align:'right'},{label:'Awaiting insp.',w:1,align:'right'},{label:'Completed',w:0.9,align:'right'},{label:'Recleaned',w:0.9,align:'right'},{label:'First-pass rate',w:1,align:'right'}],
       hk.map(h=>[h.name,h.assigned,h.waiting,h.prog,h.ready,h.done,h.rework,h.pass]),
       {total:['All housekeepers',hk.reduce((a,h)=>a+h.assigned,0),hk.reduce((a,h)=>a+h.waiting,0),hk.reduce((a,h)=>a+h.prog,0),hk.reduce((a,h)=>a+h.ready,0),hk.reduce((a,h)=>a+h.done,0),hk.reduce((a,h)=>a+h.rework,0),done.length?`${Math.round((done.length-reworkDone)/done.length*100)}%`:'—']});
     r.section('Task detail','Every cleaning task in the period with its inspection outcome',70);
     r.table([{label:'Room',w:0.6},{label:'Task type',w:1.4},{label:'Housekeeper',w:1.3},{label:'Priority',w:0.8},{label:'Status',w:1.3},{label:'Inspection result',w:1.6},{label:'Inspected by',w:1.2},{label:'Supervisor note',w:2.2}],
       list.map(t=>[t.room,t.type,t.staff,t.priority,t.status,t.inspection?.result||(t.status==='Ready for Inspection'?'Awaiting inspection':'—'),t.inspection?.by||'—',t.inspection?.note||'—']),
       {contLabel:'Task detail (continued)'});
     r.para(`Supervisor cleaning inspections recorded in the period: ${insp.length}.`,{after:2});
     r.para(SOURCE_NOTE,{size:7.5,color:RPT.muted});
   }
 };
}

/* ---------- 3. Maintenance operations (landscape) ---------- */
function rptMaintenance(){
 const P=reportPeriod();
 const list=tickets.filter(t=>P.inRange(t.reportedAt)||t.stage!=='resolved');
 const resolved=list.filter(t=>t.stage==='resolved'),open=list.filter(t=>t.stage!=='resolved');
 const resTimes=resolved.map(t=>durOf(t,'reportedAt','resolvedAt')).filter(v=>v!=null);
 const count=(arr,f)=>{const o={};arr.forEach(t=>{const k=f(t);o[k]=(o[k]||0)+1;});return Object.entries(o).sort((a,b)=>b[1]-a[1]);};
 const woId=t=>t.ticketNo||'—';
 return {
   key:'maintenance',file:'Maintenance_Operations_Report',orientation:'landscape',title:'Maintenance Operations Report',subtitle:'Work order volume, status and resolution',
   meta:reportMeta(P.label,'Operations Manager, Housekeeping Supervisor and Maintenance Staff','Work orders reported in the period, plus any still open from earlier'),
   footer:'SIROMS  |  MAINTENANCE OPERATIONS REPORT',
   build(r){
     r.tiles([
       {label:'Work orders',value:list.length,sub:'In scope'},
       {label:'Awaiting assessment',value:list.filter(t=>t.stage==='assessment').length,sub:'Not yet assessed by supervisor'},
       {label:'In progress',value:list.filter(t=>t.stage==='assigned').length,sub:'Assigned to a technician'},
       {label:'Resolved',value:resolved.length,sub:'Closed by maintenance'},
       {label:'High priority open',value:open.filter(t=>t.priority==='High').length,sub:'Needs attention'},
       {label:'Rooms offline',value:roomCount('maintenance'),sub:'Current room status'}
     ],6);
     r.barPair(
       {title:'Work orders by category',sub:'All work orders in scope',max:Math.max(1,list.length),rows:count(list,t=>t.category).map(([k,v],i)=>({label:k,value:v,display:`${v}  /  ${pct(v,list.length)}`,color:RPT_SERIES[i%5]}))},
       {title:'Work orders by status',sub:'Current status',max:Math.max(1,list.length),rows:count(list,t=>t.status).map(([k,v],i)=>({label:k,value:v,display:`${v}  /  ${pct(v,list.length)}`,color:RPT_SERIES[i%5]}))}
     );
     r.para(`Average time to resolve: ${resTimes.length?`${fmtDur(avg(resTimes))} (across ${plural(resTimes.length,'resolved work order')}, from report to resolution)`:'no resolved work orders in scope yet.'}`,{after:10});
     r.section('Work order detail','Priority and room impact are set by the supervisor at assessment',70);
     const impact=t=>!t.impact?'Not set':/offline/i.test(t.impact)?'Offline':'Stays in use';
     const when=(t,k)=>t[k]?fmtShortDT(t[k]):'—';
     r.table([{label:'Work order',w:0.8},{label:'Room',w:0.55},{label:'Category',w:1.1},{label:'Issue',w:1.45},{label:'Priority',w:0.65},{label:'Room impact',w:0.85},{label:'Status',w:1.35},{label:'Technician',w:0.9},{label:'Reported by',w:0.9},{label:'Reported',w:1.25},{label:'Resolved',w:1.25},{label:'Time to resolve',w:0.95,align:'right'}],
       list.map(t=>[woId(t),t.room,t.category,t.issue,t.priority||'Not set',impact(t),t.status,t.assignedTo||'—',t.reportedBy,when(t,'reportedAt'),when(t,'resolvedAt'),t.stage==='resolved'?durCell(t,'reportedAt','resolvedAt'):'—']),
       {contLabel:'Work order detail (continued)'});
     r.para(SOURCE_NOTE,{size:7.5,color:RPT.muted});
   }
 };
}

/* ---------- 4. Payment transactions (landscape) ---------- */
function rptPayments(){
 const P=reportPeriod();
 const list=transactions.filter(t=>P.inRange(t.when)).sort((a,b)=>new Date(b.when)-new Date(a.when));
 const collected=list.filter(isCollected).reduce((a,t)=>a+t.amount,0);
 const refunds=list.filter(t=>t.amount<0).reduce((a,t)=>a+t.amount,0);
 const charged=list.filter(t=>t.method==='Charge to room'&&t.amount>0).reduce((a,t)=>a+t.amount,0);
 const group=(f)=>{const o={};list.filter(isCollected).forEach(t=>{o[f(t)]=(o[f(t)]||0)+t.amount;});return Object.entries(o).sort((a,b)=>b[1]-a[1]);};
 const byMethod=group(t=>t.method),byType=group(t=>t.type);
 return {
   key:'payments',file:'Payment_Transaction_Report',orientation:'landscape',title:'Payment Transaction Report',subtitle:'Payments collected, refunds and net collections from the transaction ledger',
   meta:reportMeta(P.label,'Operations Manager and Front Desk Receptionist','Every ledger transaction recorded in the period'),
   footer:'SIROMS  |  PAYMENT TRANSACTION REPORT',
   build(r){
     r.tiles([
       {label:'Transactions',value:list.length,sub:'Ledger entries in the period'},
       {label:'Collected payments',value:php(collected),sub:`${list.filter(isCollected).length} payments received`},
       {label:'Refunds',value:php(refunds),sub:`${list.filter(t=>t.amount<0).length} refunds paid out`},
       {label:'Net collections',value:php(collected+refunds),sub:'Collected payments + refunds'},
       {label:'Charged to room',value:php(charged),sub:'Billed, collected at checkout'}
     ],5);
     r.barPair(
       {title:'Collected by payment method',sub:'Payments received (refunds excluded)',rows:byMethod.map(([k,v],i)=>({label:k,value:v,display:`${php(v)}  /  ${pct(v,collected)}`,color:RPT_SERIES[i%5]}))},
       {title:'Collected by transaction type',sub:'Payments received (refunds excluded)',rows:byType.map(([k,v],i)=>({label:k,value:v,display:`${php(v)}  /  ${pct(v,collected)}`,color:RPT_SERIES[i%5]}))}
     );
     r.para(`Net collections = collected payments + refunds = ${php(collected)} + (${php(refunds)}) = ${php(collected+refunds)}.`,{bold:true,after:10});
     const byRes=revenueByBooking(list);
     r.section('Collections by reservation','One row per booking: a multi-room booking’s rooms are added together once',70);
     r.table([{label:'Reservation',w:1.3},{label:'Guest',w:1.6},{label:'Rooms',w:0.6,align:'right'},{label:'Collected',w:1.2,align:'right'},{label:'Refunds',w:1.1,align:'right'},{label:'Net',w:1.2,align:'right'}],
       byRes.map(e=>[e.ref,e.guest,String(e.rooms),php(e.collected),e.refunds?php(e.refunds):'—',php(e.net)]),
       {contLabel:'Collections by reservation (continued)',total:[`${byRes.length} reservations`,'','',php(byRes.reduce((a,e)=>a+e.collected,0)),php(byRes.reduce((a,e)=>a+e.refunds,0)),php(byRes.reduce((a,e)=>a+e.net,0))]});
     r.section('Transaction detail','Newest first',70);
     r.table([{label:'Date and time',w:1.25},{label:'Reference',w:1.1},{label:'Guest',w:1.3},{label:'Room',w:0.55},{label:'Type',w:1.4},{label:'Method',w:1},{label:'Processed by',w:1.1},{label:'Amount',w:1.15,align:'right'}],
       list.map(t=>[fmtShortDT(t.when),t.ref,t.guest,t.room,t.type,t.method,t.staff,php(t.amount)]),
       {contLabel:'Transaction detail (continued)',total:[charged?`Ledger total (includes ${php(charged)} charged to room)`:'Ledger total','','','','','','',php(list.reduce((a,t)=>a+t.amount,0))]});
     r.para('"Charge to room" entries are amounts billed to a guest’s folio, not money received. They are collected later as a check-out payment, so they are excluded from collected payments to avoid counting the same money twice. "Deposit forfeited" entries record a deposit kept against damages and carry no amount of their own.',{size:7.8,color:RPT.muted});
     r.para(SOURCE_NOTE,{size:7.5,color:RPT.muted});
   }
 };
}

/* ---------- Summary (portrait) — the same metrics as the former CSV export,
   from the same server endpoint (GET /api/reports/summary) ---------- */
function rptSummary(d){
 const now=new Date(),P=reportPeriod();
 const tiles=[
   ['Occupancy rate',`${d.occupancyRate}%`,`${d.rooms.occupied} of ${d.rooms.total} rooms · now`],
   ['Occupied rooms',d.rooms.occupied,'Current'],
   ['Available rooms',d.rooms.available,'Current'],
   ['Rooms cleaned (approved)',d.housekeeping.completed,'All recorded tasks'],
   ['Open work orders',d.maintenance.open,'Current'],
   ['Resolved work orders',d.maintenance.resolved,'All recorded work orders'],
   ['Low stock items',d.inventory.lowStock,'Current'],
   ['Guest requests',d.guestRequests.total,'All recorded requests'],
   ...(d.reservations?[
     ['Reservations',d.reservations.reservations,`Bookings with a stay in the last ${d.periodDays} days`],
     ['Rooms booked',d.reservations.roomsBooked,'Rooms in those bookings'],
     ['Group reservations',d.reservations.groupReservations,`${d.reservations.roomsInGroups} rooms · two or more per booking`],
     ['Upcoming reservations',d.reservations.upcoming.reservations,`${d.reservations.upcoming.rooms} rooms · arriving after today`]]:[])
 ];
 const money3=[['Gross revenue',php(d.revenue.gross),`Last ${d.periodDays} days`],['Refunds',php(d.revenue.refunds),`Last ${d.periodDays} days`],['Net revenue',php(d.revenue.net),`Last ${d.periodDays} days`]];
 return {
   key:'summary',file:'Report_Summary',orientation:'portrait',title:'Operations Summary',subtitle:'Key operating indicators',
   meta:reportMeta(`Revenue: ${P.label}. Other figures: as of ${fmtFull(now)}`,'Operations Manager',null),
   footer:'SIROMS  |  OPERATIONS SUMMARY',
   build(r){
     r.tiles(tiles.map(([l,v,s])=>({label:l,value:v,sub:s})),4);
     r.section('Summary metrics','The same metrics as the former CSV summary export');
     r.table([{label:'Metric',w:3},{label:'Value',w:1.6,align:'right'},{label:'Basis',w:2.2}],
       [['Period',`Last ${d.periodDays} days`,'Selected on the Reports page'],...tiles.map(([l,v,s])=>[l,v,s]),...money3]);
     r.para(`Occupancy rate is rounded to a whole percent, as on the dashboard. Gross revenue is the sum of every positive ledger entry in the period, including amounts charged to a guest’s room (the Payment Transaction Report lists those separately because they are collected later at checkout).`,{size:8,color:RPT.muted});
     r.para(SOURCE_NOTE,{size:7.5,color:RPT.muted});
   }
 };
}

const PDF_REPORTS={occupancy:rptOccupancy,housekeeping:rptHousekeeping,maintenance:rptMaintenance,payments:rptPayments,summary:rptSummary};
// Catalogue shown on the Reports page.
const PDF_CATALOG=[
 {key:'occupancy',name:'Room Occupancy Report',desc:'Room status snapshot, occupancy rate and room-by-room status.',layout:'A4 portrait · snapshot at the time of export'},
 {key:'housekeeping',name:'Housekeeping Performance Report',desc:'Task completion, recleaning and first-pass rate by housekeeper.',layout:'A4 landscape · selected period'},
 {key:'maintenance',name:'Maintenance Operations Report',desc:'Work orders by status, category and priority, with resolution times.',layout:'A4 landscape · selected period'},
 {key:'payments',name:'Payment Transaction Report',desc:'Collected payments, refunds and net collections.',layout:'A4 landscape · selected period'}
];
function downloadPDF(spec){
 const r=new ReportPDF(spec);
 spec.build(r);
 const bytes=r.finish(spec.footer);
 const name=`SIROMS_${spec.file}_${isoDate(new Date())}.pdf`;
 const a=document.createElement('a');
 a.href=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
 a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
 showToast(`${name} downloaded (${plural(r.doc.pages.length,'page')}).`);
 return {name,pages:r.doc.pages.length};
}
// Export one report. The snapshot is refreshed first so the PDF shows what the
// database holds now; the button is locked while the report is prepared.
async function exportReportPDF(key,btn){
 if(!can('reports'))return warn('Only the Operations Manager can export reports.');
 if(!PDF_REPORTS[key])return warn('That report is not available.');
 if(btn){if(btn.dataset.busy==='1')return;btn.dataset.busy='1';btn.classList.add('is-busy');btn.disabled=true;}
 try{
   let spec;
   if(key==='summary'){
     const d=await API.get(`/api/reports/summary?days=${encodeURIComponent($('reportPeriod').value)}`);
     spec=rptSummary(d);
   }else{
     try{await refresh();}catch(e){if(e&&e.status===401)return;showToast('Could not refresh the latest data; the report uses what is on screen.','warn');}
     spec=PDF_REPORTS[key]();
   }
   return downloadPDF(spec);
 }catch(err){
   if(err&&err.status){handleApiError(err);return;}
   console.error('[SIROMS] PDF export failed',err);
   warn('The PDF could not be created. Please try again.');
 }finally{
   if(btn){delete btn.dataset.busy;btn.classList.remove('is-busy');btn.disabled=false;}
 }
}

/* ============================================================
   CENTRAL ACTION BINDING
   Every contextual action in rendered markup is a data-attribute.
   bindAll() assigns (not adds) handlers, so re-rendering never
   duplicates listeners. Buttons inside clickable rows stop the row
   click from also firing.
   ============================================================ */
const ACTIONS=[
 ['data-go',el=>go(el.dataset.go)],
 ['data-dash-assign',()=>openAssignModal()],
 ['data-dash-newres',()=>openReservationModal()],
 ['data-desk-tab',el=>openDeskTab(el.dataset.deskTab)],
 ['data-checkin-res',el=>openCheckinFor(el.dataset.checkinRes)],
 ['data-checkout-room',el=>openCheckoutFor(el.dataset.checkoutRoom)],
 ['data-open-res',el=>openReservationContext(el.dataset.openRes)],
 ['data-view-res',el=>viewReservation(el.dataset.viewRes)],
 ['data-add-room',el=>openAddRoom(el.dataset.addRoom)],
 ['data-remove-room',el=>removeRoomFlow(el.dataset.booking,el.dataset.removeRoom)],
 ['data-res-filter',el=>{$('reservationStatusFilter').value=$('reservationStatusFilter').value===el.dataset.resFilter?'all':el.dataset.resFilter;renderReservations();}],
 ['data-open-inspection',el=>openInspectionFor(el.dataset.openInspection)],
 ['data-open-ticket',el=>openTicketContext(el.dataset.openTicket)],
 ['data-task-advance',el=>advanceTask(el.dataset.taskAdvance,el)],
 ['data-inspect',el=>{closeDrawer();openInspect(el.dataset.inspect);}],
 ['data-inspect-room',el=>openRoomInspection(el.dataset.inspectRoom)],
 ['data-reassign',el=>{closeDrawer();openAssignModal(el.dataset.reassign);}],
 ['data-assign-room',el=>{closeDrawer();openAssignModal(null,el.dataset.assignRoom);}],
 ['data-assess',el=>openAssess(el.dataset.assess)],
 ['data-ticket',el=>openTicketUpdate(el.dataset.ticket)],
 ['data-ticket-log',el=>showTicketLog(el.dataset.ticketLog)],
 ['data-report-room',el=>openIssueModal(el.dataset.reportRoom)],
 ['data-open-room',el=>openRoomDrawer(el.dataset.openRoom)],
 ['data-walkin-room',el=>openWalkinFor(el.dataset.walkinRoom)],
 ['data-transfer-from',el=>transferFromDrawer(el.dataset.transferFrom)],
 ['data-incident',el=>showIncident(el.dataset.incident)],
 ['data-lf-view',el=>showLostItem(el.dataset.lfView)],
 ['data-claim',el=>claimLostItem(el.dataset.claim)],
 ['data-release',el=>releaseLostItem(el.dataset.release)],
 ['data-stock',el=>openStockModal(+el.dataset.stock)],
 ['data-fulfil',el=>{const r=restockRequests.find(x=>x.id===el.dataset.fulfil);if(!r)return;const idx=inventory.findIndex(i=>i.id===r.itemId);openStockModal(idx<0?0:idx);$('inventoryUpdateForm').dataset.restock=r.id;$('inventoryMovement').value='Stock received';$('inventoryReason').value=`Restock requested by ${r.by}`;updateStockPreview();}],
 ['data-req-advance',el=>{const r=guestRequests.find(x=>x.id===el.dataset.reqAdvance);if(!r)return;const next=r.status==='Pending'?'in delivery':'delivered';act(()=>API.post(`/api/guest-requests/${encodeURIComponent(r.id)}/advance`),{button:el,success:`Request for Room ${r.room} marked ${next}.`});}],
 ['data-pick-checkin',el=>selectCheckinReservation(el.dataset.pickCheckin)],
 ['data-pick-checkout',el=>selectCheckoutRoom(el.dataset.pickCheckout)],
 ['data-seg',el=>{$(el.dataset.seg).value=el.dataset.value;({rooms:renderRooms,inspection:renderInspections,incidents:renderIncidents,maintenance:renderTickets,requests:renderRequests,lostfound:renderLostFound,inventory:renderInventory})[el.dataset.render]?.();}],
 ['data-export-pdf',el=>exportReportPDF(el.dataset.exportPdf,el)],
 ['data-report-tab',el=>{reportTab=el.dataset.reportTab;document.querySelectorAll('[data-report-tab]').forEach(b=>{const on=b===el;b.classList.toggle('active',on);b.setAttribute('aria-selected',on);});document.querySelectorAll('[data-report-section]').forEach(s=>s.hidden=s.dataset.reportSection!==reportTab);}]
];
function bindAll(scope=document){
 ACTIONS.forEach(([attr,fn])=>scope.querySelectorAll(`[${attr}]`).forEach(el=>{
   if(el.tagName==='FORM')return;
   el.onclick=e=>{if(el.tagName!=='TR'&&el.closest('[data-rowclick]'))e.stopPropagation();fn(el,e);};
   if(el.tagName==='TR')el.onkeydown=e=>{if((e.key==='Enter'||e.key===' ')&&e.target===el){e.preventDefault();fn(el,e);}};
 }));
}
function bindDashActions(){bindAll($('roleDashboard'));}
function bindContextActions(scope=document){bindAll(scope);}

/* ============================================================
   EVENT WIRING
   ============================================================ */
function wire(){
 API.onSessionExpired(()=>leaveApp('Your session has ended. Please sign in again. Your last change was not saved.'));
 $('employeePin').oninput=()=>{$('loginError').classList.add('hidden');$('employeePin').setAttribute('aria-invalid','false');$('employeePin').value=$('employeePin').value.replace(/\D/g,'').slice(0,4);};
 $('staffLoginForm').onsubmit=e=>{e.preventDefault();doLogin($('employeePin').value.trim(),$('employeePassword').value);};
 $('switchUser').onclick=async()=>{
   try{await API.post('/api/auth/logout');}catch(_){/* session may already be gone */}
   leaveApp();
 };
 document.querySelectorAll('.nav-item').forEach(b=>b.onclick=()=>{
   const pages=(b.dataset.pages||b.dataset.page).split(' ');
   go(pages.find(can)||b.dataset.page);
 });
 $('menuButton').onclick=()=>document.body.classList.contains('nav-open')?closeNav():openNav();
 $('sidebarScrim').onclick=closeNav;
 $('sidebarCollapse').onclick=()=>{
   const on=!document.body.classList.contains('nav-collapsed');
   document.body.classList.toggle('nav-collapsed',on);
   $('sidebarCollapse').setAttribute('aria-label',on?'Expand sidebar':'Collapse sidebar');
   try{localStorage.setItem('siroms.navCollapsed',on?'1':'0');}catch(_){}
 };
 try{if(localStorage.getItem('siroms.navCollapsed')==='1')document.body.classList.add('nav-collapsed');}catch(_){}
 document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>closeBackdrop(b.dataset.close));
 document.querySelectorAll('.modal-backdrop,.drawer-backdrop').forEach(b=>b.onclick=e=>{if(e.target===b)closeBackdrop(b.id);});
 document.addEventListener('keydown',e=>{
   if(e.key==='Escape'){
     if(overlayStack.length){e.preventDefault();closeBackdrop(overlayStack[overlayStack.length-1]);return;}
     if($('notificationPanel').classList.contains('show')){closeNotifications({returnFocus:true});return;}
     if(document.body.classList.contains('nav-open'))closeNav();
   }
   if(e.key==='Tab'&&overlayStack.length)trapFocus(e);
 });

 $('quickAction').onclick=()=>({
   frontdesk:openReservationModal,supervisor:()=>openAssignModal(),
   housekeeper:()=>go('housekeeping'),maintenance:()=>go('maintenance'),manager:()=>go('reports')
 }[currentUser.role])();

 // Reservations
 $('addReservation').onclick=openReservationModal;
 ['reservationSearch','reservationStatusFilter','reservationSourceFilter'].forEach(id=>{
   $(id).oninput=renderReservations;$(id).onchange=renderReservations;
 });

 // Rooms
 $('floorFilter').onchange=renderRooms;$('roomSearch').oninput=renderRooms;

 // Front desk
 wireTransactionForms();
 document.querySelectorAll('[data-transaction]').forEach(b=>b.onclick=()=>selectTransactionTab(b.dataset.transaction));

 // Housekeeping
 $('assignHousekeepingTask').onclick=()=>openAssignModal();
 $('cleaningHistoryBtn').onclick=showCleaningHistory;
 $('assignTaskForm').onsubmit=async e=>{
   e.preventDefault();
   const room=$('assignRoom').value,assigneeId=$('assignStaff').value;
   if(!room)return warn('Choose a room to assign.');
   if(!assigneeId)return warn('Choose a housekeeper.');
   const name=($('assignStaff').selectedOptions[0]?.textContent||'').split(' — ')[0]||'the housekeeper';
   const existingId=$('assignTaskForm').dataset.taskId;
   const body={assigneeId,type:$('assignType').value,priority:$('assignPriority').value,note:$('assignNote').value.trim()};
   const ok=await act(()=>existingId?API.patch(`/api/housekeeping/tasks/${encodeURIComponent(existingId)}/assign`,body):API.post('/api/housekeeping/tasks',{...body,roomNumber:room}),
     {button:$('assignSubmitBtn'),success:`Room ${room} assigned to ${name}.`});
   if(ok){$('assignNote').value='';$('assignTaskForm').dataset.taskId='';closeBackdrop('assignTaskModalBackdrop');}
 };
 $('inspectForm').onsubmit=e=>{e.preventDefault();finishInspection(true);};
 $('inspectReject').onclick=()=>finishInspection(false);

 // Room inspections (checkout)
 document.querySelectorAll('[data-add-finding]').forEach(b=>b.onclick=()=>{
   inspectFindings.push({category:b.dataset.addFinding,item:'',qty:1,cost:0,desc:'',remarks:'',photos:0,repair:null});
   renderInspectFindings();
   setTimeout(()=>document.querySelector(`[data-f-item="${inspectFindings.length-1}"]`)?.focus(),20);
 });
 $('roomInspectForm').onsubmit=e=>{e.preventDefault();submitRoomInspection();};

 // Incidents
 $('incidentCategoryFilter').onchange=renderIncidents;
 $('exportIncidents').onclick=()=>downloadCSV('SIROMS_Incidents.csv',[['Incident ID','Date','Room','Booking','Guest','Reported by','Category','Item','Qty','Cost','Status','Remarks'],...incidents.map(i=>[i.id,fmtDT(i.date),i.room,i.booking,i.guest,i.reportedBy,i.category,i.item,i.qty,incidentCost(i),i.status,i.remarks])]);

 // Maintenance
 ['ticketPriorityFilter','ticketCategoryFilter'].forEach(id=>$(id).onchange=renderTickets);
 $('maintenanceLogBtn').onclick=showRoomLogs;
 $('issueForm').onsubmit=async e=>{
   e.preventDefault();
   if(!validateRequired(e.target))return;
   const desc=$('issueDescription').value.trim();
   if(desc.length<5){warn('Describe the problem in a few more words.');$('issueDescription').focus();return;}
   const form=e.target;form.dataset.rid=form.dataset.rid||API.newRequestId();
   const room=$('issueRoom').value,sup=currentUser.role==='supervisor';
   // No reporter fields are sent: the server records the signed-in user.
   const body={roomNumber:room,category:$('issueCategory').value,description:desc,clientRequestId:form.dataset.rid};
   const item=$('issueItem').value.trim(),notes=$('issueNotes').value.trim(),pr=$('issuePriority').value;
   if(item)body.item=item;if(notes)body.notes=notes;if(pr)body.priority=pr;
   const made=await act(()=>API.post('/api/maintenance',body),{button:$('issueSubmitBtn'),
     success:d=>d.reused?`Room ${room} already has ${d.ticketNo} open for this problem — your report was added to it (no duplicate).`:sup?`${d.ticketNo} created for Room ${room}. Assess it to forward it to maintenance.`:`${d.ticketNo} sent to the housekeeping supervisor.`});
   if(made){
     closeBackdrop('issueModalBackdrop');form.reset();delete form.dataset.rid;
     if(sup&&made.id&&tickets.some(x=>x.id===made.id&&x.stage==='assessment'))openAssess(made.id);
   }
 };
 $('createTicketBtn').onclick=()=>openIssueModal();
 $('submitTaskForm').onsubmit=submitTaskForInspection;
 document.querySelectorAll('input[name=submitDamage]').forEach(r=>r.onchange=()=>setDamageMode());
 $('damageAddBtn').onclick=()=>{addDamageRow('submit');const rowsEl=$('damageItems').children;rowsEl[rowsEl.length-1].querySelector('.dmg-item').focus();};
 $('inspectDamageAddBtn').onclick=()=>{addDamageRow('inspect');const rowsEl=$('inspectDamageItems').children;rowsEl[rowsEl.length-1].querySelector('.dmg-item').focus();};
 $('roomInspectDamageAddBtn').onclick=()=>{addDamageRow('checkout');const rowsEl=$('roomInspectDamageItems').children;rowsEl[rowsEl.length-1].querySelector('.dmg-item').focus();updateDepositSettlement();};
 document.querySelectorAll('input[name=roomInspectDamage]').forEach(r=>r.onchange=()=>{$('roomInspectDamageReporter').hidden=!syncDamageChoice('checkout');repairDamageChoiceChanged('checkout');updateDepositSettlement();});
 $('roomInspectDamageItems').addEventListener('input',e=>{if(e.target.classList.contains('dmg-charge'))updateDepositSettlement();});
 $('assessForm').onsubmit=async e=>{
   e.preventDefault();
   const id=$('assessTicketId').value;const t=tickets.find(x=>x.id===id);if(!t)return;
   const tech=$('assessTechnician').selectedOptions[0]?.textContent||'maintenance';
   const ok=await act(()=>API.post(`/api/maintenance/${encodeURIComponent(id)}/assess`,{priority:$('assessPriority').value,impact:$('assessImpact').value,technicianId:$('assessTechnician').value,note:$('assessNotes').value.trim()}),
     {button:e.target.querySelector('[type=submit]'),success:`Work order forwarded to ${tech}.`});
   if(ok){const next=afterAssessment();const q=assessQueue;closeBackdrop('assessBackdrop');assessQueue=q;if(next)next();}
 };
 $('maintenanceUpdateForm').onsubmit=async e=>{
   e.preventDefault();
   if(!validateRequired(e.target))return;
   const id=$('maintenanceTicketId').value;const t=tickets.find(x=>x.id===id);if(!t)return;
   const status=$('maintenanceStatus').value;
   const ok=await act(()=>API.post(`/api/maintenance/${encodeURIComponent(id)}/updates`,{status,availability:$('maintenanceAvailability').value,eta:$('maintenanceEta').value,parts:$('maintenanceParts').value.trim(),notes:$('maintenanceNotes').value.trim()}),
     {button:e.target.querySelector('[type=submit]'),success:`Room ${t.room} work order updated to ${status}.`});
   if(ok)closeBackdrop('maintenanceUpdateBackdrop');
 };

 // Guest requests
 $('addRequestItem').onclick=()=>{requestItems.push({name:'Extra pillow',qty:1,price:0,custom:''});renderRequestItems();};
 $('requestRoom').onchange=syncRequestGuest;
 $('requestForm').onsubmit=async e=>{
   e.preventDefault();
   const room=$('requestRoom').value;
   if(!room)return warn('No in-house guest to log a request for.');
   if(requestItems.some(r=>r.name==='Other'&&!r.custom.trim())){document.querySelectorAll('[data-r-custom]').forEach(c=>{if(!c.value.trim())c.setAttribute('aria-invalid','true');});return warn('Describe the custom item before sending.');}
   const form=e.target;form.dataset.rid=form.dataset.rid||API.newRequestId();
   const items=requestItems.map(r=>({name:r.name,qty:Math.max(1,Math.round(+r.qty)||1),...(r.name==='Other'?{custom:r.custom.trim(),price:Math.max(0,Math.round(+r.price)||0)}:{})}));
   const ok=await act(()=>API.post('/api/guest-requests',{roomNumber:room,notes:$('requestNotes').value.trim(),clientRequestId:form.dataset.rid,items}),
     {button:form.querySelector('[type=submit]'),success:`Request for Room ${room} sent to housekeeping.`});
   if(ok){requestItems=[{name:'Extra pillow',qty:1,price:0,custom:''}];$('requestNotes').value='';delete form.dataset.rid;renderRequestItems();}
 };

 // Lost & found
 $('addLostItem').onclick=()=>{clearValidation($('lostItemForm'));delete $('lostItemForm').dataset.rid;$('dateFound').value=nowISO();openBackdrop('lostItemModalBackdrop');};
 $('lostSearch').oninput=renderLostFound;
 $('lostItemForm').onsubmit=async e=>{
   e.preventDefault();
   if(!validateRequired(e.target))return;
   const form=e.target;form.dataset.rid=form.dataset.rid||API.newRequestId();
   const ok=await act(()=>API.post('/api/lost-and-found',{item:$('lostItemName').value.trim(),category:$('lostItemCategory').value,location:$('foundLocation').value.trim(),condition:$('itemCondition').value,description:$('lostItemDescription').value.trim(),foundAt:$('dateFound').value,clientRequestId:form.dataset.rid}),
     {button:form.querySelector('[type=submit]'),success:'Found item recorded and stored at the front desk cabinet.'});
   if(ok){closeBackdrop('lostItemModalBackdrop');form.reset();delete form.dataset.rid;}
 };

 // Inventory
 $('openInventoryUpdate').onclick=()=>openStockModal(0);
 $('openAddInventory').onclick=()=>{
   if(!canManageInventory())return warn('Only supervisors and managers can add inventory items.');
   clearValidation($('addInventoryForm'));openBackdrop('addInventoryBackdrop');
 };
 $('inventorySearch').oninput=renderInventory;
 ['inventoryItem','inventoryMovement','inventoryQty'].forEach(id=>$(id).oninput=$(id).onchange=updateStockPreview);
 $('requestRestock').onclick=()=>{
   $('modalTitle').textContent='Request restock';
   $('modalDesc').textContent='Housekeepers can’t change stock levels directly. Your supervisor will record the movement.';$('modalDesc').classList.remove('hidden');
   $('modalContent').innerHTML=`<form class="form-grid" id="restockForm" novalidate><label class="full">Item<select id="restockItem">${inventory.map(i=>`<option value="${esc(i.id)}">${esc(i.item)}${i.stock<=i.reorder?' · low':''}</option>`).join('')}</select></label>
   <label class="full">Note <span class="field-hint">Optional</span><textarea id="restockNote" placeholder="Example: Only 3 soap sets left on the trolley."></textarea></label>
   <div class="full modal-foot" style="margin:4px -24px -20px"><button class="btn btn-secondary" type="button" id="restockCancel">Cancel</button><button class="btn btn-primary" type="submit">Send request</button></div></form>`;
   const low=lowStock()[0];if(low)$('restockItem').value=low.id;
   openBackdrop('modalBackdrop');
   $('restockCancel').onclick=()=>closeBackdrop('modalBackdrop');
   $('restockForm').onsubmit=async ev=>{
     ev.preventDefault();
     const ok=await act(()=>API.post('/api/inventory/restock-requests',{itemId:$('restockItem').value,note:$('restockNote').value.trim()}),
       {button:ev.target.querySelector('[type=submit]'),success:'Restock request sent to your supervisor.'});
     if(ok)closeBackdrop('modalBackdrop');
   };
 };
 $('inventoryUpdateForm').onsubmit=async e=>{
   e.preventDefault();
   if(!canManageInventory())return warn('You do not have permission to change stock.');
   if(!validateRequired(e.target))return;
   const item=inventory[+$('inventoryItem').value];if(!item)return;
   const qty=Math.max(0,Math.round(+$('inventoryQty').value)||0),mv=$('inventoryMovement').value,restock=e.target.dataset.restock;
   const out=await act(()=>API.post('/api/inventory/movements',{itemId:item.id,movement:mv,qty,reason:$('inventoryReason').value.trim(),...(restock?{restockRequestId:restock}:{})}),
     {button:e.target.querySelector('[type=submit]'),success:d=>`${item.item} updated to ${d.item.stock}.`});
   if(out){delete e.target.dataset.restock;closeBackdrop('inventoryUpdateBackdrop');}
 };
 $('addInventoryForm').onsubmit=async e=>{
   e.preventDefault();
   if(!canManageInventory())return warn('Only supervisors and managers can add inventory items.');
   if(!validateRequired(e.target))return;
   const ok=await act(()=>API.post('/api/inventory/items',{name:$('newItemName').value.trim(),category:$('newItemCategory').value,stock:Math.max(0,Math.round(+$('newItemStock').value)||0),reorderLevel:Math.max(0,Math.round(+$('newItemReorder').value)||0)}),
     {button:e.target.querySelector('[type=submit]'),success:'Inventory item added.'});
   if(ok){closeBackdrop('addInventoryBackdrop');e.target.reset();}
 };
 $('exportInventory').onclick=()=>downloadCSV('SIROMS_Inventory.csv',[['Item','Category','Stock','Reorder level','Status','Last updated','By'],...inventory.map(i=>[i.item,i.category,i.stock,i.reorder,i.stock<=i.reorder?'Low':'Good',fmtDT(i.lastUpdated),i.lastBy])]);

 // Transactions
 ['transactionRange','transactionFrom','transactionTo','transactionMethod','transactionType'].forEach(id=>$(id).onchange=renderTransactions);
 $('exportTransactions').onclick=()=>downloadCSV('SIROMS_Transactions.csv',[['Date','Reference','Guest','Room','Type','Method','Staff','Amount'],...filteredTransactions().map(t=>[fmtDT(t.when),t.ref,t.guest,t.room,t.type,t.method,t.staff,t.amount])]);

 // Reports
 $('reportPeriod').onchange=renderReports;
 // Summary export: a PDF with the same metrics the former CSV contained (see rptSummary).
 $('exportReport').onclick=e=>exportReportPDF('summary',e.currentTarget);
 // Notifications: the bell previously had no click handler, so the panel could not open.
 $('notificationButton').onclick=e=>{e.stopPropagation();setNotificationPanel(!$('notificationPanel').classList.contains('show'));};
 document.addEventListener('click',e=>{
   const p=$('notificationPanel');
   if(p.classList.contains('show')&&!p.contains(e.target)&&!$('notificationButton').contains(e.target))closeNotifications();
 });
 $('markAllRead').onclick=e=>{
   e.stopPropagation();
   const mine=myNotifications().filter(n=>n.unread);
   if(!mine.length)return;
   mine.forEach(n=>n.unread=false);renderNotifications();          // update the dot immediately
   (document.querySelector('.notification-item')||$('notificationButton')).focus({preventScroll:true});
   API.post('/api/notifications/read-all').then(()=>showToast(`${plural(mine.length,'notification')} marked as read.`,'info'))
     .catch(err=>{mine.forEach(n=>n.unread=true);renderNotifications();handleApiError(err);});
 };
 // Arrow keys, Home and End move between notifications; Tab leaves the panel normally.
 $('notificationPanel').onkeydown=e=>{
   const items=[...$('notificationPanel').querySelectorAll('.notification-item')];
   const i=items.indexOf(document.activeElement);
   let next=null;
   if(e.key==='ArrowDown')next=items[i<0?0:Math.min(items.length-1,i+1)];
   else if(e.key==='ArrowUp')next=i<=0?$('markAllRead'):items[i-1];
   else if(e.key==='Home')next=items[0];
   else if(e.key==='End')next=items[items.length-1];
   if(next&&!next.disabled){e.preventDefault();next.focus();}
 };

 // Attendance (guarded against double clicks; confirmation replaces window.confirm)
 $('attendanceButton').onclick=async()=>{
   if(attendanceLocked)return warn('Attendance was just updated. Please wait a moment.');
   const now=fmtInstant(new Date());
   const out=isTimedIn;
   const ok=await confirmDialog({title:out?'Time out now?':'Time in now?',body:`<p>${out?`Record your time-out at <strong>${now}</strong>. This ends your shift.`:`Record your time-in at <strong>${now}</strong>.`}</p>`,confirmLabel:out?'Time out':'Time in'});
   if(!ok)return;
   attendanceLocked=true;
   // Confirm with the time the server actually stored, not the time the dialog was opened.
   await act(()=>API.post(out?'/api/attendance/time-out':'/api/attendance/time-in'),{button:$('attendanceButton'),success:d=>`${out?'Time-out':'Time-in'} recorded at ${fmtInstant(out?d.timeOut:d.timeIn)}.`});
   setTimeout(()=>{attendanceLocked=false;},1500);
 };
}

/* ============================================================
   MASTER RENDER
   ============================================================ */
function renderAll(){
 if(!currentUser)return;
 renderDashboard();
 renderReservations();
 renderRooms();
 refreshTransactionForms();
 renderTasks();
 renderInspections();
 renderIncidents();
 renderTickets();
 renderRequestItems();
 renderRequests();
 renderLostFound();
 renderInventory();
 renderTransactions();
 renderReports();
 renderNotifications();
 renderSiblingTabs();
 renderNavBadges();
 updateShift();
}

wire();
boot();