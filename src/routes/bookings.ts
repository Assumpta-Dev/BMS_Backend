import { Router } from 'express';
import { q, tx, audit, fmt, notify } from '../db';
import { allow, err, h } from '../auth';

const r = Router();
r.use(allow('MANAGER', 'RECEPTION'));

const BOOKING_STATUSES = ['BOOKED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'NO_SHOW'] as const;
type BookingStatus = typeof BOOKING_STATUSES[number];

function isBookingStatus(value: unknown): value is BookingStatus {
  return typeof value === 'string' && BOOKING_STATUSES.includes(value as BookingStatus);
}

const COLS = `b.id, b.guest_name, b.guest_surname, b.guest_phone, b.guest_phone2, b.guest_email,
  b.id_number, b.doc_type, b.nationality, b.come_from,
  b.room, b.room_type, b.meal_plan,
  b.check_in, b.check_out, b.status,
  b.amount::float as amount, b.advance_paid::float as advance_paid, b.remaining_paid::float as remaining_paid,
  b.payment_method, b.notes,
  to_char(b.checked_in_at at time zone 'Africa/Kigali', 'DD Mon YYYY HH12:MI AM') as checked_in_at,
  to_char(b.checked_out_at at time zone 'Africa/Kigali', 'DD Mon YYYY HH12:MI AM') as checked_out_at,
  u.name as created_by_name`;

/** Throws if the premise (or legacy room) is already booked for the given date range.
 * Only considers bookings whose check_out is in the future (past bookings free the room). */
async function assertNoOverlap(
  businessId: string,
  premiseId: string | null,
  room: string | null,
  checkIn: string,
  checkOut: string,
  excludeId?: string
) {
  if (premiseId) {
    const { rowCount } = await q(
      `select 1 from bookings
       where business_id=$1 and premise_id=$2
         and status in ('BOOKED','CHECKED_IN')
         and check_out > current_date
         and check_in < $4 and check_out > $3
         ${excludeId ? 'and id<>$5' : ''}
       limit 1`,
      excludeId ? [businessId, premiseId, checkIn, checkOut, excludeId] : [businessId, premiseId, checkIn, checkOut]
    );
    if (rowCount) throw err(409, 'This premise is already booked for those dates');
  } else if (room) {
    const { rowCount } = await q(
      `select 1 from bookings
       where business_id=$1 and room=$2 and premise_id is null
         and status in ('BOOKED','CHECKED_IN')
         and check_out > current_date
         and check_in < $4 and check_out > $3
         ${excludeId ? 'and id<>$5' : ''}
       limit 1`,
      excludeId ? [businessId, room, checkIn, checkOut, excludeId] : [businessId, room, checkIn, checkOut]
    );
    if (rowCount) throw err(409, `Room ${room} is already booked for those dates`);
  }
}

r.get('/', h(async (req, res) => {
  // Auto-heal: bookings whose check_out has passed but are still BOOKED or CHECKED_IN
  // → mark CHECKED_OUT and free the premise
  await q(
    `update bookings set status='CHECKED_OUT', checked_out_at=coalesce(checked_out_at, now())
     where business_id=$1 and status in ('BOOKED','CHECKED_IN') and check_out < current_date`,
    [req.user!.businessId]);
  // Free premises that no longer have an active booking
  await q(
    `update premises set status='AVAILABLE'
     where business_id=$1 and status in ('RESERVED','OCCUPIED')
       and id not in (
         select premise_id from bookings
         where business_id=$1 and premise_id is not null
           and status in ('BOOKED','CHECKED_IN')
           and check_out >= current_date
       )`,
    [req.user!.businessId]);
  const { rows } = await q(
    `select ${COLS} from bookings b join users u on u.id=b.created_by
     where b.business_id=$1 order by b.created_at desc limit 200`,
    [req.user!.businessId]);
  res.json(rows);
}));

r.get('/guests', h(async (req, res) => {
  const { rows } = await q(
    `select b.id, b.guest_name, b.guest_surname, b.id_number, b.doc_type, b.guest_phone, b.room, b.status
     from bookings b
     where b.business_id=$1 and b.status in ('BOOKED','CHECKED_IN')
     order by b.room`,
    [req.user!.businessId]);
  res.json(rows);
}));

r.post('/', h(async (req, res) => {
  const u = req.user!;
  const {
    guestName, guestSurname, guestPhone, guestPhone2, guestEmail,
    idNumber, docType, nationality, comeFrom,
    premiseId, room, roomType, mealPlan, checkIn, checkOut,
    amount, advancePaid, remainingPaid, paymentMethod, notes, checkInNow,
  } = req.body || {};
  if (checkInNow !== undefined && typeof checkInNow !== 'boolean') {
    throw err(400, 'checkInNow must be a boolean');
  }
  const shouldCheckInNow = checkInNow === true;
  if (!guestName || !checkIn || !checkOut) throw err(400, 'Guest name and dates are required');
  if (!premiseId && !room) throw err(400, 'Room or premise is required');
  if (checkOut <= checkIn) throw err(400, 'Check-out must be after check-in');

  // Resolve premise name for room field if premiseId given
  let resolvedRoom = room;
  if (premiseId) {
    const p = (await q(`select name from premises where id=$1 and business_id=$2`, [premiseId, u.businessId])).rows[0];
    if (!p) throw err(404, 'Premise not found');
    resolvedRoom = p.name;
  }

  await assertNoOverlap(u.businessId!, premiseId || null, resolvedRoom, checkIn, checkOut);

  await tx(async (c) => {
    const { rows } = await c.query(
      `insert into bookings(
         business_id, created_by, guest_name, guest_surname, guest_phone, guest_phone2, guest_email,
         id_number, doc_type, nationality, come_from,
         premise_id, room, room_type, meal_plan, check_in, check_out,
         amount, advance_paid, remaining_paid, payment_method, notes, status, checked_in_at
       ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
       returning id`,
      [u.businessId, u.id,
       guestName, guestSurname || null, guestPhone || null, guestPhone2 || null, guestEmail || null,
       idNumber || null, docType || null, nationality || null, comeFrom || null,
       premiseId || null, resolvedRoom, roomType || null, mealPlan || null, checkIn, checkOut,
       Number(amount) || 0, Number(advancePaid) || 0, Number(remainingPaid) || 0,
       paymentMethod || null, notes || null,
       shouldCheckInNow ? 'CHECKED_IN' : 'BOOKED', shouldCheckInNow ? new Date() : null]);

    if (premiseId) {
      await c.query(`update premises set status=$1 where id=$2 and business_id=$3`,
        [shouldCheckInNow ? 'OCCUPIED' : 'RESERVED', premiseId, u.businessId]);
    } else {
      if (shouldCheckInNow) {
        await c.query(`update rooms set status='OCCUPIED' where business_id=$1 and number=$2`, [u.businessId, resolvedRoom]);
      } else {
        await c.query(`update rooms set status='RESERVED' where business_id=$1 and number=$2`, [u.businessId, resolvedRoom]);
      }
    }

    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'CREATE', entity: 'booking', entityId: rows[0].id,
      detail: { room: resolvedRoom, checkIn, checkOut, guest: guestName } });
    if (u.role !== 'MANAGER') {
      await notify(c, {
        businessId: u.businessId, type: 'BOOKING',
        title: `New booking — ${resolvedRoom}`,
        body: `${u.name} booked ${guestName} in ${resolvedRoom} (${checkIn} → ${checkOut}).`,
        referenceId: rows[0].id, createdBy: u.id, createdByName: u.name, targetRole: 'MANAGER',
      });
    }
  });

  res.status(201).json({ ok: true });
}));

