/**
 * Pure mapping from one validated issue to the Bridge 1.9.0 writes that apply it ("units"), in the order they
 * run: Person fields per author, then schema overrides of the post, then heading levels. Persons go first so an
 * Article written in the same issue never points at a Person node that is not there yet (rollback runs in reverse).
 *
 *   schema    PUT /schema-overrides/{post}          jsonld.set_type, jsonld.remove_node, jsonld.service_node, schema_evidence.update (article)
 *   person    PUT /person-overrides/{post}/{user}   schema_evidence.update (person), one unit per author
 *   headings  PUT /content-headings/{post}          heading.retag (gutenberg / classic), builder.heading_level (divi)
 *
 * `sources` stay in Odito (the validator traced them); the Bridge receives only what it stores.
 */
const HEADING_OPS = new Set(['heading.retag', 'builder.heading_level']);

function schemaOpForBridge(op) {
  if (op.op === 'jsonld.set_type') return { op: op.op, node_id: op.node_id, from: op.from, to: op.to };
  if (op.op === 'jsonld.remove_node') return { op: op.op, node_id: op.node_id, types: op.types };
  if (op.op === 'jsonld.service_node') return { op: op.op, node_id: op.node_id, page_node_id: op.page_node_id, create: Boolean(op.create), fields: op.fields };
  return { op: op.op, entity: 'article', node_id: op.node_id, match: op.match === 'article_type' ? 'article_type' : 'id', create: Boolean(op.create), fields: op.fields };
}

function headingOpForBridge(op) {
  const base = { text: op.text, from: op.from, to: op.to };
  if (op.adapter === 'gutenberg_heading') return { ...base, locator: { block_path: op.locator.block_path, ...(op.locator.tag_html ? { tag_html: op.locator.tag_html } : {}) } };
  if (op.adapter === 'classic_heading') return { ...base, locator: { offset: op.locator.offset, tag_html: op.locator.tag_html } };
  return base; // divi: located by text + current level
}

/** @returns {{ kind: 'schema'|'person'|'headings', ... }[]} */
export function unitsFor(issue) {
  const ops = (issue?.ops || []);
  const units = [];
  const byAuthor = new Map();
  for (const o of ops.filter((x) => x.op === 'schema_evidence.update' && x.entity === 'person')) {
    const u = byAuthor.get(o.author_user_id) || { kind: 'person', userId: o.author_user_id, nodeId: o.node_id, create: false, fields: {} };
    if (u.nodeId !== o.node_id) throw new Error(`two Person @ids for author ${o.author_user_id} in one issue`);
    u.create = u.create || Boolean(o.create);
    Object.assign(u.fields, o.fields);
    byAuthor.set(o.author_user_id, u);
  }
  units.push(...byAuthor.values());

  const schema = ops.filter((o) => o.op === 'jsonld.set_type' || o.op === 'jsonld.remove_node' || o.op === 'jsonld.service_node' || (o.op === 'schema_evidence.update' && o.entity === 'article'));
  if (schema.length) units.push({ kind: 'schema', issueKey: issue.key, ops: schema.map(schemaOpForBridge) });

  const headings = ops.filter((o) => HEADING_OPS.has(o.op));
  if (headings.length) {
    const adapters = [...new Set(headings.map((o) => o.adapter))];
    if (adapters.length !== 1) throw new Error('heading ops of one issue use more than one adapter');
    units.push({ kind: 'headings', issueKey: issue.key, adapter: adapters[0], ops: headings.map(headingOpForBridge) });
  }
  return units;
}

/** "<h4 class=x>T</h4>" -> "<h3 class=x>T</h3>" (outer tag only, same as the Bridge's retag). */
export function retagHtml(html, from, to) {
  const open = html.replace(new RegExp(`^<h${from}(?=[\\s>])`, 'i'), `<h${to}`);
  const close = `</h${from}>`;
  const at = open.toLowerCase().lastIndexOf(close);
  return at < 0 ? open : `${open.slice(0, at)}</h${to}>${open.slice(at + close.length)}`;
}

/** The inverse of applied heading ops (rollback when the post was edited after Odito's write). */
export const inverseHeadingOps = (ops) => ops.map((o) => ({
  ...o,
  from: o.to,
  to: o.from,
  ...(o.locator?.tag_html ? { locator: { ...o.locator, tag_html: retagHtml(o.locator.tag_html, o.from, o.to) } } : {}),
}));

export default { unitsFor, inverseHeadingOps, retagHtml };
