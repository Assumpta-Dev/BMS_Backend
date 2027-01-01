import { Router } from 'express';
import { q, tx, audit, fmt } from '../db';
import { allow, err, h } from '../auth';

const r = Router();

const DEPARTMENTS = ['BAR', 'KITCHEN', 'HOUSEKEEPING'] as const;

const SELECT = `i.id, i.name, i.category, i.sub_category, i.department, i.unit_price::float,
  i.stocked, i.sold, i.min_stock_level,
  (i.stocked - i.sold) as remaining,
  ((i.stocked - i.sold) * i.unit_price)::float as stock_value,
  (i.sold * i.unit_price)::float as sold_value,
  coalesce(prev.closing_stock, i.stocked)::int as open_stock,
  coalesce((
    select sum(sm.qty)::int
    from stock_movements sm
    where sm.business_id = i.business_id
      and sm.inventory_item_id = i.id
      and sm.movement_type = 'RECEIVED'
      and prev.created_at is not null
      and sm.created_at > prev.created_at
  ), 0)::int as add_stock,
  greatest(0,
    coalesce(prev.closing_stock, i.stocked) +
    coalesce((
      select sum(sm.qty)::int
      from stock_movements sm
      where sm.business_id = i.business_id
        and sm.inventory_item_id = i.id
        and sm.movement_type = 'RECEIVED'
        and prev.created_at is not null
        and sm.created_at > prev.created_at
    ), 0) - (i.stocked - i.sold)
  )::int as out_stock`;

const ROLE_DEPT: Record<string, typeof DEPARTMENTS[number]> = {
  SALES: 'BAR',
  KITCHEN: 'KITCHEN',
  STORE_MANAGER: 'HOUSEKEEPING',
};

/** List all inventory — Manager sees all (or filtered); department roles see only their own */
r.get('/', allow('MANAGER', 'RECEPTION', 'SALES', 'KITCHEN', 'STORE_MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { department } = req.query as Record<string, string>;
  const dept = ROLE_DEPT[u.role] ?? department;
  const { rows } = await q(
    `select ${SELECT}
     from inventory i
     left join lateral (
       select brl.closing_stock, br.created_at
       from bar_report_lines brl
       join bar_reports br on br.id = brl.report_id
       where br.business_id = i.business_id
         and brl.item_id = i.id
       order by br.report_date desc, br.created_at desc
       limit 1
     ) prev on i.department = 'BAR'
     where i.business_id=$1
     ${dept ? 'and i.department=$2' : ''}
     order by i.department, i.category, i.name`,
    dept ? [u.businessId, dept] : [u.businessId]);
  res.json(rows);
}));

r.post('/', allow('MANAGER', 'SALES', 'KITCHEN', 'STORE_MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { name, category, subCategory, department, unitPrice, quantity, minStockLevel } = req.body || {};
  if (!name || !(Number(unitPrice) >= 0) || !(Number(quantity) >= 0))
    throw err(400, 'Name, unit price and quantity are required');
  if (department !== undefined && department !== null && department !== '' &&
      (typeof department !== 'string' || !DEPARTMENTS.includes(department as typeof DEPARTMENTS[number])))
    throw err(400, 'Invalid department');
  const selectedDepartment = typeof department === 'string' && DEPARTMENTS.includes(department as typeof DEPARTMENTS[number])
    ? department as typeof DEPARTMENTS[number]
    : null;
  if (u.role === 'SALES' && selectedDepartment !== 'BAR')
    throw err(403, 'Services staff can only add items to the Bar & Beverage department');
  if (u.role === 'KITCHEN' && selectedDepartment !== 'KITCHEN')
    throw err(403, 'Kitchen staff can only add items to the Kitchen department');
  if (u.role === 'STORE_MANAGER' && selectedDepartment !== 'HOUSEKEEPING')
    throw err(403, 'Store manager can only add items to the Housekeeping department');

  await tx(async (c) => {
    const { rows } = await c.query(
      `insert into inventory(business_id,name,category,sub_category,department,unit_price,stocked,min_stock_level)
       values($1,$2,$3,$4,$5,$6,$7,$8) returning id,name`,
      [u.businessId, name, category || 'General', subCategory || null,
       selectedDepartment || 'BAR', Number(unitPrice),
       Math.floor(Number(quantity)), Math.floor(Number(minStockLevel) || 5)]);
    if (Number(quantity) > 0) {
      await c.query(
        `insert into stock_movements(business_id,inventory_item_id,item_name,movement_type,qty,unit_cost,notes,created_by)
         values($1,$2,$3,'RECEIVED',$4,$5,$6,$7)`,
        [u.businessId, rows[0].id, rows[0].name, Math.floor(Number(quantity)),
         Number(unitPrice), `Initial stock — ${selectedDepartment || 'BAR'}`, u.id]);
    }
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'CREATE', entity: 'inventory', entityId: rows[0].id, detail: { name, quantity, department: selectedDepartment } });
  });
  res.status(201).json({ ok: true });
}));

