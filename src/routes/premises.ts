import { Router } from 'express';
import { q, tx, audit } from '../db';
import { allow, err, h } from '../auth';

const r = Router();
r.use(allow('MANAGER', 'RECEPTION'));

const KINDS = ['ROOM', 'MEETING_ROOM'] as const;
const STATUSES = ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'CLEANING', 'MAINTENANCE'] as const;

/** List all premises (optionally filter by kind) */
r.get('/', h(async (req, res) => {
  const { kind } = req.query as Record<string, string>;
  const { rows } = await q(
    `select id, name, kind, capacity, price_per_night::float, description, facilities, status, created_at
     from premises where business_id=$1 ${kind ? 'and kind=$2' : ''} order by kind, name`,
    kind ? [req.user!.businessId, kind] : [req.user!.businessId]);
  res.json(rows);
}));

/** Availability: premises free for a date range */
r.get('/available', h(async (req, res) => {
  const { checkIn, checkOut, kind, excludeBookingId } = req.query as Record<string, string>;
  if (!checkIn || !checkOut) throw err(400, 'checkIn and checkOut are required');
  const params: unknown[] = [req.user!.businessId, checkIn, checkOut];
  const kindFilter = kind ? (params.push(kind), 'and p.kind=$4') : '';
  const excludeFilter = excludeBookingId
    ? (params.push(excludeBookingId), `and id <> $${params.length}`)
    : '';
  const { rows } = await q(
    `select p.id, p.name, p.kind, p.capacity, p.price_per_night::float, p.description, p.facilities, p.status
     from premises p
     where p.business_id=$1 and p.status <> 'MAINTENANCE'
       ${kindFilter}
       and p.id not in (
         select premise_id from bookings
         where business_id=$1 and premise_id is not null
           and status in ('BOOKED','CHECKED_IN')
           and check_out >= current_date
           and check_in < $3 and check_out > $2
           ${excludeFilter}
       )
     order by p.kind, p.name`,
    params);
  res.json(rows);
}));

r.post('/', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { name, kind, capacity, pricePerNight, description, facilities } = req.body || {};
  if (!name) throw err(400, 'Name is required');
  if (typeof kind !== 'string' || !KINDS.includes(kind as typeof KINDS[number])) {
    throw err(400, 'kind must be ROOM or MEETING_ROOM');
  }
  const premiseKind = kind as typeof KINDS[number];
  try {
    const { rows } = await q(
      `insert into premises(business_id, name, kind, capacity, price_per_night, description, facilities)
       values($1,$2,$3,$4,$5,$6,$7) returning id`,
      [u.businessId, name, premiseKind, Number(capacity) || 1,
       Number(pricePerNight) || 0, description || null, facilities || null]);
    await audit({ query: q }, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'CREATE', entity: 'premise', entityId: rows[0].id, detail: { name, kind: premiseKind } });
    res.status(201).json({ id: rows[0].id });
  } catch (e: any) {
    if (e.code === '23505') throw err(409, `${premiseKind === 'MEETING_ROOM' ? 'Meeting room' : 'Room'} "${name}" already exists`);
    throw e;
  }
}));

r.patch('/:id', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { name, capacity, pricePerNight, description, facilities } = req.body || {};
  const { rowCount } = await q(
    `update premises set
       name=coalesce($1,name), capacity=coalesce($2,capacity),
       price_per_night=coalesce($3,price_per_night),
       description=coalesce($4,description), facilities=coalesce($5,facilities)
     where id=$6 and business_id=$7`,
    [name || null, capacity !== undefined ? Number(capacity) : null,
     pricePerNight !== undefined ? Number(pricePerNight) : null,
     description ?? null, facilities ?? null,
     req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Premise not found');
  res.json({ ok: true });
}));

r.patch('/:id/status', h(async (req, res) => {
  const u = req.user!;
  const { status } = req.body || {};
  if (typeof status !== 'string' || !STATUSES.includes(status as typeof STATUSES[number])) {
    throw err(400, `Status must be one of: ${STATUSES.join(', ')}`);
  }
  const nextStatus = status as typeof STATUSES[number];
  const { rowCount } = await q(
    `update premises set status=$1 where id=$2 and business_id=$3`,
    [nextStatus, req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Premise not found');
  res.json({ ok: true });
}));

r.delete('/:id', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  // Prevent delete if active bookings reference this premise
  const { rowCount } = await q(
    `select 1 from bookings where premise_id=$1 and business_id=$2 and status in ('BOOKED','CHECKED_IN') limit 1`,
    [req.params.id, u.businessId]);
  if (rowCount) throw err(409, 'Cannot delete: active bookings exist for this premise');
  await q('delete from premises where id=$1 and business_id=$2', [req.params.id, u.businessId]);
  res.json({ ok: true });
}));

export default r;
