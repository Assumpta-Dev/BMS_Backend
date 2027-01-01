import { Router } from 'express';
import { q, fmt } from '../db';
import { allow, err, h } from '../auth';
import { TZ, queryDailyExpenses, queryDailyRevenue, validateDateRange } from '../finance';

const r = Router();
r.use(allow('MANAGER'));

/** Daily revenue + expense + profit summary (reuses shared finance queries) */
r.get('/summary', h(async (req, res) => {
  const u = req.user!;
  const range = validateDateRange(req.query.from, req.query.to);
  if ('error' in range) throw err(400, range.error);

  const [rev, exp] = await Promise.all([
    queryDailyRevenue(u.businessId!, range.from, range.to, true),
    queryDailyExpenses(u.businessId!, range.from, range.to),
  ]);

  res.json({
    from: range.from,
    to: range.to,
    salesRevenue:       rev.totals.orders,
    salesCount:         rev.totals.order_count,
    bookingRevenue:     rev.totals.bookings,
    reservationRevenue: rev.totals.reservations + rev.totals.captain,
    totalRevenue:       rev.totals.total,
    totalExpenses:      exp.totals.approved,
    pendingExpenses:    exp.totals.pending,
    grossProfit:        rev.totals.total - exp.totals.approved,
  });
}));

/** Daily breakdown: revenue + expenses per day (reuses shared finance queries) */
r.get('/daily', h(async (req, res) => {
  const u = req.user!;
  const range = validateDateRange(req.query.from, req.query.to);
  if ('error' in range) throw err(400, range.error);

  const [rev, exp] = await Promise.all([
    queryDailyRevenue(u.businessId!, range.from, range.to, true),
    queryDailyExpenses(u.businessId!, range.from, range.to),
  ]);

  res.json({
    orders: rev.days
      .filter((d) => d.total > 0)
      .map((d) => ({
        day: d.day,
        orders_rev: d.orders,
        bookings_rev: d.bookings,
        reservations_rev: d.reservations + d.captain,
        revenue: d.total,
        orders: d.order_count,
      })),
    expenses: exp.days
      .filter((d) => d.approved > 0 || d.pending > 0)
      .map((d) => ({ day: d.day, expenses: d.approved, pending: d.pending })),
  });
}));

/** Payment reconciliation: payments by method */
r.get('/payments', h(async (req, res) => {
  const u = req.user!;
  const { from, to } = req.query as Record<string, string>;
  if (!from || !to) throw err(400, 'from and to dates are required');

  const [byMethod, orderOutstanding, bookingOutstanding, resOutstanding] = await Promise.all([
    q(`select method, count(*)::int as count, coalesce(sum(total),0)::float as total
       from (
         select payment_method as method, total
         from orders
         where business_id=$1 and status='PAID' and payment_method is not null
           and (paid_at ${TZ})::date between $2 and $3
         union all
         select payment_method as method, (advance_paid + remaining_paid) as total
         from bookings
         where business_id=$1 and status not in ('CANCELLED','NO_SHOW')
           and payment_method is not null and (advance_paid + remaining_paid) > 0
           and (coalesce(checked_out_at, checked_in_at, created_at) ${TZ})::date between $2 and $3
         union all
         select payment_method as method, (advance_paid + remaining_paid) as total
         from reservation_orders
         where business_id=$1 and status <> 'CANCELLED'
           and payment_method is not null and (advance_paid + remaining_paid) > 0
           and (coalesce(approved_at, fully_paid_at, created_at) ${TZ})::date between $2 and $3
       ) p group by method order by 3 desc`,
      [u.businessId, from, to]),
    q(`select count(*)::int as count,
              coalesce(sum(greatest(0, total - amount_paid)),0)::float as outstanding
       from orders
       where business_id=$1 and status='PENDING'`,
      [u.businessId]),
    q(`select count(*)::int as count,
              coalesce(sum(greatest(0, amount - advance_paid - remaining_paid)),0)::float as outstanding
       from bookings
       where business_id=$1 and status not in ('CANCELLED','NO_SHOW')
         and (advance_paid + remaining_paid) < amount`,
      [u.businessId]),
    q(`select count(*)::int as count,
              coalesce(sum(greatest(0, total - advance_paid - remaining_paid)),0)::float as outstanding
       from reservation_orders
       where business_id=$1 and status <> 'CANCELLED'
         and (advance_paid + remaining_paid) < total`,
      [u.businessId]),
  ]);
  res.json({
    byMethod: byMethod.rows,
    outstanding: {
      count: orderOutstanding.rows[0].count + bookingOutstanding.rows[0].count + resOutstanding.rows[0].count,
      outstanding: orderOutstanding.rows[0].outstanding + bookingOutstanding.rows[0].outstanding + resOutstanding.rows[0].outstanding,
      orders: orderOutstanding.rows[0],
      bookings: bookingOutstanding.rows[0],
      reservations: resOutstanding.rows[0],
    },
  });
}));

