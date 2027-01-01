import { Router } from 'express';
import { randomUUID } from 'crypto';
import { q, tx, audit, fmt, notify } from '../db';
import { allow, err, h } from '../auth';

const r = Router();
r.use(allow('MANAGER', 'RECEPTION', 'SALES', 'KITCHEN'));

const METHODS = ['CASH', 'MOMO', 'PHONE', 'BANK'] as const;

// Determine department from item name/category heuristic or explicit field
function dept(item: { department?: string; name: string }): 'KITCHEN' | 'BAR' {
  if (item.department === 'KITCHEN') return 'KITCHEN';
  if (item.department === 'BAR') return 'BAR';
  // Fallback: check menu_items table is done at insert time; default BAR for beverages
  return 'BAR';
}

/** Create or update department tickets for a set of new items on an order. */
async function routeItems(
  c: { query: Function },
  businessId: string,
  orderId: string,
  lines: { orderItemId: string; name: string; qty: number; notes?: string; department: 'KITCHEN' | 'BAR' }[]
) {
  const groups: Record<string, typeof lines> = { KITCHEN: [], BAR: [] };
  for (const l of lines) groups[l.department].push(l);

  for (const [department, items] of Object.entries(groups)) {
    if (!items.length) continue;
    // Find existing NEW/ACCEPTED/PREPARING ticket for this order+department
    const existing = (await c.query(
      `select id from department_tickets
       where order_id=$1 and department=$2 and status not in ('SERVED','CANCELLED')
       limit 1`,
      [orderId, department])).rows[0];

    const ticketId = existing?.id ?? randomUUID();
    if (!existing) {
      await c.query(
        `insert into department_tickets(id,business_id,order_id,department) values($1,$2,$3,$4)`,
        [ticketId, businessId, orderId, department]);
    }
    for (const item of items) {
      await c.query(
        `insert into ticket_items(ticket_id,order_item_id,name,qty,notes) values($1,$2,$3,$4,$5)`,
        [ticketId, item.orderItemId, item.name, item.qty, item.notes || null]);
    }
  }
}

r.get('/', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const { rows } = await q(
    `select o.id,o.number,o.customer,o.table_no,o.status,o.payment_method,
            o.total::float as total, o.amount_paid::float as amount_paid,
            (o.total - o.amount_paid)::float as outstanding,
            ${fmt('o.created_at')} as created_at, us.name as created_by_name
     from orders o join users us on us.id=o.created_by
     where o.business_id=$1 order by o.created_at desc limit 200`,
    [u.businessId]);
  res.json(rows);
}));

r.get('/:id', allow('MANAGER', 'RECEPTION', 'SALES', 'KITCHEN'), h(async (req, res) => {
  const u = req.user!;
  const o = (await q(
    `select o.id,o.number,o.customer,o.table_no,o.status,o.payment_method,o.payment_ref,
            o.total::float as total, o.amount_paid::float as amount_paid,
            (o.total - o.amount_paid)::float as outstanding,
            ${fmt('o.created_at')} as created_at, ${fmt('o.paid_at')} as paid_at,
            o.cancel_reason,
            us.name as created_by_name, pb.name as paid_by_name,
            (select business_name from users where id=o.business_id) as business_name
     from orders o join users us on us.id=o.created_by left join users pb on pb.id=o.paid_by
     where o.business_id=$1 and o.id=$2`,
    [u.businessId, req.params.id])).rows[0];
  if (!o) throw err(404, 'Order not found');
  o.items = (await q(
    `select id,name,qty,unit_price::float,cancelled,cancel_reason,
            (qty*unit_price)::float as line_total
     from order_items where order_id=$1`,
    [o.id])).rows;
  o.tickets = (await q(
    `select id,department,status,${fmt('created_at')} as created_at,${fmt('accepted_at')} as accepted_at,${fmt('ready_at')} as ready_at from department_tickets where order_id=$1`,
    [o.id])).rows;
  res.json(o);
}));