r.patch('/:id', h(async (req, res) => {
  const u = req.user!;
  const {
    guestName, guestSurname, guestPhone, guestPhone2, guestEmail,
    idNumber, docType, nationality, comeFrom,
    premiseId, room, roomType, mealPlan, checkIn, checkOut,
    amount, advancePaid, remainingPaid, paymentMethod, notes, resetStatus,
  } = req.body || {};
  if (resetStatus !== undefined && typeof resetStatus !== 'boolean') {
    throw err(400, 'resetStatus must be a boolean');
  }
  const shouldResetStatus = resetStatus === true;

  if (premiseId || room || checkIn || checkOut) {
    const existing = (await q(
      `select premise_id, room, check_in, check_out from bookings where id=$1 and business_id=$2`,
      [req.params.id, u.businessId])).rows[0];
    if (!existing) throw err(404, 'Booking not found');
    const pid = premiseId || existing.premise_id;
    let resolvedRoom = room || existing.room;
    if (premiseId) {
      const p = (await q(`select name from premises where id=$1 and business_id=$2`, [premiseId, u.businessId])).rows[0];
      if (!p) throw err(404, 'Premise not found');
      resolvedRoom = p.name;
    }
    const ci = checkIn || existing.check_in;
    const co = checkOut || existing.check_out;
    if (co <= ci) throw err(400, 'Check-out must be after check-in');
    await assertNoOverlap(u.businessId!, pid || null, pid ? null : resolvedRoom, ci, co, req.params.id);
  }

  await tx(async (c) => {
    let resolvedRoom = room;
    if (premiseId) {
      const p = (await q(`select name from premises where id=$1 and business_id=$2`, [premiseId, u.businessId])).rows[0];
      resolvedRoom = p?.name || room;
    }
    const { rowCount } = await c.query(
      `update bookings set
         guest_name=coalesce($1,guest_name), guest_surname=coalesce($2,guest_surname),
         guest_phone=coalesce($3,guest_phone), guest_phone2=coalesce($4,guest_phone2),
         guest_email=coalesce($5,guest_email), id_number=coalesce($6,id_number),
         doc_type=coalesce($7,doc_type), nationality=coalesce($8,nationality),
         come_from=coalesce($9,come_from),
         premise_id=coalesce($10,premise_id), room=coalesce($11,room),
         room_type=coalesce($12,room_type), meal_plan=coalesce($13,meal_plan),
         check_in=coalesce($14,check_in), check_out=coalesce($15,check_out),
         amount=coalesce($16,amount), advance_paid=coalesce($17,advance_paid),
         remaining_paid=coalesce($18,remaining_paid), payment_method=coalesce($19,payment_method),
         notes=coalesce($20,notes),
         status=case when $21 then 'BOOKED' else status end,
         checked_in_at=case when $21 then null else checked_in_at end,
         checked_out_at=case when $21 then null else checked_out_at end
       where id=$22 and business_id=$23`,
      [guestName || null, guestSurname || null, guestPhone || null, guestPhone2 || null,
       guestEmail || null, idNumber || null, docType || null, nationality || null,
       comeFrom || null, premiseId || null, resolvedRoom || null, roomType || null, mealPlan || null,
       checkIn || null, checkOut || null,
       amount !== undefined ? Number(amount) : null,
       advancePaid !== undefined ? Number(advancePaid) : null,
       remainingPaid !== undefined ? Number(remainingPaid) : null,
       paymentMethod || null, notes || null,
       shouldResetStatus,
       req.params.id, u.businessId]);
    if (!rowCount) throw err(404, 'Booking not found');
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'UPDATE', entity: 'booking', entityId: req.params.id });
  });
  res.json({ ok: true });
}));

