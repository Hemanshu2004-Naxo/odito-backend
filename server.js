import dotenv from 'dotenv'

import path from 'path'

import { fileURLToPath } from 'url'

import { validateEnvironment, logConfiguration } from './src/config/env.js'



dotenv.config()



// Validate environment at startup

try {

  const validation = validateEnvironment();

  if (validation.isValid) {

    console.log('✅ Environment validation passed');

  } else {

    console.warn('⚠️ Environment validation warnings:', validation.missing);

  }

  

  // Log configuration (without secrets)

  logConfiguration();

} catch (error) {

  console.error('❌ Environment validation failed:', error.message);

  if (process.env.NODE_ENV === 'production') {

    process.exit(1);

  } else {

    console.warn('⚠️ Continuing in development mode...');

  }

}



const __filename = fileURLToPath(import.meta.url)

const __dirname = path.dirname(__filename)



import express from 'express';

import cors from 'cors';

import helmet from 'helmet';

import { createServer } from 'http';

import { Server } from 'socket.io';

import 'express-async-errors';

import fs from 'fs';

import connectDB from './src/config/database.js';

import routes from './src/routes/index.js';

import Job from './src/modules/jobs/model/Job.js';

import jwt from 'jsonwebtoken';

import SeoProject from './src/modules/app_user/model/SeoProject.js';
import { startWeeklyRecheckScheduler } from './src/modules/jobs/service/weeklyRecheckScheduler.js';
import { startDeletedProjectPurgeScheduler } from './src/modules/jobs/service/deletedProjectPurgeScheduler.js';
import { startStaleLockScheduler } from './src/modules/jobs/service/staleLockScheduler.js';
import { startVerificationBatchRecoveryScheduler } from './src/modules/verification/service/verificationBatchRecoveryScheduler.js';
import { startAuthorFixReverifyScheduler } from './src/modules/author_schema_fix/service/reverifyScheduler.js';
import { startSocialScheduler } from './src/modules/social_meta/service/socialSchedulerService.js';
import { startBulkImportRecoveryScheduler } from './src/modules/social_meta/service/bulkImport/bulkImportRecoveryScheduler.js';
import { startCalendarRecoveryScheduler } from './src/modules/social_meta/service/calendar/calendarRecoveryScheduler.js';
import { startAutomationScheduler } from './src/modules/aiCampaign/service/automation/automationScheduler.js';
import { startInvestigationRecoveryScheduler } from './src/modules/ai-investigation/service/recoveryScheduler.js';
import { startAgentChangeScheduler } from './src/modules/agent/service/changeScheduler.js';
import { startAgentRunRecoveryScheduler } from './src/modules/agent/service/agentRunRecovery.js';
import { startPluginFixNoticeScheduler } from './src/modules/external_integration/service/pluginFixNotices.js';
import { startWeeklyPlanScheduler } from './src/modules/weekly_tasks/scheduler/weeklyPlanScheduler.js';
import { startAutoVisibilityScheduler } from './src/modules/ai_visibility/auto_profile/autoScheduler.js';
import { startGoogleAioVisibilityScheduler } from './src/modules/ai_visibility/google_aio_visibility/workers/recoveryScheduler.js';
import { startReviewSnapshotScheduler } from './src/services/google/business_profile/businessProfileReviewSnapshotScheduler.js';
import { startPageIndexingWorker } from './src/modules/page_indexing/worker/pageIndexingWorker.js';
import { startSeoScanWorker } from './src/modules/dataforseo-api/seo_data/worker/seoScanWorker.js';
import { startStandardSerpWorker } from './src/modules/ranking/standard/serpStandardWorker.js';
import serpStandardRoutes from './src/modules/ranking/standard/serpStandardRoutes.js';
import { WORKER as SEO_SCAN_WORKER } from './src/modules/dataforseo-api/seo_data/config.js';
import { warmMyCompetitorIndexes } from './src/modules/competitors/service/myCompetitorsService.js';
import { startCompetitorEnrichmentScheduler } from './src/modules/competitors/workers/enrichmentScheduler.js';
import { handleStripeWebhook } from './src/modules/subscription/controller/subscriptionController.js';
import auth from './src/modules/user/middleware/auth.js';
import { requireAdmin } from './src/middleware/auth.middleware.js';
import healthRoutes, { markStartupComplete } from './src/monitoring/healthRoutes.js';
import { llmRequestContext } from './src/services/ai/llm.js';
import { ensureLlmUsageIndexes } from './src/services/ai/llmUsageIndexes.js';
import hideInternalErrors from './src/middleware/hideInternalErrors.js';
import requireWorkerAuth, { WORKER_SECRET_HEADER } from './src/middleware/workerAuth.js';
import { apiPrivateByDefault } from './src/middleware/httpCache.js';
import { requireLoginUnlessPublic } from './src/middleware/publicApi.js';
import { securityEventRecorder } from './src/services/security/securityEvents.js';
import { mountPublicStorage, mountSignedVideos } from './src/middleware/fileRoutes.js';



