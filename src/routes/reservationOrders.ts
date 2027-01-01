import { Router } from 'express';
import { randomUUID } from 'crypto';
import { q, tx, fmt, notify } from '../db';
import { allow, err, h } from '../auth';

const r = Router();
r.use(allow('MANAGER', 'RECEPTION', 'SALES', 'KITCHEN'));

const METHODS = ['CASH', 'MOMO', 'PHONE', 'BANK'] as const;

const LIST_COLS = `
  ro.id, ro.number, ro.nbr, ro.reservation_date, ro.guest_name, ro.guest_surname, ro.guest_phone,
  ro.activity, ro.status, ro.total::float as total,
  ro.advance_paid::float as advance_paid, ro.remaining_paid::float as remaining_paid,
  ro.payment_method, ro.notes,
  ${fmt('ro.created_at')} as created_at,
  ${fmt('ro.fully_paid_at')} as fully_paid_at,
  u.name as created_by_name`;

const DETAIL_COLS = `
  ro.id, ro.number, ro.nbr, ro.reservation_date, ro.guest_name, ro.guest_surname, ro.guest_phone,
  ro.activity, ro.status, ro.total::float as total,
  ro.advance_paid::float as advance_paid, ro.remaining_paid::float as remaining_paid,
  (ro.advance_paid + ro.remaining_paid)::float as total_paid,
  ro.payment_method, ro.payment_ref, ro.notes,
  ${fmt('ro.created_at')} as created_at,
  ${fmt('ro.approved_at')} as approved_at,
  ${fmt('ro.fully_paid_at')} as fully_paid_at,
  u.name as created_by_name,
  ab.name as approved_by_name,
  (select business_name from users where id=ro.business_id) as business_name`;

r.get('/', h(async (req, res) => {
  const type = (req.query.type as string) || 'RESERVATION';
  const { rows } = await q(
    `select ${LIST_COLS}
     from reservation_orders ro join users u on u.id=ro.created_by
     where ro.business_id=$1 and ro.order_type=$2 order by ro.created_at desc limit 200`,
    [req.user!.businessId, type]);
  res.json(rows);
}));

r.get('/:id', h(async (req, res) => {
  const ro = (await q(
    `select ${DETAIL_COLS}
     from reservation_orders ro
     join users u on u.id=ro.created_by
     left join users ab on ab.id=ro.approved_by
     where ro.id=$1 and ro.business_id=$2`,
    [req.params.id, req.user!.businessId])).rows[0];
  if (!ro) throw err(404, 'Reservation not found');
  ro.items = (await q(
    `select name, qty, unit_price::float as unit_price, (qty*unit_price)::float as line_total
     from reservation_order_items where reservation_id=$1`, [ro.id])).rows;
  res.json(ro);
}));

