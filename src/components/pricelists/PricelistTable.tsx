import { useState, useMemo, useEffect } from 'react';
import {
  Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Button,
  Checkbox, Chip, TablePagination, Skeleton, Typography, Box, TableSortLabel, IconButton, Tooltip, Paper, TextField, MenuItem,
  useMediaQuery,
} from '@mui/material';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import EditIcon from '@mui/icons-material/Edit';
import DeleteIcon from '@mui/icons-material/Delete';
import HistoryIcon from '@mui/icons-material/History';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import type { PricelistItem } from '../../types/Pricelist';
import { fmtDate, fmtDateTime } from './pricelistDate';
import { priceAge, type DuplicateInfo } from './categoryGroups';

const AGE_SX = {
  fresh: { bgcolor: '#e6f7f1', color: '#00684a', borderColor: '#b5e5d3' },
  aging: { bgcolor: '#fff4e5', color: '#8a5300', borderColor: '#ffd8a8' },
  old: { bgcolor: '#fdecea', color: '#b71c1c', borderColor: '#f5c2c0' },
  unknown: { bgcolor: 'grey.100', color: 'text.secondary', borderColor: 'grey.300' },
} as const;

/** Price list month with a colour for how old it is: green up to 6 months, amber to 12, red after. */
function AgeChip({ item }: { item: PricelistItem }) {
  const age = priceAge(item.pricelistDate);
  const ago = age.months == null ? '' : age.months === 0 ? 'this month' : `${age.months} month${age.months === 1 ? '' : 's'} old`;
  const title = [item.pricelistName, item.supplier, ago].filter(Boolean).join(' · ');
  return (
    <Tooltip title={title}>
      <Chip label={age.label} size="small" variant="outlined" sx={{ ...AGE_SX[age.tone], height: 20, fontSize: '0.7rem', fontWeight: 600 }} />
    </Tooltip>
  );
}

/** Marks part numbers that are listed more than once, and which entry quotations pick up. */
function DuplicateNote({ info }: { info: DuplicateInfo }) {
  const range = info.lowest === info.highest ? PHP(info.lowest) : `${PHP(info.lowest)} to ${PHP(info.highest)}`;
  const title = `Listed ${info.count} times (${range}). Quotation configurators use the newest dated entry.`;
  return (
    <Tooltip title={title}>
      <Typography
        variant="caption"
        component="div"
        sx={{ fontWeight: 600, whiteSpace: 'nowrap', color: info.isNewest ? 'success.dark' : 'warning.dark', lineHeight: 1.3 }}
      >
        {info.isNewest ? `In use · 1 of ${info.count}` : `Older · 1 of ${info.count}`}
      </Typography>
    </Tooltip>
  );
}

function copyText(text: string) {
  navigator.clipboard?.writeText(text).catch(() => { /* clipboard blocked: nothing to do */ });
}