/** Add stock (RECEIVED movement) */
r.post('/:id/stock', allow('MANAGER', 'SALES', 'KITCHEN', 'STORE_MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const n = Math.floor(Number(req.body?.quantity));
  if (!(n > 0)) throw err(400, 'Enter a quantity above 0');

  await tx(async (c) => {
    const { rows, rowCount } = await c.query(
      `update inventory set stocked=stocked+$1 where id=$2 and business_id=$3
       ${u.role === 'SALES' ? "and department='BAR'" : ''}
       ${u.role === 'KITCHEN' ? "and department='KITCHEN'" : ''}
       ${u.role === 'STORE_MANAGER' ? "and department='HOUSEKEEPING'" : ''} returning name,unit_price`,
      [n, req.params.id, u.businessId]);
    if (!rowCount) throw err(404, 'Item not found');
    await c.query(
      `insert into stock_movements(business_id,inventory_item_id,item_name,movement_type,qty,unit_cost,notes,created_by)
       values($1,$2,$3,'RECEIVED',$4,$5,$6,$7)`,
      [u.businessId, req.params.id, rows[0].name, n, Number(rows[0].unit_price),
       req.body?.notes || null, u.id]);
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'STOCK_IN', entity: 'inventory', entityId: req.params.id, detail: { qty: n } });
  });
  res.json({ ok: true });
}));

/** Internal transfer: move qty from one item to another (or same item, different dept note) */
r.post('/:id/transfer', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { toItemId, quantity, notes } = req.body || {};
  const n = Math.floor(Number(quantity));
  if (!(n > 0)) throw err(400, 'Quantity must be above 0');
  if (!toItemId) throw err(400, 'Destination item is required');

  await tx(async (c) => {
    // Deduct from source
    const src = (await c.query(
      `update inventory set sold=sold+$1 where id=$2 and business_id=$3 returning name, (stocked-sold) as remaining`,
      [n, req.params.id, u.businessId])).rows[0];
    if (!src) throw err(404, 'Source item not found');
    if (src.remaining < 0) throw err(409, `Not enough stock in source (${src.remaining + n} available)`);

    // Add to destination
    const dst = (await c.query(
      `update inventory set stocked=stocked+$1 where id=$2 and business_id=$3 returning name`,
      [n, toItemId, u.businessId])).rows[0];
    if (!dst) throw err(404, 'Destination item not found');

    const note = notes || `Transfer: ${src.name} → ${dst.name}`;
    await c.query(
      `insert into stock_movements(business_id,inventory_item_id,item_name,movement_type,qty,notes,created_by)
       values($1,$2,$3,'TRANSFERRED',$4,$5,$6)`,
      [u.businessId, req.params.id, src.name, -n, note, u.id]);
    await c.query(
      `insert into stock_movements(business_id,inventory_item_id,item_name,movement_type,qty,notes,created_by)
       values($1,$2,$3,'RECEIVED',$4,$5,$6)`,
      [u.businessId, toItemId, dst.name, n, note, u.id]);
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'TRANSFER', entity: 'inventory', entityId: req.params.id,
      detail: { qty: n, toItemId, note } });
  });
  res.json({ ok: true });
}));

