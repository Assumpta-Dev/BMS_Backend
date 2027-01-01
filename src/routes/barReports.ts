import { Router } from 'express';
import { q, tx, fmt, notify } from '../db';
import { allow, err, h } from '../auth';

const r = Router();

// Bar inventory — only BAR department items, grouped by category; opening_stock is current available quantity, added_stock starts at 0
r.get('/inventory', allow('SALES', 'MANAGER'), h(async (req, res) => {
  const { rows } = await q(
    `select i.id, i.name, i.category, i.unit_price::float as unit_price, i.stocked, i.sold,
            (i.stocked - i.sold) as remaining,
            (i.stocked - i.sold)::int as opening_stock,
            0::int as added_stock
     from inventory i
     where i.business_id=$1 and i.department='BAR'
     order by i.category, i.name`,
    [req.user!.businessId]);

  const grouped: Record<string, typeof rows> = {};
  for (const row of rows) {
    if (!grouped[row.category]) grouped[row.category] = [];
    grouped[row.category].push(row);
  }
  res.json(grouped);
}));

// List bar reports
r.get('/', allow('SALES', 'MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const mine = u.role === 'SALES';
  const { rows } = await q(
    `select br.id, br.report_date::text, br.status, br.total_sales::float as total_sales,
            br.damages::float as damages, br.credits::float as credits,
            br.manager_note,
            ${fmt('br.created_at')} as created_at,
            ${fmt('br.reviewed_at')} as reviewed_at,
            ${fmt('br.opened_at')} as opened_at,
            coalesce(nullif(br.submitted_by, ''), us.name) as author_name,
            br.submitted_by,
            us.role as author_role
     from bar_reports br join users us on us.id = br.author_id
     where br.business_id=$1 ${mine ? 'and br.author_id=$2' : ''}
     order by br.created_at desc limit 200`,
    mine ? [u.businessId, u.id] : [u.businessId]);
  res.json(rows);
}));

// Get single report with lines
r.get('/:id', allow('SALES', 'MANAGER'), h(async (req, res) => {
  const u = req.user!;
  const mine = u.role === 'SALES';
  const br = (await q(
    `select br.id, br.report_date::text, br.status, br.total_sales::float as total_sales,
            br.damages::float as damages, br.damages_note,
            br.credits::float as credits, br.credits_note,
            br.kitchen_sales::float as kitchen_sales,
            br.cash_in_hand::float as cash_in_hand,
            br.momo_paid::float as momo_paid,
            br.momo_balance::float as momo_balance,
            br.total_debit::float as total_debit,
            br.debtors, br.expenses_note,
            br.manager_note,
            ${fmt('br.created_at')} as created_at,
            ${fmt('br.reviewed_at')} as reviewed_at,
            coalesce(nullif(br.submitted_by, ''), us.name) as author_name,
            br.submitted_by,
            us.role as author_role
     from bar_reports br join users us on us.id = br.author_id
     where br.id=$1 and br.business_id=$2 ${mine ? 'and br.author_id=$3' : ''}`,
    mine ? [req.params.id, u.businessId, u.id] : [req.params.id, u.businessId]
  )).rows[0];
  if (!br) throw err(404, 'Report not found');

  br.lines = (await q(
    `select id, item_id, item_name, category, unit_price::float as unit_price,
            opening_stock, added_stock, closing_stock,
            (opening_stock + added_stock - closing_stock) as stock_out,
            ((opening_stock + added_stock - closing_stock) * unit_price)::float as line_total
     from bar_report_lines where report_id=$1 order by category, item_name`,
    [br.id])).rows;
  res.json(br);
}));

