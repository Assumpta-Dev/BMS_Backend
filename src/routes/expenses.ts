import { Router } from 'express';
import { q, tx, audit, fmt } from '../db';
import { allow, err, h } from '../auth';

const r = Router();
r.use(allow('MANAGER', 'RECEPTION', 'SALES', 'KITCHEN', 'STORE_MANAGER'));

// Role → department mapping driven by the role value itself (no hardcoding)
// KITCHEN → KITCHEN, STORE_MANAGER → HOUSEKEEPING, SALES → BAR, RECEPTION → RECEPTION
// This is the only place this mapping lives; frontend reads it back from the DB field.
const roleToDepartment: Record<string, string> = {
  KITCHEN: 'KITCHEN',
  STORE_MANAGER: 'HOUSEKEEPING',
  SALES: 'BAR',
  RECEPTION: 'RECEPTION',
  MANAGER: 'MANAGEMENT',
};

// Roles that submit requisitions (PENDING, qty×unitPrice) vs direct expenses (APPROVED, amount)
// MANAGER and RECEPTION record direct expenses; everyone else submits requisitions for approval.
const REQUISITION_ROLES = new Set(['SALES', 'KITCHEN', 'STORE_MANAGER']);

r.get('/', h(async (req, res) => {
  const u = req.user!;
  const { from, to, status, department, depts, excludeDepts } = req.query as Record<string, string>;
  const params: any[] = [u.businessId];
  const filters: string[] = [];

  if (u.role !== 'MANAGER') {
    params.push(u.id);
    filters.push(`e.created_by = $${params.length}`);
  }
  if (from)         { params.push(from);       filters.push(`e.expense_date >= $${params.length}`); }
  if (to)           { params.push(to);         filters.push(`e.expense_date <= $${params.length}`); }
  if (status)       { params.push(status);     filters.push(`e.status = $${params.length}`); }
  if (department)   { params.push(department); filters.push(`e.department = $${params.length}`); }
  if (depts)        { filters.push(`e.department = ANY(ARRAY[${depts.split(',').map(d => `'${d.trim()}'`).join(',')}])`); }
  if (excludeDepts) { filters.push(`e.department != ALL(ARRAY[${excludeDepts.split(',').map(d => `'${d.trim()}'`).join(',')}])`); }

  const where = filters.length ? 'and ' + filters.join(' and ') : '';

  const page  = Math.max(1, parseInt(req.query.page  as string) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
  const offset = (page - 1) * limit;

  const [{ rows }, { rows: countRows }] = await Promise.all([
    q(`select e.id, e.category, e.description,
              e.amount::float,
              e.qty::int,
              e.unit_price::float,
              e.department, e.status,
              e.expense_date::text,
              e.payment_method, e.reference,
              ${fmt('e.created_at')} as created_at,
              u.name  as created_by_name,
              u.role  as created_by_role,
              ab.name as approved_by_name, ${fmt('e.approved_at')} as approved_at,
              rb.name as rejected_by_name, ${fmt('e.rejected_at')} as rejected_at,
              e.reject_reason
       from expenses e
       join users u  on u.id = e.created_by
       left join users ab on ab.id = e.approved_by
       left join users rb on rb.id = e.rejected_by
       where e.business_id = $1 ${where}
       order by e.expense_date desc, e.created_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, limit, offset]),
    q(`select count(*)::int as total
       from expenses e
       where e.business_id = $1 ${where}`,
      params),
  ]);

  res.json({ data: rows, total: countRows[0].total, page, limit });
}));

r.post('/', h(async (req, res) => {
  const u = req.user!;
  const isRequisition = REQUISITION_ROLES.has(u.role);
  const department = roleToDepartment[u.role] ?? u.role;

  if (isRequisition) {
    // Multi-item requisition: body = { items: [{description, category, qty, unitPrice}] }
    const items: any[] = req.body?.items;
    if (!Array.isArray(items) || items.length === 0) throw err(400, 'At least one item is required');

    const parsed = items.map((it, i) => {
      if (!it.description?.trim()) throw err(400, `Row ${i + 1}: description is required`);
      const qty = Number(it.qty);
      const unitPrice = Number(it.unitPrice);
      if (!(qty > 0))       throw err(400, `Row ${i + 1}: qty must be greater than 0`);
      if (!(unitPrice > 0)) throw err(400, `Row ${i + 1}: unit price must be greater than 0`);
      return { description: it.description.trim(), category: it.category?.trim() || 'GENERAL', qty, unitPrice, amount: qty * unitPrice };
    });

    const grandTotal = parsed.reduce((s, it) => s + it.amount, 0);

    await tx(async (c) => {
      const ids: string[] = [];
      for (const it of parsed) {
        const { rows } = await c.query(
          `insert into expenses(business_id, created_by, category, description, amount, qty, unit_price, department, status, expense_date)
           values($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',current_date) returning id`,
          [u.businessId, u.id, it.category, it.description, it.amount, it.qty, it.unitPrice, department]);
        ids.push(rows[0].id);
      }
      await audit(c, {
        businessId: u.businessId, userId: u.id, userName: u.name,
        action: 'CREATE', entity: 'expense', entityId: ids[0],
        detail: { items: parsed.length, grandTotal, department, status: 'PENDING' },
      });
      await c.query(
        `insert into notifications(business_id, type, title, body, reference_id, created_by_name, target_role)
         values($1,'EXPENSE',$2,$3,$4,$5,'MANAGER')`,
        [
          u.businessId,
          'New Requisition',
          `${u.name} (${department}) submitted a requisition with ${parsed.length} item${parsed.length > 1 ? 's' : ''} — RWF ${grandTotal.toLocaleString()}`,
          ids[0],
          u.name,
        ]);
      res.status(201).json({ ids });
    });

  } else {
    // Single direct expense for MANAGER / RECEPTION
    const { category, description, amount, expenseDate, paymentMethod, reference } = req.body || {};
    if (!description?.trim()) throw err(400, 'Description is required');
    if (!(Number(amount) > 0)) throw err(400, 'Amount must be greater than 0');
    const finalAmount = Number(amount);

    await tx(async (c) => {
      const { rows } = await c.query(
        `insert into expenses(business_id, created_by, category, description, amount, department, status, expense_date, payment_method, reference)
         values($1,$2,$3,$4,$5,$6,'APPROVED',$7,$8,$9) returning id`,
        [
          u.businessId, u.id,
          category?.trim() || 'GENERAL',
          description.trim(),
          finalAmount,
          department,
          expenseDate || new Date().toISOString().slice(0, 10),
          paymentMethod || null,
          reference?.trim() || null,
        ]);
      await audit(c, {
        businessId: u.businessId, userId: u.id, userName: u.name,
        action: 'CREATE', entity: 'expense', entityId: rows[0].id,
        detail: { amount: finalAmount, category, department, status: 'APPROVED' },
      });
      await c.query(
        `insert into notifications(business_id, type, title, body, reference_id, created_by_name, target_role)
         values($1,'EXPENSE',$2,$3,$4,$5,'MANAGER')`,
        [
          u.businessId,
          'New Expense',
          `${u.name} (${department}) recorded an expense: ${description.trim()} — RWF ${finalAmount.toLocaleString()}`,
          rows[0].id,
          u.name,
        ]);
      res.status(201).json({ id: rows[0].id });
    });
  }
}));

