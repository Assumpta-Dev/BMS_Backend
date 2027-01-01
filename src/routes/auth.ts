import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { q } from '../db';
import { auth, err, h, sign } from '../auth';
import { sendMail } from '../mailer';

const r = Router();

r.post('/login', h(async (req, res) => {
  const { email, password, portal } = req.body || {};
  const u = (await q(`
    select u.*, m.business_name as biz_name, m.business_phone as biz_phone, m.business_address as biz_address, m.active as biz_active
    from users u
    left join users m on m.business_id = u.business_id and m.role = 'MANAGER'
    where lower(u.email)=lower($1) limit 1`, [email || ''])).rows[0];
  const canLogin = u && (u.role === 'MANAGER' || u.active);
  if (!canLogin || !(await bcrypt.compare(password || '', u.password_hash)))
    throw err(401, 'Wrong email or password');
  const isAdmin = u.role === 'SYSTEM_ADMIN';
  if ((portal === 'admin') !== isAdmin)
    throw err(403, isAdmin ? 'This is a System Admin account. Use the System Admin tab.' : 'Use the Staff tab to log in.');
  const subscriptionActive = isAdmin ? true : (u.role === 'MANAGER' ? u.active : (u.biz_active ?? true));
  const user = { id: u.id, name: u.name, email: u.email, role: u.role, businessId: u.business_id, businessName: u.biz_name ?? u.business_name ?? null, businessPhone: u.biz_phone ?? u.business_phone ?? null, businessAddress: u.biz_address ?? u.business_address ?? null, subscriptionActive };
  res.json({ token: sign({ id: u.id, role: u.role, businessId: u.business_id, name: u.name }), user });
}));

r.get('/me', auth, h(async (req, res) => {
  const u = (await q(`
    select u.id, u.name, u.email, u.role, u.business_id, u.active,
           m.business_name as biz_name, m.business_phone as biz_phone, m.business_address as biz_address, m.active as biz_active
    from users u
    left join users m on m.business_id = u.business_id and m.role = 'MANAGER'
    where u.id=$1 limit 1`, [req.user!.id])).rows[0];
  if (!u || (u.role !== 'MANAGER' && !u.active)) throw err(401, 'Please log in again');
  const subscriptionActive = u.role === 'SYSTEM_ADMIN' ? true : (u.role === 'MANAGER' ? u.active : (u.biz_active ?? true));
  res.json({ id: u.id, name: u.name, email: u.email, role: u.role, businessId: u.business_id, businessName: u.biz_name ?? null, businessPhone: u.biz_phone ?? null, businessAddress: u.biz_address ?? null, subscriptionActive });
}));

// Send a reset link — always responds with 200 to avoid email enumeration
r.post('/forgot-password', h(async (req, res) => {
  const { email } = req.body || {};
  const u = (await q('select id,name,active from users where lower(email)=lower($1)', [email || ''])).rows[0];
  if (u && u.active) {
    const token = randomBytes(32).toString('hex');
    await q('delete from password_resets where user_id=$1', [u.id]);
    await q('insert into password_resets(token,user_id,expires_at) values($1,$2,now()+interval\'1 hour\')', [token, u.id]);
    const link = `${process.env.CLIENT_URL}/reset-password?token=${token}`;
    sendMail(email, 'Reset your password',
      `Hello ${u.name},\n\nClick the link below to reset your password (valid for 1 hour):\n${link}\n\nIf you did not request this, ignore this email.`);
  }
  res.json({ ok: true });
}));

r.post('/reset-password', h(async (req, res) => {
  const { token, password } = req.body || {};
  if (!token || !password || String(password).length < 6) throw err(400, 'Token and a password of at least 6 characters are required');
  const row = (await q('select user_id from password_resets where token=$1 and expires_at>now()', [token])).rows[0];
  if (!row) throw err(400, 'This reset link is invalid or has expired');
  await q('update users set password_hash=$1 where id=$2', [await bcrypt.hash(password, 10), row.user_id]);
  await q('delete from password_resets where token=$1', [token]);
  res.json({ ok: true });
}));

export default r;
