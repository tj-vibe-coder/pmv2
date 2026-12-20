/** Short peso amounts for cards and chart axes, e.g. ₱16.3K or ₱1.2M. */
const compactPeso = new Intl.NumberFormat('en-PH', {
  style: 'currency',
  currency: 'PHP',
  notation: 'compact',
  maximumFractionDigits: 2,
});
export const formatCompact = (n: number) => compactPeso.format(n || 0);
