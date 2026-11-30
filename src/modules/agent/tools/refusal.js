/** A deliberate, explainable refusal of a tool call. `message` is shown to the model: short, fixed, no internals. */
export class ToolRefusal extends Error {
  constructor(code, message, { field = null, retryable = false, details = null } = {}) {
    super(message);
    this.name = 'ToolRefusal';
    this.code = code;
    this.field = field;
    this.retryable = retryable;
    this.details = details;
  }
}

/** Fixed, model-facing messages for refusals that do not carry their own. */
export const REFUSAL_MESSAGES = Object.freeze({
  INVALID_CONTEXT: 'This tool call has no valid project context.',
  UNKNOWN_TOOL: 'There is no tool with that name.',
  INVALID_INPUT: 'The tool input does not match the tool\'s input schema.',
  FORBIDDEN_FIELD: 'Tool input may not set the project, user, site, credentials, approval or status; those come from the server.',
  TOOL_DISABLED: 'This tool is turned off for this project.',
  NOT_AVAILABLE: 'This tool is not available for this project (a required connection or plan feature is missing).',
  TARGET_NOT_ON_SITE: 'That URL is not on this project\'s website.',
  IMAGE_NOT_ON_SITE: 'This image is served from another domain (for example a CDN). Alt-text proposals only support images served from this project\'s own website in this version, so this one must be changed in WordPress by hand.',
  ALREADY_REPLIED: 'This review already has a reply from the business, so no draft was saved.',
  TARGET_NOT_FOUND: 'That URL could not be matched to a page on the connected WordPress site.',
  LIMIT_REACHED: 'A usage limit for agent tools has been reached. Stop and report what you have so far.',
  BRIDGE_REQUIRED: 'Agent changes need a known, recent version of the Odito SEO Bridge plugin on this site. Ask the site owner to install or update it.',
  UPSTREAM_ERROR: 'The tool could not complete because a connected service failed. Try again later or use another tool.',
  // dataset tools
  UNKNOWN_DATASET: 'There is no dataset with that name. Call list_datasets to see the available datasets.',
  UNKNOWN_FIELD: 'That field is not in this dataset\'s catalog. Call list_datasets with the module to see its fields.',
  INVALID_FILTER: 'That filter, sort or metric is not allowed for this field.',
  UNKNOWN_RUN: 'That run does not exist for this project. Leave run out to use the latest run.',
  QUERY_TIMEOUT: 'The query took too long. Add a filter or ask for fewer rows.',
});

export const refusal = (code, message = REFUSAL_MESSAGES[code], extra = {}) => new ToolRefusal(code, message, extra);

export default { ToolRefusal, REFUSAL_MESSAGES, refusal };
