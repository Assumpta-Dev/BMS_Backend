import { Router } from 'express';
import { q, TODAY, fmt, notify } from '../db';
import { allow, err, h } from '../auth';

const r = Router();

const REPORT_KINDS = ['SALES', 'HANDOVER', 'BAR', 'GENERAL'] as const;
const REPORT_STATUSES = ['DRAFT', 'SUBMITTED'] as const;

r.get('/summary', allow('RECEPTION', 'SALES'), h(async (req, res) => {
  const p = [req.user!.businessId, req.user!.id];
  const byMethod = (await q(
    `select payment_method as method,count(*)::int as count,sum(total)::float as total from orders
     where business_id=$1 and paid_by=$2 and status='PAID' and ${TODAY('paid_at')} group by 1 order by 3 desc`, p)).rows;
  const items = (await q(
    `select oi.name,sum(oi.qty)::int as qty,sum(oi.qty*oi.unit_price)::float as total from order_items oi join orders o on o.id=oi.order_id
     where o.business_id=$1 and o.paid_by=$2 and o.status='PAID' and ${TODAY('o.paid_at')} group by 1 order by 2 desc`, p)).rows;
  res.json({ byMethod, items });
}));

// List reports — manager sees SUBMITTED+REVIEWED; staff sees their own (all statuses)
r.get('/', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const mine = u.role !== 'MANAGER';
  const { rows } = await q(
    `select r.id, r.kind, r.title, r.body, r.status, r.manager_note,
            ${fmt('r.created_at')} as created_at,
            ${fmt('r.reviewed_at')} as reviewed_at,
            ${fmt('r.opened_at')} as opened_at,
            a.name as account_name,
            coalesce(nullif(r.submitted_by, ''), a.name) as author_name,
            r.submitted_by,
            a.role as author_role
     from reports r join users a on a.id=r.author_id
     where r.business_id=$1
       ${mine ? 'and r.author_id=$2' : "and r.status in ('SUBMITTED','REVIEWED')"}
     order by r.created_at desc limit 200`,
    mine ? [u.businessId, u.id] : [u.businessId]);
  res.json(rows);
}));

// Create report — status defaults to DRAFT; pass status='SUBMITTED' to submit immediately
r.post('/', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const { kind, title, body, status, submittedBy } = req.body || {};
  if (!title?.trim()) throw err(400, 'Title is required');
  if (kind !== undefined && kind !== null && kind !== '' &&
      (typeof kind !== 'string' || !REPORT_KINDS.includes(kind as typeof REPORT_KINDS[number]))) {
    throw err(400, 'Invalid report kind');
  }
  if (status !== undefined && status !== null && status !== '' &&
      (typeof status !== 'string' || !REPORT_STATUSES.includes(status as typeof REPORT_STATUSES[number]))) {
    throw err(400, 'Invalid report status');
  }
  const k = typeof kind === 'string' && REPORT_KINDS.includes(kind as typeof REPORT_KINDS[number])
    ? kind as typeof REPORT_KINDS[number]
    : 'HANDOVER';
  const s = status === 'SUBMITTED' ? 'SUBMITTED' : 'DRAFT';
  // body required only when submitting
  if (s === 'SUBMITTED' && !body?.trim()) throw err(400, 'Report details are required before submitting');
  const doneBy = typeof submittedBy === 'string' && submittedBy.trim() ? submittedBy.trim() : null;
  const { rows } = await q(
    `insert into reports(business_id,author_id,kind,title,body,status,submitted_by) values($1,$2,$3,$4,$5,$6,$7) returning id`,
    [u.businessId, u.id, k, title.trim(), body?.trim() || '', s, doneBy]);
  if (s === 'SUBMITTED' && u.role !== 'MANAGER') {
    await notify({ query: q }, {
      businessId: u.businessId, type: 'REPORT',
      title: 'New report submitted',
      body: `${doneBy || u.name} (${u.role}) submitted report: ${title.trim()}.`,
      referenceId: rows[0].id, createdBy: u.id, createdByName: doneBy || u.name, targetRole: 'MANAGER',
    });
  }
  res.status(201).json({ id: rows[0].id });
}));