r.patch('/:id/status', h(async (req, res) => {
  const u = req.user!;
  const { status, reason } = req.body || {};
  if (!isBookingStatus(status)) throw err(400, 'Invalid status');
  const nextStatus: BookingStatus = status;

  await tx(async (c) => {
    const { rows, rowCount } = await c.query(
      `update bookings set status=$1,
         checked_in_at  = case when $1='CHECKED_IN'  then now() else checked_in_at  end,
         checked_out_at = case when $1='CHECKED_OUT' then now() else checked_out_at end
       where id=$2 and business_id=$3
       returning room, premise_id`,
      [nextStatus, req.params.id, u.businessId]);
    if (!rowCount) throw err(404, 'Booking not found');

    const room = rows[0].room;
    const premiseId = rows[0].premise_id;
    // Sync premise or room status
    const roomStatus =
      nextStatus === 'CHECKED_IN'  ? 'OCCUPIED'  :
      nextStatus === 'CHECKED_OUT' ? 'CLEANING'  :
      nextStatus === 'CANCELLED' || nextStatus === 'NO_SHOW' ? 'AVAILABLE' : null;
    if (roomStatus) {
      if (premiseId)
        await c.query(`update premises set status=$1 where id=$2 and business_id=$3`, [roomStatus, premiseId, u.businessId]);
      else
        await c.query(`update rooms set status=$1 where business_id=$2 and number=$3`, [roomStatus, u.businessId, room]);
    }

    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: `STATUS_${nextStatus}`, entity: 'booking', entityId: req.params.id,
      detail: reason ? { reason } : undefined });
  });
  res.json({ ok: true });
}));