/** Stock movement report */
r.get('/stock-movements', h(async (req, res) => {
  const u = req.user!;
  const { from, to, itemId } = req.query as Record<string, string>;
  if (!from || !to) throw err(400, 'from and to dates are required');
  const params: any[] = [u.businessId, from, to];
  const extra = itemId ? (params.push(itemId), `and sm.inventory_item_id=$${params.length}`) : '';

  const page  = Math.max(1, parseInt(req.query.page  as string) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
  const offset = (page - 1) * limit;

  const [{ rows }, { rows: countRows }] = await Promise.all([
    q(`select sm.id, sm.movement_type, sm.qty, sm.unit_cost::float,
              sm.item_name, sm.notes, ${fmt('sm.created_at')} as created_at,
              u.name as created_by_name
       from stock_movements sm left join users u on u.id=sm.created_by
       where sm.business_id=$1
         and (sm.created_at ${TZ})::date between $2 and $3 ${extra}
       order by sm.created_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, limit, offset]),
    q(`select count(*)::int as total
       from stock_movements sm
       where sm.business_id=$1
         and (sm.created_at ${TZ})::date between $2 and $3 ${extra}`,
      params),
  ]);
  res.json({ data: rows, total: countRows[0].total, page, limit });
}));

/** Expense report with category breakdown */
r.get('/expenses', h(async (req, res) => {
  const u = req.user!;
  const { from, to } = req.query as Record<string, string>;
  if (!from || !to) throw err(400, 'from and to dates are required');

  const page  = Math.max(1, parseInt(req.query.page  as string) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
  const offset = (page - 1) * limit;

  const [detail, countRows, byCategory] = await Promise.all([
    q(`select e.id, e.category, e.description, e.amount::float,
              e.department, e.status,
              e.expense_date, e.payment_method, e.reference,
              u.name as created_by_name, ab.name as approved_by_name,
              ${fmt('e.created_at')} as created_at
       from expenses e
       join users u on u.id=e.created_by
       left join users ab on ab.id=e.approved_by
       where e.business_id=$1 and e.expense_date between $2 and $3
       order by e.expense_date desc
       limit $4 offset $5`,
      [u.businessId, from, to, limit, offset]),
    q(`select count(*)::int as total
       from expenses where business_id=$1 and expense_date between $2 and $3`,
      [u.businessId, from, to]),
    q(`select category, coalesce(sum(amount),0)::float as total, count(*)::int as count
       from expenses where business_id=$1 and expense_date between $2 and $3
       group by 1 order by 2 desc`,
      [u.businessId, from, to]),
  ]);
  res.json({ data: detail.rows, total: countRows.rows[0].total, page, limit, byCategory: byCategory.rows });
}));

/** Room occupancy report */
r.get('/occupancy', h(async (req, res) => {
  const u = req.user!;
  const { from, to } = req.query as Record<string, string>;
  if (!from || !to) throw err(400, 'from and to dates are required');

  const [bookings, rooms] = await Promise.all([
    q(`select status, count(*)::int as count,
              coalesce(sum(amount),0)::float as revenue
       from bookings
       where business_id=$1 and check_in between $2 and $3
       group by 1`,
      [u.businessId, from, to]),
    q(`select count(*)::int as total,
              count(*) filter (where status='OCCUPIED')::int as occupied,
              count(*) filter (where status='AVAILABLE')::int as available
       from premises where business_id=$1 and kind='ROOM'`,
      [u.businessId]),
  ]);
  res.json({ bookings: bookings.rows, rooms: rooms.rows[0] });
}));

/** Audit log viewer */
r.get('/audit', h(async (req, res) => {
  const u = req.user!;
  const { from, to, entity, userId } = req.query as Record<string, string>;
  const params: any[] = [u.businessId];
  const filters: string[] = [];
  if (from)   { params.push(from);   filters.push(`(created_at ${TZ})::date >= $${params.length}`); }
  if (to)     { params.push(to);     filters.push(`(created_at ${TZ})::date <= $${params.length}`); }
  if (entity) { params.push(entity); filters.push(`entity = $${params.length}`); }
  if (userId) { params.push(userId); filters.push(`user_id = $${params.length}`); }
  const where = filters.length ? 'and ' + filters.join(' and ') : '';

  const page  = Math.max(1, parseInt(req.query.page  as string) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
  const offset = (page - 1) * limit;

  const [{ rows }, { rows: countRows }] = await Promise.all([
    q(`select id, user_name, action, entity, entity_id, detail,
              ${fmt('created_at')} as created_at
       from audit_logs where business_id=$1 ${where}
       order by created_at desc
       limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, limit, offset]),
    q(`select count(*)::int as total
       from audit_logs where business_id=$1 ${where}`,
      params),
  ]);
  res.json({ data: rows, total: countRows[0].total, page, limit });
}));

export default r;
