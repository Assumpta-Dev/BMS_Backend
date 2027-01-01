import { Router } from 'express';
import { q, tx, audit, fmt } from '../db';
import { allow, err, h } from '../auth';

const r = Router();
r.use(allow('MANAGER', 'KITCHEN'));

const TICKET_COLS = `
  dt.id, dt.department, dt.status, dt.notes,
  ${fmt('dt.created_at')} as created_at,
  ${fmt('dt.accepted_at')} as accepted_at,
  ${fmt('dt.ready_at')} as ready_at,
  ${fmt('dt.served_at')} as served_at,
  o.number as order_number, o.table_no, o.customer`;

/** Kitchen dashboard: kitchen/food tickets only (bar drink orders stay in Sales) */
r.get('/tickets', h(async (req, res) => {
  const { department } = req.query as { department?: string };
  const targetDept = department === 'BAR' && req.user!.role === 'MANAGER' ? 'BAR' : 'KITCHEN';

  const { rows } = await q(
    `select ${TICKET_COLS}
     from department_tickets dt join orders o on o.id=dt.order_id
     where dt.business_id=$1 and dt.department=$2
       and dt.status not in ('SERVED','CANCELLED')
     order by dt.created_at asc`,
    [req.user!.businessId, targetDept]);

  // Attach items to each ticket
  const ids = rows.map((t: any) => t.id);
  const items = ids.length
    ? (await q(
        `select ti.ticket_id, ti.id, ti.name, ti.qty, ti.notes, ti.status
         from ticket_items ti where ti.ticket_id=any($1::uuid[])`,
        [ids])).rows
    : [];

  const itemMap: Record<string, any[]> = {};
  for (const i of items) {
    if (!itemMap[i.ticket_id]) itemMap[i.ticket_id] = [];
    itemMap[i.ticket_id].push(i);
  }
  for (const t of rows) t.items = itemMap[t.id] ?? [];

  res.json(rows);
}));

r.get('/tickets/history', h(async (req, res) => {
  const { rows } = await q(
    `select ${TICKET_COLS}
     from department_tickets dt join orders o on o.id=dt.order_id
     where dt.business_id=$1 and dt.department='KITCHEN' and dt.status in ('SERVED','CANCELLED')
     order by dt.created_at desc limit 100`,
    [req.user!.businessId]);
  res.json(rows);
}));

const TRANSITIONS: Record<string, string> = {
  ACCEPTED: 'NEW',
  PREPARING: 'ACCEPTED',
  READY: 'PREPARING',
  SERVED: 'READY',
  CANCELLED: 'NEW,ACCEPTED,PREPARING',
};

r.patch('/tickets/:id/status', h(async (req, res) => {
  const u = req.user!;
  const { status } = req.body || {};
  if (typeof status !== 'string' || !Object.prototype.hasOwnProperty.call(TRANSITIONS, status)) {
    throw err(400, 'Invalid ticket status');
  }
  const nextStatus = status as keyof typeof TRANSITIONS;

  await tx(async (c) => {
    const allowed = TRANSITIONS[nextStatus].split(',');
    const { rows, rowCount } = await c.query(
      `update department_tickets set
         status=$1,
         accepted_at = case when $1='ACCEPTED' then now() else accepted_at end,
         ready_at    = case when $1='READY'    then now() else ready_at    end,
         served_at   = case when $1='SERVED'   then now() else served_at   end
       where id=$2 and business_id=$3 and status=any($4::text[])
       returning order_id, department`,
      [nextStatus, req.params.id, u.businessId, allowed]);
    if (!rowCount) throw err(400, `Cannot move ticket to ${nextStatus} from its current state`);
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: `TICKET_${nextStatus}`, entity: 'department_ticket', entityId: req.params.id,
      detail: { orderId: rows[0].order_id, department: rows[0].department } });
  });
  res.json({ ok: true });
}));

/** Report a menu item as unavailable */
r.post('/unavailable', allow('KITCHEN'), h(async (req, res) => {
  const u = req.user!;
  const { menuItemId, name, reason } = req.body || {};
  if (!name?.trim()) throw err(400, 'Item name is required');
  if (menuItemId) {
    await q(`update menu_items set available=false where id=$1 and business_id=$2`,
      [menuItemId, u.businessId]);
  }
  await audit({ query: q }, { businessId: u.businessId, userId: u.id, userName: u.name,
    action: 'UNAVAILABLE', entity: 'menu_item', entityId: menuItemId || null,
    detail: { name, reason } });
  res.json({ ok: true });
}));

/** Menu items for kitchen reference */
r.get('/menu', h(async (req, res) => {
  const { rows } = await q(
    `select id,name,category,department,price::float,available
     from menu_items where business_id=$1 and department='KITCHEN' order by category,name`,
    [req.user!.businessId]);
  res.json(rows);
}));

export default r;
