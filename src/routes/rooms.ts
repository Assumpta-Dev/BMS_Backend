import { Router } from 'express';
import { q, tx, audit } from '../db';
import { allow, err, h } from '../auth';

const r = Router();
r.use(allow('MANAGER', 'RECEPTION'));

const STATUSES = ['AVAILABLE', 'RESERVED', 'OCCUPIED', 'CLEANING', 'MAINTENANCE'] as const;

r.get('/', h(async (req, res) => {
  const { rows } = await q(
    `select id,number,type,capacity,price_per_night::float,description,facilities,status,created_at
     from rooms where business_id=$1 order by number`,
    [req.user!.businessId]);
  res.json(rows);
}));

/** Availability check: returns rooms free for a date range */
r.get('/available', h(async (req, res) => {
  const { checkIn, checkOut } = req.query as Record<string, string>;
  if (!checkIn || !checkOut) throw err(400, 'checkIn and checkOut are required');
  const { rows } = await q(
    `select r.id, r.number, r.type, r.capacity, r.price_per_night::float, r.description, r.facilities
     from rooms r
     where r.business_id=$1 and r.status not in ('MAINTENANCE')
       and r.number not in (
         select room from bookings
         where business_id=$1 and status in ('BOOKED','CHECKED_IN')
           and check_in < $3 and check_out > $2
       )
     order by r.number`,
    [req.user!.businessId, checkIn, checkOut]);
  res.json(rows);
}));

r.post('/', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { number, type, capacity, pricePerNight, description, facilities } = req.body || {};
  if (!number) throw err(400, 'Room number is required');
  try {
    const { rows } = await q(
      `insert into rooms(business_id,number,type,capacity,price_per_night,description,facilities)
       values($1,$2,$3,$4,$5,$6,$7) returning id`,
      [u.businessId, number, type || 'Standard', Number(capacity) || 1,
       Number(pricePerNight) || 0, description || null, facilities || null]);
    await audit({ query: q }, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'CREATE', entity: 'room', entityId: rows[0].id, detail: { number } });
    res.status(201).json({ id: rows[0].id });
  } catch (e: any) {
    if (e.code === '23505') throw err(409, `Room ${number} already exists`);
    throw e;
  }
}));

r.patch('/:id', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { number, type, capacity, pricePerNight, description, facilities } = req.body || {};
  const { rowCount } = await q(
    `update rooms set
       number=coalesce($1,number), type=coalesce($2,type),
       capacity=coalesce($3,capacity), price_per_night=coalesce($4,price_per_night),
       description=coalesce($5,description), facilities=coalesce($6,facilities)
     where id=$7 and business_id=$8`,
    [number || null, type || null,
     capacity !== undefined ? Number(capacity) : null,
     pricePerNight !== undefined ? Number(pricePerNight) : null,
     description ?? null, facilities ?? null,
     req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Room not found');
  res.json({ ok: true });
}));

r.patch('/:id/status', allow('MANAGER', 'RECEPTION'), h(async (req, res) => {
  const u = req.user!;
  const { status } = req.body || {};
  if (typeof status !== 'string' || !STATUSES.includes(status as typeof STATUSES[number])) {
    throw err(400, `Status must be one of: ${STATUSES.join(', ')}`);
  }
  const nextStatus = status as typeof STATUSES[number];
  const { rowCount } = await q(
    `update rooms set status=$1 where id=$2 and business_id=$3`,
    [nextStatus, req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Room not found');
  await audit({ query: q }, { businessId: u.businessId, userId: u.id, userName: u.name,
    action: `STATUS_${nextStatus}`, entity: 'room', entityId: req.params.id });
  res.json({ ok: true });
}));

r.delete('/:id', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  await q('delete from rooms where id=$1 and business_id=$2', [req.params.id, u.businessId]);
  res.json({ ok: true });
}));

export default r;
