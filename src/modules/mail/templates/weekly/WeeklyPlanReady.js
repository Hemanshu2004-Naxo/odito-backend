import React from 'react';
import { Text, Link } from '@react-email/components';
// Same shared shell/blocks as the billing and audit templates. See ../billing/BillingLayout.js.
import { BillingLayout, CtaButton } from '../billing/BillingLayout.js';

const e = React.createElement;
const TYPE_LABEL = { auto: 'Odito can apply it for you', diy: 'Do it yourself', dev: 'For your developer' };

/**
 * Weekly Tasks: "your plan for this week is ready". Task TITLES only (user decision 2026-11-30) — no page text,
 * values, rankings or review content. Owner only; the unsubscribe link turns these emails off for this project.
 */
export function WeeklyPlanReady({ firstName, projectName, weekLabel, tasks = [], boardUrl, unsubscribeUrl }) {
  const greeting = firstName ? `Hi ${firstName},` : 'Hi there,';
  const name = projectName || 'your website';
  const list = tasks.slice(0, 8);
  return e(BillingLayout, { title: 'Your SEO tasks for this week', subtitle: weekLabel || '', previewText: `${list.length} tasks for ${name} this week` },
    e(Text, { style: { fontSize: 15, color: '#374151' } }, greeting),
    e(Text, { style: { fontSize: 15, color: '#374151', lineHeight: 1.6 } },
      list.length
        ? `Odito picked ${list.length} task${list.length === 1 ? '' : 's'} for ${name} this week. Nothing changes on your site until you approve it.`
        : `Odito checked ${name} this week and found nothing urgent to do.`),
    ...list.map((t, i) => e(Text, { key: String(i), style: { fontSize: 14, color: '#111827', margin: '6px 0' } },
      `${i + 1}. ${t.title}`, e('span', { style: { color: '#6b7280' } }, t.type && TYPE_LABEL[t.type] ? ` — ${TYPE_LABEL[t.type]}` : ''))),
    boardUrl ? e(CtaButton, { href: boardUrl, label: 'Open this week\'s tasks' }) : null,
    unsubscribeUrl ? e(Text, { style: { fontSize: 12, color: '#9ca3af', marginTop: 24 } },
      'You get this email because Weekly Tasks is on for this project. ',
      e(Link, { href: unsubscribeUrl, style: { color: '#6b7280' } }, 'Unsubscribe from these emails')) : null,
  );
}

export default WeeklyPlanReady;
