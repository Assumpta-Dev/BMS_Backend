import { Router } from 'express';
import { q } from '../db';
import { allow, err, h } from '../auth';

const r = Router();
r.use(allow('MANAGER'));

// ── helpers ───────────────────────────────────────────────────────────────────
function validateStaff(userId: any, staffName: any, staffRole: any) {
  if (!userId && !staffName?.trim()) throw err(400, 'Select a staff member or enter a name');
  if (!userId && !staffRole?.trim()) throw err(400, 'Role / position is required for external staff');
}
async function resolveUser(userId: any, businessId: string | null): Promise<any> {
  if (!userId) return null;
  const { rows } = await q(`select id from users where id=$1 and business_id=$2`, [userId, businessId]);
  if (!rows.length) throw err(404, 'Staff member not found');
  return String(userId);
}
function p(...args: any[]): any[] { return args; }

// ── ONE-OFF SHIFTS ────────────────────────────────────────────────────────────

r.get('/', h(async (req, res) => {
  const b = req.user!.businessId;
  const { date } = req.query as Record<string, string>;
  const params: any[] = [b];
  const dateFilter = date ? `and s.shift_date = $${params.push(date) && params.length}` : '';
  const { rows } = await q(`
    select s.id,
           s.shift_date::text,
           s.user_id,
           coalesce(u.name, s.staff_name) as staff_name,
           coalesce(u.role, s.staff_role) as staff_role,
           s.staff_name as ext_name,
           s.staff_role as ext_role,
           s.start_time::text,
           s.end_time::text,
           s.notes
    from shifts s
    left join users u on u.id = s.user_id
    where s.business_id = $1 ${dateFilter}
    order by s.shift_date desc, s.start_time asc
    limit 300`, params);
  res.json(rows);
}));