r.post('/', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const { customer, tableNo, items } = req.body || {};
  if (!Array.isArray(items) || !items.length) throw err(400, 'Add at least one item');

  let total = 0;
  const lines: { name: string; qty: number; price: number; notes?: string; department: 'KITCHEN' | 'BAR' }[] = [];

  for (const i of items) {
    const qty = Math.floor(Number(i.qty));
    const price = Number(i.unitPrice) || 0;
    if (!i.name?.trim() || !(qty > 0)) throw err(400, 'Each item needs a name and qty > 0');
    total += qty * price;
    lines.push({ name: i.name.trim(), qty, price, notes: i.notes, department: dept(i) });
  }

  const id = randomUUID();
  await tx(async (c) => {
    await c.query(
      `insert into orders(id,business_id,number,created_by,customer,table_no,total)
       values($1,$2,'ORD-'||lpad(nextval('order_seq')::text,5,'0'),$3,$4,$5,$6)`,
      [id, u.businessId, u.id, customer || null, tableNo || null, total]);

    const ticketLines: Parameters<typeof routeItems>[3] = [];
    for (const l of lines) {
      const { rows } = await c.query(
        `insert into order_items(order_id,name,qty,unit_price) values($1,$2,$3,$4) returning id`,
        [id, l.name, l.qty, l.price]);
      ticketLines.push({ orderItemId: rows[0].id, name: l.name, qty: l.qty, notes: l.notes, department: l.department });
    }
    await routeItems(c, u.businessId!, id, ticketLines);
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'CREATE', entity: 'order', entityId: id,
      detail: { total, items: lines.length } });
  });
  res.status(201).json({ id });
}));

r.post('/:id/add-items', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const { items } = req.body || {};
  if (!Array.isArray(items) || !items.length) throw err(400, 'Add at least one item');

  await tx(async (c) => {
    const o = (await c.query(
      `select * from orders where id=$1 and business_id=$2 and status='PENDING' for update`,
      [req.params.id, u.businessId])).rows[0];
    if (!o) throw err(400, 'Order not found or already closed');

    let extra = 0;
    const ticketLines: Parameters<typeof routeItems>[3] = [];
    for (const i of items) {
      const qty = Math.floor(Number(i.qty));
      const price = Number(i.unitPrice) || 0;
      if (!i.name?.trim() || !(qty > 0)) throw err(400, 'Invalid item');
      extra += qty * price;
      const { rows } = await c.query(
        `insert into order_items(order_id,name,qty,unit_price) values($1,$2,$3,$4) returning id`,
        [o.id, i.name.trim(), qty, price]);
      ticketLines.push({ orderItemId: rows[0].id, name: i.name.trim(), qty, notes: i.notes, department: dept(i) });
    }
    await c.query('update orders set total=total+$1 where id=$2', [extra, o.id]);
    await routeItems(c, u.businessId!, o.id, ticketLines);
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'ADD_ITEMS', entity: 'order', entityId: o.id, detail: { added: items.length } });
  });
  res.json({ ok: true });
}));

/** Cancel a single order item. If already in a ticket, requires MANAGER or the item must be NEW. */
r.post('/:id/items/:itemId/cancel', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const { reason } = req.body || {};
  if (!reason?.trim()) throw err(400, 'A cancellation reason is required');

  await tx(async (c) => {
    const item = (await c.query(
      `select oi.*, o.business_id, o.status as order_status
       from order_items oi join orders o on o.id=oi.order_id
       where oi.id=$1 and o.id=$2 and o.business_id=$3 and oi.cancelled=false`,
      [req.params.itemId, req.params.id, u.businessId])).rows[0];
    if (!item) throw err(404, 'Item not found or already cancelled');
    if (item.order_status !== 'PENDING') throw err(400, 'Cannot modify a closed order');

    // Check if ticket for this item is past NEW — only MANAGER can cancel then
    const ticket = (await c.query(
      `select dt.status from ticket_items ti
       join department_tickets dt on dt.id=ti.ticket_id
       where ti.order_item_id=$1 limit 1`,
      [item.id])).rows[0];
    if (ticket && !['NEW'].includes(ticket.status) && u.role !== 'MANAGER')
      throw err(403, 'Item is already being prepared — only a manager can cancel it');

    await c.query(
      `update order_items set cancelled=true, cancel_reason=$1, cancelled_by=$2, cancelled_at=now()
       where id=$3`,
      [reason.trim(), u.id, item.id]);
    // Cancel the ticket item too
    await c.query(`update ticket_items set status='CANCELLED' where order_item_id=$1`, [item.id]);
    // Reduce order total
    await c.query(`update orders set total=total-(qty*unit_price) from order_items where order_items.id=$1 and orders.id=$2`,
      [item.id, req.params.id]);

    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'CANCEL_ITEM', entity: 'order_item', entityId: item.id,
      detail: { reason, orderId: req.params.id } });
  });
  res.json({ ok: true });
}));

