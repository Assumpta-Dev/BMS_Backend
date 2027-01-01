import { q } from './db';

export const TZ = `at time zone 'Africa/Kigali'`;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DailyRevRow {
  day: string;
  orders: number;
  order_count: number;
  bookings: number;
  reservations: number;
  captain: number;
  total: number;
}

export interface DailyExpRow {
  day: string;
  approved: number;
  pending: number;
  total: number;
  count: number;
}

export function validateDateRange(rawFrom: unknown, rawTo: unknown): { from: string; to: string } | { error: string } {
  const from = String(rawFrom || '');
  const to = String(rawTo || '');
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    return { error: 'Valid from and to dates (YYYY-MM-DD) are required' };
  }
  if (from > to) {
    return { error: 'From date must be on or before To date' };
  }
  const spanDays = Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86400000) + 1;
  if (spanDays > 366) {
    return { error: 'Date range cannot exceed 366 days' };
  }
  return { from, to };
}

export async function getKigaliCalendar(): Promise<{ today_date: string; week_start: string; week_end: string }> {
  return (await q(`
    select (now() ${TZ})::date::text as today_date,
           date_trunc('week', (now() ${TZ})::date)::date::text as week_start,
           (date_trunc('week', (now() ${TZ})::date)::date + 6)::text as week_end`)).rows[0];
}

export async function queryDailyRevenue(businessId: string, from: string, to: string, includeHospitality: boolean) {
  const { rows } = await q(`
    with days as (
      select generate_series($2::date, $3::date, interval '1 day')::date as day
    ),
    ord as (
      select (coalesce(paid_at, created_at) ${TZ})::date as day,
             coalesce(sum(case when status='PAID' then total else amount_paid end), 0)::float as amt,
             count(*) filter (where status='PAID')::int as cnt
      from orders
      where business_id=$1 and status <> 'CANCELLED'
        and (coalesce(paid_at, created_at) ${TZ})::date between $2::date and $3::date
      group by 1
    ),
    cap as (
      select (coalesce(approved_at, fully_paid_at, created_at) ${TZ})::date as day,
             coalesce(sum(case when status in ('APPROVED','CONFIRMED') then greatest(total, advance_paid + remaining_paid) else advance_paid + remaining_paid end), 0)::float as amt
      from reservation_orders
      where business_id=$1 and order_type='CAPTAIN' and status <> 'CANCELLED'
        and (status in ('APPROVED','CONFIRMED') or (advance_paid + remaining_paid) > 0)
        and (coalesce(approved_at, fully_paid_at, created_at) ${TZ})::date between $2::date and $3::date
      group by 1
    )${includeHospitality ? `,
    bk as (
      select (coalesce(checked_out_at, checked_in_at, created_at) ${TZ})::date as day,
             coalesce(sum(amount), 0)::float as amt
      from bookings
      where business_id=$1 and status in ('CHECKED_IN','CHECKED_OUT')
        and (coalesce(checked_out_at, checked_in_at, created_at) ${TZ})::date between $2::date and $3::date
      group by 1
    ),
    res as (
      select (coalesce(approved_at, fully_paid_at, created_at) ${TZ})::date as day,
             coalesce(sum(case when status in ('APPROVED','CONFIRMED') then greatest(total, advance_paid + remaining_paid) else advance_paid + remaining_paid end), 0)::float as amt
      from reservation_orders
      where business_id=$1 and order_type='RESERVATION' and status <> 'CANCELLED'
        and (status in ('APPROVED','CONFIRMED') or (advance_paid + remaining_paid) > 0)
        and (coalesce(approved_at, fully_paid_at, created_at) ${TZ})::date between $2::date and $3::date
      group by 1
    )` : ''}
    select d.day::text as day,
           coalesce(o.amt, 0)::float as orders,
           coalesce(o.cnt, 0)::int as order_count,
           ${includeHospitality ? 'coalesce(b.amt, 0)::float' : '0::float'} as bookings,
           ${includeHospitality ? 'coalesce(r.amt, 0)::float' : '0::float'} as reservations,
           coalesce(c.amt, 0)::float as captain,
           (coalesce(o.amt, 0) + coalesce(c.amt, 0) ${includeHospitality ? '+ coalesce(b.amt, 0) + coalesce(r.amt, 0)' : ''})::float as total
    from days d
    left join ord o on o.day = d.day
    left join cap c on c.day = d.day
    ${includeHospitality ? 'left join bk b on b.day = d.day left join res r on r.day = d.day' : ''}
    order by d.day`, [businessId, from, to]);

  const days = rows as DailyRevRow[];
  const totals = days.reduce(
    (acc, row) => ({
      orders: acc.orders + row.orders,
      order_count: acc.order_count + row.order_count,
      bookings: acc.bookings + row.bookings,
      reservations: acc.reservations + row.reservations,
      captain: acc.captain + row.captain,
      total: acc.total + row.total,
    }),
    { orders: 0, order_count: 0, bookings: 0, reservations: 0, captain: 0, total: 0 }
  );
  return { from, to, days, totals };
}

export async function queryDailyExpenses(businessId: string, from: string, to: string) {
  const { rows } = await q(`
    with days as (
      select generate_series($2::date, $3::date, interval '1 day')::date as day
    ),
    exp as (
      select expense_date as day,
             coalesce(sum(amount) filter (where status='APPROVED'), 0)::float as approved,
             coalesce(sum(amount) filter (where status='PENDING'), 0)::float as pending,
             count(*) filter (where status='APPROVED')::int as cnt
      from expenses
      where business_id=$1 and expense_date between $2::date and $3::date
      group by 1
    )
    select d.day::text as day,
           coalesce(e.approved, 0)::float as approved,
           coalesce(e.pending, 0)::float as pending,
           (coalesce(e.approved, 0) + coalesce(e.pending, 0))::float as total,
           coalesce(e.cnt, 0)::int as count
    from days d
    left join exp e on e.day = d.day
    order by d.day`, [businessId, from, to]);

  const days = rows as DailyExpRow[];
  const totals = days.reduce(
    (acc, row) => ({
      approved: acc.approved + row.approved,
      pending: acc.pending + row.pending,
      total: acc.total + row.total,
      count: acc.count + row.count,
    }),
    { approved: 0, pending: 0, total: 0, count: 0 }
  );
  return { from, to, days, totals };
}
