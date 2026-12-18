import express from 'express';
import auth from '../../user/middleware/auth.js';
import { validateProjectAccess } from '../../../middleware/auth.middleware.js';
import {
  getIssueContext,
  batchIssueContext,
  registryCheck,
} from '../controller/issueContextController.js';

const router = express.Router();

// All routes require authentication
router.use(auth);

// GET /issue-context/registry-check/:issueId (must stay above /:projectId/:issueId, which would match it first)
router.get('/registry-check/:issueId', registryCheck);

// GET /issue-context/:projectId/:issueId?pageUrl=...
router.get('/:projectId/:issueId', validateProjectAccess(), getIssueContext);

// POST /issue-context/batch
router.post('/batch', validateProjectAccess(), batchIssueContext);

export default router;
