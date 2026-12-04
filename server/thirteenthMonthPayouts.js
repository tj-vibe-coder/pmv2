'use strict';

/**
 * 13th-month pay payouts — what was actually paid to each employee for a year.
 *
 * Collection `thirteenth_month_payouts`, one doc per employee per year, id `{year}_{employeeId}`.
 * The amounts on the Payroll → 13th Month Pay tab are recomputed from payslips every time;
 * this record is the fixed figure handed over (used for the 13th-month payslip, BIR 2316 and
 * the DOLE compliance report). Recording again for the same employee/year overwrites it.
 *
 *   GET    /api/payroll/thirteenth-month/payouts?year=2026        payroll roles
 *   PUT    /api/payroll/thirteenth-month/payouts/:year            payroll roles, body { payouts: [...] }
 *   DELETE /api/payroll/thirteenth-month/payouts/:year/:employeeId  superadmin
 */

const express = require('express');

const COLLECTION = 'thirteenth_month_payouts';
const MAX_BATCH = 400;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const round2 = (n) => Math.round(n * 100) / 100;

function parseYear(value) {
  const year = Number(value);
  return Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : null;
}

function cleanText(value, max = 200) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function validEmployeeId(id) {
  return typeof id === 'string' && id.trim() !== '' && id.length <= 200 && !id.includes('/');
}

function optionalAmount(value) {
  const n = Number(value);
  return value !== undefined && value !== null && value !== '' && Number.isFinite(n) && n >= 0 ? round2(n) : null;
}

/**
 * Validate one payout from the request body. Returns { payout } or { error }.
 */
function normalizePayout(raw, year) {
  if (!raw || typeof raw !== 'object') return { error: 'Each payout must be an object' };
  if (!validEmployeeId(raw.employeeId)) return { error: 'Each payout needs an employeeId' };
  const amount = Number(raw.amount);
  if (raw.amount === '' || raw.amount === null || !Number.isFinite(amount) || amount < 0) {
    return { error: `Amount for ${raw.employeeName || raw.employeeId} must be zero or more` };
  }
  if (typeof raw.payDate !== 'string' || !DATE_RE.test(raw.payDate)) {
    return { error: 'Pay date must be YYYY-MM-DD' };
  }
  return {
    payout: {
      year,
      employeeId: raw.employeeId.trim(),
      employeeName: cleanText(raw.employeeName),
      employeeNumber: cleanText(raw.employeeNumber, 50),
      designation: cleanText(raw.designation),
      employeeType: cleanText(raw.employeeType, 20),
      amount: round2(amount),
      computedAmount: optionalAmount(raw.computedAmount),
      basicEarned: optionalAmount(raw.basicEarned),
      estimatedBasic: optionalAmount(raw.estimatedBasic),
      payDate: raw.payDate,
      note: cleanText(raw.note, 500),
    },
  };
}

function createThirteenthMonthPayoutsRouter({ db, requirePayrollAccess }) {
  const router = express.Router();
  const col = () => db.collection(COLLECTION);

  router.get('/api/payroll/thirteenth-month/payouts', async (req, res) => {
    const user = await requirePayrollAccess(req, res); if (!user) return;
    const year = parseYear(req.query.year);
    if (!year) return res.status(400).json({ error: 'year is required' });
    try {
      const snap = await col().where('year', '==', year).get();
      res.json(snap.docs.map((d) => ({ ...d.data(), id: d.id })));
    } catch (err) {
      console.error('GET 13th-month payouts error:', err);
      res.status(500).json({ error: 'Failed to load 13th-month payouts' });
    }
  });

  router.put('/api/payroll/thirteenth-month/payouts/:year', async (req, res) => {
    const user = await requirePayrollAccess(req, res); if (!user) return;
    const year = parseYear(req.params.year);
    if (!year) return res.status(400).json({ error: 'Invalid year' });
    const list = req.body && req.body.payouts;
    if (!Array.isArray(list) || list.length === 0) return res.status(400).json({ error: 'payouts must be a non-empty array' });
    if (list.length > MAX_BATCH) return res.status(400).json({ error: `At most ${MAX_BATCH} payouts at a time` });

    const payouts = [];
    const seen = new Set();
    for (const raw of list) {
      const { payout, error } = normalizePayout(raw, year);
      if (error) return res.status(400).json({ error });
      if (seen.has(payout.employeeId)) return res.status(400).json({ error: `${payout.employeeName || payout.employeeId} is listed twice` });
      seen.add(payout.employeeId);
      payouts.push(payout);
    }

    try {
      const now = new Date().toISOString();
      const recordedBy = user.username || user.id || '';
      const refs = payouts.map((p) => col().doc(`${year}_${p.employeeId}`));
      const existing = await Promise.all(refs.map((ref) => ref.get()));
      const batch = db.batch();
      const saved = payouts.map((p, i) => {
        const prior = existing[i].exists ? existing[i].data() : null;
        const doc = {
          ...p,
          recordedBy,
          recordedAt: now,
          firstRecordedAt: (prior && prior.firstRecordedAt) || now,
        };
        batch.set(refs[i], doc);
        return { ...doc, id: refs[i].id };
      });
      await batch.commit();
      res.json({ payouts: saved });
    } catch (err) {
      console.error('PUT 13th-month payouts error:', err);
      res.status(500).json({ error: 'Failed to save 13th-month payouts' });
    }
  });

  router.delete('/api/payroll/thirteenth-month/payouts/:year/:employeeId', async (req, res) => {
    const user = await requirePayrollAccess(req, res); if (!user) return;
    if (user.role !== 'superadmin') return res.status(403).json({ error: 'Superadmin only' });
    const year = parseYear(req.params.year);
    if (!year || !validEmployeeId(req.params.employeeId)) return res.status(400).json({ error: 'Invalid payout' });
    try {
      const ref = col().doc(`${year}_${req.params.employeeId}`);
      const doc = await ref.get();
      if (!doc.exists) return res.status(404).json({ error: 'Payout not found' });
      await ref.delete();
      res.json({ success: true });
    } catch (err) {
      console.error('DELETE 13th-month payout error:', err);
      res.status(500).json({ error: 'Failed to delete 13th-month payout' });
    }
  });

  return router;
}

module.exports = { createThirteenthMonthPayoutsRouter, normalizePayout, COLLECTION };