r.post('/', h(async (req, res) => {
  const u = req.user!;
  const { reservationDate, guestName, guestSurname, guestPhone, activity, nbr, items, advancePaid, paymentMethod, paymentRef, notes, orderType } = req.body || {};
  if (!guestName || !reservationDate) throw err(400, 'Guest name and reservation date are required');
  if (orderType !== undefined && orderType !== 'CAPTAIN' && orderType !== 'RESERVATION') {
    throw err(400, 'Invalid order type');
  }
  const type = orderType === 'CAPTAIN' ? 'CAPTAIN' : 'RESERVATION';
  if (type === 'CAPTAIN' && (!Array.isArray(items) || !items.length)) throw err(400, 'Add at least one item');

  // RESERVATION: free-text description stored in notes, no line items required
  if (type === 'RESERVATION') {
    const id = randomUUID();
    await tx(async (c) => {
      const { rows } = await c.query(
        `insert into reservation_orders(id,business_id,created_by,number,nbr,reservation_date,guest_name,guest_surname,guest_phone,activity,total,advance_paid,payment_method,payment_ref,notes,fully_paid_at,order_type)
         values($1,$2,$3,'RES-'||lpad(nextval('reservation_seq')::text,5,'0'),$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         returning number`,
        [id, u.businessId, u.id, nbr || null, reservationDate, guestName, guestSurname || null, guestPhone || null,
         activity || null, Number(advancePaid) || 0, Number(advancePaid) || 0,
         advancePaid > 0 ? (paymentMethod || null) : null,
         advancePaid > 0 ? (paymentRef || null) : null,
         notes || null, null, type]);
      const targetRole = u.role === 'MANAGER' ? 'RECEPTION' : 'MANAGER';
      await notify(c, {
        businessId: u.businessId, type: 'RESERVATION',
        title: `New reservation ${rows[0].number}`,
        body: `${u.name} created a reservation for ${guestName} on ${reservationDate}${activity ? ` (${activity})` : ''}.`,
        referenceId: id, createdBy: u.id, createdByName: u.name, targetRole,
      });
    });
    return res.status(201).json({ id });
  }

  // Validate items against inventory (only for RESERVATION; CAPTAIN allows free-text)
  let total = 0;
  let lines: { itemId: string | null; name: string; qty: number; price: number }[] = [];

  if (type === 'CAPTAIN') {
    for (const i of items) {
      const qty = Math.floor(Number(i.qty));
      const price = Number(i.unitPrice) || 0;
      if (!i.name?.trim() || !(qty > 0)) throw err(400, 'Each row needs a description and qty');
      total += qty * price;
      lines.push({ itemId: null, name: i.name.trim(), qty, price });
    }
  } else {
    const inv = (await q(
      'select id,name,unit_price::float as price,stocked-sold as remaining from inventory where business_id=$1 and id=any($2::uuid[])',
      [u.businessId, items.map((i: any) => i.itemId)])).rows;
    for (const i of items) {
      const p = inv.find((x: any) => x.id === i.itemId);
      const qty = Math.floor(Number(i.qty));
      if (!p || !(qty > 0)) throw err(400, 'One of the items is not valid');
      total += qty * p.price;
      lines.push({ itemId: p.id, name: p.name, qty, price: p.price });
    }
  }

  const advance = Math.min(Number(advancePaid) || 0, total);
  const id = randomUUID();

  await tx(async (c) => {
    const { rows } = await c.query(
      `insert into reservation_orders(id,business_id,created_by,number,nbr,reservation_date,guest_name,guest_surname,guest_phone,activity,total,advance_paid,payment_method,payment_ref,notes,fully_paid_at,order_type)
       values($1,$2,$3,'RES-'||lpad(nextval('reservation_seq')::text,5,'0'),$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       returning number`,
      [id, u.businessId, u.id, nbr || null, reservationDate, guestName, guestSurname || null, guestPhone || null,
       activity || null, total, advance,
       advance > 0 ? (paymentMethod || null) : null,
       advance > 0 ? (paymentRef || null) : null,
       notes || null,
       advance >= total ? new Date() : null,
       type]);
    for (const l of lines)
      await c.query(
        'insert into reservation_order_items(reservation_id,item_id,name,qty,unit_price) values($1,$2,$3,$4,$5)',
        [id, l.itemId, l.name, l.qty, l.price]);

    if (type === 'CAPTAIN') {
      const num = rows[0].number;
      const summary = lines.map((l) => `${l.qty}x ${l.name}`).join(', ');
      await notify(c, {
        businessId: u.businessId, type: 'CAPTAIN_ORDER',
        title: `New captain order ${num}`,
        body: `From ${u.name} for ${guestName}: ${summary} — ${Math.round(total).toLocaleString()} RWF. Approve or mark ready.`,
        referenceId: id, createdBy: u.id, createdByName: u.name, targetRole: 'KITCHEN',
      });
      if (u.role !== 'MANAGER') {
        await notify(c, {
          businessId: u.businessId, type: 'CAPTAIN_ORDER',
          title: `New captain order ${num}`,
          body: `${u.name} sent captain order ${num} for ${guestName} to Kitchen (${Math.round(total).toLocaleString()} RWF).`,
          referenceId: id, createdBy: u.id, createdByName: u.name, targetRole: 'MANAGER',
        });
      }
    }
  });
  res.status(201).json({ id });
}));