// Submit a bar report
r.post('/', allow('SALES'), h(async (req, res) => {
  const u = req.user!;
  const {
    reportDate, lines, damages, damagesNote, credits, creditsNote,
    kitchenSales, cashInHand, momoPaid, momoBalance, totalDebit, debtors, expensesNote,
    submittedBy,
  } = req.body || {};
  if (!Array.isArray(lines) || !lines.length) throw err(400, 'Add at least one item line');
  const doneBy = typeof submittedBy === 'string' && submittedBy.trim() ? submittedBy.trim() : null;

  const totalSales = lines.reduce((sum: number, l: any) => {
    const stockOut = (Number(l.openingStock) + Number(l.addedStock)) - Number(l.closingStock);
    return sum + Math.max(0, stockOut) * Number(l.unitPrice);
  }, 0);

  await tx(async (c) => {
    const { rows } = await c.query(
      `insert into bar_reports(
         business_id, author_id, report_date,
         damages, damages_note, credits, credits_note, total_sales,
         kitchen_sales, cash_in_hand, momo_paid, momo_balance, total_debit,
         debtors, expenses_note, submitted_by
       ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id`,
      [u.businessId, u.id, reportDate || new Date().toISOString().slice(0, 10),
       Number(damages) || 0, damagesNote || null,
       Number(credits) || 0, creditsNote || null, totalSales,
       Number(kitchenSales) || 0,
       Number(cashInHand) || 0, Number(momoPaid) || 0,
       Number(momoBalance) || 0, Number(totalDebit) || 0,
       debtors || null, expensesNote || null, doneBy]);
    const reportId = rows[0].id;

    for (const l of lines) {
      const openingStock = Math.max(0, Math.floor(Number(l.openingStock)));
      const addedStock   = Math.max(0, Math.floor(Number(l.addedStock)));
      const closingStock = Math.max(0, Math.floor(Number(l.closingStock)));
      const stockOut     = Math.max(0, (openingStock + addedStock) - closingStock);

      await c.query(
        `insert into bar_report_lines(report_id,item_id,item_name,category,unit_price,opening_stock,added_stock,closing_stock)
         values($1,$2,$3,$4,$5,$6,$7,$8)`,
        [reportId, l.itemId || null, l.itemName, l.category,
         Number(l.unitPrice), openingStock, addedStock, closingStock]);

      // Sync inventory so (stocked - sold) always equals closingStock (even if addedStock was typed on the report)
      if (l.itemId) {
        await c.query(
          `update inventory set
             stocked = greatest(stocked, $1),
             sold    = greatest(0, greatest(stocked, $1) - $1)
           where id=$2 and business_id=$3`,
          [closingStock, l.itemId, u.businessId]);
        if (stockOut > 0) {
          await c.query(
            `insert into stock_movements(business_id,inventory_item_id,item_name,movement_type,qty,unit_cost,reference_id,reference_type,notes,created_by)
             values($1,$2,$3,'SOLD',$4,$5,$6,'bar_report',$7,$8)`,
            [u.businessId, l.itemId, l.itemName, stockOut, Number(l.unitPrice), reportId, `Bar report ${reportDate || ''}`, u.id]);
        }
      }
    }
    await notify(c, {
      businessId: u.businessId, type: 'REPORT',
      title: 'New bar report submitted',
      body: `${doneBy || u.name} submitted the Bar Stock Control Form (Sales: ${Math.round(totalSales).toLocaleString()} RWF).`,
      referenceId: reportId, createdBy: u.id, createdByName: doneBy || u.name, targetRole: 'MANAGER',
    });
    res.status(201).json({ id: reportId });
  });
}));

