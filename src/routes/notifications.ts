import { Router } from 'express';
import { q, fmt } from '../db';
import { allow, h } from '../auth';

const r = Router();
const NOTIF_ROLES = allow('MANAGER', 'RECEPTION', 'SALES', 'KITCHEN', 'STORE_MANAGER');

/** List notifications for the caller's role */
r.get('/', NOTIF_ROLES, h(async (req, res) => {
  const role = req.user!.role;
  const { rows } = await q(
    `select id, type, title, body, reference_id, created_by_name,
            ${fmt('read_at')} as read_at, ${fmt('notifications.created_at')} as created_at
     from notifications
     where business_id=$1 and target_role=$2
     order by notifications.created_at desc limit 50`,
    [req.user!.businessId, role]);
  res.json(rows);
}));

/** Mark a notification as read */
r.patch('/:id/read', NOTIF_ROLES, h(async (req, res) => {
  await q(
    `update notifications set read_at=now() where id=$1 and business_id=$2 and target_role=$3`,
    [req.params.id, req.user!.businessId, req.user!.role]);
  res.json({ ok: true });
}));

/** Mark all as read */
r.patch('/read-all', NOTIF_ROLES, h(async (req, res) => {
  const role = req.user!.role;
  await q(
    `update notifications set read_at=now() where business_id=$1 and target_role=$2 and read_at is null`,
    [req.user!.businessId, role]);
  res.json({ ok: true });
}));

export default r;