// Add more items to a PENDING captain order (running order)
r.post('/:id/add-items', h(async (req, res) => {
  const u = req.user!;
  const { items } = req.body || {};
  if (!Array.isArray(items) || !items.length) throw err(400, 'Add at least one item');
  await tx(async (c) => {
    const ro = (await c.query(`select * from reservation_orders where id=$1 and business_id=$2 and status='PENDING' and order_type='CAPTAIN' for update`, [req.params.id, u.businessId])).rows[0];
    if (!ro) throw err(400, 'Order not found or already closed');
    let extra = 0;
    for (const i of items) {
      const qty = Math.floor(Number(i.qty));
      const price = Number(i.unitPrice) || 0;
      if (!i.name?.trim() || !(qty > 0)) throw err(400, 'Each row needs a description and qty');
      extra += qty * price;
      await c.query('insert into reservation_order_items(reservation_id,item_id,name,qty,unit_price) values($1,$2,$3,$4,$5)', [ro.id, null, i.name.trim(), qty, price]);
    }
    await c.query('update reservation_orders set total=total+$1 where id=$2', [extra, ro.id]);
    const summary = items.map((i: any) => `${Math.floor(Number(i.qty))}x ${i.name.trim()}`).join(', ');
    await notify(c, {
      businessId: u.businessId, type: 'CAPTAIN_ORDER',
      title: `Items added to ${ro.number}`,
      body: `${u.name} added to ${ro.number} (${ro.guest_name}): ${summary}.`,
      referenceId: ro.id, createdBy: u.id, createdByName: u.name, targetRole: 'KITCHEN',
    });
  });
  res.json({ ok: true });
}));

// Edit a PENDING captain order (SALES: replace items + update client/date)
r.put('/:id', allow('MANAGER', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const { guestName, reservationDate, items } = req.body || {};
  if (!guestName || !reservationDate) throw err(400, 'Client name and date are required');
  if (!Array.isArray(items) || !items.length) throw err(400, 'Add at least one item');
  await tx(async (c) => {
    const ro = (await c.query(
      `select * from reservation_orders where id=$1 and business_id=$2 and status='PENDING' and order_type='CAPTAIN' for update`,
      [req.params.id, u.businessId])).rows[0];
    if (!ro) throw err(400, 'Order not found or already closed');
    let total = 0;
    const lines: { name: string; qty: number; price: number }[] = [];
    for (const i of items) {
      const qty = Math.floor(Number(i.qty));
      const price = Number(i.unitPrice) || 0;
      if (!i.name?.trim() || !(qty > 0)) throw err(400, 'Each row needs a description and qty');
      total += qty * price;
      lines.push({ name: i.name.trim(), qty, price });
    }
    await c.query(`update reservation_orders set guest_name=$1, reservation_date=$2, total=$3 where id=$4`,
      [guestName, reservationDate, total, req.params.id]);
    await c.query(`delete from reservation_order_items where reservation_id=$1`, [req.params.id]);
    for (const l of lines)
      await c.query('insert into reservation_order_items(reservation_id,item_id,name,qty,unit_price) values($1,$2,$3,$4,$5)',
        [req.params.id, null, l.name, l.qty, l.price]);
  });
  res.json({ ok: true });
}));

// Delete a PENDING captain order (SALES)
r.delete('/:id', allow('MANAGER', 'SALES'), h(async (req, res) => {
  const { rowCount } = await q(
    `delete from reservation_orders where id=$1 and business_id=$2 and status in ('PENDING','CANCELLED') and order_type='CAPTAIN'`,
    [req.params.id, req.user!.businessId]);
  if (!rowCount) throw err(400, 'Order not found or cannot be deleted');
  res.json({ ok: true });
}));

// Kitchen or Manager: notify sales that a captain order is ready for pickup
r.post('/:id/notify-ready', allow('KITCHEN', 'MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const ro = (await q(
    `select number, guest_name from reservation_orders where id=$1 and business_id=$2 and order_type='CAPTAIN'`,
    [req.params.id, u.businessId])).rows[0];
  if (!ro) throw err(404, 'Captain order not found');
  await notify({ query: q }, {
    businessId: u.businessId, type: 'ORDER_READY',
    title: `Order ${ro.number} is ready`,
    body: `Captain order ${ro.number} for ${ro.guest_name} is ready for pickup (${u.name}).`,
    referenceId: req.params.id, createdBy: u.id, createdByName: u.name, targetRole: 'SALES',
  });
  res.json({ ok: true });
}));