/** Partial or full payment */
r.post('/:id/pay', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const { method, ref, amount } = req.body || {};
  if (typeof method !== 'string' || !METHODS.includes(method as typeof METHODS[number])) {
    throw err(400, 'Choose a valid payment method');
  }
  const paymentMethod = method as typeof METHODS[number];
  const paying = Number(amount);
  if (!(paying > 0)) throw err(400, 'Enter a payment amount greater than 0');

  await tx(async (c) => {
    const o = (await c.query(
      `select * from orders where id=$1 and business_id=$2 and status='PENDING' for update`,
      [req.params.id, u.businessId])).rows[0];
    if (!o) throw err(404, 'Order not found or already closed');

    const outstanding = Number(o.total) - Number(o.amount_paid);
    if (outstanding <= 0) throw err(400, 'This order is already fully paid');
    const applying = Math.min(paying, outstanding);
    const newPaid = Number(o.amount_paid) + applying;
    const fullyPaid = newPaid >= Number(o.total);

    await c.query(
      `update orders set
         amount_paid=$1, payment_method=$2, payment_ref=$3,
         status=case when $4 then 'PAID' else status end,
         paid_by=case when $4 then $5 else paid_by end,
         paid_at=case when $4 then now() else paid_at end
       where id=$6`,
      [newPaid, paymentMethod, ref || null, fullyPaid, u.id, o.id]);

    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: fullyPaid ? 'PAID' : 'PARTIAL_PAYMENT', entity: 'order', entityId: o.id,
      detail: { amount: applying, method: paymentMethod } });
  });
  res.json({ ok: true });
}));

r.post('/:id/cancel', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const { reason } = req.body || {};
  if (!reason?.trim()) throw err(400, 'A cancellation reason is required');
  const sc = u.role === 'RECEPTION' ? 'and created_by=$4' : '';
  const params: any[] = u.role === 'RECEPTION'
    ? [reason.trim(), req.params.id, u.businessId, u.id]
    : [reason.trim(), req.params.id, u.businessId];

  await tx(async (c) => {
    const { rowCount } = await c.query(
      `update orders set status='CANCELLED', cancel_reason=$1
       where id=$2 and business_id=$3 and status='PENDING' ${sc}`,
      params);
    if (!rowCount) throw err(400, 'Only pending orders can be cancelled');
    await c.query(
      `update department_tickets set status='CANCELLED'
       where order_id=$1 and status in ('NEW','ACCEPTED','PREPARING')`,
      [req.params.id]);
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'CANCEL', entity: 'order', entityId: req.params.id, detail: { reason } });
    if (u.role !== 'MANAGER') {
      await notify(c, {
        businessId: u.businessId, type: 'ORDER_CANCELLED',
        title: 'Bar order cancelled',
        body: `${u.name} cancelled an order. Reason: ${reason.trim()}`,
        referenceId: req.params.id, createdBy: u.id, createdByName: u.name, targetRole: 'MANAGER',
      });
    }
  });
  res.json({ ok: true });
}));

r.delete('/:id', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const statusClause = u.role === 'MANAGER' ? '' : `and status in ('PENDING','CANCELLED')`;
  await tx(async (c) => {
    const { rows, rowCount } = await c.query(
      `delete from orders where id=$1 and business_id=$2 ${statusClause} returning number`,
      [req.params.id, u.businessId]);
    if (!rowCount) throw err(400, 'Order not found or cannot be deleted');
    await audit(c, {
      businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'DELETE', entity: 'order', entityId: req.params.id, detail: { number: rows[0].number },
    });
  });
  res.json({ ok: true });
}));

export default r;