/** Checkout bill: room charges + all linked POS orders for this guest/room */
r.get('/:id/bill', h(async (req, res) => {
  const u = req.user!;
  const booking = (await q(
    `select b.*, u.name as created_by_name from bookings b join users u on u.id=b.created_by
     where b.id=$1 and b.business_id=$2`,
    [req.params.id, u.businessId])).rows[0];
  if (!booking) throw err(404, 'Booking not found');

  // POS orders linked to this room that are PENDING or PAID
  const orders = (await q(
    `select o.id, o.number, o.status, o.total::float as total, o.amount_paid::float as amount_paid,
            o.created_at
     from orders o
     where o.business_id=$1 and o.table_no=$2 and o.status in ('PENDING','PAID')
       and o.created_at >= $3`,
    [u.businessId, booking.room, booking.checked_in_at || booking.check_in])).rows;

  const roomCharges = Number(booking.amount);
  const orderTotal  = orders.reduce((s: number, o: any) => s + o.total, 0);
  const totalPaid   = Number(booking.advance_paid) + Number(booking.remaining_paid);
  const outstanding = roomCharges + orderTotal - totalPaid;

  res.json({ booking, orders, roomCharges, orderTotal, totalPaid, outstanding });
}));

// ── GROUP GUEST LIST ────────────────────────────────────────────────────────

/**
 * ROOM guest list — returns all room slots + all lists grouped by date.
 * Each list = { listDate, entries: [{ slot, full_name, id_number, phone }] }
 * Also returns active bookings per slot.
 */
r.get('/group-guests', h(async (req, res) => {
  const u = req.user!;
  const [slots, guests, bookings] = await Promise.all([
    q(`select name as slot from premises where business_id=$1 and kind='ROOM' order by name`, [u.businessId]),
    q(`select slot, full_name, id_number, phone, list_date::text
       from group_guests
       where business_id=$1 and list_type='ROOM'
         and list_date >= current_date - interval '7 days'
       order by list_date desc, slot`, [u.businessId]),
    q(`select p.name as slot,
              b.guest_name, b.guest_surname, b.id_number, b.guest_phone, b.status,
              b.check_in::text, b.check_out::text
       from bookings b
       join premises p on p.id = b.premise_id
       where b.business_id=$1 and p.kind='ROOM'
         and b.status in ('BOOKED','CHECKED_IN')
         and b.check_out >= current_date`, [u.businessId]),
  ]);
  // group guests by list_date
  const listsMap: Record<string, any[]> = {};
  for (const g of guests.rows) {
    if (!listsMap[g.list_date]) listsMap[g.list_date] = [];
    listsMap[g.list_date].push(g);
  }
  const lists = Object.entries(listsMap)
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([listDate, entries]) => ({ listDate, entries }));
  // active bookings keyed by slot
  const bookedMap: Record<string, any> = {};
  for (const b of bookings.rows) bookedMap[b.slot] = b;
  res.json({ slots: slots.rows.map((r: any) => r.slot), lists, booked: bookedMap });
}));

/** Save (upsert) a guest list for a specific date — replaces all entries for that date */
r.post('/group-guests/bulk', h(async (req, res) => {
  const u = req.user!;
  const { entries, listDate } = req.body || {};
  if (!Array.isArray(entries)) throw err(400, 'entries must be an array');
  if (!listDate) throw err(400, 'listDate is required');
  await tx(async (c) => {
    await c.query(
      `delete from group_guests where business_id=$1 and list_type='ROOM' and list_date=$2`,
      [u.businessId, listDate]);
    for (const e of entries) {
      if (!e.slot || !e.fullName?.trim()) continue;
      await c.query(
        `insert into group_guests(business_id, slot, full_name, id_number, phone, created_by, list_type, list_date)
         values($1,$2,$3,$4,$5,$6,'ROOM',$7)`,
        [u.businessId, e.slot, e.fullName.trim(), e.idNumber || null, e.phone || null, u.id, listDate]);
    }
  });
  res.json({ ok: true });
}));

/** Delete an entire guest list by date */
r.delete('/group-guests/list/:date', h(async (req, res) => {
  const u = req.user!;
  await q(
    `delete from group_guests where business_id=$1 and list_type='ROOM' and list_date=$2`,
    [u.businessId, req.params.date]);
  res.json({ ok: true });
}));

/**
 * MEETING ROOM SESSIONS
 * GET  /meeting-sessions?premiseId=&page=  — list sessions for a room (history)
 * POST /meeting-sessions                   — create a new session with guests
 * GET  /meeting-sessions/available         — list meeting rooms free right now (or at given time)
 * PATCH /meeting-sessions/:id             — update guests / notes
 * PATCH /meeting-sessions/:id/end         — mark session ended now
 */

