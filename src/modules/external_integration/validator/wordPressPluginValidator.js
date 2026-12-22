import { body, query, checkExact, param } from 'express-validator';

// ── Odito-dashboard-authenticated routes (JWT) ──────────────────────────

export const projectIdBodyValidator = [
  body('projectId')
    .notEmpty().withMessage('projectId is required')
    .isMongoId().withMessage('projectId must be a valid id'),
];

export const projectIdQueryValidator = [
  query('projectId')
    .notEmpty().withMessage('projectId is required')
    .isMongoId().withMessage('projectId must be a valid id'),
];

// ── Plugin-authenticated / pairing routes (no JWT) ──────────────────────

export const pairPluginValidator = [
  body('token')
    .trim()
    .notEmpty().withMessage('token is required')
    .isLength({ min: 20, max: 200 }).withMessage('token has an unexpected length'),
  body('siteUrl')
    .trim()
    .notEmpty().withMessage('siteUrl is required')
    .isURL({ require_protocol: true }).withMessage('siteUrl must be a valid URL'),
  body('wordpressVersion')
    .optional({ checkFalsy: true }).trim().isLength({ max: 20 }),
  body('pluginVersion')
    .optional({ checkFalsy: true }).trim().isLength({ max: 20 }),
  body('wpUserId')
    .optional({ values: 'null' }).isInt({ min: 1 }).withMessage('wpUserId must be a WordPress user id').toInt(),
];

// POST /signing-key: wpUserId is sent when an administrator clicked "Allow Odito to apply fixes", not on a rotation.
export const signingKeyValidator = [
  body('siteUrl')
    .isString().withMessage('siteUrl is required')
    .trim()
    .isURL({ require_protocol: true, protocols: ['http', 'https'] }).withMessage('siteUrl must be a valid URL'),
  body('wpUserId')
    .optional({ values: 'null' }).isInt({ min: 1 }).withMessage('wpUserId must be a WordPress user id').toInt(),
];

// GET /issues: only `url` and `severity`; any other query key is refused (checkExact), as is a repeated key (an array).
export const issuesQueryValidator = [
  checkExact([
    query('url')
      .optional()
      .isString().withMessage('url must be a single value')
      .trim()
      .isLength({ min: 1, max: 2048 }).withMessage('url must be at most 2048 characters')
      .isURL({ require_protocol: true, protocols: ['http', 'https'] }).withMessage('url must be a full http(s) URL'),
    query('severity')
      .optional()
      .isString().withMessage('severity must be a single value')
      .isIn(['high', 'medium', 'low', 'info']).withMessage('severity must be one of: high, medium, low, info'),
  ], { locations: ['query'], message: 'Only the url and severity query parameters are supported' }),
];

const wpUserRules = () => [
    body('wp_user').optional({ values: 'null' }).isObject().withMessage('wp_user must be an object'),
    body('wp_user.id').optional({ values: 'null' }).isInt({ min: 0 }).withMessage('wp_user.id must be a number').toInt(),
    body('wp_user.name')
      .optional({ values: 'null' })
      .isString().withMessage('wp_user.name must be text')
      .isLength({ max: 250 }).withMessage('wp_user.name is too long'),
];

// POST /fix: which issue, optionally on one page. Unknown keys are refused; wp_user is recorded for information only.
export const startFixValidator = [
  checkExact([
    body('issue_code')
      .isString().withMessage('issue_code is required')
      .matches(/^[a-z0-9_]{1,64}$/).withMessage('issue_code is not valid'),
    body('title')
      .optional({ values: 'null' })
      .isString().withMessage('title must be text')
      .isLength({ max: 300 }).withMessage('title must be at most 300 characters'),
    body('url')
      .optional({ values: 'null' })
      .isString().withMessage('url must be a single value')
      .trim()
      .isLength({ min: 1, max: 2048 }).withMessage('url must be at most 2048 characters')
      .isURL({ require_protocol: true, protocols: ['http', 'https'] }).withMessage('url must be a full http(s) URL'),
    ...wpUserRules(),
  ], { locations: ['body'], message: 'Only issue_code, title, url and wp_user are supported' }),
];

export const fixIdValidator = [
  param('runId').matches(/^[0-9a-f]{24}$/i).withMessage('The fix id is not valid'),
];

// POST /fix/:runId/decision: item and version are sent back exactly as GET /fix/:runId gave them.
export const decideFixValidator = [
  ...fixIdValidator,
  checkExact([
    body('item').isString().withMessage('item is required').matches(/^(suggestion|change|plan)-[0-9a-f]{24}$/).withMessage('item is not valid'),
    body('version').isString().withMessage('version is required').matches(/^[0-9a-f]{32}$/).withMessage('version is not valid'),
    body('decision').isString().withMessage('decision is required').isIn(['apply', 'reject']).withMessage('decision must be apply or reject'),
    ...wpUserRules(),
  ], { locations: ['body'], message: 'Only item, version, decision and wp_user are supported' }),
];

export const heartbeatValidator = [
  body('wordpressVersion')
    .optional({ checkFalsy: true }).trim().isLength({ max: 20 }),
  body('pluginVersion')
    .optional({ checkFalsy: true }).trim().isLength({ max: 20 }),
];

export const formsSyncValidator = [
  body('forms')
    .isArray().withMessage('forms must be an array'),
  body('forms.*.externalId')
    .isString().withMessage('each form requires a string externalId')
    .isLength({ min: 1, max: 200 }),
  body('forms.*.provider')
    .isIn(['contact_form_7', 'divi', 'generic']).withMessage('each form requires a valid provider'),
  body('forms.*.name')
    .optional({ checkFalsy: true }).isString().isLength({ max: 200 }),
  body('forms.*.pageUrl')
    .optional({ checkFalsy: true }).isString().isLength({ max: 2000 }),
  body('forms.*.fields')
    .optional().isArray(),
];
