import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert, Box, Button, Card, CardContent, Checkbox, CircularProgress, Dialog, DialogActions,
  DialogContent, DialogTitle, Grid, IconButton, MenuItem, Paper, Stack, Table, TableBody, TableCell,
  TableContainer, TableHead, TableRow, TextField, Tooltip, Typography, useMediaQuery,
} from '@mui/material';
import DownloadIcon from '@mui/icons-material/Download';
import PaymentsIcon from '@mui/icons-material/Payments';
import ReceiptLongIcon from '@mui/icons-material/ReceiptLong';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import {
  deleteThirteenthMonthPayout, getEmployees, getPayrollRuns, getPayslipsForRun,
  getThirteenthMonthPayouts, saveThirteenthMonthPayouts,
} from '../../utils/firebasePayroll';
import { Employee, Payslip, PayrollRun, ThirteenthMonthPayout } from '../../types/Payroll';
import { computeThirteenthMonth, ThirteenthMonthRow } from '../../utils/thirteenthMonth';
import { NON_TAXABLE } from '../../utils/taxTable';
import { downloadThirteenthMonthPayslips } from '../../utils/thirteenthMonthPayslipPdf';
import { useAuth } from '../../contexts/AuthContext';
import { csvCell } from '../../utils/csv';

const NET_PACIFIC_COLORS = {
  primary: '#2c5aa0',
  secondary: '#1e4a72',
  accent1: '#4f7bc8',
  accent2: '#3c6ba5',
  success: '#00b894',
  warning: '#fdcb6e',
  error: '#e84393',
  info: '#74b9ff',
};

const fmt = (n: number) =>
  new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(n);

const fmtDate = (iso: string) =>
  iso ? new Date(`${iso.slice(0, 10)}T00:00:00`).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';

const todayIso = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local time

const headCell = { fontWeight: 600, fontSize: '0.875rem', whiteSpace: 'nowrap' } as const;
const bodyCell = { fontSize: '0.8rem' } as const;
const primaryButton = { backgroundColor: NET_PACIFIC_COLORS.primary, '&:hover': { backgroundColor: NET_PACIFIC_COLORS.secondary } };
const outlinedButton = { borderColor: NET_PACIFIC_COLORS.primary, color: NET_PACIFIC_COLORS.primary };

/** Difference between the current figure and what was paid; |diff| < ₱1 counts as settled. */
const settleDiff = (row: ThirteenthMonthRow, paid?: ThirteenthMonthPayout) =>
  paid ? Math.round((row.projected - paid.amount) * 100) / 100 : 0;

function payoutFromRow(row: ThirteenthMonthRow, amount: number, payDate: string, note: string) {
  return {
    employeeId: row.employeeId,
    employeeName: row.name,
    employeeNumber: row.employeeNumber,
    designation: row.designation,
    employeeType: row.employeeType,
    amount,
    computedAmount: row.projected,
    basicEarned: Math.round((row.basicEarned + row.remainingBasic) * 100) / 100,
    estimatedBasic: row.remainingBasic,
    payDate,
    note,
  };
}

