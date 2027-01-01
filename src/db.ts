import { Pool, PoolClient } from 'pg';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL?.replace('sslmode=require', 'sslmode=verify-full'),
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  max: 10,
});

// Retry on transient DNS/connection errors (Neon cold starts)
pool.on('error', (err) => console.error('Pool error (ignored):', err.message));
export const q = async (text: string, params?: any[]): Promise<any> => {
  for (let i = 0; i < 3; i++) {
    try { return await pool.query(text, params); }
    catch (e: any) {
      if (i < 2 && (
        e.code === 'ENOTFOUND' || e.code === 'ECONNRESET' || e.code === 'ETIMEDOUT' ||
        e.message?.includes('Connection terminated') || e.message?.includes('connection timeout')
      ))
        await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
      else throw e;
    }
  }
};

const TZ = `'Africa/Kigali'`;

// "Today" in Rwanda time, for any timestamptz column
export const TODAY = (col: string) =>
  `((${col} at time zone ${TZ})::date = (now() at time zone ${TZ})::date)`;

// Format any timestamptz column for display: "25 Jan 2025 02:30 PM"
// Usage in SQL: fmt('e.created_at') → to_char(e.created_at at time zone 'Africa/Kigali', 'DD Mon YYYY HH12:MI AM')
export const fmt = (col: string) =>
  `to_char(${col} at time zone ${TZ}, 'DD Mon YYYY HH12:MI AM')`;

export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}

export async function audit(
  _c: { query: Function },
  _opts: { businessId: string | null; userId: string; userName: string; action: string; entity: string; entityId?: string; detail?: object }
) {
  // Audit logging disabled to keep database storage lean
}

