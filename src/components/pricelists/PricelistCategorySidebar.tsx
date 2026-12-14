import React from 'react';
import { Box, Chip, List, ListItemButton, ListItemIcon, ListItemText, Paper, Typography, useMediaQuery } from '@mui/material';
import AppsIcon from '@mui/icons-material/Apps';
import BoltIcon from '@mui/icons-material/Bolt';
import SettingsInputComponentIcon from '@mui/icons-material/SettingsInputComponent';
import MemoryIcon from '@mui/icons-material/Memory';
import DesktopWindowsIcon from '@mui/icons-material/DesktopWindows';
import PowerIcon from '@mui/icons-material/Power';
import LanIcon from '@mui/icons-material/Lan';
import ConstructionIcon from '@mui/icons-material/Construction';
import CableIcon from '@mui/icons-material/Cable';
import HardwareIcon from '@mui/icons-material/Hardware';
import CategoryIcon from '@mui/icons-material/Category';
import type { GroupSummary } from './categoryGroups';

const PRIMARY = '#2c5aa0';

const ICONS: Record<string, React.ReactElement> = {
  breakers: <BoltIcon fontSize="small" />,
  contactors: <SettingsInputComponentIcon fontSize="small" />,
  plc: <MemoryIcon fontSize="small" />,
  hmi: <DesktopWindowsIcon fontSize="small" />,
  power: <PowerIcon fontSize="small" />,
  network: <LanIcon fontSize="small" />,
  trays: <ConstructionIcon fontSize="small" />,
  cables: <CableIcon fontSize="small" />,
  accessories: <HardwareIcon fontSize="small" />,
  other: <CategoryIcon fontSize="small" />,
};

interface Props {
  groups: GroupSummary[];
  total: number;
  group: string | null;
  /** the series picked inside the group (null = whole group) */
  series: string | null;
  onSelectGroup: (key: string | null) => void;
  onSelectSeries: (name: string | null) => void;
}

const countSx = { fontSize: '0.75rem', color: 'text.secondary', fontVariantNumeric: 'tabular-nums' } as const;

export default function PricelistCategorySidebar({ groups, total, group, series, onSelectGroup, onSelectSeries }: Props) {
  // Below md the sidebar becomes one scrollable row of chips above the table.
  const compact = useMediaQuery('(max-width:899.95px)');
  const active = groups.find((g) => g.key === group);

  if (compact) {
    return (
      <Box sx={{ mb: 1.5 }}>
        <Box sx={{ display: 'flex', gap: 0.75, overflowX: 'auto', pb: 0.5 }}>
          <Chip
            label={`All (${total})`}
            color={group == null ? 'primary' : 'default'}
            variant={group == null ? 'filled' : 'outlined'}
            onClick={() => onSelectGroup(null)}
          />
          {groups.map((g) => (
            <Chip
              key={g.key}
              icon={ICONS[g.key]}
              label={`${g.label} (${g.count})`}
              color={group === g.key ? 'primary' : 'default'}
              variant={group === g.key ? 'filled' : 'outlined'}
              onClick={() => onSelectGroup(group === g.key ? null : g.key)}
              sx={{ flexShrink: 0 }}
            />
          ))}
        </Box>
        {active && active.series.length > 1 && (
          <Box sx={{ display: 'flex', gap: 0.5, overflowX: 'auto', pt: 0.75 }}>
            {active.series.map((s) => (
              <Chip
                key={s.name}
                size="small"
                label={`${s.name} (${s.count})`}
                variant={series === s.name ? 'filled' : 'outlined'}
                color={series === s.name ? 'primary' : 'default'}
                onClick={() => onSelectSeries(series === s.name ? null : s.name)}
                sx={{ flexShrink: 0 }}
              />
            ))}
          </Box>
        )}
      </Box>
    );
  }

  const selectedSx = {
    '&.Mui-selected': { bgcolor: 'rgba(44, 90, 160, 0.1)', color: PRIMARY, '& .MuiListItemIcon-root': { color: PRIMARY } },
    '&.Mui-selected:hover': { bgcolor: 'rgba(44, 90, 160, 0.16)' },
  };

  return (
    <Paper sx={{ width: 250, flexShrink: 0, borderRadius: 2, overflowY: 'auto', minHeight: 0 }}>
      <Typography variant="overline" sx={{ display: 'block', px: 2, pt: 1.5, color: 'text.secondary', lineHeight: 1.5 }}>
        Categories
      </Typography>
      <List dense sx={{ px: 0.75, pb: 1 }}>
        <ListItemButton selected={group == null} onClick={() => onSelectGroup(null)} sx={{ borderRadius: 1.5, ...selectedSx }}>
          <ListItemIcon sx={{ minWidth: 32 }}><AppsIcon fontSize="small" /></ListItemIcon>
          <ListItemText primary="All items" primaryTypographyProps={{ fontWeight: group == null ? 600 : 400 }} />
          <Typography sx={countSx}>{total}</Typography>
        </ListItemButton>
        {groups.map((g) => {
          const isOpen = group === g.key;
          return (
            <React.Fragment key={g.key}>
              <ListItemButton
                selected={isOpen && series == null}
                onClick={() => onSelectGroup(isOpen && series == null ? null : g.key)}
                sx={{ borderRadius: 1.5, mt: 0.25, ...selectedSx }}
              >
                <ListItemIcon sx={{ minWidth: 32 }}>{ICONS[g.key]}</ListItemIcon>
                <ListItemText primary={g.label} primaryTypographyProps={{ fontWeight: isOpen ? 600 : 400, noWrap: true }} />
                <Typography sx={countSx}>{g.count}</Typography>
              </ListItemButton>
              {isOpen && g.series.length > 1 && g.series.map((s) => (
                <ListItemButton
                  key={s.name}
                  selected={series === s.name}
                  onClick={() => onSelectSeries(series === s.name ? null : s.name)}
                  sx={{ borderRadius: 1.5, pl: 5.5, py: 0.25, ...selectedSx }}
                >
                  <ListItemText primary={s.name} primaryTypographyProps={{ fontSize: '0.8rem', noWrap: true, title: s.name }} />
                  <Typography sx={{ ...countSx, fontSize: '0.7rem' }}>{s.count}</Typography>
                </ListItemButton>
              ))}
            </React.Fragment>
          );
        })}
      </List>
    </Paper>
  );
}
