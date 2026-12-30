import { Router } from 'express';
import { q, TODAY, fmt } from '../db';
import { h } from '../auth';

const r = Router();

const TZ = `at time zone 'Africa/Kigali'`;

r.get('/', h(async (req, res) => {
  const u = req.user!;

  // ── SYSTEM_ADMIN ────────────────────────────────────────────────────────────
  if (u.role === 'SYSTEM_ADMIN') {
    const s = (await q(
      `select count(*) filter (where role='MANAGER')::int m,
              count(*) filter (where role='MANAGER' and active)::int am,
              count(*) filter (where role in ('RECEPTION','SALES'))::int e from users`)).rows[0];
    return res.json({ stats: [
      { label: 'Managers', value: s.m }, { label: 'Active managers', value: s.am }, { label: 'Employees', value: s.e },
    ] });
  }

  const b = u.businessId;

  // ── KITCHEN ─────────────────────────────────────────────────────────────────
  if (u.role === 'KITCHEN') {
    const tk = (await q(`
      select
        count(*) filter (where ${TODAY('created_at')})::int as today,
        count(*) filter (where status in ('NEW','ACCEPTED','PREPARING'))::int as active,
        count(*) filter (where status='READY')::int as ready,
        count(*)::int as total
      from department_tickets where business_id=$1 and department='KITCHEN'`, [b])).rows[0];
    const lowStock = (await q(`select name, stocked-sold as remaining from inventory
      where business_id=$1 and department='KITCHEN' and (stocked-sold) <= min_stock_level order by 2 limit 8`, [b])).rows;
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
        { label: 'Tickets today', value: tk.today },
        { label: 'Active tickets', value: tk.active },
        { label: 'Ready to serve', value: tk.ready },
        { label: 'Total tickets', value: tk.total },
      ],
      lowStock,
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
        count(*) filter (where status='APPROVED' and fully_paid_at is null)::int as unpaid,
        count(*)::int as total
      from reservation_orders where business_id=$1`, [b])).rows[0];
    const recentBookings = (await q(`
      select id, guest_name, room, check_in::text, check_out::text, status, amount::float as amount
      from bookings where business_id=$1 order by created_at desc limit 6`, [b])).rows;
    const recentReservations = (await q(`
      select ro.id, ro.number, ro.guest_name, ro.reservation_date::text, ro.activity, ro.status,
             ro.total::float as total, ro.advance_paid::float as advance_paid
      from reservation_orders ro where ro.business_id=$1 order by ro.created_at desc limit 6`, [b])).rows;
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

  // ── SALES / MANAGER — order-based stats ──────────────────────────────────────
  const mine = u.role !== 'MANAGER';
  const p = mine ? [b, u.id] : [b];
  const paidBy = mine ? 'and paid_by=$2' : '';
  const createdBy = mine ? 'and created_by=$2' : '';

  const today = (await q(`select coalesce(sum(total),0)::float as total, count(*)::int as count
    from orders where business_id=$1 and status='PAID' and ${TODAY('paid_at')} ${paidBy}`, p)).rows[0];
  const pending = (await q(`select count(*)::int as n from orders where business_id=$1 and status='PENDING' ${createdBy}`, p)).rows[0].n;
  const allTime = (await q(`select coalesce(sum(total),0)::float as total, count(*)::int as count
    from orders where business_id=$1 and status='PAID' ${paidBy}`, p)).rows[0];
  const byMethod = (await q(`select payment_method as method, count(*)::int as count, sum(total)::float as total
    from orders where business_id=$1 and status='PAID' and ${TODAY('paid_at')} ${paidBy} group by 1 order by 3 desc`, p)).rows;
  const recent = (await q(`select id,number,customer,status,total::float as total,
            ${fmt('created_at')} as created_at
    from orders where business_id=$1 and status='PAID' ${mine ? 'and (created_by=$2 or paid_by=$2)' : ''}
    order by created_at desc limit 10`, p)).rows;

  // Captain orders for SALES — their own, any status except CANCELLED
  let recentCaptainOrders: any[] = [];
  let captainStats = { pending: 0, approved: 0, total: 0 };
  if (u.role === 'SALES') {
    recentCaptainOrders = (await q(`
      select id, number, guest_name, reservation_date::text, activity, status,
             total::float as total, ${fmt('created_at')} as created_at
      from reservation_orders
      where business_id=$1 and created_by=$2 and order_type='CAPTAIN'
      order by created_at desc limit 8`, [b, u.id])).rows;
    const cs = (await q(`
      select
        count(*) filter (where status='PENDING')::int as pending,
        count(*) filter (where status='APPROVED')::int as approved,
        count(*)::int as total
      from reservation_orders
      where business_id=$1 and created_by=$2 and order_type='CAPTAIN'`, [b, u.id])).rows[0];
    captainStats = cs;
  }

  const stats: any[] = [
    { label: mine ? 'My sales today' : 'Revenue today', value: today.total, money: true },
    { label: 'All-time revenue', value: allTime.total, money: true },
    { label: 'Paid orders today', value: today.count },
    { label: 'Total orders', value: allTime.count },
    { label: 'Pending orders', value: pending },
    ...(u.role === 'SALES' ? [
      { label: 'Captain orders', value: captainStats.total },
      { label: 'Pending captain', value: captainStats.pending },
      { label: 'Approved captain', value: captainStats.approved },
    ] : []),
  ];

  let lowStock: any[] = [];
  let revenueChart: any[] = [];
  let recentBookings: any[] = [];
  let recentReservations: any[] = [];
  let bookingStats: any = {};
  let topItems: any[] = [];

  if (u.role === 'MANAGER') {
    revenueChart = (await q(`
      select day::text, coalesce(sum(revenue),0)::float as revenue, coalesce(sum(orders),0)::int as orders
      from (
        select (paid_at ${TZ})::date as day, sum(total) as revenue, count(*) as orders
        from orders where business_id=$1 and status='PAID'
          and paid_at >= now() - interval '30 days'
        group by 1
        union all
        select (checked_out_at ${TZ})::date as day, sum(amount) as revenue, count(*) as orders
        from bookings where business_id=$1 and status='CHECKED_OUT'
          and checked_out_at >= now() - interval '30 days'
        group by 1
      ) t group by day order by day`, [b])).rows;

    topItems = (await q(`
      select oi.name, sum(oi.qty)::int as qty, sum(oi.qty*oi.unit_price)::float as revenue
      from order_items oi
      join orders o on o.id = oi.order_id
      join inventory inv on inv.business_id = o.business_id and lower(inv.name) = lower(oi.name)
      where o.business_id=$1 and o.status='PAID'
        and coalesce(oi.cancelled, false) = false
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
        coalesce(sum(amount) filter (where status='CHECKED_OUT'),0)::float as total_booking_revenue
      from bookings where business_id=$1`, [b])).rows[0];

    const resStat = (await q(`
      select count(*) filter (where status='PENDING')::int as pending_res,
             count(*) filter (where status='APPROVED' and fully_paid_at is null)::int as unpaid_res,
             count(*)::int as total_res,
             coalesce(sum(total) filter (where status='APPROVED'),0)::float as total_res_revenue
      from reservation_orders where business_id=$1`, [b])).rows[0];

    const combinedRevenue = allTime.total + bookingStats.total_booking_revenue + resStat.total_res_revenue;
    const bookingToday = (await q(`
      select coalesce(sum(amount),0)::float as total
      from bookings where business_id=$1 and status='CHECKED_OUT' and ${TODAY('checked_out_at')}`, [b])).rows[0].total;
    const todayTotal = today.total + bookingToday;

    recentBookings = (await q(`select id, guest_name, room, check_in, check_out, status, amount::float as amount
      from bookings where business_id=$1 order by created_at desc limit 6`, [b])).rows;
    recentReservations = (await q(`
      select ro.id, ro.number, ro.guest_name, ro.reservation_date, ro.activity, ro.status,
             ro.total::float as total, ro.advance_paid::float as advance_paid
      from reservation_orders ro where ro.business_id=$1 order by ro.created_at desc limit 6`, [b])).rows;

    stats[0] = { label: 'Revenue today', value: todayTotal, money: true };
    stats[1] = { label: 'All-time revenue', value: combinedRevenue, money: true };
    stats[2] = { label: 'Paid orders today', value: today.count };
    stats[3] = { label: 'Total paid orders', value: allTime.count };
    stats[4] = { label: 'Pending orders', value: pending };
    stats.push(
      { label: 'Reports to review', value: toReview + barToReview },
      { label: 'Active staff', value: staff },
      { label: 'Guests in house', value: bookingStats.in_house },
      { label: 'Arrivals today', value: bookingStats.arrivals_today },
      { label: 'Departures today', value: bookingStats.departures_today },
      { label: 'Pending reservations', value: resStat.pending_res },
      { label: 'Total bookings', value: bookingStats.total_bookings },
      { label: 'Booking revenue', value: bookingStats.total_booking_revenue, money: true },
      { label: 'Captain orders revenue', value: resStat.total_res_revenue, money: true },
    );
  }

  res.json({ stats, byMethod, recent, recentCaptainOrders, lowStock, revenueChart, recentBookings, recentReservations, bookingStats, topItems });
}));

export default r;