const workerJson = express.json({ limit: '50mb' });

const startServer = async () => {

  const app = express();

  const server = createServer(app);

  // Behind a reverse proxy / load balancer, req.ip is the proxy's address
  // unless Express is told to trust the X-Forwarded-For chain. Auth rate
  // limiting keys on req.ip, so this must be set correctly in such a
  // deployment. Opt-in and off by default so single-host / local setups are
  // completely unchanged. TRUST_PROXY accepts the same values app.set
  // supports: "1" (first hop), "true", "loopback", a subnet, etc.
  if (process.env.TRUST_PROXY) {
    const tp = process.env.TRUST_PROXY;
    app.set('trust proxy', tp === 'true' ? true : (/^\d+$/.test(tp) ? Number(tp) : tp));
  }



  // Validate required environment variables

  const requiredEnvVars = ['PORT', 'CORS_ORIGIN', 'MONGO_URI'];

  for (const envVar of requiredEnvVars) {

    if (!process.env[envVar]) {

      throw new Error(`Required environment variable ${envVar} is not defined`);

    }

  }



  // Initialize Socket.IO for real-time progress updates

  const io = new Server(server, {

    cors: {

      origin: process.env.CORS_ORIGIN,

      credentials: true,

      methods: ['GET', 'POST']

    },

    transports: ['websocket', 'polling']

  });



  // Store socket.io instance globally for access in services

  global.io = io;



  // Socket.IO connection handling with authentication

  // 🔒 SECURITY: room joins are authorized in src/socket/roomAuthorization.js (verified, active, current-version
  // user who owns the project / the job's project). Connections without a token stay allowed, but they can join nothing.
  const { readCookie } = await import('./src/modules/user/service/authCookie.js');
  const { resolveSocketIdentity, authorizeProjectRoom, authorizeAuditRoom, mongoLookups } = await import('./src/socket/roomAuthorization.js');
  const roomLookups = await mongoLookups();

  io.use((socket, next) => {
    // Bearer-style token from the client, or the HttpOnly session cookie the browser sends with the handshake (step 6).
    const token = socket.handshake.auth?.token || socket.handshake.query?.token || readCookie(socket.handshake.headers?.cookie);
    socket.identity = resolveSocketIdentity(token);
    socket.userId = socket.identity?.userId || null;
    if (token && !socket.identity) console.warn(`⚠️ Socket auth failed | socketId=${socket.id}`);
    next();
  });

  io.on('connection', (socket) => {

    console.log(`🔌 Client connected: ${socket.id} | userId=${socket.userId || 'anonymous'}`);

    // Join job-specific rooms for progress updates

    socket.on('join-audit', async (jobId) => {
      const result = await authorizeAuditRoom(socket.identity, jobId, roomLookups);
      if (!result.ok) {
        console.warn(`⚠️ Socket join-audit refused | socketId=${socket.id} | reason=${result.reason}`);
        return;
      }
      socket.join(`audit-${jobId}`);
      console.log(`📊 Client ${socket.id} joined audit room for job: ${jobId}`);
    });

    // 🔒 Join project-scoped room for completion/error events
    socket.on('join-project', async (projectId) => {
      const result = await authorizeProjectRoom(socket.identity, projectId, roomLookups);
      if (!result.ok) {
        console.warn(`⚠️ Socket join-project refused | socketId=${socket.id} | reason=${result.reason}`);
        return;
      }
      socket.join(`project-${projectId}`);
      console.log(`📊 Client ${socket.id} joined project room: ${projectId}`);
    });

    // Leave project room
    socket.on('leave-project', (projectId) => {
      socket.leave(`project-${projectId}`);
      console.log(`📊 Client ${socket.id} left project room: ${projectId}`);
    });

    

    socket.on('leave-audit', (jobId) => {

      socket.leave(`audit-${jobId}`);

      console.log(`📊 Client ${socket.id} left audit room for job: ${jobId}`);

    });

    

    socket.on('disconnect', () => {

      console.log(`🔌 Client disconnected: ${socket.id}`);

    });

  });



  await connectDB();

  // AI usage log indexes (llm_calls + agent_runs by user); idempotent, not awaited, failures are logged.
  void ensureLlmUsageIndexes().catch(() => {});

  // My Competitors: build + verify the project_competitors unique indexes (they ARE the duplicate / 100-entry guarantees). Not awaited:
  // nothing else waits for it. If it fails the failure is logged and only My Competitors writes answer 503 until it succeeds (it is retried
  // on the next write, so no restart is needed once the data / index problem is fixed). See modules/competitors/service/myCompetitorsService.js.
  void warmMyCompetitorIndexes();
  // My Competitors SEO enrichment: the background sweeper (lease-based, kill switch COMPETITOR_ENRICHMENT_ENABLED=false). It only ever
  // picks up competitors a user saved; it never runs a provider call on a page load.
  startCompetitorEnrichmentScheduler();

  // Weekly Recheck: daily cron tick that starts the Quick Recheck pipeline for
  // projects due for their scheduled refresh (never a full Recrawl, never
  // billed). Registered once the DB connection is ready.
  startWeeklyRecheckScheduler();

  // Project Trash & Restore, Phase 3: daily cron tick that permanently
  // purges projects whose 7-day trash retention window has elapsed.
  startDeletedProjectPurgeScheduler();

  // Stale Job Lock Recovery: periodic sweep that resets jobs stuck in
  // 'processing' (e.g. a crashed worker) back to 'failed', releasing any
  // per-jobType/target-URL uniqueness lock they were otherwise holding
  // forever.
  startStaleLockScheduler();

  // F4-018: Verification Batch recovery — reclaims due PROJECT_TASK_VERIFICATION
  // retries (Node-self-processed, so nothing else polls it) and resumes any
  // Verification Batch stuck in AGGREGATING (missing/orphaned aggregation
  // jobs, an interrupted barrier, etc).
  startVerificationBatchRecoveryScheduler();

  // Author & Schema Auto-Fix: re-runs the checks of applied fixes that could not decide (crawl failed, timed out or
  // saw an older copy): 3 retries with backoff, then the owner sees "could not check". AUTHOR_FIX_REVERIFY_SCHEDULER=off.
  startAuthorFixReverifyScheduler();

  // Social Publishing: per-minute cron that actually publishes scheduled
  // posts to real Facebook/Instagram accounts once they're due. OFF by
  // default — set SOCIAL_SCHEDULER_ENABLED=true to turn it on (see
  // socialSchedulerService.js for why this one defaults OFF unlike every
  // other scheduler above).
  startSocialScheduler();

  // Bulk Social Upload: every 2 minutes, flip a genuinely abandoned
  // `importing` import batch back to `failed` (re-claimable) so a crashed
  // mid-import never blocks a project's next upload. Never touches
  // publications. Opt-out via BULK_IMPORT_RECOVERY_ENABLED=false.
  startBulkImportRecoveryScheduler();

  // Social Content Calendar: every minute, take over a calendar generation whose worker died or restarted (its lease expired) and
  // continue it from the posts already saved, so a restart never costs a calendar or locks the project out. Safe on many instances
  // (every take-over is one conditional update). Opt-out via SOCIAL_AI_CALENDAR_RECOVERY_ENABLED=false.
  startCalendarRecoveryScheduler();

  // AI Investigation: fail investigations interrupted by a restart/crash so none stays "running" forever (and none blocks a page's next run).
  startInvestigationRecoveryScheduler();

  // AI SEO agent changes: expire stale proposals/approvals and decide writes or undos interrupted by a crash, by re-reading the
  // live value only (never writing). Safe on many instances. Opt-out via AGENT_CHANGE_SCHEDULER_ENABLED=false.
  startAgentChangeScheduler();

  // AI SEO agent runs: a run whose lease expired (process died) becomes "interrupted"; never resumed, no tool call repeated.
  // Opt-out via AGENT_RUN_RECOVERY_ENABLED=false.
  startAgentRunRecoveryScheduler();

  // Fixes started from WordPress: the approval email that had to wait for its project's one-per-hour limit.
  // Opt-out via PLUGIN_FIX_EMAIL_ENABLED=false.
  startPluginFixNoticeScheduler();

  // Google AI Overview Visibility: same recovery model (queued runs, expired leases). OFF unless GOOGLE_AIO_VISIBILITY_ENABLED=true.
  startGoogleAioVisibilityScheduler();
  startAutoVisibilityScheduler();
  // AI Campaign Builder — Phase 8 automation: every 15 minutes, scans for
  // enabled automation policies whose scheduled window has arrived and runs
  // them (observe/recommend/execute per policy). Global kill switch:
  // AI_CAMPAIGN_AUTOMATION_ENABLED=false. A policy itself defaults
  // disabled, so this being on is not sufficient for anything to happen —
  // a user must also explicitly enable each policy.
  startAutomationScheduler();

  // Google Business Profile review analytics - historical snapshots: hourly
  // tick that records ONE snapshot per connected location per local day (the
  // first tick after that owner's local midnight). Idempotent (unique index +
  // upsert), never calls Google, never touches connection status. Opt-out via
  // REVIEW_SNAPSHOT_ENABLED=false.
  startReviewSnapshotScheduler();
  // Page Indexing: inspects a project's URLs with Google's URL Inspection API after the owner started a scan (at most 1,900 calls per
  // property and day, one worker per property). Opt-out via PAGE_INDEXING_WORKER_ENABLED=false.
  void startPageIndexingWorker().catch((error) => console.error('[PAGE-INDEXING] worker could not start:', error?.message));

  // Weekly Tasks: pre-plan refresh + weekly plans + email. OFF unless WEEKLY_TASKS_SCHEDULER_ENABLED=true.
  startWeeklyPlanScheduler();

  // SEO scans: the API only QUEUES them (POST /projects/:id/seo-scans); this worker claims and runs them, apart from the request. It stops cleanly on
  // SIGTERM / SIGINT. Set SEO_SCAN_WORKER_EMBEDDED=false to run the workers as separate processes instead (seo_data/worker/seoScanWorkerMain.js).
  if (SEO_SCAN_WORKER.embedded) startSeoScanWorker();

  // Ranking SERP tasks through DataForSEO Standard (DATAFORSEO_SERP_MODE=standard): submits batches, collects results, recovers failures.
  // Persistent in MongoDB; idle (once a minute) while the mode is live. DATAFORSEO_SERP_STANDARD_WORKER_EMBEDDED=false to run it elsewhere.
  startStandardSerpWorker();


  /**

   * ABSOLUTE path to storage (inside backend package)

  */

  const storagePath = path.resolve(

    process.cwd(),

    "storage"

  );



  // Only avatars and post images are open; see src/middleware/fileRoutes.js.
  mountPublicStorage(app, storagePath);



  /**

   * VIDEO FILES: rendered into the backend project, served only through signed links (mounted below, after CORS)

   */

  // Location-independent path resolution for public files (works across renames and moves)
  let publicPath = path.resolve(__dirname, "public");
  if (!fs.existsSync(publicPath)) {
    const parentPath1 = path.resolve(__dirname, "../odito_backend/public");
    const parentPath2 = path.resolve(__dirname, "../odito-backend/public");
    if (fs.existsSync(parentPath1)) {
      publicPath = parentPath1;
    } else if (fs.existsSync(parentPath2)) {
      publicPath = parentPath2;
    }
  }



  // Ensure the videos directory exists

  const audioDir = path.join(publicPath, "audio");

  const videosDir = path.join(publicPath, "videos");

  

  if (!fs.existsSync(videosDir)) {

    fs.mkdirSync(videosDir, { recursive: true });

    console.log("🎬 Created videos directory:", videosDir);

  }



  // Security headers for the API surface (mounted here, so it covers /api/*,
  // /, the signed /videos links and the debug/test routes below — deliberately
  // NOT the static /storage folders registered above, so nothing interferes
  // with the frontend loading avatars and post images cross-origin; uploaded
  // avatars are already re-encoded to real WebP by sharp on upload).
  //   - contentSecurityPolicy: off — a JSON API plus a one-line HTML health
  //     page gains nothing from CSP and it's an easy way to break a future
  //     embedded response.
  //   - crossOriginResourcePolicy: 'cross-origin' — the frontend origin is
  //     different from this API's; the default 'same-origin' would block
  //     legitimate cross-origin reads.
  //   - crossOriginEmbedderPolicy: off (also the current helmet default) —
  //     pinned so a helmet upgrade can't silently enable COEP and break
  //     third-party resource loads.
  //   - HSTS left at helmet's default: ignored by browsers over plain HTTP
  //     (local dev), correct once the backend is served over HTTPS.
  app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
  }));

  app.use(cors({

    origin: process.env.CORS_ORIGIN,

    credentials: true,

  }));



  // Videos, only with a signed and unexpired link (src/middleware/fileRoutes.js). After CORS, so the frontend can download them too.

  mountSignedVideos(app, videosDir);



  // Liveness (/healthz), readiness (/readyz) and Prometheus metrics (/metrics, bearer-protected). Mounted at the root and under /api (a reverse
  // proxy often forwards only /api), before the body parsers and the /api routes: no session, no JSON parsing. See src/monitoring/healthRoutes.js.
  app.use('/api', healthRoutes);
  app.use('/', healthRoutes);

  // Stripe webhook — MUST be registered before express.json() below with its
  // own raw-body parser. Stripe signature verification is an HMAC over the
  // exact raw request bytes; once express.json() has parsed the body into a
  // JS object, the original bytes are gone and verification can never
  // succeed. This route is intentionally registered directly on `app`
  // (not inside src/routes/index.js, which only mounts after express.json())
  // and requires no auth middleware — Stripe calls it server-to-server.

  app.post('/api/subscription/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);



  // Only the workers send whole crawl results, and they prove who they are in a header, so strangers are refused before the body is read.
  // Everyone else: 15 MB, which still fits a 10 MB reference image sent as base64.
  app.use(['/api/jobs', '/api/workers'], (req, res, next) => (req.get(WORKER_SECRET_HEADER) ? requireWorkerAuth(req, res, () => workerJson(req, res, next)) : next()));

  app.use(express.json({ limit: '15mb' }));

  app.use(express.urlencoded({ limit: '1mb', extended: true }));

  app.use(hideInternalErrors);



  // AI usage log: a Claude / DataForSEO call made while serving a request is attributed to its user and project.
  app.use(llmRequestContext);
  // private, no-cache on every /api response unless the handler sets its own (src/middleware/httpCache.js).
  app.use('/api', apiPrivateByDefault);
  // Security event log: sign-ins, password/account changes and admin changes, written after the response (src/services/security/securityEvents.js).
  app.use('/api', securityEventRecorder);

  // Deny by default: every /api route below needs a login unless it is on the public list (src/middleware/publicApi.js).

  app.use('/api', requireLoginUnlessPublic);

  app.use('/api/serp-standard', serpStandardRoutes);
  app.use('/api', routes);



  // Previously completely unauthenticated — dumped every job for every
  // user/project in the system to any caller. Gated the same way the
  // existing /api/app_user/projects-needing-scrape ops-visibility endpoint
  // already is (auth, requireAdmin()) rather than removing it outright,
  // since it's a genuinely useful ops/debug tool, just one that must not be
  // public.
  app.get('/debug/jobs', auth, requireAdmin(), async (req, res) => {

    try {

      const jobs = await Job.find({}).lean();

      res.json({ success: true, data: jobs });

    } catch (error) {

      res.status(500).json({ success: false, message: error.message });

    }

  });



  app.get('/', (req, res) => {

    res.json({ message: 'Odito Backend API is running' });

  });



  // Test endpoint for debugging

  app.get('/api/test', auth, requireAdmin(), (req, res) => {

    console.log('🧪 Test endpoint called');

    res.json({ success: true, message: 'Test endpoint working', timestamp: new Date() });

  });



  // File validation endpoints

  app.get('/api/validate/audio/:projectId', auth, requireAdmin(), (req, res) => {

    try {

      const { projectId } = req.params;

      if (!/^[a-f0-9]{24}$/i.test(projectId)) return res.status(400).json({ success: false, message: 'Invalid project ID' });

      const audioPath = path.join(audioDir, `${projectId}.mp3`);

      

      if (!fs.existsSync(audioPath)) {

        return res.status(404).json({

          success: false,

          message: 'Audio file not found'

        });

      }

      

      res.json({

        success: true,

        message: 'Audio file exists'

      });

    } catch (error) {

      res.status(500).json({

        success: false,

        message: error.message

      });

    }

  });



  app.get('/api/validate/video/:projectId', auth, requireAdmin(), (req, res) => {

    try {

      const { projectId } = req.params;

      if (!/^[a-f0-9]{24}$/i.test(projectId)) return res.status(400).json({ success: false, message: 'Invalid project ID' });

      const videoPath = path.join(videosDir, `${projectId}.mp4`);

      

      if (!fs.existsSync(videoPath)) {

        return res.status(404).json({

          success: false,

          message: 'Video file not found'

        });

      }

      

      res.json({

        success: true,

        message: 'Video file exists',

        url: `/videos/${projectId}.mp4`

      });

    } catch (error) {

      res.status(500).json({

        success: false,

        message: error.message

      });

    }

  });



  app.use((err, req, res, next) => {

    console.error('❌ Error occurred:');

    console.error('  Method:', req.method);

    console.error('  URL:', req.url);

    console.error('  Message:', err.message);

    console.error('  Stack:', err.stack);

    // The body parsers set a 4xx status: too large (413), not valid JSON (400).
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;

    res.status(status).json({

      success: false,

      message: status === 413 ? 'The request is too large.' : status === 500 ? 'Something went wrong!' : 'The request is not valid.',

      error: process.env.NODE_ENV === 'development' ? err.message : undefined,

    });

  });



  const PORT = process.env.PORT;



  server.listen(PORT, process.env.HOST || '127.0.0.1', () => {

    markStartupComplete(); // readiness turns green only once the database is connected, the schedulers are registered and the port is open

    // Is the configured AI image model still available (and not about to be shut down)? One models-list call, never blocks the boot.
    if (process.env.NODE_ENV !== 'test') {
      import('./src/modules/social_meta/service/aiDesign/imageModelCheck.js')
        .then(({ runImageModelStartupCheck }) => runImageModelStartupCheck())
        .catch((error) => console.warn('[SOCIAL_AI_DESIGN] image model check could not run:', error?.message));
    }

    // Can the Python worker tell page types ("Schema type doesn't match page")? Logs one clear line, never blocks the boot.
    if (process.env.NODE_ENV !== 'test') {
      import('./src/modules/author_schema_fix/service/pageTypeServiceCheck.js')
        .then(({ runPageTypeStartupCheck }) => runPageTypeStartupCheck())
        .catch((error) => console.error('[PAGE-TYPE] startup check could not run:', error?.message));
    }

    console.log(`✓ Server is listening on port ${PORT}`);

    const serviceUrls = {
      api: `${process.env.BACKEND_URL || `http://localhost:${PORT}`}/api`,
      ws: `${process.env.BACKEND_URL || `http://localhost:${PORT}`}`
    };
    console.log(`✓ API available at ${serviceUrls.api}`);
    console.log(`✓ WebSocket server running for real-time updates`);

  });



  // Add server error handling

  server.on('error', (error) => {

    console.error('❌ Server error:', error);

    if (error.code === 'EADDRINUSE') {

      console.error(`❌ Port ${PORT} is already in use`);

    }

  });



  server.on('clientError', (err, socket) => {

    console.error('❌ Client error:', err);

    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');

  });



  process.on('unhandledRejection', (reason, promise) => {

    console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);

  });



  process.on('uncaughtException', (error) => {

    console.error('❌ Uncaught Exception:', error);

  });

};



startServer();