export async function notify(
  c: { query: Function },
  opts: {
    businessId: string | null;
    type: string;
    title: string;
    body: string;
    referenceId?: string | null;
    createdBy?: string | null;
    createdByName?: string | null;
    targetRole: 'MANAGER' | 'RECEPTION' | 'SALES' | 'KITCHEN' | 'STORE_MANAGER';
  }
) {
  await c.query(
    `insert into notifications(business_id,type,title,body,reference_id,created_by,created_by_name,target_role)
     values($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      opts.businessId,
      opts.type,
      opts.title,
      opts.body,
      opts.referenceId ?? null,
      opts.createdBy ?? null,
      opts.createdByName ?? null,
      opts.targetRole,
    ]
  );
}

export async function init() {
  await q(`
    create sequence if not exists order_seq;
    create table if not exists users(
      id uuid primary key,
      name text not null,
      email text not null unique,
      phone text,
      password_hash text not null,
      role text not null check (role in ('SYSTEM_ADMIN','MANAGER','RECEPTION','SALES','KITCHEN')),
      business_id uuid,
      business_name text,
      active boolean not null default true,
      created_by uuid,
      created_at timestamptz not null default now()
    );
    create table if not exists inventory(
      id uuid primary key default gen_random_uuid(),
      business_id uuid not null,
      name text not null,
      category text not null default 'General',
      unit_price numeric(14,2) not null check (unit_price >= 0),
      stocked int not null default 0 check (stocked >= 0),
      sold int not null default 0 check (sold >= 0),
      created_at timestamptz not null default now()
    );
    create table if not exists orders(
      id uuid primary key,
      business_id uuid not null,
      number text not null,
      created_by uuid not null,
      customer text,
      table_no text,
      status text not null default 'PENDING' check (status in ('PENDING','PAID','CANCELLED')),
      payment_method text,
      payment_ref text,
      total numeric(14,2) not null,
      paid_by uuid,
      paid_at timestamptz,
      created_at timestamptz not null default now()
    );
    create table if not exists order_items(
      id uuid primary key default gen_random_uuid(),
      order_id uuid not null references orders(id) on delete cascade,
      item_id uuid references inventory(id) on delete set null,
      name text not null,
      qty int not null,
      unit_price numeric(14,2) not null
    );
    create table if not exists bookings(
      id uuid primary key default gen_random_uuid(),
      business_id uuid not null,
      created_by uuid not null,
      guest_name text not null,
      guest_surname text,
      guest_phone text,
      guest_phone2 text,
      guest_email text,
      id_number text,
      doc_type text,
      nationality text,
      come_from text,
      room text not null,
      room_type text,
      meal_plan text,
      check_in date not null,
      check_out date not null,
      status text not null default 'BOOKED' check (status in ('BOOKED','CHECKED_IN','CHECKED_OUT','CANCELLED')),
      amount numeric(14,2) not null default 0,
      advance_paid numeric(14,2) not null default 0,
      remaining_paid numeric(14,2) not null default 0,
      payment_method text,
      notes text,
      checked_in_at timestamptz,
      checked_out_at timestamptz,
      created_at timestamptz not null default now()
    );
    create table if not exists reports(
      id uuid primary key default gen_random_uuid(),
      business_id uuid not null,
      author_id uuid not null,
      kind text not null default 'HANDOVER',
      title text not null,
      body text not null,
      status text not null default 'SUBMITTED' check (status in ('SUBMITTED','REVIEWED')),
      manager_note text,
      opened_at timestamptz,
      created_at timestamptz not null default now(),
      reviewed_at timestamptz
    );
  `);

  // Add new booking columns to existing table if they don't exist yet
  const alterCols = [
    `alter table bookings add column if not exists guest_surname text`,
    `alter table bookings add column if not exists guest_phone2 text`,
    `alter table bookings add column if not exists guest_email text`,
    `alter table bookings add column if not exists doc_type text`,
    `alter table bookings add column if not exists nationality text`,
    `alter table bookings add column if not exists come_from text`,
    `alter table bookings add column if not exists room_type text`,
    `alter table bookings add column if not exists meal_plan text`,
    `alter table bookings add column if not exists advance_paid numeric(14,2) not null default 0`,
    `alter table bookings add column if not exists remaining_paid numeric(14,2) not null default 0`,
  ];
  for (const sql of alterCols) await q(sql);

  await q(`alter table reports add column if not exists opened_at timestamptz`);
  await q(`alter table reports add column if not exists submitted_by text`);
  await q(`
    do $$ begin
      alter table reports drop constraint if exists reports_status_check;
      alter table reports add constraint reports_status_check
        check (status in ('DRAFT','SUBMITTED','REVIEWED'));
    exception when others then null;
    end $$
  `);
  await q(`alter table bar_reports add column if not exists opened_at timestamptz`);
  await q(`alter table bar_reports add column if not exists submitted_by text`);
  await q(`alter table bar_reports add column if not exists kitchen_sales numeric(14,2) not null default 0`);
  await q(`alter table bar_reports add column if not exists cash_in_hand numeric(14,2) not null default 0`);
  await q(`alter table bar_reports add column if not exists momo_paid numeric(14,2) not null default 0`);
  await q(`alter table bar_reports add column if not exists momo_balance numeric(14,2) not null default 0`);
  await q(`alter table bar_reports add column if not exists total_debit numeric(14,2) not null default 0`);
  await q(`alter table bar_reports add column if not exists debtors text`);
  await q(`alter table bar_reports add column if not exists expenses_note text`);

  // Create bar report tables if they don't exist (separate statements for safety)
  // ── Bar reports: add payment summary columns ────────────────────────────────────────────────────────────────
  await q(`create table if not exists bar_reports(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    author_id uuid not null,
    report_date date not null default current_date,
    status text not null default 'SUBMITTED' check (status in ('SUBMITTED','REVIEWED')),
    damages numeric(14,2) not null default 0,
    damages_note text,
    credits numeric(14,2) not null default 0,
    credits_note text,
    total_sales numeric(14,2) not null default 0,
    manager_note text,
    reviewed_at timestamptz,
    created_at timestamptz not null default now()
  )`);
  await q(`create table if not exists bar_report_lines(
    id uuid primary key default gen_random_uuid(),
    report_id uuid not null references bar_reports(id) on delete cascade,
    item_id uuid references inventory(id) on delete set null,
    item_name text not null,
    category text not null,
    unit_price numeric(14,2) not null,
    opening_stock int not null default 0,
    added_stock int not null default 0,
    closing_stock int not null default 0
  )`);
  await q(`create table if not exists password_resets(
    token text primary key,
    user_id uuid not null references users(id) on delete cascade,
    expires_at timestamptz not null
  )`);

  // Reservation orders (reception: events, activities, group bookings)
  await q(`create table if not exists reservation_orders(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    created_by uuid not null,
    number text not null,
    reservation_date date not null,
    guest_name text not null,
    guest_phone text,
    activity text,
    status text not null default 'PENDING' check (status in ('PENDING','APPROVED','CANCELLED')),
    total numeric(14,2) not null default 0,
    advance_paid numeric(14,2) not null default 0,
    remaining_paid numeric(14,2) not null default 0,
    payment_method text,
    payment_ref text,
    notes text,
    approved_by uuid references users(id),
    approved_at timestamptz,
    fully_paid_at timestamptz,
    created_at timestamptz not null default now()
  )`);
  await q(`create table if not exists reservation_order_items(
    id uuid primary key default gen_random_uuid(),
    reservation_id uuid not null references reservation_orders(id) on delete cascade,
    item_id uuid references inventory(id) on delete set null,
    name text not null,
    qty int not null,
    unit_price numeric(14,2) not null
  )`);
  await q(`create sequence if not exists reservation_seq`);

  await q(`create table if not exists reservation_guests(
    id uuid primary key default gen_random_uuid(),
    reservation_id uuid not null references reservation_orders(id) on delete cascade,
    business_id uuid not null,
    full_name text not null,
    nationality text,
    doc_type text,
    id_number text,
    phone text,
    notes text,
    created_at timestamptz not null default now()
  )`);
  await q(`alter table reservation_orders add column if not exists guest_surname text`);
  await q(`alter table reservation_orders add column if not exists nbr text`);
  await q(`alter table reservation_orders add column if not exists order_type text not null default 'RESERVATION'`);
  // Widen status to include CONFIRMED
  await q(`
    do $$ begin
      alter table reservation_orders drop constraint if exists reservation_orders_status_check;
      alter table reservation_orders add constraint reservation_orders_status_check
        check (status in ('PENDING','APPROVED','CONFIRMED','CANCELLED'));
    exception when others then null;
    end $$
  `);

  // ── Premises (Rooms + Meeting Rooms) ──────────────────────────────────────
  await q(`create table if not exists premises(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    name text not null,
    kind text not null default 'ROOM' check (kind in ('ROOM','MEETING_ROOM')),
    capacity int not null default 1,
    price_per_night numeric(14,2) not null default 0,
    description text,
    facilities text,
    status text not null default 'AVAILABLE'
      check (status in ('AVAILABLE','RESERVED','OCCUPIED','CLEANING','MAINTENANCE')),
    created_at timestamptz not null default now(),
    unique(business_id, name)
  )`);

  // ── Rooms ────────────────────────────────────────────────────────────────
  await q(`create table if not exists rooms(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    number text not null,
    type text not null default 'Standard',
    capacity int not null default 1,
    price_per_night numeric(14,2) not null default 0,
    description text,
    facilities text,
    status text not null default 'AVAILABLE'
      check (status in ('AVAILABLE','RESERVED','OCCUPIED','CLEANING','MAINTENANCE')),
    created_at timestamptz not null default now(),
    unique(business_id, number)
  )`);

  // ── Menu items ───────────────────────────────────────────────────────────
  await q(`create table if not exists menu_items(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    name text not null,
    category text not null default 'FOOD',
    department text not null default 'KITCHEN'
      check (department in ('KITCHEN','BAR')),
    price numeric(14,2) not null default 0,
    available boolean not null default true,
    created_at timestamptz not null default now()
  )`);

  // ── Recipes (ingredient specs per menu item) ─────────────────────────────
  await q(`create table if not exists recipes(
    id uuid primary key default gen_random_uuid(),
    menu_item_id uuid not null references menu_items(id) on delete cascade,
    business_id uuid not null,
    ingredient_name text not null,
    inventory_item_id uuid references inventory(id) on delete set null,
    quantity numeric(10,3) not null,
    unit text not null default 'g'
  )`);

  // ── Department tickets (kitchen / bar prep tickets) ──────────────────────
  await q(`create table if not exists department_tickets(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    order_id uuid not null references orders(id) on delete cascade,
    department text not null check (department in ('KITCHEN','BAR')),
    status text not null default 'NEW'
      check (status in ('NEW','ACCEPTED','PREPARING','READY','SERVED','CANCELLED')),
    notes text,
    accepted_at timestamptz,
    ready_at timestamptz,
    served_at timestamptz,
    created_at timestamptz not null default now()
  )`);
  await q(`create table if not exists ticket_items(
    id uuid primary key default gen_random_uuid(),
    ticket_id uuid not null references department_tickets(id) on delete cascade,
    order_item_id uuid references order_items(id) on delete set null,
    name text not null,
    qty int not null,
    notes text,
    status text not null default 'PENDING'
      check (status in ('PENDING','CANCELLED'))
  )`);

  // ── Stock movements (full audit trail for inventory) ─────────────────────
  await q(`create table if not exists stock_movements(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    inventory_item_id uuid references inventory(id) on delete set null,
    item_name text not null,
    movement_type text not null
      check (movement_type in ('RECEIVED','SOLD','CONSUMED','WASTED','ADJUSTED','TRANSFERRED')),
    qty int not null,
    unit_cost numeric(14,2),
    reference_id uuid,
    reference_type text,
    notes text,
    created_by uuid references users(id) on delete set null,
    created_at timestamptz not null default now()
  )`);
  await q(`alter table inventory add column if not exists min_stock_level int not null default 5`);
  await q(`alter table inventory add column if not exists department text not null default 'BAR'`);
  await q(`alter table inventory add column if not exists sub_category text`);
  // Widen department check constraint idempotently
  await q(`
    do $$ begin
      alter table inventory drop constraint if exists inventory_department_check;
      alter table inventory add constraint inventory_department_check
        check (department in ('BAR','KITCHEN','HOUSEKEEPING'));
    exception when others then null;
    end $$
  `);

  // ── Expenses ─────────────────────────────────────────────────────────────
  await q(`create table if not exists expenses(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    created_by uuid not null references users(id),
    category text not null default 'GENERAL',
    description text not null,
    amount numeric(14,2) not null check (amount > 0),
    qty integer,
    unit_price numeric(14,2),
    department text not null default 'RECEPTION',
    status text not null default 'APPROVED' check (status in ('PENDING','APPROVED','REJECTED')),
    expense_date date not null default current_date,
    payment_method text,
    reference text,
    approved_by uuid references users(id),
    approved_at timestamptz,
    rejected_by uuid references users(id),
    rejected_at timestamptz,
    reject_reason text,
    created_at timestamptz not null default now()
  )`);
  // Expenses: safe migrations (add nullable first, then set default/constraint)
  await q(`alter table expenses add column if not exists qty integer`);
  await q(`alter table expenses add column if not exists unit_price numeric(14,2)`);
  await q(`alter table expenses add column if not exists rejected_by uuid references users(id)`);
  await q(`alter table expenses add column if not exists rejected_at timestamptz`);
  await q(`alter table expenses add column if not exists reject_reason text`);
  // department: add nullable, backfill, then set not null
  await q(`alter table expenses add column if not exists department text`);
  await q(`update expenses set department = 'RECEPTION' where department is null`);
  await q(`alter table expenses alter column department set not null`);
  await q(`alter table expenses alter column department set default 'RECEPTION'`);
  // status: add nullable, backfill, then set not null
  await q(`alter table expenses add column if not exists status text`);
  await q(`update expenses set status = case when approved_by is not null then 'APPROVED' else 'PENDING' end where status is null`);
  await q(`alter table expenses alter column status set not null`);
  await q(`alter table expenses alter column status set default 'APPROVED'`);
  await q(`
    do $$ begin
      alter table expenses drop constraint if exists expenses_status_check;
      alter table expenses add constraint expenses_status_check
        check (status in ('PENDING','APPROVED','REJECTED'));
    exception when others then null;
    end $$
  `);
  // Indexes for fast queries
  await q(`create index if not exists idx_expenses_business_date on expenses(business_id, expense_date desc)`);
  await q(`create index if not exists idx_expenses_created_by on expenses(created_by)`);
  await q(`create index if not exists idx_expenses_status on expenses(business_id, status)`);
  await q(`create index if not exists idx_orders_biz_status_paid on orders(business_id, status, paid_at desc)`);
  await q(`create index if not exists idx_bookings_biz_status on bookings(business_id, status)`);
  await q(`create index if not exists idx_res_orders_biz_type on reservation_orders(business_id, order_type, status)`);
  await q(`create index if not exists idx_notifications_biz_role on notifications(business_id, target_role, created_at desc)`);

  // ── Audit logs ───────────────────────────────────────────────────────────
  await q(`create table if not exists audit_logs(
    id uuid primary key default gen_random_uuid(),
    business_id uuid,
    user_id uuid references users(id) on delete set null,
    user_name text,
    action text not null,
    entity text not null,
    entity_id text,
    detail jsonb,
    created_at timestamptz not null default now()
  )`);

  // ── Group guest list ─────────────────────────────────────────────────────
  await q(`create table if not exists group_guests(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    slot text not null,
    full_name text not null,
    id_number text,
    phone text,
    list_type text not null default 'ROOM' check (list_type in ('ROOM','MEETING_ROOM')),
    created_by uuid references users(id) on delete set null,
    created_at timestamptz not null default now()
  )`);
  // Drop old unique constraint that prevented multiple guests per meeting room slot
  await q(`
    do $$ begin
      alter table group_guests drop constraint if exists group_guests_business_id_slot_key;
    exception when others then null;
    end $$
  `);
  await q(`alter table group_guests add column if not exists list_type text not null default 'ROOM'`);
  await q(`alter table group_guests add column if not exists session_date date`);
  await q(`alter table group_guests add column if not exists list_date date not null default current_date`);
  await q(`update group_guests set list_date = session_date where session_date is not null and list_type='ROOM'`);
  await q(`
    do $$ begin
      alter table group_guests drop constraint if exists group_guests_list_type_check;
      alter table group_guests add constraint group_guests_list_type_check
        check (list_type in ('ROOM','MEETING_ROOM'));
    exception when others then null;
    end $$
  `);

  // ── Meeting room sessions (replaces group_guests for MEETING_ROOM) ────────
  await q(`create table if not exists meeting_sessions(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    premise_id uuid not null references premises(id) on delete cascade,
    premise_name text not null,
    starts_at timestamptz not null,
    ends_at timestamptz not null,
    notes text,
    created_by uuid references users(id) on delete set null,
    created_at timestamptz not null default now()
  )`);
  await q(`create table if not exists meeting_session_guests(
    id uuid primary key default gen_random_uuid(),
    session_id uuid not null references meeting_sessions(id) on delete cascade,
    business_id uuid not null,
    full_name text not null,
    id_number text,
    phone text
  )`);
  await q(`create table if not exists shifts(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    user_id uuid references users(id),
    staff_name text,
    staff_role text,
    shift_date date not null default current_date,
    start_time time not null default '08:00',
    end_time time not null default '16:00',
    notes text
  )`);
  // Migrate existing shifts table to new schema
  await q(`alter table shifts alter column user_id drop not null`);
  await q(`alter table shifts add column if not exists staff_name text`);
  await q(`alter table shifts add column if not exists staff_role text`);
  await q(`alter table shifts add column if not exists shift_date date not null default current_date`);
  await q(`alter table shifts add column if not exists start_time time not null default '08:00'`);
  await q(`alter table shifts add column if not exists end_time time not null default '16:00'`);

  // ── Shift schedules (recurring weekly templates) ──────────────────────────
  await q(`create table if not exists shift_schedules(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    user_id uuid references users(id),
    staff_name text,
    staff_role text not null,
    days_of_week int[] not null,
    start_time time not null,
    end_time time not null,
    active boolean not null default true,
    notes text,
    created_at timestamptz not null default now()
  )`);

  // ── Day-off schedule (weekly recurring days off per employee) ──────────────
  await q(`create table if not exists day_off_schedules(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    user_id uuid references users(id) on delete cascade,
    staff_name text,
    staff_role text,
    days_off int[] not null default '{}',
    notes text,
    updated_at timestamptz not null default now()
  )`);
  await q(`
    do $$ begin
      create unique index day_off_schedules_user_uniq
        on day_off_schedules(business_id, user_id) where user_id is not null;
    exception when others then null;
    end $$
  `);
  await q(`
    do $$ begin
      create unique index day_off_schedules_ext_uniq
        on day_off_schedules(business_id, staff_name) where user_id is null;
    exception when others then null;
    end $$
  `);

  // ── Notifications ─────────────────────────────────────────────────────────
  await q(`create table if not exists notifications(
    id uuid primary key default gen_random_uuid(),
    business_id uuid not null,
    type text not null,
    title text not null,
    body text not null,
    reference_id uuid,
    created_by uuid references users(id) on delete set null,
    created_by_name text,
    read_at timestamptz,
    created_at timestamptz not null default now()
  )`);
  await q(`alter table notifications add column if not exists target_role text not null default 'SALES'`);

  // ── Order item cancellation reason (add if missing) ──────────────────────
  await q(`alter table order_items add column if not exists cancelled boolean not null default false`);
  await q(`alter table order_items add column if not exists cancel_reason text`);
  await q(`alter table order_items add column if not exists cancelled_by uuid references users(id)`);
  await q(`alter table order_items add column if not exists cancelled_at timestamptz`);

  // ── Partial payments on orders ───────────────────────────────────────────
  await q(`alter table orders add column if not exists amount_paid numeric(14,2) not null default 0`);
  await q(`alter table orders add column if not exists cancel_reason text`);

  // ── Bookings: link to premises ────────────────────────────────────────────
  await q(`alter table bookings add column if not exists premise_id uuid references premises(id) on delete set null`);

  // ── Booking: add NO_SHOW status and overlap-safe constraint ──────────────
  // Widen the check constraint by dropping and re-adding (idempotent via DO block)
  await q(`
    do $$ begin
      alter table bookings drop constraint if exists bookings_status_check;
      alter table bookings add constraint bookings_status_check
        check (status in ('BOOKED','CHECKED_IN','CHECKED_OUT','CANCELLED','NO_SHOW'));
    exception when others then null;
    end $$
  `);

  // ── Business contact info on manager accounts ──────────────────────────
  await q(`alter table users add column if not exists business_phone text`);
  await q(`alter table users add column if not exists business_address text`);

  // ── Role constraint: widen to include KITCHEN ────────────────────────────
  await q(`
    do $$ begin
      alter table users drop constraint if exists users_role_check;
      alter table users add constraint users_role_check
        check (role in ('SYSTEM_ADMIN','MANAGER','RECEPTION','SALES','KITCHEN','STORE_MANAGER'));
    exception when others then null;
    end $$
  `);

  const { rowCount } = await q(`select 1 from users where role='SYSTEM_ADMIN'`);
  if (!rowCount && process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
    const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 10);
    await q(
      `insert into users(id,name,email,password_hash,role) values($1,$2,$3,$4,'SYSTEM_ADMIN')`,
      [randomUUID(), process.env.ADMIN_NAME || 'System Admin', process.env.ADMIN_EMAIL, hash]
    );
    console.log('System admin created:', process.env.ADMIN_EMAIL);
  }
}
