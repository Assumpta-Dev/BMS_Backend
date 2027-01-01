import { Router } from 'express';
import { q, TODAY, fmt } from '../db';
import { h } from '../auth';
import { TZ, getKigaliCalendar, queryDailyExpenses, queryDailyRevenue, validateDateRange } from '../finance';

const r = Router();

r.get('/revenue', h(async (req, res) => {
  const u = req.user!;
  if (u.role !== 'MANAGER' && u.role !== 'SALES') {
    return res.status(403).json({ error: 'Not allowed' });
  }
  const range = validateDateRange(req.query.from, req.query.to);
  if ('error' in range) return res.status(400).json({ error: range.error });
  res.json(await queryDailyRevenue(u.businessId!, range.from, range.to, u.role === 'MANAGER'));
}));

r.get('/expenses', h(async (req, res) => {
  const u = req.user!;
  if (u.role !== 'MANAGER') {
    return res.status(403).json({ error: 'Not allowed' });
  }
  const range = validateDateRange(req.query.from, req.query.to);
  if ('error' in range) return res.status(400).json({ error: range.error });
  res.json(await queryDailyExpenses(u.businessId!, range.from, range.to));
}));

r.get('/', h(async (req, res) => {
  const u = req.user!;

  // ── SYSTEM_ADMIN ────────────────────────────────────────────────────────────
  if (u.role === 'SYSTEM_ADMIN') {
    const s = (await q(
      `select count(*) filter (where role='MANAGER')::int as m,
              count(*) filter (where role='MANAGER' and active)::int as am,
              count(*) filter (where role='MANAGER' and not active)::int as um
       from users`)).rows[0];
    return res.json({ stats: [
      { label: 'Total managers', value: s.m },
      { label: 'Paid / Active', value: s.am },
      { label: 'Unpaid', value: s.um },
    ] });
  }

  const b = u.businessId;

  // ── KITCHEN ─────────────────────────────────────────────────────────────────
  if (u.role === 'KITCHEN') {
    const cap = (await q(`
      select
        count(*) filter (where ${TODAY('created_at')})::int as today,
        count(*) filter (where status='PENDING')::int as pending,
        count(*) filter (where status in ('APPROVED','CONFIRMED'))::int as approved,
        count(*) filter (where status <> 'CANCELLED')::int as total
      from reservation_orders where business_id=$1 and order_type='CAPTAIN'`, [b])).rows[0];
    const tk = (await q(`
      select
        count(*) filter (where ${TODAY('created_at')})::int as today,
        count(*) filter (where status in ('NEW','ACCEPTED','PREPARING'))::int as active,
        count(*) filter (where status='READY')::int as ready,
        count(*)::int as total
      from department_tickets where business_id=$1 and department='KITCHEN'`, [b])).rows[0];
    const lowStock = (await q(`select name, stocked-sold as remaining from inventory
      where business_id=$1 and department='KITCHEN' and (stocked-sold) <= min_stock_level order by 2 limit 8`, [b])).rows;
    const recentCaptainOrders = (await q(`
      select id, number, guest_name, reservation_date::text, activity, status,
             total::float as total, ${fmt('created_at')} as created_at
      from reservation_orders
      where business_id=$1 and order_type='CAPTAIN' and status <> 'CANCELLED'
      order by created_at desc limit 8`, [b])).rows;
    const recentTickets = (await q(`
      select dt.id, o.number, dt.status, dt.created_at,
             ${fmt('dt.created_at')} as created_at_fmt,
             count(ti.id)::int as items
      from department_tickets dt
      join orders o on o.id = dt.order_id
      left join ticket_items ti on ti.ticket_id = dt.id
      where dt.business_id=$1 and dt.department='KITCHEN'
      group by dt.id, o.number, dt.status, dt.created_at
      order by dt.created_at desc limit 8`, [b])).rows;
    return res.json({
      stats: [
        { label: 'Captain orders today', value: cap.today },
        { label: 'Pending captain', value: cap.pending },
        { label: 'Approved captain', value: cap.approved },
        { label: 'Food tickets active', value: tk.active },
      ],
      lowStock,
      recentCaptainOrders,
      recentTickets,
    });
  }

  // ── STORE_MANAGER ───────────────────────────────────────────────────────────
  if (u.role === 'STORE_MANAGER') {
    const inv = (await q(`
      select
        count(*)::int as total_items,
        count(*) filter (where (stocked-sold) <= min_stock_level)::int as low_stock,
        count(*) filter (where (stocked-sold) = 0)::int as out_of_stock
      from inventory where business_id=$1 and department='HOUSEKEEPING'`, [b])).rows[0];
    const pendingReq = (await q(`select count(*)::int as n from expenses where business_id=$1 and status='PENDING' and department='HOUSEKEEPING'`, [b])).rows[0].n;
    const lowStock = (await q(`select name, stocked-sold as remaining from inventory
      where business_id=$1 and department='HOUSEKEEPING' and (stocked-sold) <= min_stock_level order by 2 limit 8`, [b])).rows;
    const recentReq = (await q(`
      select e.id, e.description, e.amount::float, e.qty, e.unit_price::float, e.status, e.expense_date::text,
             ${fmt('e.created_at')} as created_at
      from expenses e
      where e.business_id=$1 and e.department='HOUSEKEEPING'
      order by e.created_at desc limit 8`, [b])).rows;
    return res.json({
      stats: [
        { label: 'Inventory items', value: inv.total_items },
        { label: 'Low stock items', value: inv.low_stock },
        { label: 'Out of stock', value: inv.out_of_stock },
        { label: 'Pending requisitions', value: pendingReq },
      ],
      lowStock,
      recentRequisitions: recentReq,
    });
  }

  // ── RECEPTION ────────────────────────────────────────────────────────────────
  if (u.role === 'RECEPTION') {
    const bk = (await q(`
      select
        count(*) filter (where check_in=(now() ${TZ})::date and status='BOOKED')::int as arrivals_today,
        count(*) filter (where check_out=(now() ${TZ})::date and status='CHECKED_IN')::int as departures_today,
        count(*) filter (where status='CHECKED_IN')::int as in_house,
        count(*) filter (where status='BOOKED')::int as upcoming,
        count(*)::int as total
      from bookings where business_id=$1`, [b])).rows[0];
    const resStat2 = (await q(`
      select
        count(*) filter (where status='PENDING')::int as pending,
        count(*) filter (where status <> 'CANCELLED' and (advance_paid + remaining_paid) < total)::int as unpaid,
        count(*)::int as total
      from reservation_orders where business_id=$1 and order_type='RESERVATION'`, [b])).rows[0];
    const recentBookings = (await q(`
      select id, guest_name, room, check_in::text, check_out::text, status, amount::float as amount
      from bookings where business_id=$1 order by created_at desc limit 6`, [b])).rows;
    const recentReservations = (await q(`
      select ro.id, ro.number, ro.guest_name, ro.reservation_date::text, ro.activity, ro.status,
             ro.total::float as total, ro.advance_paid::float as advance_paid
      from reservation_orders ro
      where ro.business_id=$1 and ro.order_type='RESERVATION'
      order by ro.created_at desc limit 6`, [b])).rows;
    return res.json({
      stats: [
        { label: 'Arrivals today',    value: bk.arrivals_today },
        { label: 'Departures today',  value: bk.departures_today },
        { label: 'Guests in house',   value: bk.in_house },
        { label: 'Upcoming bookings', value: bk.upcoming },
        { label: 'Total bookings',    value: bk.total },
        { label: 'Pending reservations', value: resStat2.pending },
        { label: 'Unpaid reservations',  value: resStat2.unpaid },
        { label: 'Total reservations',   value: resStat2.total },
      ],
      recentBookings,
      recentReservations,
    });
  }

  // ── SALES / MANAGER — business-wide order stats (matches Orders tab) ─────────
  const today = (await q(`select coalesce(sum(total),0)::float as total, count(*)::int as count
    from orders where business_id=$1 and status='PAID' and ${TODAY('paid_at')}`, [b])).rows[0];
  const pending = (await q(`select count(*)::int as n from orders where business_id=$1 and status='PENDING'`, [b])).rows[0].n;
  const allTime = (await q(`select
      coalesce(sum(case when status='PAID' then total else amount_paid end) filter (where status <> 'CANCELLED'),0)::float as total,
      count(*) filter (where status='PAID')::int as count
    from orders where business_id=$1`, [b])).rows[0];
  let byMethod = (await q(`select payment_method as method, count(*)::int as count, sum(total)::float as total
    from orders where business_id=$1 and status='PAID' and ${TODAY('paid_at')} and payment_method is not null
    group by 1 order by 3 desc`, [b])).rows;
  const recent = (await q(`select id,number,customer,status,total::float as total,
            ${fmt('created_at')} as created_at
    from orders where business_id=$1 and status <> 'CANCELLED'
    order by created_at desc limit 10`, [b])).rows;

  // Captain orders — business-wide (matches Orders -> Captain Orders tab)
  let recentCaptainOrders: any[] = [];
  let captainStats = { pending: 0, approved: 0, total: 0, revenue: 0, paid: 0 };
  if (u.role === 'SALES') {
    recentCaptainOrders = (await q(`
      select id, number, guest_name, reservation_date::text, activity, status,
             total::float as total, ${fmt('created_at')} as created_at
      from reservation_orders
      where business_id=$1 and order_type='CAPTAIN'
      order by created_at desc limit 8`, [b])).rows;
    const cs = (await q(`
      select
        count(*) filter (where status='PENDING')::int as pending,
        count(*) filter (where status in ('APPROVED','CONFIRMED'))::int as approved,
        count(*)::int as total,
        coalesce(sum(total) filter (where status <> 'CANCELLED'),0)::float as revenue,
        coalesce(sum(case when status in ('APPROVED','CONFIRMED') then greatest(total, advance_paid + remaining_paid) else advance_paid + remaining_paid end) filter (where status <> 'CANCELLED'),0)::float as paid
      from reservation_orders
      where business_id=$1 and order_type='CAPTAIN'`, [b])).rows[0];
    captainStats = cs;
  }

  // Current day and week (Mon–Sun) in Africa/Kigali
  const cal = await getKigaliCalendar();
  const [weeklyRevenue, weeklyExpenses] = await Promise.all([
    queryDailyRevenue(b!, cal.week_start, cal.week_end, u.role === 'MANAGER'),
    u.role === 'MANAGER' ? queryDailyExpenses(b!, cal.week_start, cal.week_end) : Promise.resolve(null),
  ]);
  const todayRevRow = weeklyRevenue.days.find((d) => d.day === cal.today_date);
  const todayDailyTotal = todayRevRow?.total ?? 0;

  const stats: any[] = [
    { label: 'Revenue today', value: todayDailyTotal, money: true },
    { label: 'This week', value: weeklyRevenue.totals.total, money: true },
    { label: 'All-time bar revenue', value: allTime.total + captainStats.paid, money: true },
    { label: 'Paid orders today', value: today.count },
    { label: 'Pending orders', value: pending },
    ...(u.role === 'SALES' ? [
      { label: 'Total paid orders', value: allTime.count },
      { label: 'Captain orders', value: captainStats.total },
      { label: 'Pending captain', value: captainStats.pending },
      { label: 'Approved captain', value: captainStats.approved },
      { label: 'Captain orders value', value: captainStats.revenue, money: true },
    ] : []),
  ];

  let lowStock: any[] = [];
  let revenueChart: any[] = [];
  let recentBookings: any[] = [];
  let recentReservations: any[] = [];
  let bookingStats: any = {};
  let topItems: any[] = [];
  let recentExpenses: any[] = [];
  let recentRequisitions: any[] = [];

  if (u.role === 'MANAGER') {
    revenueChart = (await q(`
      select day::text, coalesce(sum(revenue),0)::float as revenue, coalesce(sum(orders),0)::int as orders
      from (
        select (paid_at ${TZ})::date as day, sum(total) as revenue, count(*) as orders
        from orders where business_id=$1 and status='PAID'
          and paid_at >= now() - interval '30 days'
        group by 1
        union all
        select (coalesce(checked_out_at, checked_in_at, created_at) ${TZ})::date as day, sum(amount) as revenue, count(*) as orders
        from bookings where business_id=$1 and status in ('CHECKED_IN','CHECKED_OUT')
          and coalesce(checked_out_at, checked_in_at, created_at) >= now() - interval '30 days'
        group by 1
        union all
        select (coalesce(approved_at, fully_paid_at, created_at) ${TZ})::date as day,
               sum(case when status in ('APPROVED','CONFIRMED') then greatest(total, advance_paid + remaining_paid) else advance_paid + remaining_paid end) as revenue,
               count(*) as orders
        from reservation_orders
        where business_id=$1 and status <> 'CANCELLED'
          and (status in ('APPROVED','CONFIRMED') or (advance_paid + remaining_paid) > 0)
          and coalesce(approved_at, fully_paid_at, created_at) >= now() - interval '30 days'
        group by 1
      ) t group by day order by day`, [b])).rows;

    byMethod = (await q(`
      select method, count(*)::int as count, coalesce(sum(total),0)::float as total
      from (
        select payment_method as method, total
        from orders
        where business_id=$1 and status='PAID' and payment_method is not null and ${TODAY('paid_at')}
        union all
        select payment_method as method, (advance_paid + remaining_paid) as total
        from bookings
        where business_id=$1 and status <> 'CANCELLED' and status <> 'NO_SHOW'
          and payment_method is not null and (advance_paid + remaining_paid) > 0
          and ${TODAY('coalesce(checked_out_at, checked_in_at, created_at)')}
        union all
        select payment_method as method, (advance_paid + remaining_paid) as total
        from reservation_orders
        where business_id=$1 and status <> 'CANCELLED'
          and payment_method is not null and (advance_paid + remaining_paid) > 0
          and ${TODAY('coalesce(approved_at, fully_paid_at, created_at)')}
      ) p group by method order by 3 desc`, [b])).rows;

    topItems = (await q(`
      select oi.name, sum(oi.qty)::int as qty, sum(oi.qty*oi.unit_price)::float as revenue
      from order_items oi
      join orders o on o.id = oi.order_id
      where o.business_id=$1 and o.status='PAID'
        and coalesce(oi.cancelled, false) = false
        and (
          exists (select 1 from inventory inv where inv.business_id = o.business_id and lower(inv.name) = lower(oi.name))
          or exists (select 1 from menu_items mi where mi.business_id = o.business_id and lower(mi.name) = lower(oi.name))
        )
      group by oi.name order by sum(oi.qty) desc limit 8`, [b])).rows;

    lowStock = (await q(`select name, stocked-sold as remaining from inventory
      where business_id=$1 and (stocked-sold) <= min_stock_level order by 2 limit 8`, [b])).rows;

    const staff = (await q(`select count(*)::int n from users where business_id=$1 and role<>'MANAGER' and active`, [b])).rows[0].n;
    const toReview = (await q(`select count(*)::int n from reports where business_id=$1 and status='SUBMITTED'`, [b])).rows[0].n;
    const barToReview = (await q(`select count(*)::int n from bar_reports where business_id=$1 and status='SUBMITTED'`, [b])).rows[0].n;

    bookingStats = (await q(`
      select
        count(*) filter (where check_in=(now() ${TZ})::date and status='BOOKED')::int as arrivals_today,
        count(*) filter (where status='CHECKED_IN')::int as in_house,
        count(*) filter (where check_out=(now() ${TZ})::date and status='CHECKED_IN')::int as departures_today,
        count(*) filter (where status='BOOKED')::int as upcoming,
        count(*)::int as total_bookings,
        coalesce(sum(amount) filter (where status in ('CHECKED_IN','CHECKED_OUT')),0)::float as total_booking_revenue,
        coalesce(sum(advance_paid + remaining_paid) filter (where status not in ('CANCELLED','NO_SHOW')),0)::float as total_booking_collected,
        coalesce(sum(greatest(0, amount - advance_paid - remaining_paid)) filter (where status not in ('CANCELLED','NO_SHOW')),0)::float as booking_outstanding
      from bookings where business_id=$1`, [b])).rows[0];

    const resStat = (await q(`
      select
        count(*) filter (where order_type='RESERVATION' and status='PENDING')::int as pending_res,
        count(*) filter (where order_type='RESERVATION' and status <> 'CANCELLED' and (advance_paid + remaining_paid) < total)::int as unpaid_res,
        coalesce(sum(case when status in ('APPROVED','CONFIRMED') then greatest(total, advance_paid + remaining_paid) else advance_paid + remaining_paid end) filter (where order_type='RESERVATION' and status <> 'CANCELLED'),0)::float as res_revenue,
        coalesce(sum(case when status in ('APPROVED','CONFIRMED') then greatest(total, advance_paid + remaining_paid) else advance_paid + remaining_paid end) filter (where order_type='CAPTAIN' and status <> 'CANCELLED'),0)::float as captain_revenue,
        coalesce(sum(total) filter (where order_type='CAPTAIN' and status='PENDING'),0)::float as pending_captain_value
      from reservation_orders where business_id=$1`, [b])).rows[0];

    const combinedRevenue = allTime.total + bookingStats.total_booking_revenue + resStat.res_revenue + resStat.captain_revenue;
    const bookingToday = (await q(`
      select coalesce(sum(amount),0)::float as total
      from bookings where business_id=$1 and status in ('CHECKED_IN','CHECKED_OUT')
        and ${TODAY('coalesce(checked_out_at, checked_in_at, created_at)')}`, [b])).rows[0].total;
    const resToday = (await q(`
      select coalesce(sum(case when status in ('APPROVED','CONFIRMED') then greatest(total, advance_paid + remaining_paid) else advance_paid + remaining_paid end),0)::float as total
      from reservation_orders where business_id=$1 and status <> 'CANCELLED'
        and ${TODAY('coalesce(approved_at, fully_paid_at, created_at)')}`, [b])).rows[0].total;
    const todayTotal = today.total + bookingToday + resToday;

    recentBookings = (await q(`select id, guest_name, room, check_in::text, check_out::text, status, amount::float as amount
      from bookings where business_id=$1 order by created_at desc limit 6`, [b])).rows;
    recentReservations = (await q(`
      select ro.id, ro.number, ro.guest_name, ro.reservation_date::text, ro.activity, ro.status,
             ro.total::float as total, ro.advance_paid::float as advance_paid
      from reservation_orders ro
      where ro.business_id=$1 and ro.order_type='RESERVATION'
      order by ro.created_at desc limit 6`, [b])).rows;

    recentExpenses = (await q(`
      select e.id, e.description, e.amount::float, e.department, e.expense_date::text,
             u.name as created_by_name
      from expenses e join users u on u.id = e.created_by
      where e.business_id=$1 and e.status='APPROVED'
      order by e.expense_date desc, e.created_at desc limit 6`, [b])).rows;

    recentRequisitions = (await q(`
      select e.id, e.description, e.amount::float, e.qty, e.unit_price::float, e.status, e.expense_date::text,
             ${fmt('e.created_at')} as created_at
      from expenses e
      where e.business_id=$1 and e.status='PENDING'
      order by e.created_at desc limit 6`, [b])).rows;

    stats[0] = { label: 'Revenue today', value: todayTotal, money: true };
    stats[1] = { label: 'This week', value: weeklyRevenue.totals.total, money: true };
    stats[2] = { label: 'All-time revenue', value: combinedRevenue, money: true };
    stats[3] = { label: 'Paid orders today', value: today.count };
    stats[4] = { label: 'Pending orders', value: pending };
    stats.push(
      { label: 'Total paid orders', value: allTime.count },
      { label: 'Reports to review', value: toReview + barToReview },
      { label: 'Active staff', value: staff },
      { label: 'Guests in house', value: bookingStats.in_house },
      { label: 'Arrivals today', value: bookingStats.arrivals_today },
      { label: 'Departures today', value: bookingStats.departures_today },
      { label: 'Pending reservations', value: resStat.pending_res },
      { label: 'Total bookings', value: bookingStats.total_bookings },
      { label: 'Booking revenue', value: bookingStats.total_booking_revenue, money: true },
      { label: 'Reservations revenue', value: resStat.res_revenue, money: true },
      { label: 'Booking balance due', value: bookingStats.booking_outstanding, money: true },
      { label: 'Captain orders value', value: resStat.captain_revenue + resStat.pending_captain_value, money: true },
      { label: 'Expenses this week', value: weeklyExpenses?.totals.approved ?? 0, money: true },
    );
  }

  res.json({ stats, todayDate: cal.today_date, weeklyRevenue, weeklyExpenses, byMethod, recent, recentCaptainOrders, lowStock, revenueChart, recentBookings, recentReservations, bookingStats, topItems, recentExpenses, recentRequisitions });
}));

export default r;