// Author edits a bar report (allowed unless REVIEWED)
r.patch('/:id', allow('SALES'), h(async (req, res) => {
  const u = req.user!;
  const { reportDate, lines, damages, damagesNote, credits, creditsNote,
    kitchenSales, cashInHand, momoPaid, momoBalance, totalDebit, debtors, expensesNote, submittedBy } = req.body || {};

  const existing = (await q(
    `select status from bar_reports where id=$1 and business_id=$2 and author_id=$3`,
    [req.params.id, u.businessId, u.id])).rows[0];
  if (!existing) throw err(404, 'Report not found');

  if (!Array.isArray(lines) || !lines.length) throw err(400, 'Add at least one item line');

  const totalSales = lines.reduce((sum: number, l: any) => {
    const stockOut = (Number(l.openingStock) + Number(l.addedStock)) - Number(l.closingStock);
    return sum + Math.max(0, stockOut) * Number(l.unitPrice);
  }, 0);

  await tx(async (c) => {
    await c.query(
      `update bar_reports set
         report_date=$1, damages=$2, damages_note=$3, credits=$4, credits_note=$5,
         total_sales=$6, kitchen_sales=$7, cash_in_hand=$8, momo_paid=$9,
         momo_balance=$10, total_debit=$11, debtors=$12, expenses_note=$13,
         submitted_by=coalesce($14, submitted_by)
       where id=$15 and business_id=$16`,
      [reportDate, Number(damages)||0, damagesNote||null, Number(credits)||0, creditsNote||null,
       totalSales, Number(kitchenSales)||0, Number(cashInHand)||0, Number(momoPaid)||0,
       Number(momoBalance)||0, Number(totalDebit)||0, debtors||null, expensesNote||null,
       typeof submittedBy === 'string' && submittedBy.trim() ? submittedBy.trim() : null,
       req.params.id, u.businessId]);

    await c.query(`delete from bar_report_lines where report_id=$1`, [req.params.id]);
    await c.query(
      `delete from stock_movements where business_id=$1 and reference_type='bar_report' and reference_id=$2`,
      [u.businessId, req.params.id]
    );

    const latestId = (await c.query(
      `select id from bar_reports where business_id=$1 order by report_date desc, created_at desc limit 1`,
      [u.businessId]
    )).rows[0]?.id;
    const isLatest = latestId === req.params.id;

    for (const l of lines) {
      const openingStock = Math.max(0, Math.floor(Number(l.openingStock)));
      const addedStock   = Math.max(0, Math.floor(Number(l.addedStock)));
      const closingStock = Math.max(0, Math.floor(Number(l.closingStock)));
      const stockOut     = Math.max(0, (openingStock + addedStock) - closingStock);
      await c.query(
        `insert into bar_report_lines(report_id,item_id,item_name,category,unit_price,opening_stock,added_stock,closing_stock)
         values($1,$2,$3,$4,$5,$6,$7,$8)`,
        [req.params.id, l.itemId||null, l.itemName, l.category,
         Number(l.unitPrice), openingStock, addedStock, closingStock]);

      if (l.itemId) {
        if (isLatest) {
          await c.query(
            `update inventory set
               stocked = greatest(stocked, $1),
               sold    = greatest(0, greatest(stocked, $1) - $1)
             where id=$2 and business_id=$3`,
            [closingStock, l.itemId, u.businessId]
          );
        }
        if (stockOut > 0) {
          await c.query(
            `insert into stock_movements(business_id,inventory_item_id,item_name,movement_type,qty,unit_cost,reference_id,reference_type,notes,created_by)
             values($1,$2,$3,'SOLD',$4,$5,$6,'bar_report',$7,$8)`,
            [u.businessId, l.itemId, l.itemName, stockOut, Number(l.unitPrice), req.params.id, `Bar report ${reportDate || ''}`, u.id]
          );
        }
      }
    }
  });
  res.json({ ok: true });
}));

// Author deletes a bar report (allowed unless REVIEWED)
r.delete('/:id', allow('SALES'), h(async (req, res) => {
  const u = req.user!;
  const existing = (await q(
    `select status from bar_reports where id=$1 and business_id=$2 and author_id=$3`,
    [req.params.id, u.businessId, u.id])).rows[0];
  if (!existing) throw err(404, 'Report not found');
  await tx(async (c) => {
    await c.query(`delete from bar_report_lines where report_id=$1`, [req.params.id]);
    await c.query(`delete from bar_reports where id=$1`, [req.params.id]);
  });
  res.json({ ok: true });
}));

// Manager opens a bar report — mark as opened
r.post('/:id/open', allow('MANAGER'), h(async (req, res) => {
  await q(`update bar_reports set opened_at=coalesce(opened_at,now()) where id=$1 and business_id=$2`,
    [req.params.id, req.user!.businessId]);
  res.json({ ok: true });
}));

// Manager reviews
r.patch('/:id/review', allow('MANAGER'), h(async (req, res) => {
  const { rows, rowCount } = await q(
    `update bar_reports set status='REVIEWED', manager_note=$1, reviewed_at=now()
     where id=$2 and business_id=$3
     returning report_date::text`,
    [req.body?.note || null, req.params.id, req.user!.businessId]);
  if (!rowCount) throw err(404, 'Report not found');
  await notify({ query: q }, {
    businessId: req.user!.businessId, type: 'REPORT_REVIEWED',
    title: 'Bar report reviewed',
    body: `${req.user!.name} reviewed your Bar Stock Control Form (${rows[0].report_date})${req.body?.note ? `: ${req.body.note}` : '.'}`,
    referenceId: req.params.id, createdBy: req.user!.id, createdByName: req.user!.name, targetRole: 'SALES',
  });
  res.json({ ok: true });
}));

export default r;
