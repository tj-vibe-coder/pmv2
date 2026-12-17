import React, { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Box, Typography, Paper, CircularProgress, Button, Divider } from '@mui/material';
import {
  Login as LoginIcon,
  Logout as LogoutIcon,
  CheckCircle as CheckIcon,
  Error as ErrorIcon,
  AccessTime as ClockIcon,
} from '@mui/icons-material';
import { QRCodeSVG } from 'qrcode.react';
import { useAuth } from '../../contexts/AuthContext';

const NET_PACIFIC_COLORS = { primary: '#2c5aa0' };
const API_BASE = '';

type ClockStatus = 'idle' | 'loading' | 'confirm' | 'clocked_in' | 'clocked_out' | 'already_done' | 'error';
/** What a punch right now would record. */
type ClockAction = 'in' | 'out';
interface TodayEntry { id: string; entryDate: string; timeIn?: string; timeOut?: string }

function formatTime(date: Date): string {
  return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
}

function todayStr(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getLocation(): Promise<{ lat: number; lng: number; accuracy: number } | null> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  });
}

const ClockPage: React.FC = () => {
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  // A scanned QR arrives as ?scan=1. Read it once, then take it out of the
  // address bar so a reload, the back button or the "resume where you were"
  // page can never replay it. Arriving this way only ASKS — the punch itself
  // always needs a tap on the confirm screen below.
  const [arrivedByScan] = useState(() => searchParams.get('scan') === '1');
  const employeeId = user?.id != null ? String(user.id) : '';

  const [status, setStatus] = useState<ClockStatus>(arrivedByScan ? 'loading' : 'idle');
  const [pendingAction, setPendingAction] = useState<ClockAction | null>(null);
  const [resultTime, setResultTime] = useState('');
  const [resultMessage, setResultMessage] = useState('');
  const [location, setLocation] = useState<{ lat: number; lng: number; accuracy: number } | null>(null);

  const clockUrl = `${window.location.origin}/employee/clock?scan=1`;

  useEffect(() => {
    if (!searchParams.has('scan')) return;
    const next = new URLSearchParams(searchParams);
    next.delete('scan');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  /** Today's DTR entry for the signed-in person, or null when there is none yet. */
  const fetchTodayEntry = useCallback(async (): Promise<TodayEntry | null> => {
    const token = localStorage.getItem('netpacific_token');
    const res = await fetch(
      `${API_BASE}/api/dtr?employeeId=${encodeURIComponent(employeeId)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) throw new Error('Failed to fetch DTR');
    const entries = await res.json();
    const today = todayStr();
    const found = Array.isArray(entries)
      ? entries.find((e: { entryDate?: string }) => e && e.entryDate === today)
      : null;
    return (found as TodayEntry | undefined) ?? null;
  }, [employeeId]);

  // Scan arrival: look up what a punch would do and ask. Records nothing.
  const prepareConfirm = useCallback(async () => {
    if (!employeeId) {
      setStatus('error');
      setResultMessage('Not logged in. Please log in and try again.');
      return;
    }
    setStatus('loading');
    try {
      const todayEntry = await fetchTodayEntry();
      if (!todayEntry) {
        setPendingAction('in');
        setStatus('confirm');
      } else if (!todayEntry.timeOut) {
        setPendingAction('out');
        setStatus('confirm');
      } else {
        setStatus('already_done');
        setResultMessage(`In: ${todayEntry.timeIn}  Out: ${todayEntry.timeOut}`);
      }
    } catch (e) {
      setStatus('error');
      setResultMessage(e instanceof Error ? e.message : 'Something went wrong.');
    }
  }, [employeeId, fetchTodayEntry]);

  /**
   * Record the punch. Only ever called from a button tap. `expected` is the
   * action the person just confirmed: if today's record changed in the
   * meantime (so the punch would do something else), ask again instead.
   */
  const doClock = useCallback(async (expected?: ClockAction) => {
    if (!employeeId) {
      setStatus('error');
      setResultMessage('Not logged in. Please log in and try again.');
      return;
    }

    setStatus('loading');
    const token = localStorage.getItem('netpacific_token');
    const today = todayStr();
    const now = new Date();
    const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    const loc = await getLocation();
    if (loc) setLocation(loc);

    try {
      const todayEntry = await fetchTodayEntry();
      const actual: ClockAction | null = !todayEntry ? 'in' : !todayEntry.timeOut ? 'out' : null;
      if (expected && actual && actual !== expected) {
        setPendingAction(actual);
        setStatus('confirm');
        return;
      }

      if (!todayEntry) {
        const body: Record<string, unknown> = {
          employeeId, entryDate: today, timeIn: currentTime, timeOut: '',
          dayType: 'REGULAR', regularHours: 0, overtimeHours: 0, nightDiffHours: 0,
          isAbsent: false, tardinessMinutes: 0, remarks: '',
        };
        if (loc) body.clockInLocation = loc;
        const postRes = await fetch(`${API_BASE}/api/dtr`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        });
        if (!postRes.ok) {
          const err = await postRes.json().catch(() => ({}));
          throw new Error((err as { error?: string }).error || 'Failed to clock in');
        }
        setStatus('clocked_in');
        setResultTime(formatTime(now));
      } else if (!todayEntry.timeOut) {
        const [inH, inM] = (todayEntry.timeIn || '08:00').split(':').map(Number);
        const [outH, outM] = currentTime.split(':').map(Number);
        let diffMin = (outH * 60 + outM) - (inH * 60 + inM);
        if (diffMin < 0) diffMin += 24 * 60;
        const hours = Math.round(diffMin / 30) * 0.5;
        const putBody: Record<string, unknown> = { timeOut: currentTime, regularHours: Math.max(0, hours) };
        if (loc) putBody.clockOutLocation = loc;
        const putRes = await fetch(`${API_BASE}/api/dtr/${todayEntry.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(putBody),
        });
        if (!putRes.ok) throw new Error('Failed to clock out');
        setStatus('clocked_out');
        setResultTime(formatTime(now));
      } else {
        setStatus('already_done');
        setResultMessage(`In: ${todayEntry.timeIn}  Out: ${todayEntry.timeOut}`);
      }
    } catch (e) {
      setStatus('error');
      setResultMessage(e instanceof Error ? e.message : 'Something went wrong.');
    }
  }, [employeeId, fetchTodayEntry]);

  // A scanned link only looks up today's record and asks; see prepareConfirm.
  useEffect(() => {
    if (arrivedByScan) prepareConfirm();
  }, [arrivedByScan, prepareConfirm]);

  const pageBoxSx = { display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: { xs: 'calc(100vh - 140px)', sm: 'calc(100vh - 120px)' }, p: { xs: 1.5, sm: 2 } };

  // --- Confirm screen (scan arrival): nothing is recorded until the tap ---
  if (status === 'confirm' && pendingAction) {
    const isIn = pendingAction === 'in';
    const color = isIn ? '#00b894' : NET_PACIFIC_COLORS.primary;
    return (
      <Box sx={pageBoxSx}>
        <Paper sx={{ p: { xs: 3, sm: 5 }, textAlign: 'center', maxWidth: 400, width: '100%', borderRadius: 3, border: `2px solid ${color}` }}>
          <Box sx={{ mb: 2 }}>
            {isIn ? <LoginIcon sx={{ fontSize: 64, color }} /> : <LogoutIcon sx={{ fontSize: 64, color }} />}
          </Box>
          <Typography variant="h4" sx={{ fontWeight: 700, color, mb: 0.5, fontSize: { xs: '1.75rem', sm: '2.125rem' } }}>
            {isIn ? 'Clock in now?' : 'Clock out now?'}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
            {new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
          </Typography>
          {user && (
            <Typography variant="body1" sx={{ fontWeight: 600, color: NET_PACIFIC_COLORS.primary, mb: 2, fontSize: { xs: '0.95rem', sm: '1rem' } }}>
              {user.full_name || user.username}
            </Typography>
          )}
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            Nothing is recorded until you tap the button.
          </Typography>
          <Button
            variant="contained"
            size="large"
            fullWidth
            startIcon={isIn ? <LoginIcon /> : <LogoutIcon />}
            onClick={() => doClock(pendingAction)}
            sx={{ bgcolor: color, py: 1.5, fontSize: { xs: '0.95rem', sm: '1rem' }, '&:hover': { bgcolor: color, filter: 'brightness(0.92)' } }}
          >
            {isIn ? 'Clock in' : 'Clock out'}
          </Button>
          <Button
            fullWidth
            onClick={() => { setPendingAction(null); setStatus('idle'); }}
            sx={{ mt: 1, color: 'text.secondary' }}
          >
            Cancel
          </Button>
        </Paper>
      </Box>
    );
  }

  // --- Result screen ---
  if (status !== 'idle') {
    const configs: Record<Exclude<ClockStatus, 'idle' | 'confirm'>, { icon: React.ReactNode; color: string; bg: string; title: string }> = {
      loading: { icon: <CircularProgress size={56} />, color: NET_PACIFIC_COLORS.primary, bg: '#e8f0fe', title: 'Processing...' },
      clocked_in: { icon: <LoginIcon sx={{ fontSize: 64, color: '#00b894' }} />, color: '#00b894', bg: '#e6f9f3', title: 'Clocked In' },
      clocked_out: { icon: <LogoutIcon sx={{ fontSize: 64, color: NET_PACIFIC_COLORS.primary }} />, color: NET_PACIFIC_COLORS.primary, bg: '#e8f0fe', title: 'Clocked Out' },
      already_done: { icon: <CheckIcon sx={{ fontSize: 64, color: '#fdcb6e' }} />, color: '#f39c12', bg: '#fef9e7', title: 'Already Recorded' },
      error: { icon: <ErrorIcon sx={{ fontSize: 64, color: '#e74c3c' }} />, color: '#e74c3c', bg: '#fce4ec', title: 'Error' },
    };
    const cfg = configs[status === 'confirm' ? 'loading' : status];
    const subtitle = status === 'clocked_in' ? `Time In: ${resultTime}`
      : status === 'clocked_out' ? `Time Out: ${resultTime}`
      : resultMessage;

    return (
      <Box sx={pageBoxSx}>
        <Paper sx={{ p: { xs: 3, sm: 5 }, textAlign: 'center', maxWidth: 400, width: '100%', borderRadius: 3, bgcolor: cfg.bg, border: `2px solid ${cfg.color}` }}>
          <Box sx={{ mb: 2 }}>{cfg.icon}</Box>
          <Typography variant="h4" sx={{ fontWeight: 700, color: cfg.color, mb: 0.5, fontSize: { xs: '1.75rem', sm: '2.125rem' } }}>{cfg.title}</Typography>
          <Typography variant="h6" sx={{ color: 'text.secondary', mb: 0.5, fontSize: { xs: '1rem', sm: '1.25rem' } }}>{subtitle}</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            {new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
          </Typography>
          {user && (
            <Typography variant="body1" sx={{ fontWeight: 600, color: NET_PACIFIC_COLORS.primary, fontSize: { xs: '0.95rem', sm: '1rem' } }}>
              {user.full_name || user.username}
            </Typography>
          )}
          {location && status !== 'loading' && (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
              {location.lat.toFixed(5)}, {location.lng.toFixed(5)} ({'\u00B1'}{Math.round(location.accuracy)}m)
            </Typography>
          )}
          {(status === 'error' || status === 'already_done') && (
            <Button variant="outlined" onClick={() => setStatus('idle')} sx={{ mt: 2, borderColor: NET_PACIFIC_COLORS.primary, color: NET_PACIFIC_COLORS.primary }}>
              Back
            </Button>
          )}
        </Paper>
      </Box>
    );
  }

  // --- QR display + manual clock ---
  return (
    <Box sx={pageBoxSx}>
      <Paper sx={{ p: { xs: 2.5, sm: 4 }, textAlign: 'center', maxWidth: 400, width: '100%', borderRadius: 3, border: `1px solid #e2e8f0` }}>
        <Typography variant="h5" sx={{ fontWeight: 700, color: NET_PACIFIC_COLORS.primary, mb: 0.5, fontSize: { xs: '1.25rem', sm: '1.5rem' } }}>
          Clock In / Out
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          Scan this QR code to record attendance
        </Typography>

        <Box sx={{ display: 'flex', justifyContent: 'center', mb: 1.5 }}>
          <Box sx={{ p: 1.5, bgcolor: '#fff', borderRadius: 2, border: '2px solid #e2e8f0', display: 'inline-block' }}>
            {/* Drawn in the browser: the link is never sent to an outside QR service. */}
            <QRCodeSVG
              value={clockUrl}
              size={240}
              title="Clock In/Out QR Code"
              style={{ display: 'block', width: '100%', maxWidth: 240, height: 'auto' }}
            />
          </Box>
        </Box>

        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 2, wordBreak: 'break-all', fontSize: '0.65rem' }}>
          {clockUrl}
        </Typography>

        <Divider sx={{ my: 2 }}>or clock manually</Divider>

        <Button
          variant="contained"
          size="large"
          startIcon={<ClockIcon />}
          onClick={() => doClock()}
          sx={{ bgcolor: NET_PACIFIC_COLORS.primary, py: 1.5, fontSize: { xs: '0.9rem', sm: '1rem' } }}
          fullWidth
        >
          Clock In / Out Now
        </Button>

        {user && (
          <Typography variant="body2" sx={{ mt: 1.5, color: 'text.secondary', fontSize: '0.8125rem' }}>
            Logged in as <strong>{user.full_name || user.username}</strong>
          </Typography>
        )}
      </Paper>
    </Box>
  );
};

export default ClockPage;
