/** "30 Nov – 6 Dec" for a week period in its timezone (same text as the board header). Pure. */
export function weekRangeText(periodStart, periodEnd, timezone = 'UTC') {
  if (!periodStart || !periodEnd) return '';
  const fmt = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: timezone || 'UTC' });
  return `${fmt.format(new Date(periodStart))} – ${fmt.format(new Date(new Date(periodEnd).getTime() - 1))}`;
}

export default { weekRangeText };
