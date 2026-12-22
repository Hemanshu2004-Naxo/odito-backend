/**
 * "Fixes waiting for your approval" (fixes started from WordPress), as PLAIN TEXT. Only Odito's own fix names, page paths and
 * links; line breaks and < > are removed from the names people typed (project, first name).
 */
const line = (v, max = 100) => String(v || '').replace(/[\u0000-\u001F\u007F<>]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export function wordPressFixApprovalText({ firstName, projectName, items = [] }) {
  const n = items.length;
  const site = line(projectName) || 'your website';
  return [
    line(firstName) ? `Hi ${line(firstName)},` : 'Hi,',
    '',
    n === 1
      ? `A fix started from WordPress for ${site} is ready. Nothing changes on your site until you approve it.`
      : `${n} fixes started from WordPress for ${site} are ready. Nothing changes on your site until you approve them.`,
    '',
    ...items.flatMap((i) => [`- ${line(i.name)}${i.path ? ` (${line(i.path, 200)})` : ''}`, `  Review: ${i.url}`, '']),
    'Odito',
  ].join('\n');
}

export default wordPressFixApprovalText;