// Edit a reservation (MANAGER or RECEPTION)
r.patch('/:id', allow('MANAGER', 'RECEPTION'), h(async (req, res) => {
  const u = req.user!;
  const { guestName, guestSurname, guestPhone, reservationDate, activity, nbr, notes, advancePaid, remainingPaid, paymentMethod, status } = req.body || {};
  const VALID_STATUS = ['PENDING', 'CONFIRMED', 'CANCELLED'] as const;
  if (status !== undefined && status !== null && status !== '' &&
      (typeof status !== 'string' || !VALID_STATUS.includes(status as typeof VALID_STATUS[number]))) {
    throw err(400, 'Invalid status');
  }
  const nextStatus = typeof status === 'string' && status !== ''
    ? status as typeof VALID_STATUS[number]
    : null;
  const { rowCount } = await q(
    `update reservation_orders set
       guest_name      = coalesce($1, guest_name),
       guest_surname   = coalesce($2, guest_surname),
       guest_phone     = coalesce($3, guest_phone),
       reservation_date= coalesce($4, reservation_date),
       activity        = coalesce($5, activity),
       nbr             = coalesce($6, nbr),
       notes           = coalesce($7, notes),
       advance_paid    = coalesce($8, advance_paid),
       remaining_paid  = coalesce($9, remaining_paid),
       payment_method  = coalesce($10, payment_method),
       status          = coalesce($11, status)
     where id=$12 and business_id=$13 and order_type='RESERVATION'`,
    [guestName||null, guestSurname||null, guestPhone||null, reservationDate||null,
     activity||null, nbr||null, notes||null,
     advancePaid !== undefined ? Number(advancePaid) : null,
     remainingPaid !== undefined ? Number(remainingPaid) : null,
      paymentMethod||null, nextStatus,
     req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Reservation not found');
  res.json({ ok: true });
}));

// Manager approves reservations or captain orders; Kitchen can approve captain orders
r.post('/:id/approve', allow('MANAGER', 'KITCHEN'), h(async (req, res) => {
  const u = req.user!;
  const typeClause = u.role === 'KITCHEN' ? `and order_type='CAPTAIN'` : '';
  await tx(async (c) => {
    const { rows, rowCount } = await c.query(
      `update reservation_orders set status='APPROVED', approved_by=$1, approved_at=now()
       where id=$2 and business_id=$3 and status='PENDING' ${typeClause}
       returning number, guest_name, order_type`,
      [u.id, req.params.id, u.businessId]);
    if (!rowCount) throw err(400, 'Order not found or already processed');
    const ro = rows[0];
    if (ro.order_type === 'CAPTAIN') {
      await notify(c, {
        businessId: u.businessId, type: 'CAPTAIN_APPROVED',
        title: `Order ${ro.number} approved`,
        body: `Captain order ${ro.number} for ${ro.guest_name} was approved by ${u.name}.`,
        referenceId: req.params.id, createdBy: u.id, createdByName: u.name, targetRole: 'SALES',
      });
      if (u.role === 'KITCHEN') {
        await notify(c, {
          businessId: u.businessId, type: 'CAPTAIN_APPROVED',
          title: `Kitchen approved ${ro.number}`,
          body: `${u.name} approved captain order ${ro.number} for ${ro.guest_name}.`,
          referenceId: req.params.id, createdBy: u.id, createdByName: u.name, targetRole: 'MANAGER',
        });
      }
    } else {
      await notify(c, {
        businessId: u.businessId, type: 'RESERVATION',
        title: `Reservation ${ro.number} approved`,
        body: `Reservation ${ro.number} for ${ro.guest_name} was approved by ${u.name}.`,
        referenceId: req.params.id, createdBy: u.id, createdByName: u.name, targetRole: 'RECEPTION',
      });
    }
  });
  res.json({ ok: true });
}));

// Cancel
r.post('/:id/cancel', h(async (req, res) => {
  const u = req.user!;
  await tx(async (c) => {
    const { rows, rowCount } = await c.query(
      `update reservation_orders set status='CANCELLED'
       where id=$1 and business_id=$2 and status in ('PENDING','APPROVED')
       returning number, guest_name, order_type`,
      [req.params.id, u.businessId]);
    if (!rowCount) throw err(400, 'Cannot cancel this reservation');
    const ro = rows[0];
    if (ro.order_type === 'CAPTAIN') {
      if (u.role !== 'KITCHEN') {
        await notify(c, {
          businessId: u.businessId, type: 'CAPTAIN_CANCELLED',
          title: `Order ${ro.number} cancelled`,
          body: `${u.name} cancelled captain order ${ro.number} for ${ro.guest_name}.`,
          referenceId: req.params.id, createdBy: u.id, createdByName: u.name, targetRole: 'KITCHEN',
        });
      }
      if (u.role !== 'SALES') {
        await notify(c, {
          businessId: u.businessId, type: 'CAPTAIN_CANCELLED',
          title: `Order ${ro.number} cancelled`,
          body: `${u.name} cancelled captain order ${ro.number} for ${ro.guest_name}.`,
          referenceId: req.params.id, createdBy: u.id, createdByName: u.name, targetRole: 'SALES',
        });
      }
    }
  });
  res.json({ ok: true });
}));

// Record a payment (advance or remaining or full)
r.post('/:id/pay', h(async (req, res) => {
  const { amount, method, ref } = req.body || {};
  if (!(Number(amount) > 0)) throw err(400, 'Enter a payment amount');
  if (typeof method !== 'string' || !METHODS.includes(method as typeof METHODS[number])) {
    throw err(400, 'Choose a payment method');
  }
  const paymentMethod = method as typeof METHODS[number];

  await tx(async (c) => {
    const ro = (await c.query(
      `select * from reservation_orders where id=$1 and business_id=$2 for update`,
      [req.params.id, req.user!.businessId])).rows[0];
    if (!ro) throw err(404, 'Reservation not found');
    if (ro.status === 'CANCELLED') throw err(400, 'Cannot record payment on a cancelled reservation');

    const alreadyPaid = Number(ro.advance_paid) + Number(ro.remaining_paid);
    const stillOwed = Number(ro.total) - alreadyPaid;
    if (stillOwed <= 0) throw err(400, 'This reservation is already fully paid');

    const paying = Math.min(Number(amount), stillOwed);
    const newRemaining = Number(ro.remaining_paid) + paying;
    const newTotal = Number(ro.advance_paid) + newRemaining;
    const fullyPaid = newTotal >= Number(ro.total);

    await c.query(
      `update reservation_orders set
         remaining_paid=$1, payment_method=$2, payment_ref=$3,
         fully_paid_at=case when $4 then now() else fully_paid_at end
       where id=$5`,
      [newRemaining, paymentMethod, ref || null, fullyPaid, ro.id]);
  });
  res.json({ ok: true });
}));

// List guests for a reservation
r.get('/:id/guests', h(async (req, res) => {
  const { rows } = await q(
    `select id, full_name, nationality, doc_type, id_number, phone, notes, created_at
     from reservation_guests where reservation_id=$1 and business_id=$2 order by created_at`,
    [req.params.id, req.user!.businessId]);
  res.json(rows);
}));

// Add a guest to a reservation
r.post('/:id/guests', h(async (req, res) => {
  const { fullName, nationality, docType, idNumber, phone, notes } = req.body || {};
  if (!fullName?.trim()) throw err(400, 'Full name is required');
  const ro = (await q(`select id from reservation_orders where id=$1 and business_id=$2`, [req.params.id, req.user!.businessId])).rows[0];
  if (!ro) throw err(404, 'Reservation not found');
  const { rows } = await q(
    `insert into reservation_guests(reservation_id,business_id,full_name,nationality,doc_type,id_number,phone,notes)
     values($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [req.params.id, req.user!.businessId, fullName.trim(), nationality||null, docType||null, idNumber||null, phone||null, notes||null]);
  res.status(201).json({ id: rows[0].id });
}));

// Delete a guest
r.delete('/:id/guests/:guestId', h(async (req, res) => {
  await q(`delete from reservation_guests where id=$1 and business_id=$2`, [req.params.guestId, req.user!.businessId]);
  res.json({ ok: true });
}));

export default r;