r.patch('/:id/approve', allow('MANAGER', 'RECEPTION'), h(async (req, res) => {
  const u = req.user!;
  await tx(async (c) => {
    const { rows, rowCount } = await c.query(
      `update expenses set approved_by=$1, approved_at=now(), status='APPROVED'
       where id=$2 and business_id=$3 and status='PENDING'
       returning created_by, department, description, amount`,
      [u.id, req.params.id, u.businessId]);
    if (!rowCount) throw err(404, 'Expense not found or not pending');
    const e = rows[0];
    // notify the submitter
    const { rows: targetRoles } = await c.query(`select role from users where id=$1`, [e.created_by]);
    const targetRole = targetRoles[0]?.role;
    if (targetRole && REQUISITION_ROLES.has(targetRole)) {
      await c.query(
        `insert into notifications(business_id, type, title, body, reference_id, created_by_name, target_role)
         values($1,'EXPENSE',$2,$3,$4,$5,$6)`,
        [
          u.businessId,
          'Requisition Approved',
          `Your requisition (${e.department}) has been approved by ${u.name} — RWF ${Number(e.amount).toLocaleString()}`,
          req.params.id,
          u.name,
          targetRole,
        ]);
    }
  });
  res.json({ ok: true });
}));

r.patch('/:id/reject', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { reason } = req.body || {};
  if (!reason?.trim()) throw err(400, 'Reject reason is required');
  await tx(async (c) => {
    const { rows, rowCount } = await c.query(
      `update expenses set rejected_by=$1, rejected_at=now(), reject_reason=$2, status='REJECTED'
       where id=$3 and business_id=$4 and status='PENDING'
       returning created_by, department, amount`,
      [u.id, reason.trim(), req.params.id, u.businessId]);
    if (!rowCount) throw err(404, 'Expense not found or not pending');
    const e = rows[0];
    const { rows: targetRoles } = await c.query(`select role from users where id=$1`, [e.created_by]);
    const targetRole = targetRoles[0]?.role;
    if (targetRole && REQUISITION_ROLES.has(targetRole)) {
      await c.query(
        `insert into notifications(business_id, type, title, body, reference_id, created_by_name, target_role)
         values($1,'EXPENSE',$2,$3,$4,$5,$6)`,
        [
          u.businessId,
          'Requisition Rejected',
          `Your requisition (${e.department}) was rejected by ${u.name}: ${reason.trim()}`,
          req.params.id,
          u.name,
          targetRole,
        ]);
    }
  });
  res.json({ ok: true });
}));

r.delete('/:id', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  await tx(async (c) => {
    const { rowCount } = await c.query(
      `delete from expenses where id=$1 and business_id=$2`,
      [req.params.id, u.businessId]);
    if (!rowCount) throw err(404, 'Expense not found');
    await audit(c, {
      businessId: u.businessId, userId: u.id, userName: u.name,
      action: 'DELETE', entity: 'expense', entityId: req.params.id,
    });
  });
  res.json({ ok: true });
}));

export default r;