r.get('/meeting-sessions/available', h(async (req, res) => {
  const u = req.user!;
  const at = (req.query.at as string) || new Date().toISOString();
  const { rows } = await q(
    `select p.id, p.name, p.status
     from premises p
     where p.business_id=$1 and p.kind='MEETING_ROOM' and p.status<>'MAINTENANCE'
       and p.id not in (
         select premise_id from meeting_sessions
         where business_id=$1
           and starts_at <= $2 and ends_at > $2
       )
     order by p.name`,
    [u.businessId, at]);
  res.json(rows);
}));

r.get('/meeting-sessions', h(async (req, res) => {
  const u = req.user!;
  const { premiseId } = req.query as Record<string, string>;
  const { rows } = await q(
    `select s.id, s.premise_name, s.starts_at, s.ends_at, s.notes,
            u.name as created_by_name,
            coalesce(
              json_agg(json_build_object('full_name',g.full_name,'id_number',g.id_number,'phone',g.phone)
                order by g.full_name) filter (where g.id is not null),
              '[]'
            ) as guests
     from meeting_sessions s
     join users u on u.id = s.created_by
     left join meeting_session_guests g on g.session_id = s.id
     where s.business_id=$1 ${premiseId ? 'and s.premise_id=$2' : ''}
     group by s.id, u.name
     order by s.starts_at desc
     limit 100`,
    premiseId ? [u.businessId, premiseId] : [u.businessId]);
  res.json(rows);
}));

r.post('/meeting-sessions', h(async (req, res) => {
  const u = req.user!;
  const { premiseId, startsAt, endsAt, notes, guests } = req.body || {};
  if (!premiseId || !startsAt || !endsAt) throw err(400, 'premiseId, startsAt and endsAt are required');
  if (endsAt <= startsAt) throw err(400, 'End time must be after start time');
  // Check overlap
  const { rowCount } = await q(
    `select 1 from meeting_sessions
     where business_id=$1 and premise_id=$2
       and starts_at < $4 and ends_at > $3 limit 1`,
    [u.businessId, premiseId, startsAt, endsAt]);
  if (rowCount) throw err(409, 'This meeting room is already occupied for that time slot');
  const premise = (await q(`select name from premises where id=$1 and business_id=$2`, [premiseId, u.businessId])).rows[0];
  if (!premise) throw err(404, 'Meeting room not found');
  await tx(async (c) => {
    const { rows } = await c.query(
      `insert into meeting_sessions(business_id, premise_id, premise_name, starts_at, ends_at, notes, created_by)
       values($1,$2,$3,$4,$5,$6,$7) returning id`,
      [u.businessId, premiseId, premise.name, startsAt, endsAt, notes || null, u.id]);
    const sid = rows[0].id;
    for (const g of (guests ?? [])) {
      if (!g.fullName?.trim()) continue;
      await c.query(
        `insert into meeting_session_guests(session_id, business_id, full_name, id_number, phone)
         values($1,$2,$3,$4,$5)`,
        [sid, u.businessId, g.fullName.trim(), g.idNumber || null, g.phone || null]);
    }
  });
  res.status(201).json({ ok: true });
}));

r.patch('/meeting-sessions/:id', h(async (req, res) => {
  const u = req.user!;
  const { notes, guests } = req.body || {};
  const existing = (await q(`select id from meeting_sessions where id=$1 and business_id=$2`, [req.params.id, u.businessId])).rows[0];
  if (!existing) throw err(404, 'Session not found');
  await tx(async (c) => {
    if (notes !== undefined)
      await c.query(`update meeting_sessions set notes=$1 where id=$2`, [notes, req.params.id]);
    if (Array.isArray(guests)) {
      await c.query(`delete from meeting_session_guests where session_id=$1`, [req.params.id]);
      for (const g of guests) {
        if (!g.fullName?.trim()) continue;
        await c.query(
          `insert into meeting_session_guests(session_id, business_id, full_name, id_number, phone)
           values($1,$2,$3,$4,$5)`,
          [req.params.id, u.businessId, g.fullName.trim(), g.idNumber || null, g.phone || null]);
      }
    }
  });
  res.json({ ok: true });
}));

r.patch('/meeting-sessions/:id/end', h(async (req, res) => {
  const u = req.user!;
  const { rowCount } = await q(
    `update meeting_sessions set ends_at=now() where id=$1 and business_id=$2 and ends_at > now()`,
    [req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Session not found or already ended');
  res.json({ ok: true });
}));

export default r;