r.post('/', h(async (req, res) => {
  const u = req.user!;
  const { userId, staffName, staffRole, shiftDate, startTime, endTime, notes } = req.body || {};
  if (!shiftDate) throw err(400, 'shiftDate is required');
  if (!startTime) throw err(400, 'startTime is required');
  if (!endTime)   throw err(400, 'endTime is required');
  if (startTime >= endTime) throw err(400, 'End time must be after start time');
  validateStaff(userId, staffName, staffRole);
  const uid: any = await resolveUser(userId, u.businessId);
  const { rows } = await q(
    `insert into shifts(id,business_id,user_id,staff_name,staff_role,shift_date,start_time,end_time,notes)
     values(gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [u.businessId, uid, staffName?.trim()||null, staffRole?.trim()||null,
     shiftDate, startTime, endTime, notes?.trim()||null] as any[]);
  res.status(201).json({ id: rows[0].id });
}));

r.patch('/:id', h(async (req, res) => {
  const u = req.user!;
  const { userId, staffName, staffRole, shiftDate, startTime, endTime, notes } = req.body || {};
  if (!shiftDate) throw err(400, 'shiftDate is required');
  if (!startTime) throw err(400, 'startTime is required');
  if (!endTime)   throw err(400, 'endTime is required');
  if (startTime >= endTime) throw err(400, 'End time must be after start time');
  validateStaff(userId, staffName, staffRole);
  const uid: any = await resolveUser(userId, u.businessId);
  const { rowCount } = await q(
    `update shifts set user_id=$1,staff_name=$2,staff_role=$3,
            shift_date=$4,start_time=$5,end_time=$6,notes=$7
     where id=$8 and business_id=$9`,
    [uid, staffName?.trim()||null, staffRole?.trim()||null,
     shiftDate, startTime, endTime, notes?.trim()||null,
     req.params.id, u.businessId] as any[]);
  if (!rowCount) throw err(404, 'Shift not found');
  res.json({ ok: true });
}));

r.delete('/:id', h(async (req, res) => {
  const u = req.user!;
  const { rowCount } = await q(
    `delete from shifts where id=$1 and business_id=$2`,
    [req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Shift not found');
  res.json({ ok: true });
}));

// ── RECURRING SCHEDULES ───────────────────────────────────────────────────────

r.get('/schedules', h(async (req, res) => {
  const b = req.user!.businessId;
  const { rows } = await q(`
    select sc.id,
           sc.user_id,
           coalesce(u.name, sc.staff_name) as staff_name,
           coalesce(u.role, sc.staff_role) as staff_role,
           sc.staff_name as ext_name,
           sc.staff_role as ext_role,
           sc.days_of_week,
           sc.start_time::text,
           sc.end_time::text,
           sc.active,
           sc.notes
    from shift_schedules sc
    left join users u on u.id = sc.user_id
    where sc.business_id = $1
    order by sc.active desc, sc.staff_role, sc.start_time`, [b]);
  res.json(rows);
}));

r.post('/schedules', h(async (req, res) => {
  const u = req.user!;
  const { userId, staffName, staffRole, daysOfWeek, startTime, endTime, notes } = req.body || {};
  if (!Array.isArray(daysOfWeek) || daysOfWeek.length === 0) throw err(400, 'Select at least one day');
  if (!startTime) throw err(400, 'startTime is required');
  if (!endTime)   throw err(400, 'endTime is required');
  if (startTime >= endTime) throw err(400, 'End time must be after start time');
  validateStaff(userId, staffName, staffRole);
  const uid: any = await resolveUser(userId, u.businessId);
  const { rows } = await q(
    `insert into shift_schedules(id,business_id,user_id,staff_name,staff_role,days_of_week,start_time,end_time,notes)
     values(gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [u.businessId, uid, staffName?.trim()||null, staffRole?.trim()||null,
     daysOfWeek, startTime, endTime, notes?.trim()||null] as any[]);
  res.status(201).json({ id: rows[0].id });
}));

r.patch('/schedules/:id', h(async (req, res) => {
  const u = req.user!;
  const { userId, staffName, staffRole, daysOfWeek, startTime, endTime, active, notes } = req.body || {};
  if (!Array.isArray(daysOfWeek) || daysOfWeek.length === 0) throw err(400, 'Select at least one day');
  if (!startTime) throw err(400, 'startTime is required');
  if (!endTime)   throw err(400, 'endTime is required');
  if (startTime >= endTime) throw err(400, 'End time must be after start time');
  validateStaff(userId, staffName, staffRole);
  const uid: any = await resolveUser(userId, u.businessId);
  const { rowCount } = await q(
    `update shift_schedules set user_id=$1,staff_name=$2,staff_role=$3,
            days_of_week=$4,start_time=$5,end_time=$6,
            active=coalesce($7,active),notes=$8
     where id=$9 and business_id=$10`,
    [uid, staffName?.trim()||null, staffRole?.trim()||null,
     daysOfWeek, startTime, endTime,
     active ?? null, notes?.trim()||null,
     req.params.id, u.businessId] as any[]);
  if (!rowCount) throw err(404, 'Schedule not found');
  res.json({ ok: true });
}));

r.delete('/schedules/:id', h(async (req, res) => {
  const u = req.user!;
  const { rowCount } = await q(
    `delete from shift_schedules where id=$1 and business_id=$2`,
    [req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Schedule not found');
  res.json({ ok: true });
}));

// ── DAY-OFF SCHEDULES ──────────────────────────────────────────────────────────────────

/** GET /shifts/day-off — list all day-off rows for this business */
r.get('/day-off', h(async (req, res) => {
  const b = req.user!.businessId;
  const { rows } = await q(`
    select d.id,
           d.user_id,
           coalesce(u.name, d.staff_name) as staff_name,
           coalesce(u.role, d.staff_role) as staff_role,
           d.days_off,
           d.notes,
           d.updated_at
    from day_off_schedules d
    left join users u on u.id = d.user_id
    where d.business_id = $1
    order by staff_role, staff_name`, [b]);
  res.json(rows);
}));

/** PUT /shifts/day-off — upsert a row (one per employee) */
r.put('/day-off', h(async (req, res) => {
  const u = req.user!;
  const { userId, staffName, staffRole, daysOff, notes } = req.body || {};
  if (!Array.isArray(daysOff)) throw err(400, 'daysOff must be an array');
  if (!userId && !staffName?.trim()) throw err(400, 'userId or staffName is required');

  if (userId) {
    const exists = (await q(`select id from users where id=$1 and business_id=$2`, [userId, u.businessId])).rows[0];
    if (!exists) throw err(404, 'Staff member not found');
    await q(`
      insert into day_off_schedules(business_id, user_id, days_off, notes, updated_at)
      values($1,$2,$3,$4,now())
      on conflict (business_id, user_id) where user_id is not null
      do update set days_off=$3, notes=$4, updated_at=now()`,
      [u.businessId, userId, daysOff, notes?.trim() || null]);
  } else {
    await q(`
      insert into day_off_schedules(business_id, staff_name, staff_role, days_off, notes, updated_at)
      values($1,$2,$3,$4,$5,now())
      on conflict (business_id, staff_name) where user_id is null
      do update set staff_role=$3, days_off=$4, notes=$5, updated_at=now()`,
      [u.businessId, staffName.trim(), staffRole?.trim() || null, daysOff, notes?.trim() || null]);
  }
  res.json({ ok: true });
}));

/** DELETE /shifts/day-off/:id */
r.delete('/day-off/:id', h(async (req, res) => {
  const { rowCount } = await q(
    `delete from day_off_schedules where id=$1 and business_id=$2`,
    [req.params.id, req.user!.businessId]);
  if (!rowCount) throw err(404, 'Row not found');
  res.json({ ok: true });
}));

export default r;
