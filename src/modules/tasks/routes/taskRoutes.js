import { handleAuthorPhotoUpload } from '../../author_schema_fix/middleware/authorPhotoUpload.js';
import express from 'express';
import rateLimit from 'express-rate-limit';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import {
  createTask,
  updateTaskStatus,
  getTasks,
  getTaskById,
  getTaskHistory,
  getTaskSummary,
  getActiveTaskUrls,
  deleteTask,
  applyWordPressFix,
  linkTaskRecommendation,
} from '../controller/taskController.js';
import { previewWordPressFix, reverifyWordPressFix, rollbackWordPressFix } from '../controller/taskWordPressSchemaFix.js';
import { listImageAltImages, previewImageAltFix, applyImageAltFix, reverifyImageAltFix, rollbackImageAltFix } from '../controller/taskImageAltFix.js';
import {
  getAuthorSchemaFix, getAuthorSchemaFixes, previewAuthorSchemaFix, approveAuthorSchemaFix, applyAuthorSchemaFix, reverifyAuthorSchemaFix, rollbackAuthorSchemaFix,
  getAuthorProfile, saveAuthorProfile, uploadAuthorPhoto, setAuthorBox,
} from '../controller/taskAuthorSchemaFix.js';

const router = express.Router();

router.use(auth);

// Each request makes a live outbound call to a customer's WordPress site
// (read-before-write + the write itself) — throttled well below what a
// single user clicking "Apply" repeatedly could generate, and far below
// anything a bulk flow (a later phase, not this one) would need, since bulk
// fixes are explicitly routed through the Job system instead of this
// endpoint (see the Phase 4 architecture report).
const wordPressFixReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 90,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again shortly.', code: 'RATE_LIMITED' },
});

const applyWordPressFixLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many WordPress fix attempts. Please try again shortly.', code: 'RATE_LIMITED' },
});

// Reading a fix plan's state while its preview / check runs (polled every few seconds for up to ~4 minutes).
// Database read only, no outbound call: a separate, roomier budget.
const authorFixPollLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests. Please try again shortly.', code: 'RATE_LIMITED' },
});

// projectId travels in query/body on these routes, so ownership can be
// checked up front by the shared middleware. Summary/active-urls must come
// before /:taskId to avoid route collision.
router.get('/summary',      validateProjectAccess(), getTaskSummary);
router.get('/active-urls',  validateProjectAccess(), getActiveTaskUrls);
router.post('/',            validateProjectAccess(), createTask);
router.get('/',              validateProjectAccess(), getTasks);

// :taskId-only routes have no projectId on the request — ownership is
// resolved from the loaded task's own projectId inline (assertTaskOwnership
// in taskController.js), same pattern as VerificationHistoryController.
// Many tasks' newest author-fix plans in one call (the agent's fix cards). Before /:taskId, which would take it as an id.
router.get('/author-schema-fix', authorFixPollLimiter, getAuthorSchemaFixes);
router.get('/:taskId',          getTaskById);
router.get('/:taskId/history',  getTaskHistory);
router.patch('/:taskId/status', updateTaskStatus);
router.patch('/:taskId/link-recommendation', linkTaskRecommendation);
router.post('/:taskId/apply-wordpress', applyWordPressFixLimiter, applyWordPressFix);
// Typed schema fixes (Organization): preview the exact change, re-verify saved + rendered state, roll back safely.
router.get('/:taskId/wordpress-fix/preview', wordPressFixReadLimiter, previewWordPressFix);
// sameAs needs the owner's selected links to plan, so its preview is a POST with the same read-only guarantee.
router.post('/:taskId/wordpress-fix/preview', wordPressFixReadLimiter, previewWordPressFix);
router.post('/:taskId/wordpress-fix/reverify', applyWordPressFixLimiter, reverifyWordPressFix);
router.post('/:taskId/wordpress-fix/rollback', applyWordPressFixLimiter, rollbackWordPressFix);
// Image alt text (WordPress media library), one image at a time: list this task's images, read-only preview, approve + apply,
// re-verify, roll back. The body names an image of THIS task; the attachment is resolved server-side.
router.get('/:taskId/image-alt/images', wordPressFixReadLimiter, listImageAltImages);
router.post('/:taskId/image-alt/preview', wordPressFixReadLimiter, previewImageAltFix);
router.post('/:taskId/image-alt/apply', applyWordPressFixLimiter, applyImageAltFix);
router.post('/:taskId/image-alt/reverify', applyWordPressFixLimiter, reverifyImageAltFix);
router.post('/:taskId/image-alt/rollback', applyWordPressFixLimiter, rollbackImageAltFix);
// Author & Schema Auto-Fix (7 author / schema / heading issues), one page per task. Preview and reverify run a fresh crawl
// in the background (202) and the client polls the GET; the body names a plan, its fingerprint or issue keys, nothing else.
router.get('/:taskId/author-schema-fix', authorFixPollLimiter, getAuthorSchemaFix);
router.post('/:taskId/author-schema-fix/preview', applyWordPressFixLimiter, previewAuthorSchemaFix);
router.post('/:taskId/author-schema-fix/approve', wordPressFixReadLimiter, approveAuthorSchemaFix);
router.post('/:taskId/author-schema-fix/apply', applyWordPressFixLimiter, applyAuthorSchemaFix);
router.post('/:taskId/author-schema-fix/reverify', applyWordPressFixLimiter, reverifyAuthorSchemaFix);
router.post('/:taskId/author-schema-fix/rollback', applyWordPressFixLimiter, rollbackAuthorSchemaFix);
router.get('/:taskId/author-schema-fix/author-profile', wordPressFixReadLimiter, getAuthorProfile);
router.put('/:taskId/author-schema-fix/author-profile', applyWordPressFixLimiter, saveAuthorProfile);
router.post('/:taskId/author-schema-fix/author-photo', applyWordPressFixLimiter, handleAuthorPhotoUpload, uploadAuthorPhoto);
router.put('/:taskId/author-schema-fix/author-box', applyWordPressFixLimiter, setAuthorBox);
router.delete('/:taskId',       deleteTask);

export default router;
