import express from 'express';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import { requireWorkerAuth } from '../../../middleware/workerAuth.js';
import {
  rescanPageSpeed,
  getPageSpeedStatus,
  forwardWsEvent,
} from '../controller/pagespeedController.js';

const router = express.Router();

// POST /api/pagespeed/ws-event
// Internal bridge: Python worker → Node.js → Socket.IO clients. Worker secret, not a user session, so it sits above router.use(auth).
router.post('/ws-event', requireWorkerAuth, forwardWsEvent);

// All user-facing routes require authentication
router.use(auth);

// POST /api/pagespeed/rescan/:projectId
// Trigger standalone PageSpeed rescan (no full audit, no credit deduction)
router.post(
  '/rescan/:projectId',
  validateProjectAccess(),
  rescanPageSpeed,
);

// GET /api/pagespeed/status/:projectId
// Poll current scan status + metadata
router.get(
  '/status/:projectId',
  validateProjectAccess(),
  getPageSpeedStatus,
);

export default router;
