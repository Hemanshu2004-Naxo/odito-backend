/**
 * The shape of an agent tool, checked when a tool is registered (a malformed tool fails at startup, not at call time).
 *
 *   name            /^[a-z][a-z0-9_]{2,63}$/  (fits the Anthropic tool-name pattern)
 *   description     written for Claude: what it does, when to use it, what it cannot do (20-1024 chars)
 *   kind            'read' | 'propose' | 'draft'   (only read tools run without a stored human decision later)
 *   risk            'low' | 'medium' | 'high'
 *   requires        connections the project must have for the tool to be listed: 'wordpress' | 'bridge' |
 *                   'search_console' | 'business_profile'
 *   inputSchema     JSON Schema for the Anthropic `input_schema`: type 'object', additionalProperties false,
 *                   and every string property has maxLength
 *   outputFields    whitelist of top-level result fields Claude may see
 *   siteTextFields  result paths whose values are site text (wrapped as untrusted before Claude sees them)
 *   maxResultChars  hard cap on the serialized result
 *   urlFields       optional { [inputField]: 'site' | 'post' | 'image' }: URLs checked to be on the project's site ('image':
 *                   another domain, e.g. a CDN, is refused as IMAGE_NOT_ON_SITE); 'post' also
 *                   resolved to the WordPress post/page (handed to the handler as call.targets[field])
 *   handler(ctx, input, call)  -> plain object; ctx is server-built and frozen, input is already validated,
 *                   call = { urls, targets } from the URL check
 */

export const TOOL_KINDS = Object.freeze(['read', 'propose', 'draft']);
export const TOOL_RISKS = Object.freeze(['low', 'medium', 'high']);
export const TOOL_REQUIREMENTS = Object.freeze(['wordpress', 'bridge', 'search_console', 'business_profile']);
const NAME = /^[a-z][a-z0-9_]{2,63}$/;

export class ToolDefinitionError extends Error {
  constructor(tool, message) { super(`Tool "${tool}": ${message}`); this.name = 'ToolDefinitionError'; }
}

/** Every string anywhere in the schema must be length-capped; objects must not accept unknown properties. */
function assertSchemaNode(tool, node, path) {
  if (!node || typeof node !== 'object') throw new ToolDefinitionError(tool, `schema at ${path} is not an object`);
  const types = Array.isArray(node.type) ? node.type : [node.type];
  if (types.includes('string') && !(Number.isInteger(node.maxLength) && node.maxLength > 0) && !Array.isArray(node.enum)) {
    throw new ToolDefinitionError(tool, `string at ${path} needs maxLength (or enum)`);
  }
  if (types.includes('object')) {
    if (node.additionalProperties !== false) throw new ToolDefinitionError(tool, `object at ${path} must set additionalProperties: false`);
    for (const [k, child] of Object.entries(node.properties || {})) assertSchemaNode(tool, child, `${path}.${k}`);
  }
  if (types.includes('array')) {
    if (!Number.isInteger(node.maxItems)) throw new ToolDefinitionError(tool, `array at ${path} needs maxItems`);
    assertSchemaNode(tool, node.items, `${path}[]`);
  }
  for (const key of ['oneOf', 'anyOf', 'allOf']) for (const [i, child] of (node[key] || []).entries()) {
    // Branches of a combinator only add constraints to the parent object's own properties.
    if (child && typeof child === 'object' && child.properties) for (const [k, c] of Object.entries(child.properties)) assertSchemaNode(tool, c, `${path}.${key}[${i}].${k}`);
  }
}

export function assertToolDefinition(def) {
  const tool = def?.name || '(unnamed)';
  if (!def || typeof def !== 'object') throw new ToolDefinitionError(tool, 'definition must be an object');
  if (!NAME.test(def.name || '')) throw new ToolDefinitionError(tool, 'name must match /^[a-z][a-z0-9_]{2,63}$/');
  if (typeof def.description !== 'string' || def.description.length < 20 || def.description.length > 1024) throw new ToolDefinitionError(tool, 'description must be 20-1024 characters');
  if (!TOOL_KINDS.includes(def.kind)) throw new ToolDefinitionError(tool, `kind must be one of ${TOOL_KINDS.join(', ')}`);
  if (!TOOL_RISKS.includes(def.risk)) throw new ToolDefinitionError(tool, `risk must be one of ${TOOL_RISKS.join(', ')}`);
  if (!Array.isArray(def.requires) || def.requires.some((r) => !TOOL_REQUIREMENTS.includes(r))) throw new ToolDefinitionError(tool, `requires must list only ${TOOL_REQUIREMENTS.join(', ')}`);
  if (def.inputSchema?.type !== 'object') throw new ToolDefinitionError(tool, 'inputSchema must be a JSON Schema of type object');
  assertSchemaNode(tool, def.inputSchema, 'input');
  if (!Array.isArray(def.outputFields) || !def.outputFields.length || def.outputFields.some((f) => typeof f !== 'string')) throw new ToolDefinitionError(tool, 'outputFields must be a non-empty list of field names');
  if (!Array.isArray(def.siteTextFields || [])) throw new ToolDefinitionError(tool, 'siteTextFields must be a list');
  if (!Number.isInteger(def.maxResultChars) || def.maxResultChars < 200 || def.maxResultChars > 50_000) throw new ToolDefinitionError(tool, 'maxResultChars must be an integer between 200 and 50000');
  if (typeof def.handler !== 'function') throw new ToolDefinitionError(tool, 'handler must be a function');
  const urlFields = def.urlFields || {};
  for (const [field, mode] of Object.entries(urlFields)) {
    if (!['site', 'post', 'image'].includes(mode)) throw new ToolDefinitionError(tool, `urlFields.${field} must be 'site', 'post' or 'image'`);
    if (!def.inputSchema.properties?.[field]) throw new ToolDefinitionError(tool, `urlFields.${field} is not an input property`);
    if (mode === 'post' && !def.requires.includes('wordpress') && !def.requires.includes('bridge')) throw new ToolDefinitionError(tool, `urlFields.${field} resolves to a WordPress post, so the tool must require wordpress or bridge`);
  }
  return Object.freeze({
    ...def,
    urlFields: Object.freeze({ ...urlFields }),
    siteTextFields: Object.freeze([...(def.siteTextFields || [])]),
    requires: Object.freeze([...def.requires]),
    outputFields: Object.freeze([...def.outputFields]),
  });
}

export default { assertToolDefinition, TOOL_KINDS, TOOL_RISKS, TOOL_REQUIREMENTS, ToolDefinitionError };