const PHP = (n: number) => `₱${n.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

interface Props {
  items: PricelistItem[];
  loading: boolean;
  selectable?: boolean;
  /** ids of the currently selected items (selection itself lives in the parent and may span filters) */
  selectedIds?: Set<string>;
  /** toggle a single item in/out of the selection */
  onToggleItem?: (item: PricelistItem) => void;
  /** select (true) or deselect (false) all items on the current page — additive, never wipes off-page selections */
  onTogglePage?: (pageItems: PricelistItem[], select: boolean) => void;
  manageable?: boolean;
  onEdit?: (item: PricelistItem) => void;
  onDelete?: (item: PricelistItem) => void;
  onHistory?: (item: PricelistItem) => void;
  /** true when the parent has active filters — changes the empty-state message */
  hasActiveFilters?: boolean;
  onClearFilters?: () => void;
  /** show the price list month with an age badge (and allow sorting by it) */
  showSource?: boolean;
  /** item id → duplicate part number info, from buildDuplicateIndex over the whole catalog */
  duplicates?: Map<string, DuplicateInfo>;
  /** show a copy button next to each catalog number */
  copyable?: boolean;
  defaultRowsPerPage?: number;
  /** fewer, denser columns: supplier under brand, poles and amps as one rating, unit beside the price, update info in the History tooltip */
  condensed?: boolean;
}

type SortKey = 'catalogNo' | 'description' | 'category' | 'brand' | 'supplier' | 'poles' | 'ampRating' | 'sellingPrice' | 'pricelistDate';
type SortDir = 'asc' | 'desc';

export default function PricelistTable({
  items, loading, selectable = false, selectedIds, onToggleItem, onTogglePage,
  manageable = false, onEdit, onDelete, onHistory, hasActiveFilters = false, onClearFilters,
  showSource = false, duplicates, copyable = false, defaultRowsPerPage = 25, condensed = false,
}: Props) {
  // Portrait phones (< 600 px): items show as cards instead of a wide table.
  const isPhone = useMediaQuery('(max-width:599.95px)');
  const [page, setPage] = useState(0);
  const [rowsPerPage, setRowsPerPage] = useState(defaultRowsPerPage);
  const [sortKey, setSortKey] = useState<SortKey>('catalogNo');
  const [sortDir, setSortDir] = useState<SortDir>('asc');

  // Clamp the page when the result set shrinks (e.g. a filter change) so the table never shows an empty slice
  const maxPage = Math.max(0, Math.ceil(items.length / rowsPerPage) - 1);
  useEffect(() => {
    if (page > maxPage) setPage(0);
  }, [page, maxPage]);

  // Hide breaker-specific columns when nothing in the current result set uses them (e.g. materials/cables)
  // Blank counts as its own group so a mix of named-supplier and compiled (supplier-less) items still shows the column
  const showSupplier = useMemo(() => new Set(items.map((i) => i.supplier || '')).size > 1, [items]);
  const showPoles = useMemo(() => items.some((i) => i.poles != null), [items]);
  const showAmps = useMemo(() => items.some((i) => i.ampRating != null), [items]);
  const showSep = useMemo(() => items.some((i) => i.sepEquivalent), [items]);

  const sorted = useMemo(() => {
    const copy = [...items];
    copy.sort((a, b) => {
      const av = a[sortKey] ?? '';
      const bv = b[sortKey] ?? '';
      if (typeof av === 'number' && typeof bv === 'number') return sortDir === 'asc' ? av - bv : bv - av;
      return sortDir === 'asc' ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
    });
    return copy;
  }, [items, sortKey, sortDir]);

  const paged = sorted.slice(page * rowsPerPage, page * rowsPerPage + rowsPerPage);
  const pageSelectedCount = selectedIds ? paged.filter((i) => selectedIds.has(i.id)).length : 0;
  const allPageSelected = paged.length > 0 && pageSelectedCount === paged.length;

  const handleSort = (key: SortKey) => {
    setSortDir(sortKey === key && sortDir === 'asc' ? 'desc' : 'asc');
    setSortKey(key);
    setPage(0);
  };

  if (loading && !items.length) {
    return (
      <Box sx={{ p: 1 }}>
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} height={40} sx={{ mb: 0.5 }} />
        ))}
      </Box>
    );
  }

  if (!items.length) {
    return (
      <Box sx={{ textAlign: 'center', py: 6 }}>
        <Typography color="text.secondary" sx={{ mb: 1 }}>
          {hasActiveFilters ? 'No items match your search or filters' : 'The catalog is empty'}
        </Typography>
        {hasActiveFilters && onClearFilters && (
          <Button size="small" onClick={onClearFilters}>Clear filters</Button>
        )}
      </Box>
    );
  }

  const sortLabel = (key: SortKey, label: string) => (
    <TableSortLabel active={sortKey === key} direction={sortKey === key ? sortDir : 'asc'} onClick={() => handleSort(key)}>
      {label}
    </TableSortLabel>
  );

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {isPhone ? (
        <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto', p: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
            {selectable && (
              <Tooltip title={allPageSelected ? 'Deselect this page' : 'Select this page'}>
                <Checkbox
                  indeterminate={pageSelectedCount > 0 && !allPageSelected}
                  checked={allPageSelected}
                  onChange={() => onTogglePage?.(paged, !allPageSelected)}
                  size="small"
                />
              </Tooltip>
            )}
            <TextField
              select size="small" label="Sort by" value={sortKey} sx={{ flex: 1 }}
              onChange={(e) => { setSortKey(e.target.value as SortKey); setPage(0); }}
            >
              <MenuItem value="catalogNo">Catalog No.</MenuItem>
              <MenuItem value="description">Description</MenuItem>
              <MenuItem value="category">Category</MenuItem>
              <MenuItem value="brand">Brand</MenuItem>
              {showSupplier && <MenuItem value="supplier">Supplier</MenuItem>}
              <MenuItem value="sellingPrice">Price</MenuItem>
              {showSource && <MenuItem value="pricelistDate">Price list date</MenuItem>}
            </TextField>
            <IconButton onClick={() => { setSortDir((d) => (d === 'asc' ? 'desc' : 'asc')); setPage(0); }} aria-label={sortDir === 'asc' ? 'Ascending' : 'Descending'}>
              {sortDir === 'asc' ? <ArrowUpwardIcon fontSize="small" /> : <ArrowDownwardIcon fontSize="small" />}
            </IconButton>
          </Box>
          {paged.map((item) => {
            const selected = selectedIds?.has(item.id) ?? false;
            const specs = [showPoles && item.poles ? `${item.poles}P` : '', showAmps && item.ampRating != null ? `${item.ampRating}A` : '', item.uom].filter(Boolean).join(' · ');
            return (
              <Paper key={item.id} variant="outlined" sx={{ p: 1, display: 'flex', alignItems: 'flex-start', gap: 0.5, ...(selected ? { bgcolor: 'action.selected' } : {}) }}>
                {selectable && (
                  <Checkbox size="small" sx={{ p: 0.5 }} checked={selected} onChange={() => onToggleItem?.(item)} />
                )}
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 1 }}>
                    <Typography variant="caption" sx={{ fontWeight: 700, fontFamily: 'monospace', overflowWrap: 'anywhere' }}>{item.catalogNo}</Typography>
                    <Box sx={{ textAlign: 'right' }}>
                      <Typography variant="body2" sx={{ fontFamily: 'monospace', fontWeight: 700, whiteSpace: 'nowrap' }}>{PHP(item.sellingPrice)}</Typography>
                      {duplicates?.get(item.id) && <DuplicateNote info={duplicates.get(item.id) as DuplicateInfo} />}
                    </Box>
                  </Box>
                  <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{item.description}</Typography>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', mt: 0.5 }}>
                    <Chip label={item.category} size="small" variant="outlined" />
                    {showSource && <AgeChip item={item} />}
                    {item.brand && <Typography variant="caption" color="text.secondary">{item.brand}</Typography>}
                    {showSupplier && item.supplier && <Typography variant="caption" color="text.secondary">· {item.supplier}</Typography>}
                  </Box>
                  {(specs || (showSep && item.sepEquivalent)) && (
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                      {specs}{showSep && item.sepEquivalent ? `${specs ? ' · ' : ''}SEP: ${item.sepEquivalent}` : ''}
                    </Typography>
                  )}
                  {manageable && (
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.25, mt: 0.25, mx: -0.5 }}>
                      <Typography variant="caption" color="text.secondary" sx={{ pl: 0.5, flex: 1 }}>
                        {fmtDate(item.updatedAt)}{item.updatedBy ? ` · ${item.updatedBy}` : ''}
                      </Typography>
                      <IconButton onClick={() => onHistory?.(item)} aria-label="History"><HistoryIcon fontSize="small" /></IconButton>
                      <IconButton onClick={() => onEdit?.(item)} aria-label="Edit"><EditIcon fontSize="small" /></IconButton>
                      <IconButton color="error" onClick={() => onDelete?.(item)} aria-label="Delete"><DeleteIcon fontSize="small" /></IconButton>
                    </Box>
                  )}
                </Box>
              </Paper>
            );
          })}
        </Box>
      ) : (
      <TableContainer sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        <Table stickyHeader size="small">
          <TableHead>
            <TableRow>
              {selectable && (
                <TableCell padding="checkbox">
                  <Tooltip title={allPageSelected ? 'Deselect this page' : 'Select this page'}>
                    <Checkbox
                      indeterminate={pageSelectedCount > 0 && !allPageSelected}
                      checked={allPageSelected}
                      onChange={() => onTogglePage?.(paged, !allPageSelected)}
                      size="small"
                    />
                  </Tooltip>
                </TableCell>
              )}
              <TableCell sx={{ fontWeight: 600 }}>{sortLabel('catalogNo', 'Catalog No.')}</TableCell>
              <TableCell sx={{ fontWeight: 600 }}>{sortLabel('description', 'Description')}</TableCell>
              {!condensed && <TableCell sx={{ fontWeight: 600 }}>{sortLabel('category', 'Category')}</TableCell>}
              <TableCell sx={{ fontWeight: 600 }}>{sortLabel('brand', condensed && showSupplier ? 'Brand / supplier' : 'Brand')}</TableCell>
              {!condensed && showSupplier && <TableCell sx={{ fontWeight: 600 }}>{sortLabel('supplier', 'Supplier')}</TableCell>}
              {condensed && (showPoles || showAmps) && <TableCell sx={{ fontWeight: 600 }}>{sortLabel(showAmps ? 'ampRating' : 'poles', 'Rating')}</TableCell>}
              {!condensed && showPoles && <TableCell sx={{ fontWeight: 600 }} align="center">{sortLabel('poles', 'Poles')}</TableCell>}
              {!condensed && showAmps && <TableCell sx={{ fontWeight: 600 }} align="center">{sortLabel('ampRating', 'Amps')}</TableCell>}
              {!condensed && <TableCell sx={{ fontWeight: 600 }} align="center">UOM</TableCell>}
              <TableCell sx={{ fontWeight: 600 }} align="right">{sortLabel('sellingPrice', 'Price')}</TableCell>
              {showSource && <TableCell sx={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{sortLabel('pricelistDate', 'Price list')}</TableCell>}
              {showSep && <TableCell sx={{ fontWeight: 600 }}>SEP Equiv.</TableCell>}
              {manageable && !condensed && <TableCell sx={{ fontWeight: 600 }}>Last Updated</TableCell>}
              {manageable && <TableCell sx={{ fontWeight: 600 }} align="right">Actions</TableCell>}
            </TableRow>
          </TableHead>
          <TableBody>
            {paged.map((item) => (
              <TableRow key={item.id} hover selected={selectedIds?.has(item.id)}>
                {selectable && (
                  <TableCell padding="checkbox">
                    <Checkbox
                      checked={selectedIds?.has(item.id) ?? false}
                      onChange={() => onToggleItem?.(item)}
                      size="small"
                    />
                  </TableCell>
                )}
                <TableCell sx={{ fontWeight: 600, whiteSpace: 'nowrap', '&:hover .copy-btn': { opacity: 1 } }}>
                  {item.catalogNo}
                  {copyable && item.catalogNo && (
                    <Tooltip title="Copy catalog no.">
                      <IconButton
                        className="copy-btn"
                        size="small"
                        aria-label={`Copy ${item.catalogNo}`}
                        onClick={() => copyText(item.catalogNo)}
                        sx={{ ml: 0.25, p: 0.25, opacity: 0, transition: 'opacity 120ms', '&:focus-visible': { opacity: 1 } }}
                      >
                        <ContentCopyIcon sx={{ fontSize: 14 }} />
                      </IconButton>
                    </Tooltip>
                  )}
                </TableCell>
                {condensed ? (
                  <TableCell sx={{ minWidth: 220 }}>
                    {item.description}
                    <Chip label={item.category} size="small" variant="outlined" sx={{ display: 'flex', width: 'fit-content', mt: 0.5, height: 18, fontSize: '0.68rem' }} />
                  </TableCell>
                ) : (
                  <>
                    <TableCell>{item.description}</TableCell>
                    <TableCell><Chip label={item.category} size="small" variant="outlined" /></TableCell>
                  </>
                )}
                <TableCell sx={{ whiteSpace: 'nowrap' }}>
                  {item.brand || '—'}
                  {condensed && showSupplier && item.supplier && (
                    <Typography variant="caption" color="text.secondary" component="div" sx={{ lineHeight: 1.3 }}>{item.supplier}</Typography>
                  )}
                </TableCell>
                {condensed && (showPoles || showAmps) && (
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    {[item.poles ? `${item.poles}P` : '', item.ampRating != null ? `${item.ampRating}A` : ''].filter(Boolean).join(' · ') || '—'}
                  </TableCell>
                )}
                {!condensed && showSupplier && (
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <Tooltip title={[item.pricelistName, item.pricelistDate].filter(Boolean).join(' · ')}>
                      <span>{item.supplier || '—'}</span>
                    </Tooltip>
                  </TableCell>
                )}
                {!condensed && showPoles && <TableCell align="center">{item.poles ? `${item.poles}P` : '—'}</TableCell>}
                {!condensed && showAmps && <TableCell align="center">{item.ampRating ?? '—'}</TableCell>}
                {!condensed && <TableCell align="center">{item.uom || '—'}</TableCell>}
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  <Typography variant="body2" sx={{ fontWeight: showSource ? 700 : 400, fontVariantNumeric: 'tabular-nums' }}>
                    {PHP(item.sellingPrice)}
                    {condensed && item.uom && (
                      <Box component="span" sx={{ fontWeight: 400, color: 'text.secondary', fontSize: '0.75rem' }}> / {item.uom}</Box>
                    )}
                  </Typography>
                  {duplicates?.get(item.id) && <DuplicateNote info={duplicates.get(item.id) as DuplicateInfo} />}
                </TableCell>
                {showSource && <TableCell><AgeChip item={item} /></TableCell>}
                {showSep && <TableCell sx={{ color: 'text.secondary', fontSize: '0.85rem' }}>{item.sepEquivalent ?? '—'}</TableCell>}
                {manageable && !condensed && (
                  <TableCell sx={{ whiteSpace: 'nowrap', color: 'text.secondary', fontSize: '0.85rem' }}>
                    <Tooltip title={item.updatedBy ? `${item.updatedBy} · ${fmtDateTime(item.updatedAt)}` : fmtDateTime(item.updatedAt)}>
                      <span>{fmtDate(item.updatedAt)}{item.updatedBy ? ` · ${item.updatedBy}` : ''}</span>
                    </Tooltip>
                  </TableCell>
                )}
                {manageable && (
                  <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                    <Tooltip title={condensed ? `History · updated ${fmtDate(item.updatedAt)}${item.updatedBy ? ` by ${item.updatedBy}` : ''}` : 'History'}>
                      <IconButton size="small" onClick={() => onHistory?.(item)} aria-label="History"><HistoryIcon fontSize="small" /></IconButton>
                    </Tooltip>
                    <Tooltip title="Edit"><IconButton size="small" onClick={() => onEdit?.(item)}><EditIcon fontSize="small" /></IconButton></Tooltip>
                    <Tooltip title="Delete"><IconButton size="small" color="error" onClick={() => onDelete?.(item)}><DeleteIcon fontSize="small" /></IconButton></Tooltip>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      )}
      <TablePagination
        component="div"
        count={items.length}
        page={Math.min(page, maxPage)}
        onPageChange={(_, p) => setPage(p)}
        rowsPerPage={rowsPerPage}
        onRowsPerPageChange={(e) => { setRowsPerPage(parseInt(e.target.value, 10)); setPage(0); }}
        rowsPerPageOptions={[10, 25, 50, 100]}
        sx={{ flexShrink: 0, borderTop: '1px solid', borderColor: 'divider' }}
      />
    </Box>
  );
}
