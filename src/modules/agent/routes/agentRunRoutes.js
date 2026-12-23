import express from 'express';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import { startAuthorFixRunHandler } from '../../author_schema_fix/controller/authorFixEntryController.js';
import { getSchemaTypeCheckHandler, restartSchemaTypeCheckHandler, previewSchemaTypesHandler, applySchemaTypesHandler } from '../../author_schema_fix/controller/schemaTypeCheckController.js';
import { startRunHandler, listRunsHandler, getRunHandler, cancelRunHandler, listConversationsHandler, getConversationHandler } from '../controller/agentRunController.js';

/**
 * AI SEO agent run routes, mounted at /api/projects (same conventions as agentChangeRoutes.js):
 * `auth` per route (never router.use), validateProjectAccess() checks the :projectId owner and refuses a different
 * project id in body/query (400 PROJECT_ID_CONFLICT); handlers use req.projectId only.
 *
 * No per-hour start limit (removed 2026-12-14, owner's call): the runner's plan allowance, daily token cap and
 * concurrency caps still apply.
 */
const router = express.Router();

router.post('/:projectId/agent/runs', auth, validateProjectAccess(), startRunHandler);
// "Fix with AI" on an author & schema issue (On-Page list): creates the fix tasks and opens a chat about them.
router.post('/:projectId/agent/author-fix', auth, validateProjectAccess(), startAuthorFixRunHandler);
// The schema type check of a "Fix with AI" chat: table, before/after, apply. Every write needs the recorded approval.
router.get('/:projectId/agent/schema-type-checks/:checkId', auth, validateProjectAccess(), getSchemaTypeCheckHandler);
router.post('/:projectId/agent/schema-type-checks/:checkId/restart', auth, validateProjectAccess(), restartSchemaTypeCheckHandler);
router.post('/:projectId/agent/schema-type-checks/:checkId/preview', auth, validateProjectAccess(), previewSchemaTypesHandler);
router.post('/:projectId/agent/schema-type-checks/:checkId/apply', auth, validateProjectAccess(), applySchemaTypesHandler);
router.get('/:projectId/agent/runs', auth, validateProjectAccess(), listRunsHandler);
router.get('/:projectId/agent/runs/:runId', auth, validateProjectAccess(), getRunHandler);
router.post('/:projectId/agent/runs/:runId/cancel', auth, validateProjectAccess(), cancelRunHandler);
router.get('/:projectId/agent/conversations', auth, validateProjectAccess(), listConversationsHandler);
router.get('/:projectId/agent/conversations/:conversationId', auth, validateProjectAccess(), getConversationHandler);

export default router;
