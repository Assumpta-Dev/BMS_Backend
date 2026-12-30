async function main() {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: 'postgresql://neondb_owner:npg_PdMoFVjJ0I3K@ep-polished-silence-boitjkhu-pooler.c-11.us-east-2.aws.neon.tech/neondb?sslmode=require',
    ssl: { rejectUnauthorized: false }
  });
  const r1 = await pool.query('select number, status, total::float, paid_at from orders');
  console.log('ORDERS:', JSON.stringify(r1.rows));
  const r2 = await pool.query('select oi.name, oi.qty, oi.cancelled, o.status from order_items oi join orders o on o.id=oi.order_id');
  console.log('ITEMS:', JSON.stringify(r2.rows));
  const r3 = await pool.query('select guest_name, status, amount::float, checked_out_at from bookings');
  console.log('BOOKINGS:', JSON.stringify(r3.rows));
  const r4 = await pool.query('select status, total::float from reservation_orders');
  console.log('RESERVATIONS:', JSON.stringify(r4.rows));
  const r5 = await pool.query('select name, stocked, sold, min_stock_level, (stocked-sold) as remaining from inventory limit 10');
  console.log('INVENTORY:', JSON.stringify(r5.rows));
  await pool.end();
}
main().catch(e => console.error('ERR:', e.message));