const ThirteenthMonthPay: React.FC = () => {
  const { user } = useAuth();
  const isSuperadmin = user?.role === 'superadmin';
  const isPhone = useMediaQuery('(max-width:599.95px)');
  const [runs, setRuns] = useState<PayrollRun[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [year, setYear] = useState<number>(new Date().getFullYear());
  const [payslipsByRun, setPayslipsByRun] = useState<Record<string, Payslip[]>>({});
  const [payouts, setPayouts] = useState<Record<string, ThirteenthMonthPayout>>({});
  const [loading, setLoading] = useState(true);
  const [loadingSlips, setLoadingSlips] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pdfBusy, setPdfBusy] = useState(false);

  // Record-payout dialog
  const [dialogOpen, setDialogOpen] = useState(false);
  const [payDate, setPayDate] = useState(todayIso());
  const [note, setNote] = useState('');
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [dialogError, setDialogError] = useState('');
  const [justSaved, setJustSaved] = useState<ThirteenthMonthPayout[]>([]);

  useEffect(() => {
    Promise.all([getPayrollRuns(), getEmployees()])
      .then(([r, e]) => {
        setRuns(r);
        setEmployees(e);
        const years = Array.from(new Set(r.map((x) => Number(String(x.periodEnd).slice(0, 4))).filter(Boolean)));
        const current = new Date().getFullYear();
        if (years.length > 0 && !years.includes(current)) setYear(Math.max(...years));
      })
      .catch(() => setError('Failed to load payroll runs.'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    let cancelled = false;
    setPayouts({});
    getThirteenthMonthPayouts(year)
      .then((list) => { if (!cancelled) setPayouts(Object.fromEntries(list.map((p) => [p.employeeId, p]))); })
      .catch(() => { if (!cancelled) setError('Failed to load recorded payouts.'); });
    return () => { cancelled = true; };
  }, [year]);

  const yearOptions = useMemo(() => {
    const years = new Set(runs.map((r) => Number(String(r.periodEnd).slice(0, 4))).filter(Boolean));
    years.add(year);
    return Array.from(years).sort((a, b) => b - a);
  }, [runs, year]);

  // Payslips are only needed for the approved/paid runs of the chosen year.
  const neededRunIds = useMemo(
    () => runs
      .filter((r) => String(r.periodEnd).startsWith(String(year)) && (r.status === 'APPROVED' || r.status === 'PAID'))
      .map((r) => r.id),
    [runs, year],
  );

  useEffect(() => {
    const missing = neededRunIds.filter((id) => !(id in payslipsByRun));
    if (missing.length === 0) return;
    let cancelled = false;
    setLoadingSlips(true);
    Promise.all(missing.map((id) => getPayslipsForRun(id).then((slips) => [id, slips] as const)))
      .then((pairs) => {
        if (cancelled) return;
        setPayslipsByRun((prev) => ({ ...prev, ...Object.fromEntries(pairs) }));
      })
      .catch(() => { if (!cancelled) setError('Failed to load payslips.'); })
      .finally(() => { if (!cancelled) setLoadingSlips(false); });
    return () => { cancelled = true; };
  }, [neededRunIds, payslipsByRun]);

  const summary = useMemo(
    () => computeThirteenthMonth(year, runs, payslipsByRun, employees, todayIso()),
    [year, runs, payslipsByRun, employees],
  );
  const { rows } = summary;
  const anyTaxable = rows.some((r) => r.taxableExcess > 0);
  const paidList = rows.map((r) => payouts[r.employeeId]).filter(Boolean) as ThirteenthMonthPayout[];
  const totalPaid = paidList.reduce((s, p) => s + p.amount, 0);

  const exportCSV = () => {
    const headers = ['Employee', 'Employee No.', 'Designation', 'Type', 'Status', 'Payslips', 'Basic Salary Earned', '13th Month To Date', 'Est. Full Year', 'Taxable Excess', 'Amount Paid', 'Pay Date'];
    // Quotes/escapes and guards against spreadsheet formula injection.
    const esc = csvCell;
    const lines = rows.map((r) => {
      const paid = payouts[r.employeeId];
      return [
        esc(r.name), esc(r.employeeNumber), esc(r.designation), esc(r.employeeType), r.isActive ? 'Active' : 'Inactive', String(r.payslipCount),
        r.basicEarned.toFixed(2), r.earnedToDate.toFixed(2), r.projected.toFixed(2), r.taxableExcess.toFixed(2),
        paid ? paid.amount.toFixed(2) : '', paid ? esc(paid.payDate) : '',
      ];
    });
    const csv = [headers, ...lines].map((l) => l.join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = `13th-month-${year}.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  const downloadSlips = async (list: ThirteenthMonthPayout[], fileName: string) => {
    if (list.length === 0) return;
    setPdfBusy(true);
    try {
      await downloadThirteenthMonthPayslips(list, fileName);
    } catch {
      setError('Could not make the payslip PDF.');
    } finally {
      setPdfBusy(false);
    }
  };

  const slipFileName = (p: ThirteenthMonthPayout) =>
    `13th_Month_Payslip_${year}_${(p.employeeName || p.employeeId).replace(/[^A-Za-z0-9]+/g, '_')}.pdf`;

  const openDialog = () => {
    const initial: Record<string, string> = {};
    rows.forEach((r) => {
      const paid = payouts[r.employeeId];
      initial[r.employeeId] = (paid ? paid.amount : r.projected).toFixed(2);
    });
    setAmounts(initial);
    // Everyone not yet paid is ticked; already-paid people can be ticked to correct their record.
    setSelected(rows.filter((r) => !payouts[r.employeeId]).map((r) => r.employeeId));
    const firstPaid = paidList[0];
    setPayDate(firstPaid ? firstPaid.payDate : todayIso());
    setNote('');
    setDialogError('');
    setJustSaved([]);
    setDialogOpen(true);
  };

  const toggle = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const savePayouts = async () => {
    setDialogError('');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(payDate)) { setDialogError('Pick a pay date.'); return; }
    const chosen = rows.filter((r) => selected.includes(r.employeeId));
    if (chosen.length === 0) { setDialogError('Tick at least one employee.'); return; }
    const list = [];
    for (const r of chosen) {
      const raw = (amounts[r.employeeId] ?? '').replace(/,/g, '').trim();
      const amount = Number(raw);
      if (raw === '' || !Number.isFinite(amount) || amount < 0) {
        setDialogError(`Enter a valid amount for ${r.name}.`);
        return;
      }
      list.push(payoutFromRow(r, Math.round(amount * 100) / 100, payDate, note.trim()));
    }
    setSaving(true);
    try {
      const saved = await saveThirteenthMonthPayouts(year, list);
      setPayouts((prev) => ({ ...prev, ...Object.fromEntries(saved.map((p) => [p.employeeId, p])) }));
      setJustSaved(saved);
    } catch (e) {
      setDialogError(e instanceof Error ? e.message : 'Failed to save.');
    } finally {
      setSaving(false);
    }
  };

  const removePayout = async (p: ThirteenthMonthPayout) => {
    if (!window.confirm(`Remove the recorded 13th-month payout for ${p.employeeName}? Use this only if it was recorded by mistake.`)) return;
    try {
      await deleteThirteenthMonthPayout(year, p.employeeId);
      setPayouts((prev) => {
        const next = { ...prev };
        delete next[p.employeeId];
        return next;
      });
      setNotice(`Removed the payout for ${p.employeeName}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to remove payout.');
    }
  };

  if (loading) return <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress /></Box>;

  const busy = loadingSlips && neededRunIds.some((id) => !(id in payslipsByRun));
  const figureLabel = summary.projected ? 'Est. Full Year' : 'Full Year';
  const allSelected = rows.length > 0 && selected.length === rows.length;

  const paidCell = (r: ThirteenthMonthRow) => {
    const paid = payouts[r.employeeId];
    if (!paid) return <Typography variant="caption" color="text.secondary">Not yet</Typography>;
    const diff = settleDiff(r, paid);
    return (
      <Box>
        <Box sx={{ fontWeight: 600 }}>{fmt(paid.amount)}</Box>
        <Box sx={{ color: 'text.secondary', fontSize: '0.72rem' }}>{fmtDate(paid.payDate)}</Box>
        {Math.abs(diff) >= 1 && (
          <Tooltip title={`Difference between the current ${summary.projected ? 'estimate' : 'full-year figure'} and what was paid`}>
            <Box sx={{ color: diff > 0 ? 'warning.dark' : 'error.main', fontSize: '0.72rem' }}>
              {diff > 0 ? `${fmt(diff)} still due` : `${fmt(-diff)} over`}
            </Box>
          </Tooltip>
        )}
      </Box>
    );
  };

  const rowActions = (paid?: ThirteenthMonthPayout) => paid && (
    <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 0.5 }}>
      <Tooltip title="Download payslip (PDF)">
        <span>
          <IconButton size="small" disabled={pdfBusy} onClick={() => downloadSlips([paid], slipFileName(paid))} aria-label={`Payslip for ${paid.employeeName}`}>
            <ReceiptLongIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
      {isSuperadmin && (
        <Tooltip title="Remove recorded payout">
          <IconButton size="small" onClick={() => removePayout(paid)} aria-label={`Remove payout for ${paid.employeeName}`}>
            <DeleteOutlineIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      )}
    </Box>
  );

  return (
    <Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1.5, flexWrap: 'wrap', columnGap: 2, rowGap: 1 }}>
        <Typography variant="h6" sx={{ fontSize: '1.1rem', fontWeight: 600, color: NET_PACIFIC_COLORS.primary }}>
          13th Month Pay
        </Typography>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          <TextField select size="small" label="Year" value={year} onChange={(e) => setYear(Number(e.target.value))} sx={{ minWidth: 110 }}>
            {yearOptions.map((y) => <MenuItem key={y} value={y}>{y}</MenuItem>)}
          </TextField>
          <Button variant="outlined" size="small" startIcon={<DownloadIcon />} onClick={exportCSV} disabled={rows.length === 0} sx={outlinedButton}>
            Export CSV
          </Button>
        </Box>
      </Box>

      {error && <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setError('')}>{error}</Alert>}
      {notice && <Alert severity="success" sx={{ mb: 1.5 }} onClose={() => setNotice('')}>{notice}</Alert>}

      <Grid container spacing={1.5} sx={{ mb: 2 }}>
        <Grid size={{ xs: 6, sm: 3 }}>
          <Card sx={{ background: `linear-gradient(135deg, ${NET_PACIFIC_COLORS.primary} 0%, ${NET_PACIFIC_COLORS.accent1} 100%)`, color: 'white', height: '100%' }}>
            <CardContent sx={{ p: 2 }}>
              <Typography variant="body2" sx={{ mb: 0.5, opacity: 0.9 }}>Earned to Date</Typography>
              <Typography variant="h5" component="div" sx={{ fontWeight: 700, lineHeight: 1.1 }}>{fmt(summary.totalEarnedToDate)}</Typography>
              <Typography variant="caption" sx={{ opacity: 0.8 }}>
                {summary.coveredThrough ? `through ${fmtDate(summary.coveredThrough)}` : 'no approved runs yet'}
              </Typography>
            </CardContent>
          </Card>
        </Grid>
        <Grid size={{ xs: 6, sm: 3 }}>
          <Card sx={{ background: `linear-gradient(135deg, ${NET_PACIFIC_COLORS.info} 0%, #a29bfe 100%)`, color: 'white', height: '100%' }}>
            <CardContent sx={{ p: 2 }}>
              <Typography variant="body2" sx={{ mb: 0.5, opacity: 0.9 }}>{figureLabel}</Typography>
              <Typography variant="h5" component="div" sx={{ fontWeight: 700, lineHeight: 1.1 }}>{fmt(summary.totalProjected)}</Typography>
              <Typography variant="caption" sx={{ opacity: 0.8 }}>{summary.projected ? 'estimated to Dec 31' : `total for ${year}`}</Typography>
            </CardContent>
          </Card>
        </Grid>
        <Grid size={{ xs: 6, sm: 3 }}>
          <Card sx={{ background: `linear-gradient(135deg, ${NET_PACIFIC_COLORS.success} 0%, #55efc4 100%)`, color: 'white', height: '100%' }}>
            <CardContent sx={{ p: 2 }}>
              <Typography variant="body2" sx={{ mb: 0.5, opacity: 0.9 }}>Paid</Typography>
              <Typography variant="h5" component="div" sx={{ fontWeight: 700, lineHeight: 1.1 }}>{fmt(totalPaid)}</Typography>
              <Typography variant="caption" sx={{ opacity: 0.8 }}>{paidList.length} of {rows.length} employees</Typography>
            </CardContent>
          </Card>
        </Grid>
        <Grid size={{ xs: 6, sm: 3 }}>
          <Card sx={{ background: `linear-gradient(135deg, ${NET_PACIFIC_COLORS.warning} 0%, #ffeaa7 100%)`, color: '#2d3436', height: '100%' }}>
            <CardContent sx={{ p: 2 }}>
              <Typography variant="body2" sx={{ mb: 0.5, opacity: 0.9 }}>Not Yet Paid</Typography>
              <Typography variant="h5" component="div" sx={{ fontWeight: 700, lineHeight: 1.1 }}>{rows.length - paidList.length}</Typography>
              <Typography variant="caption" sx={{ opacity: 0.8 }}>due on or before Dec 24</Typography>
            </CardContent>
          </Card>
        </Grid>
      </Grid>

      <Alert severity="info" sx={{ mb: 1.5 }}>
        13th month pay = basic salary earned in {year} ÷ 12 (overtime, holiday premiums, night differential and
        allowances are not included; tardiness is taken off). It must be paid on or before December 24.
        {summary.projected && ' "Est. full year" assumes each active employee keeps earning at the same rate until December 31.'}
        {summary.draftRuns > 0 && ` ${summary.draftRuns} draft run${summary.draftRuns === 1 ? ' is' : 's are'} not counted until approved.`}
      </Alert>
      {anyTaxable && (
        <Alert severity="warning" sx={{ mb: 1.5 }}>
          Some employees go over the {fmt(NON_TAXABLE.thirteenthMonthAnnual)} tax-exempt ceiling. The amount above it is
          taxable and should be added to their withholding.
        </Alert>
      )}

      <Paper sx={{ width: '100%', overflow: 'hidden', borderRadius: 2 }}>
        <Box sx={{ p: 1.5, display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #e0e0e0', flexWrap: 'wrap', columnGap: 2, rowGap: 1 }}>
          <Typography variant="h6" sx={{ fontSize: '1.1rem', fontWeight: 600 }}>
            Per Employee ({rows.length})
          </Typography>
          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
            <Button
              variant="outlined" size="small" startIcon={<ReceiptLongIcon />} sx={outlinedButton}
              disabled={paidList.length === 0 || pdfBusy}
              onClick={() => downloadSlips(paidList, `13th_Month_Payslips_${year}.pdf`)}
            >
              {pdfBusy ? 'Making PDF…' : 'All Payslips'}
            </Button>
            <Button variant="contained" size="small" startIcon={<PaymentsIcon />} sx={primaryButton} disabled={rows.length === 0 || busy} onClick={openDialog}>
              Record Payout
            </Button>
          </Stack>
        </Box>

        {busy ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}><CircularProgress size={28} /></Box>
        ) : rows.length === 0 ? (
          <Typography variant="body2" color="text.secondary" sx={{ py: 4, textAlign: 'center' }}>
            No approved or paid payroll runs in {year}.
          </Typography>
        ) : isPhone ? (
          <Box sx={{ p: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
            {rows.map((r) => (
              <Paper key={r.employeeId} variant="outlined" sx={{ p: 1.25 }}>
                <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 1 }}>
                  <Typography variant="body2" sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>{r.name}</Typography>
                  <Typography variant="caption" color={r.isActive ? 'text.secondary' : 'error'}>{r.isActive ? r.employeeType : 'Inactive'}</Typography>
                </Box>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{r.designation || '—'}</Typography>
                <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1, mt: 0.75 }}>
                  <Box>
                    <Typography variant="caption" color="text.secondary">To date</Typography>
                    <Typography variant="body2" sx={{ fontWeight: 600 }}>{fmt(r.earnedToDate)}</Typography>
                  </Box>
                  <Box>
                    <Typography variant="caption" color="text.secondary">{summary.projected ? 'Est. full year' : 'Full year'}</Typography>
                    <Typography variant="body2" sx={{ fontWeight: 700, color: NET_PACIFIC_COLORS.primary }}>{fmt(r.projected)}</Typography>
                    {r.taxableExcess > 0 && (
                      <Typography variant="caption" color="error" sx={{ display: 'block' }}>Taxable excess {fmt(r.taxableExcess)}</Typography>
                    )}
                  </Box>
                  <Box sx={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1 }}>
                    <Box sx={{ fontSize: '0.8rem' }}>
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>Paid</Typography>
                      {paidCell(r)}
                    </Box>
                    {rowActions(payouts[r.employeeId])}
                  </Box>
                </Box>
              </Paper>
            ))}
            <Paper variant="outlined" sx={{ p: 1.25, bgcolor: NET_PACIFIC_COLORS.primary, color: 'white' }}>
              <Box sx={{ display: 'flex', justifyContent: 'space-between' }}>
                <Typography variant="body2" sx={{ fontWeight: 700 }}>TOTAL</Typography>
                <Typography variant="body2" sx={{ fontWeight: 700 }}>{fmt(summary.totalProjected)}</Typography>
              </Box>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', opacity: 0.9 }}>
                <Typography variant="caption">Paid</Typography>
                <Typography variant="caption">{fmt(totalPaid)}</Typography>
              </Box>
            </Paper>
          </Box>
        ) : (
          <TableContainer sx={{ maxHeight: 'calc(100vh - 480px)', minHeight: 300 }}>
            <Table stickyHeader size="small">
              <TableHead>
                <TableRow>
                  <TableCell sx={headCell}>Employee</TableCell>
                  <TableCell sx={headCell}>Type</TableCell>
                  <TableCell sx={headCell} align="right">Payslips</TableCell>
                  <TableCell sx={headCell} align="right">Basic Salary Earned</TableCell>
                  <TableCell sx={headCell} align="right">13th Month To Date</TableCell>
                  <TableCell sx={headCell} align="right">{figureLabel}</TableCell>
                  {anyTaxable && <TableCell sx={headCell} align="right">Taxable Excess</TableCell>}
                  <TableCell sx={headCell} align="right">Paid</TableCell>
                  <TableCell sx={headCell} />
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.employeeId} hover sx={{ '&:nth-of-type(odd)': { backgroundColor: 'rgba(0,0,0,0.02)' } }}>
                    <TableCell sx={bodyCell}>
                      <Box sx={{ fontWeight: 600 }}>{r.name}</Box>
                      <Box sx={{ color: 'text.secondary', fontSize: '0.75rem' }}>
                        {r.designation || '—'}{!r.isActive && <Box component="span" sx={{ color: 'error.main' }}> · Inactive</Box>}
                      </Box>
                    </TableCell>
                    <TableCell sx={bodyCell}>{r.employeeType || '—'}</TableCell>
                    <TableCell sx={bodyCell} align="right">{r.payslipCount}</TableCell>
                    <TableCell sx={bodyCell} align="right">{fmt(r.basicEarned)}</TableCell>
                    <TableCell sx={{ ...bodyCell, fontWeight: 600 }} align="right">{fmt(r.earnedToDate)}</TableCell>
                    <TableCell sx={{ ...bodyCell, fontWeight: 700, color: NET_PACIFIC_COLORS.primary }} align="right">{fmt(r.projected)}</TableCell>
                    {anyTaxable && (
                      <TableCell sx={{ ...bodyCell, color: r.taxableExcess > 0 ? 'error.main' : undefined }} align="right">
                        {r.taxableExcess > 0 ? fmt(r.taxableExcess) : '—'}
                      </TableCell>
                    )}
                    <TableCell sx={bodyCell} align="right">{paidCell(r)}</TableCell>
                    <TableCell sx={{ ...bodyCell, width: 1, whiteSpace: 'nowrap' }}>{rowActions(payouts[r.employeeId])}</TableCell>
                  </TableRow>
                ))}
                <TableRow sx={{ backgroundColor: NET_PACIFIC_COLORS.primary }}>
                  <TableCell sx={{ color: 'white', fontWeight: 700, fontSize: '0.8rem' }} colSpan={3}>TOTAL</TableCell>
                  <TableCell sx={{ color: 'white', fontWeight: 700, fontSize: '0.8rem' }} align="right">
                    {fmt(rows.reduce((s, r) => s + r.basicEarned, 0))}
                  </TableCell>
                  <TableCell sx={{ color: 'white', fontWeight: 700, fontSize: '0.8rem' }} align="right">{fmt(summary.totalEarnedToDate)}</TableCell>
                  <TableCell sx={{ color: 'white', fontWeight: 700, fontSize: '0.8rem' }} align="right">{fmt(summary.totalProjected)}</TableCell>
                  {anyTaxable && (
                    <TableCell sx={{ color: 'white', fontWeight: 700, fontSize: '0.8rem' }} align="right">
                      {fmt(rows.reduce((s, r) => s + r.taxableExcess, 0))}
                    </TableCell>
                  )}
                  <TableCell sx={{ color: 'white', fontWeight: 700, fontSize: '0.8rem' }} align="right">{fmt(totalPaid)}</TableCell>
                  <TableCell />
                </TableRow>
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Paper>

      <Dialog open={dialogOpen} onClose={() => !saving && setDialogOpen(false)} maxWidth="md" fullWidth fullScreen={isPhone}>
        <DialogTitle sx={{ fontWeight: 600 }}>Record 13th Month Payout — {year}</DialogTitle>
        <DialogContent>
          {justSaved.length > 0 ? (
            <Stack spacing={2} sx={{ mt: 1 }}>
              {dialogError && <Alert severity="error">{dialogError}</Alert>}
              <Alert severity="success">
                Saved {justSaved.length} payout{justSaved.length === 1 ? '' : 's'} totalling {fmt(justSaved.reduce((s, p) => s + p.amount, 0))}.
              </Alert>
              <Typography variant="body2">
                Download the payslips, print them, and have each employee sign the company's copy (the bottom half).
              </Typography>
            </Stack>
          ) : (
            <Stack spacing={2} sx={{ mt: 1 }}>
              {dialogError && <Alert severity="error">{dialogError}</Alert>}
              <Typography variant="body2" color="text.secondary">
                Amounts start at the {summary.projected ? 'estimated full-year' : 'full-year'} figure — change any of them to what
                was actually handed over. Recording an employee again replaces their earlier record.
              </Typography>
              <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap' }}>
                <TextField
                  label="Pay date" type="date" size="small" value={payDate}
                  onChange={(e) => setPayDate(e.target.value)} InputLabelProps={{ shrink: true }}
                  sx={{ minWidth: { xs: '100%', sm: 180 } }}
                />
                <TextField
                  label="Note (optional, printed on the payslip)" size="small" value={note}
                  onChange={(e) => setNote(e.target.value)} inputProps={{ maxLength: 200 }}
                  sx={{ flex: 1, minWidth: { xs: '100%', sm: 260 } }}
                />
              </Box>
              <TableContainer sx={{ maxHeight: isPhone ? 'none' : 420, border: '1px solid #e0e0e0', borderRadius: 1 }}>
                <Table stickyHeader size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell padding="checkbox">
                        <Checkbox
                          size="small"
                          checked={allSelected}
                          indeterminate={selected.length > 0 && !allSelected}
                          onChange={() => setSelected(allSelected ? [] : rows.map((r) => r.employeeId))}
                          inputProps={{ 'aria-label': 'Select all employees' }}
                        />
                      </TableCell>
                      <TableCell sx={headCell}>Employee</TableCell>
                      {!isPhone && <TableCell sx={headCell} align="right">{figureLabel}</TableCell>}
                      <TableCell sx={headCell} align="right">Amount Paid</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {rows.map((r) => {
                      const paid = payouts[r.employeeId];
                      const checked = selected.includes(r.employeeId);
                      return (
                        <TableRow key={r.employeeId} hover>
                          <TableCell padding="checkbox">
                            <Checkbox size="small" checked={checked} onChange={() => toggle(r.employeeId)} inputProps={{ 'aria-label': `Include ${r.name}` }} />
                          </TableCell>
                          <TableCell sx={bodyCell}>
                            <Box sx={{ fontWeight: 600 }}>{r.name}</Box>
                            {isPhone && <Box sx={{ color: 'text.secondary', fontSize: '0.72rem' }}>{figureLabel}: {fmt(r.projected)}</Box>}
                            {paid && (
                              <Box sx={{ color: 'success.dark', fontSize: '0.72rem' }}>
                                Already recorded: {fmt(paid.amount)} on {fmtDate(paid.payDate)}
                              </Box>
                            )}
                          </TableCell>
                          {!isPhone && <TableCell sx={bodyCell} align="right">{fmt(r.projected)}</TableCell>}
                          <TableCell sx={bodyCell} align="right">
                            <TextField
                              size="small" value={amounts[r.employeeId] ?? ''} disabled={!checked}
                              onChange={(e) => setAmounts((prev) => ({ ...prev, [r.employeeId]: e.target.value }))}
                              inputProps={{ inputMode: 'decimal', style: { textAlign: 'right' }, 'aria-label': `Amount paid to ${r.name}` }}
                              sx={{ width: { xs: 120, sm: 150 } }}
                            />
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </TableContainer>
            </Stack>
          )}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          {justSaved.length > 0 ? (
            <>
              <Button onClick={() => setDialogOpen(false)}>Close</Button>
              <Button
                variant="contained" startIcon={<ReceiptLongIcon />} sx={primaryButton} disabled={pdfBusy}
                onClick={() => downloadSlips(justSaved, justSaved.length === 1 ? slipFileName(justSaved[0]) : `13th_Month_Payslips_${year}.pdf`)}
              >
                {pdfBusy ? 'Making PDF…' : `Download Payslip${justSaved.length === 1 ? '' : 's'}`}
              </Button>
            </>
          ) : (
            <>
              <Button onClick={() => setDialogOpen(false)} disabled={saving}>Cancel</Button>
              <Button variant="contained" sx={primaryButton} onClick={savePayouts} disabled={saving || selected.length === 0}>
                {saving ? 'Saving…' : `Save ${selected.length} Payout${selected.length === 1 ? '' : 's'}`}
              </Button>
            </>
          )}
        </DialogActions>
      </Dialog>
    </Box>
  );
};

export default ThirteenthMonthPay;
