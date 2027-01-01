import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { q } from '../db';
import { allow, err, h } from '../auth';
import { sendMail } from '../mailer';

const r = Router();
r.use(allow('SYSTEM_ADMIN', 'MANAGER'));

const COLS = 'id,name,email,phone,role,business_name,active,created_at';
const STAFF_ROLES = ['RECEPTION', 'SALES', 'KITCHEN', 'STORE_MANAGER'] as const;

function isStaffRole(value: unknown): value is typeof STAFF_ROLES[number] {
  return typeof value === 'string' && STAFF_ROLES.includes(value as typeof STAFF_ROLES[number]);
}

// Admin sees managers. A manager sees their own employees.
r.get('/', h(async (req, res) => {
  const u = req.user!;
  const { rows } = u.role === 'SYSTEM_ADMIN'
    ? await q(`select ${COLS} from users where role='MANAGER' order by created_at desc`)
    : await q(`select ${COLS} from users where business_id=$1 and role<>'MANAGER' order by created_at desc`, [u.businessId]);
  res.json(rows);
}));

r.post('/', h(async (req, res) => {
  const u = req.user!;
  const { name, email, phone, password, role, businessName } = req.body || {};
  if (!name || !email || !password || String(password).length < 6)
    throw err(400, 'Name, email and a password of at least 6 characters are required');

  let newRole: 'MANAGER' | typeof STAFF_ROLES[number];
  if (u.role === 'SYSTEM_ADMIN') {
    newRole = 'MANAGER';
  } else {
    if (!isStaffRole(role)) throw err(400, 'Choose a valid role');
    newRole = role;
  }

  const id = randomUUID();
  const businessId = newRole === 'MANAGER' ? id : u.businessId;
  const bName = newRole === 'MANAGER'
    ? (businessName || `${name}'s business`)
    : (await q('select business_name from users where id=$1', [u.businessId])).rows[0]?.business_name;

  try {
    await q(
      `insert into users(id,name,email,phone,password_hash,role,business_id,business_name,created_by)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, name, String(email).trim(), phone || null, await bcrypt.hash(password, 10), newRole, businessId, bName, u.id]
    );
  } catch (e: any) {
    if (e.code === '23505') throw err(409, 'That email already has an account');
    throw e;
  }
  // Seed default inventory for new managers
  if (newRole === 'MANAGER') await seedInventory(id);

  sendMail(email, 'Your account is ready',
    `Hello ${name},\n\nAn account was created for you (${newRole}).\nEmail: ${email}\nPassword: ${password}\n\nPlease log in and keep your password private.`);
  res.status(201).json({ id });
}));

// Manager updates their own business profile (name, phone, address)
r.patch('/profile', h(async (req, res) => {
  const u = req.user!;
  if (u.role !== 'MANAGER') throw err(403, 'Only managers can update the business profile');
  const { businessName, businessPhone, businessAddress } = req.body || {};
  await q(
    `update users set
       business_name=coalesce($1,business_name),
       business_phone=coalesce($2,business_phone),
       business_address=coalesce($3,business_address)
     where id=$4`,
    [businessName || null, businessPhone || null, businessAddress || null, u.id]
  );
  res.json({ ok: true });
}));

// Edit staff details, toggle active, or reset password
r.patch('/:id', h(async (req, res) => {
  const u = req.user!;
  const { active, password, name, email, phone, role } = req.body || {};
  if (active !== undefined && typeof active !== 'boolean') throw err(400, 'active must be a boolean');
  if (role !== undefined && role !== null && role !== '' && !isStaffRole(role)) {
    throw err(400, 'Role must be RECEPTION, SALES, KITCHEN or STORE_MANAGER');
  }
  const nextRole = isStaffRole(role) ? role : null;
  const scope = `id=$1 and ((role='MANAGER' and $2='SYSTEM_ADMIN') or (business_id=$3 and role<>'MANAGER' and $2='MANAGER'))`;
  const args = [req.params.id, u.role, u.businessId];

  // verify target exists and is in scope
  const { rows } = await q(`select id from users where ${scope}`, args);
  if (!rows.length) throw err(404, 'Account not found');

  if (name || email || phone || nextRole) {
    if (email) {
      const dup = await q('select id from users where lower(email)=lower($1) and id<>$2', [email, req.params.id]);
      if (dup.rowCount) throw err(409, 'That email already has an account');
    }
    await q(
      `update users set
         name=coalesce($4,name), email=coalesce($5,email),
         phone=coalesce($6,phone), role=coalesce($7,role)
       where ${scope}`,
      [...args, name || null, email ? String(email).trim() : null, phone || null, nextRole]);
  }
  if (typeof active === 'boolean')
    await q(`update users set active=$4 where ${scope}`, [...args, active]);
  if (password) {
    if (String(password).length < 6) throw err(400, 'Password must be at least 6 characters');
    await q(`update users set password_hash=$4 where ${scope}`, [...args, await bcrypt.hash(password, 10)]);
  }
  res.json({ ok: true });
}));

// Manager deletes their own staff member
r.delete('/:id', allow('MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const { rowCount } = await q(
    `delete from users where id=$1 and business_id=$2 and role<>'MANAGER'`,
    [req.params.id, u.businessId]
  );
  if (!rowCount) throw err(404, 'Staff member not found');
  res.json({ ok: true });
}));

async function seedInventory(businessId: string) {
  const items: { name: string; category: string }[] = [
    // SOFT DRINKS
    { name: 'Water', category: 'SOFT DRINKS' },
    { name: 'Fanta Small', category: 'SOFT DRINKS' },
    { name: 'Panashee', category: 'SOFT DRINKS' },
    { name: 'Inyange Juice', category: 'SOFT DRINKS' },
    { name: 'Embe Juice', category: 'SOFT DRINKS' },
    { name: 'Tonic Juice', category: 'SOFT DRINKS' },
    { name: 'Redbull', category: 'SOFT DRINKS' },
    // BEERS
    { name: 'Mutzig', category: 'BEERS' },
    { name: 'Primus Noless', category: 'BEERS' },
    { name: 'Primus Big', category: 'BEERS' },
    { name: 'Amstel', category: 'BEERS' },
    { name: 'Heineken', category: 'BEERS' },
    { name: 'Skool Malt', category: 'BEERS' },
    { name: 'Skool Lager', category: 'BEERS' },
    { name: 'Skool 5', category: 'BEERS' },
    { name: 'Virunga Mist', category: 'BEERS' },
    { name: 'Vurunga Gold', category: 'BEERS' },
    { name: 'Tusker Malt', category: 'BEERS' },
    { name: 'Tusker Lager', category: 'BEERS' },
    { name: 'Guiness', category: 'BEERS' },
    { name: 'Simirnoff Ice Guarana', category: 'BEERS' },
    { name: 'Gold Berg', category: 'BEERS' },
    { name: 'Smirnoff Ice', category: 'BEERS' },
    // WINES
    { name: 'Red Wine Dry', category: 'WINES' },
    { name: 'Red Wine Sweet', category: 'WINES' },
    { name: 'White Wine Dry', category: 'WINES' },
    { name: 'White Wine Sweet', category: 'WINES' },
    { name: 'Domaine Bergeon Red Melot', category: 'WINES' },
    { name: 'Domaine Bergeon Red C.Sauvignon', category: 'WINES' },
    { name: 'Domaine Bergeon Chardonnay (White)', category: 'WINES' },
    { name: 'Calmel and Joseph', category: 'WINES' },
    { name: 'Villa Blanche Chardonnay White', category: 'WINES' },
    { name: 'Villa Blanche Chardonnay Red Marbec', category: 'WINES' },
    { name: 'Villa Blanche Chardonnay Red Syrah', category: 'WINES' },
    // LIQUEURS AND SPIRITS
    { name: 'Amarula', category: 'LIQUEURS AND SPIRITS' },
    { name: 'Martini', category: 'LIQUEURS AND SPIRITS' },
    { name: 'Bailys', category: 'LIQUEURS AND SPIRITS' },
    { name: 'Cointreau', category: 'LIQUEURS AND SPIRITS' },
    { name: 'Jack Daniel (Honey)', category: 'LIQUEURS AND SPIRITS' },
    { name: 'Jack Daniel (Gent)', category: 'LIQUEURS AND SPIRITS' },
    // TEQUILA
    { name: 'Tequila Camino', category: 'TEQUILA' },
    { name: 'Tequila Olmeca Gold', category: 'TEQUILA' },
    { name: 'Tequila Olmeca Dark', category: 'TEQUILA' },
  ];
  for (const item of items) {
    await q(
      `insert into inventory(business_id,name,category,unit_price,stocked)
       values($1,$2,$3,0,0) on conflict do nothing`,
      [businessId, item.name, item.category]
    );
  }
}

export default r;