/** Consumption / waste write-off (CONSUMED or WASTED) */
r.post('/:id/consume', allow('MANAGER', 'SALES', 'KITCHEN', 'STORE_MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { quantity, movementType, notes } = req.body || {};
  const n = Math.floor(Number(quantity));
  if (!(n > 0)) throw err(400, 'Quantity must be above 0');
  if (movementType !== undefined && movementType !== null &&
      (typeof movementType !== 'string' || (movementType !== 'CONSUMED' && movementType !== 'WASTED'))) {
    throw err(400, 'Invalid movement type');
  }
  const selectedMovementType = movementType === 'WASTED' ? 'WASTED' : 'CONSUMED';
  const type = selectedMovementType;

  await tx(async (c) => {
    const { rows, rowCount } = await c.query(
      `update inventory set sold=sold+$1 where id=$2 and business_id=$3
       ${u.role === 'SALES' ? "and department='BAR'" : ''}
       ${u.role === 'KITCHEN' ? "and department='KITCHEN'" : ''}
       ${u.role === 'STORE_MANAGER' ? "and department='HOUSEKEEPING'" : ''} returning name, (stocked - sold) as remaining`,
      [n, req.params.id, u.businessId]);
    if (!rowCount) throw err(404, 'Item not found');
    if (rows[0].remaining < 0) throw err(409, `Not enough stock (${rows[0].remaining + n} available)`);
    await c.query(
      `insert into stock_movements(business_id,inventory_item_id,item_name,movement_type,qty,notes,created_by)
       values($1,$2,$3,$4,$5,$6,$7)`,
      [u.businessId, req.params.id, rows[0].name, type, n, notes || null, u.id]);
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: type, entity: 'inventory', entityId: req.params.id, detail: { qty: n } });
  });
  res.json({ ok: true });
}));

/** Authorized stock adjustment (ADJUSTED movement) — manager only */
r.post('/:id/adjust', allow('MANAGER', 'KITCHEN', 'STORE_MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { newQuantity, reason } = req.body || {};
  if (!(Number(newQuantity) >= 0)) throw err(400, 'New quantity must be 0 or more');
  if (!reason?.trim()) throw err(400, 'A reason is required for stock adjustments');

  await tx(async (c) => {
    const item = (await c.query(
      `select name, stocked, sold from inventory where id=$1 and business_id=$2
       ${u.role === 'KITCHEN' ? "and department='KITCHEN'" : ''}
       ${u.role === 'STORE_MANAGER' ? "and department='HOUSEKEEPING'" : ''}`,
      [req.params.id, u.businessId])).rows[0];
    if (!item) throw err(404, 'Item not found');
    const currentRemaining = item.stocked - item.sold;
    const target = Math.floor(Number(newQuantity));
    const delta = target - currentRemaining;
    await c.query(`update inventory set stocked=sold+$1 where id=$2`, [target, req.params.id]);
    await c.query(
      `insert into stock_movements(business_id,inventory_item_id,item_name,movement_type,qty,notes,created_by)
       values($1,$2,$3,'ADJUSTED',$4,$5,$6)`,
      [u.businessId, req.params.id, item.name, delta, reason.trim(), u.id]);
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'ADJUST', entity: 'inventory', entityId: req.params.id,
      detail: { from: currentRemaining, to: target, reason } });
  });
  res.json({ ok: true });
}));

r.put('/:id', allow('MANAGER', 'SALES', 'KITCHEN', 'STORE_MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { name, category, subCategory, unitPrice, minStockLevel } = req.body || {};
  const { rowCount } = await q(
    `update inventory set
       name=coalesce($1,name), category=coalesce($2,category),
       sub_category=coalesce($3,sub_category),
       unit_price=coalesce($4,unit_price), min_stock_level=coalesce($5,min_stock_level)
     where id=$6 and business_id=$7
     ${u.role === 'SALES' ? "and department='BAR'" : ''}
     ${u.role === 'KITCHEN' ? "and department='KITCHEN'" : ''}
     ${u.role === 'STORE_MANAGER' ? "and department='HOUSEKEEPING'" : ''}`,
    [name || null, category || null, subCategory ?? null,
     unitPrice === undefined ? null : Number(unitPrice),
     minStockLevel === undefined ? null : Math.floor(Number(minStockLevel)),
     req.params.id, u.businessId]);
  if (!rowCount) throw err(404, 'Item not found');
  res.json({ ok: true });
}));

r.delete('/:id', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  await tx(async (c) => {
    await c.query('delete from inventory where id=$1 and business_id=$2', [req.params.id, u.businessId]);
    await audit(c, { businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'DELETE', entity: 'inventory', entityId: req.params.id });
  });
  res.json({ ok: true });
}));

/** Stock movement history for an item */
r.get('/:id/movements', allow('MANAGER', 'SALES', 'KITCHEN', 'STORE_MANAGER'), h(async (req, res) => {
  const { rows } = await q(
    `select sm.id, sm.movement_type, sm.qty, sm.unit_cost::float, sm.notes,
            ${fmt('sm.created_at')} as created_at, u.name as created_by_name
     from stock_movements sm left join users u on u.id=sm.created_by
     where sm.inventory_item_id=$1 and sm.business_id=$2
     order by sm.created_at desc limit 200`,
    [req.params.id, req.user!.businessId]);
  res.json(rows);
}));

export default r;