// Author edits their own DRAFT or SUBMITTED report (not REVIEWED)
r.patch('/:id', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const u = req.user!;
  const { kind, title, body, status, submittedBy } = req.body || {};
  if (kind !== undefined && kind !== null && kind !== '' &&
      (typeof kind !== 'string' || !REPORT_KINDS.includes(kind as typeof REPORT_KINDS[number]))) {
    throw err(400, 'Invalid report kind');
  }
  if (status !== undefined && status !== null && status !== '' &&
      (typeof status !== 'string' || !REPORT_STATUSES.includes(status as typeof REPORT_STATUSES[number]))) {
    throw err(400, 'Invalid report status');
  }
  // status can only move DRAFT->SUBMITTED
  const newStatus = status === 'SUBMITTED' ? 'SUBMITTED' : null;
  const doneBy = typeof submittedBy === 'string' ? (submittedBy.trim() || null) : null;
  if (!title && !body && !kind && !newStatus && submittedBy === undefined) throw err(400, 'Nothing to update');
  if (newStatus === 'SUBMITTED') {
    // ensure body exists before submitting
    const existing = (await q(`select body from reports where id=$1 and author_id=$2`, [req.params.id, u.id])).rows[0];
    if (!existing) throw err(404, 'Report not found');
    if (!body?.trim() && !existing.body?.trim()) throw err(400, 'Add report details before submitting');
  }
  const { rowCount } = await q(
    `update reports set
      kind=coalesce($1,kind), title=coalesce($2,title), body=coalesce($3,body),
       status=coalesce($4,status), submitted_by=coalesce($5,submitted_by)
     where id=$6 and author_id=$7 and business_id=$8 and status in ('DRAFT','SUBMITTED')`,
    [typeof kind === 'string' && REPORT_KINDS.includes(kind as typeof REPORT_KINDS[number])
       ? kind as typeof REPORT_KINDS[number] : null,
      title?.trim() || null, body?.trim() || null, newStatus, doneBy,
     req.params.id, u.id, u.businessId]);
  if (!rowCount) throw err(404, 'Report not found or already reviewed');
  res.json({ ok: true });
}));

// Author deletes their own DRAFT or SUBMITTED (not yet reviewed) report
r.delete('/:id', allow('MANAGER', 'RECEPTION', 'SALES'), h(async (req, res) => {
  const { rowCount } = await q(
    `delete from reports where id=$1 and author_id=$2 and business_id=$3 and status in ('DRAFT','SUBMITTED')`,
    [req.params.id, req.user!.id, req.user!.businessId]);
  if (!rowCount) throw err(404, 'Report not found or already reviewed');
  res.json({ ok: true });
}));

// Manager opens a report — mark as opened
r.post('/:id/open', allow('MANAGER'), h(async (req, res) => {
  await q(`update reports set opened_at=coalesce(opened_at,now()) where id=$1 and business_id=$2`,
    [req.params.id, req.user!.businessId]);
  res.json({ ok: true });
}));

// Manager reviews a report
r.patch('/:id/review', allow('MANAGER'), h(async (req, res) => {
  const { rows, rowCount } = await q(
    `update reports set status='REVIEWED', manager_note=$1, reviewed_at=now(), opened_at=coalesce(opened_at,now())
     where id=$2 and business_id=$3
     returning author_id, title`,
    [req.body?.note || null, req.params.id, req.user!.businessId]);
  if (!rowCount) throw err(404, 'Report not found');
  const author = (await q(`select role from users where id=$1`, [rows[0].author_id])).rows[0];
  if (author && ['RECEPTION', 'SALES', 'KITCHEN', 'STORE_MANAGER'].includes(author.role)) {
    await notify({ query: q }, {
      businessId: req.user!.businessId, type: 'REPORT_REVIEWED',
      title: 'Report reviewed',
      body: `${req.user!.name} reviewed your report "${rows[0].title}"${req.body?.note ? `: ${req.body.note}` : '.'}`,
      referenceId: req.params.id, createdBy: req.user!.id, createdByName: req.user!.name, targetRole: author.role,
    });
  }
  res.json({ ok: true });
}));

export default r;
