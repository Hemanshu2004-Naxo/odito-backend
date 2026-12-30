# Backend structure audit

Date: 28 December 2026. Scope: `odito_backend`, every file tracked in git (2,266 files at commit `cb2a02b`).

**Status, 28 December 2026:** stages 0, 1, 1b, 2 and 3 are done, both ownership gaps are fixed, the 13 out-of-date tests are resolved, and a release is prepared ([section 9](#9-release)). The release is the local tag `release-ready` (`ea02dd9`); stage 3 comes after it and is not part of it. All of it is committed locally, not pushed. After that, every service file moved into a folder inside `src/services` ([Services by folder](#services-by-folder-decision-of-28-december-replaces-the-moves-in-stages-4-and-5)), which replaces stages 4 and 5. Stage 7 needs your go-ahead. The counts and the tables in section 7 describe commit `cb2a02b`, before stage 1, except that they include the agreed `keyword_research` merge and stage 1b.

Do not commit this file until the GitHub repository is private.

**Contents:** [Summary](#summary) · [Fix first](#fix-first-not-about-folders) · [1. The project today](#1-the-project-today) · [2. Problems found](#2-problems-found) · [3. Research](#3-research-and-recommendation) · [4. New structure](#4-proposed-structure) · [5. Migration plan](#5-migration-plan) · [6. Questions](#6-questions-for-you) · [7. Every file](#7-every-file) · [8. Security follow-up](#8-security-follow-up) · [9. Release](#9-release)

## Summary

- The backend is already mostly organised by feature, with layers inside each feature. **Keep that design and finish it.** Do not reorganise into global `controllers/`, `services/` and `models/` folders.
- Of the 1,957 project files, 1,711 stay where they are with no change. 225 are proposed to move, mostly out of `src/services` and `src/modules/app_user`.
- `src/services` has no loose files left: its 72 files sit in 8 folders.
- 17 files do too many jobs and should be split. That changes code, not just locations, so it is a separate stage.

| Action | Files |
|---|---:|
| Keep | 1,711 |
| Move | 218 |
| Move, then split | 6 |
| Merged into one file (done in stage 1b) | 1 |
| Split in place | 11 |
| Possibly unused | 5 |
| Needs my decision | 5 |
| Uploads and generated files that should not be in git (grouped) | 309 |
| **Total** | **2,266** |

## Fix first (not about folders)

These matter more than any folder change.

1. **Customer files are public.** The GitHub repository for this backend is public (checked today through GitHub's own API), and its main branch contains 309 uploaded or generated files (45 of them are only a test's placeholder image, so at most 264 are real customer files): 13 PDF reports, 7 videos, 284 social and Business Profile images, 4 brand fonts and 1 avatar. `.gitignore` lists these folders, but the files were committed before that. Make the repository private first. Removing the files from the latest commit alone does not remove them from history.
2. **Fixed: `cleanCollections.js` could wipe the database.** It is deleted. Running `node cleanCollections.js` deletes every document except users from whatever database `MONGO_URI` points to. It asks nothing, has no production guard, and prints the full connection string, password included.
3. **Fixed in the code: a hardcoded admin password.** `seedSystemAdmin.js` now reads `SYSTEM_ADMIN_SEED_PASSWORD` and stops if it is missing. The old password is still in public git history, so any account created with it, in any database, needs a new password.
4. **Fixed: one endpoint always failed.** It is removed (stage 1b). `GET /api/video/template/:slideType` called `require()` inside an ES module, for a file that does not exist.
5. **The wrong video routes answered (fixed in stage 1b).** Two files were mounted at `/api/ai-video` with the same endpoints, and only the first ever answered. One file remains.

## 1. The project today

| Item | Finding |
|---|---|
| Language | JavaScript, ES modules (`"type": "module"`), no build step |
| Framework | Express 4, Socket.IO for live updates |
| Database | MongoDB through Mongoose 9; some collections are written by the Python workers |
| Entry point | `server.js` (780 lines), which mounts `src/routes/index.js` under `/api` |
| Background work | About 20 schedulers and workers started inside `server.js`; Python and video workers call back over HTTP |
| Outside services | Anthropic, OpenAI, Gemini, Groq, DataForSEO, Google, Meta, Stripe, Resend, WordPress, Wix |
| Size | 1,901 JavaScript files checked, of which about 570 are tests |

**Main features:** projects and SEO audits, jobs, issue fixes and tasks, AI agent, keyword rankings, competitors and backlinks, AI visibility, Google (Search Console, Analytics, Ads, Business Profile), social media, WordPress and Wix, weekly tasks, PDF and video reports, billing, users, admin.

**Environment variables (names only):** `.env` holds 69 entries for the server, database, authentication, AI providers, Google, Meta, Stripe, email, workers and feature switches. `.env.example` lists 49, so new developers do not see all of them. `CORS_ORIGIN` appears twice in `.env`.

### Current folder tree

Numbers are source files, tests included.

```text
odito_backend/
├── server.js                    entry point
├── cleanCollections.js          deletes data; see "Fix first"
├── assets/fonts/                fonts for generated images
├── docs/                        1 report
├── migrations/                  1 migration and its test
├── scripts/                     command-line checks and one-off jobs
├── storage/  private_storage/   uploads, plus WordPress plugin files
├── public/  reports/            generated videos, audio and PDFs
└── src/
    ├── config/          20
    ├── middleware/      17
    ├── monitoring/       8
    ├── routes/           1      mounts every feature
    ├── services/        78      mostly feature code in the wrong place
    ├── socket/           2
    ├── testing/          3
    ├── utils/           31
    └── modules/       1732
        ├── social_meta          351
        ├── external_integration 169   (WordPress, Wix)
        ├── agent                111
        ├── aiCampaign            98
        ├── dataforseo-api        97
        ├── app_user              95   (projects, Google, keywords)
        ├── ai_visibility 70 · recommendations 69 · weekly_tasks 57
        ├── author_schema_fix 52 · schema-evidence 50 · ai-investigation 48
        ├── ranking 47 · pdf 45 · competitors 44 · tasks 44 · jobs 43
        ├── user 34 · issue-context 33 · mail 24 · verification 22 · system_admin 21
        └── 19 smaller modules (1 to 11 files each)
```

### One real request: create a lead

`POST /api/leads`

1. `server.js` applies security headers, CORS and JSON parsing.
2. `src/middleware/publicApi.js` refuses the request unless the user is signed in or the path is public.
3. `src/routes/index.js` sends `/leads` to the lead module.
4. `src/modules/lead/routes/leadRoutes.js` runs `auth`, then `createLeadValidator`, then `validateProjectAccess()`, which loads the project from MongoDB and checks the owner.
5. `src/modules/lead/controller/leadController.js` reads the request and calls the service.
6. `src/modules/lead/service/leadService.js` applies the rules and calls `Lead.create()`.
7. `src/modules/lead/model/Lead.js` writes to MongoDB, and the controller returns `201`.

This module is the pattern to copy: thin route, thin controller, logic in the service, data shape in the model.

## 2. Problems found

### 2.1 `src/services` and `src/utils` hold feature code

Only 9 of the services are genuinely shared. For example, 21 of the 78 files are for Business Profile reviews. Some shared code also imports upward from features: `utils/creditService.js` writes to users, and `utils/browserSsrfGuard.js` depends on the AI investigation module.

### 2.2 `app_user` is five features in one

It holds projects, keyword rankings, Search Console and Analytics, Google Ads, and Business Profile. The name suggests users, but users live in `user`. It has two-way dependencies with ten other modules.

### 2.3 Files doing too many jobs

Database calls below are counted from the code (`find`, `create`, `updateOne`, `aggregate` and similar).

| File | Lines | Problem |
|---|---:|---|
| `jobs/service/jobService.js` | 2,278 | Storage, claiming, stats and 17 job creators |
| `app_user/controller/businessProfileController.js` | 1,742 | 34 database calls in a controller |
| `jobs/service/jobDispatcher.js` | 1,707 | One near-identical method per job type |
| `app_user/controller/seoOnboardingController.js` | 1,536 | Ranking logic in a controller |
| `app_user/controller/seoProjectController.js` | 1,445 | 28 database calls; CRUD, trash and dashboard |
| `services/rankingHistoryService.js` | 1,379 | Rank calculations mixed with storage |
| `ai_hub/controller/aiHubController.js` | 1,268 | 29 database calls, no service layer in the module |
| `app_user/controller/analyticsController.js` | 1,003 | 10 database calls |
| `app_user/controller/searchConsoleController.js` | 880 | 14 database calls |
| `user/routes/oauth.routes.js` | 858 | 16 database calls and 9 inline handlers in a route file |
| `server.js` | 780 | Start-up, sockets, schedulers, middleware, debug routes |
| `tasks/controller/taskController.js` | 766 | 13 database calls |
| `jobs/routes/jobRoutes.js` | 722 | 7 inline handlers with logic |
| `app_user/controller/businessProfilePostController.js` | 563 | 10 database calls |
| `app_user/controller/urlSelectionController.js` | 511 | 14 database calls |
| `weekly_tasks/controller/weeklyTaskController.js` | 323 | 9 database calls |
| `video/routes/aiGeneratedVideo.routes.js` | 295 | 5 inline handlers and file deletion |

In total, 44 controller files contain database calls. The rest have only a few and can be cleaned up when next edited. `chainingEngine.js`, `googleAdsService.js`, `PromptBuilder.js` and `socialPublishingService.js` are also over 1,300 lines, but each does one job, so I would leave them.

### 2.4 Duplicate code

There are no byte-identical files, but 49 functions exist in identical form in more than one file. The most useful to merge:

| Function | Copies | Where |
|---|---:|---|
| `firstValidationError` | 10 | Mostly `aiCampaign` controllers |
| `parseLimit`, `parseStatus`, `parseOrderBy` | 5, 4, 3 + 2 | `dataforseo-api/domain_overview/validator/`, where `filterConditions.js` already holds shared code |
| `requireValidProjectId` | 3 + 3 (two versions) | Competitor, DataForSEO and business-info routes |
| Token encryption | 3 | `GoogleConnection.js`, `WordPressConnection.js`, `SocialAccount.js` |
| `getCachedCapability` | 3 | Business Profile services |
| `_absentState`, `_metricState`, `_listState` | 2 each | `BaseResolver.js` and `V2IssueResolver.js` |

`posterLayoutsV1.js` duplicates `posterLayouts.js` on purpose: it is a frozen fallback.

### 2.5 Files that appear unused

I searched for static imports, dynamic imports, `require`, child processes, npm scripts and docs.

| File | Evidence |
|---|---|
| `aiCampaign/providers/mockClaudeCampaignEditProvider.js` | No importer, tests included |
| `aiCampaign/providers/mockClaudeCampaignOptimizationProvider.js` | No importer, tests included |
| `aiCampaign/providers/mockGoogleAdsOptimizationProvider.js` | No importer, tests included |
| `ai_visibility/google_aio_visibility/services/reanalyseService.js` | Only tests import it |
| `recommendations/service/issueFixStrategies.js` | Only its test imports it; its header calls it a living description |

Inside a file that is used: `generateScript`, `getScript` and `deleteScript` in `aiScript.controller.js` have no route. `generateVideo` still calls the script service, so the Groq and Gemini services are in use.

### 2.6 Circular imports

Five loops use normal imports:

1. `wordPressUrlResolver.js` ↔ `wordPressService.js`
2. `serpStandardDelivery.js` → `standardFirstScan.js` → `deviceSerpScan.js` → back
3. `calendarItemRules.js`, `designPlan.js`, `calendarOutputSchema.js`
4. `posterConfig.js` ↔ `creativeBrief.js`
5. `socialDesignStudioService.js` ↔ `conceptStudioService.js`

Counting `import()` inside functions as well, there are three more. The largest joins **20 files** across jobs, the agent, verification, weekly tasks, author fixes and the WordPress plugin. It works today because those imports load late. Moving files does not make it better or worse, but turning one of those late imports into a normal one could break start-up.

### 2.7 Inconsistent names

- Module folders use three styles: `ai_hub`, `aiCampaign`, `ai-investigation`.
- Layer folders are both singular and plural: `controller` 33 and `controllers` 3, `service` 30 and `services` 9, `model` 25 and `models` 5.
- Files use three styles: camelCase (1,036), PascalCase (213) and dotted, such as `groq.service.js` (45).
- Two different `businessProfileService.js` files exist: one calls Google, the other builds AI visibility context.
- `external` is really the public Quick Audit.

I recommend rules for **new** files instead of a mass rename. Renames would touch hundreds of imports for no functional gain, and Windows and Linux treat upper and lower case differently.

### 2.8 Hardcoded secrets

I searched every tracked text file for known key formats and password-like values. I found no live API keys. The one real finding is the admin seed password above. The other matches are fake values in tests, placeholders and constant names. Git history is covered in section 8.

## 3. Research and recommendation

| Source | What it says |
|---|---|
| [Express FAQ](https://expressjs.com/en/starter/faq.html) | There is no single right structure; it depends on the app's scale and the team. Routes can live in as many files as you like. |
| [Node.js Best Practices: components](https://github.com/goldbergyoni/nodebestpractices/blob/master/sections/projectstructre/breakintcomponents.md) | Medium and larger apps should be split by feature. Grouping everything by technical role is its "bad" example. |
| [Node.js Best Practices: layers](https://github.com/goldbergyoni/nodebestpractices/blob/master/sections/projectstructre/createlayers.md) | Inside each feature, keep three layers: entry points, domain logic and data access. Keep Express out of the logic. |
| [Martin Fowler: layering](https://martinfowler.com/bliki/PresentationDomainDataLayering.html) | Layers suit small systems. Split larger ones into domain modules that are layered inside. |
| [Node.js: ES modules](https://nodejs.org/api/esm.html) | Relative imports need the full file name and extension, so every moved file needs exact import updates. |
| [Node.js: cycles](https://nodejs.org/api/modules.html#cycles) | In CommonJS, a circular import can receive an unfinished module; cycles need careful planning. |

I also tried the NestJS modules page, but it returned an error, so I did not use it.

| | Layer-based | Feature-based |
|---|---|---|
| Looks like | `controllers/`, `services/`, `models/` | `users/`, `billing/`, `reports/` |
| Best for | Small apps with a few features | Medium and large apps |
| Finding code | One change is spread across folders | One change mostly stays in one folder |
| For this project | About 1,300 non-test files in a few huge folders | Already how 92% of source files are arranged |
| Cost to adopt | Move almost everything | Move 225 files |

**Recommendation: feature-based, with layers inside each feature.** With about 40 features and 1,900 source files, a layer-based layout would create service folders with hundreds of unrelated files. The project already works this way; the problem is the code that never moved into its feature.

## 4. Proposed structure

```text
odito_backend/
├── server.js                      starts the app; smaller after stage 7
├── assets/  migrations/  scripts/  storage/  private_storage/  public/  reports/
├── docs/
│   └── pdf/                       2 documents now inside the pdf module
└── src/
    ├── config/                    settings for the whole app
    ├── middleware/                Express middleware for the whole app
    ├── monitoring/                health checks and metrics
    ├── routes/                    mounts each feature
    ├── services/                  google, ranking, ai, issues, website, payments, security, tests
    ├── socket/                    socket rooms and access
    ├── startup/                   NEW, stage 7: scheduler start-up
    ├── testing/                   test database guard
    ├── utils/                     small helpers with no feature knowledge
    └── modules/
        ├── app_user/              projects, audits, and the Google controllers, models and routes
        ├── ranking/               unchanged
        ├── video/                 absorbs aiVideo
        ├── pdf/                   absorbs export and the PDF services
        ├── user/                  absorbs otp and password_reset
        ├── subscription/          gains credits and form validation
        ├── accessibility/         gains its services
        ├── issue-context/         absorbs audit
        ├── social_meta/
        │   └── service/           + meta/ publishing/ brandProfile/ (optional stage 6)
        └── all other modules      unchanged

Removed once empty: modules/aiVideo, audit, export, otp, password_reset
```

### What belongs in each folder

| Folder | Belongs here | Does not belong here | Example |
|---|---|---|---|
| `src/config/` | Settings used across features | One feature's settings | `plans.js` |
| `src/middleware/` | Middleware used across features | Business rules | `auth.middleware.js` |
| `src/monitoring/` | Health and metrics | Customer analytics | `healthRoutes.js` |
| `src/routes/` | Mounting routers | Handlers | `index.js` |
| `src/services/<name>/` | Services grouped by what they talk to or do: `google`, `ranking`, `ai`, `issues`, `website`, `payments`, `security` | Loose files; controllers, models and routes | `ai/llm.js` |
| `src/socket/` | Socket rooms and access | Feature events | `roomAuthorization.js` |
| `src/startup/` | Starting background work | The work itself | `schedulers.js` (new) |
| `src/testing/` | Helpers for all tests | One feature's fixtures | `testDbGuard.js` |
| `src/utils/` | Small helpers | Database access, imports from modules | `normalizeUrl.js` |
| `modules/X/routes/` | Paths, middleware, handler names | Logic, database calls | `leadRoutes.js` |
| `modules/X/controller/` | Reading the request, sending the response | Database calls, long calculations | `leadController.js` |
| `modules/X/service/` | Business logic, database access | `req` and `res` | `leadService.js` |
| `modules/X/model/` | Mongoose schemas and indexes | Workflows | `Lead.js` |
| `modules/X/validator/` | Request checks | Database writes | `leadValidator.js` |
| `modules/X/testSupport/` | Fixtures and fakes | Product code | `agentRunHarness.js` |
| `modules/X/scripts/` | Commands for one feature | Code the server imports | `inspectMyCompetitorIndexes.js` |
| `scripts/`, `migrations/` | Whole-app commands; dated database changes | Feature logic | `20261216_add_query_indexes.js` |
| `assets/` | Files shipped with the app | Customer files | `Inter.var.ttf` |
| `storage/`, `private_storage/`, `public/`, `reports/` | Uploads and generated files, on the server only | Anything committed to git, except `storage/plugin/` | `storage/plugin/` |

A module needs only the folders it uses. Do not create empty ones.

### Where does a new file go?

1. Does one feature own it? Put it in that feature's module.
2. Several features use it, but one clearly owns the data? Put it with the owner and import it.
3. Several features use it and none owns it? Use the matching folder in `src/services/` (never the top level) if it talks to a database or outside service, otherwise `src/utils/`.
4. Inside a module: address → `routes`; request and response → `controller`; logic → `service`; data shape → `model`.
5. Tests sit beside the code they test.
6. `utils`, `config` and `middleware` should not gain new imports from `modules`.
7. New names: snake_case module folders, singular layer folders, camelCase files, PascalCase models. Inside an existing module, match its style.
8. If a controller needs a database query, write it in a service.

## 5. Migration plan

Stages run from lowest to highest risk. Stages 1 to 6 change only locations, imports and path constants. Import counts are approximate, because each stage was measured against today's code.

| Stage | What | Files | Imports to update | Risk |
|---|---|---:|---:|---|
| 0 | Baseline (**done**) | 0 | 0 | None |
| 1 | Test helpers, docs, stray models (**done**) | 11 | 31 lines | Low |
| 1b | Video endpoint and duplicate `/ai-video` routes (**done**) | 5 | 4 | Low |
| 2 | Services and utilities with one owner (**done**) | 14 | about 55 | Low to medium |
| 3 | Merge `aiVideo`, `otp`, `password_reset`; move one test (**done**; the three dead video endpoints are still there) | 19 | about 30 | Low to medium |
| Separate | Image removal for Business Profile posts (a bug fix, not a move; [see below](#separate-task-image-removal-for-business-profile-posts)) | - | - | Low |
| 4 | Keyword ranking: services **done, in `src/services/ranking`**; the rest is replaced, see "Services by folder" | 12 | 21 files | Low |
| 5a–5d | Google: services **done, in `src/services/google`**; the rest is replaced, see "Services by folder" | 45 | 66 files | Low |
| 5e | All other loose service files (**done**) | 15 | 76 files | Low |
| 6 | Group the social media services (**skipped by your decision**) | 65 | about 330 | Medium |
| 7 | Split large files (separate approval) | 17 | varies | High |

### References outside `src`

I searched the whole project: frontend, `python_workers`, `video`, both WordPress plugin folders, docs, scripts and CI. I found no Dockerfile, process manager or web server config here, so check the server's own deploy setup separately.

| Where | What | Stage |
|---|---|---|
| `.github/workflows/backend-competitors-db-tests.yml` | `ssrfGuard.js` path, twice. **Breaks CI triggers if missed** | 2 |
| `package.json` | `seed:ranking-history` path | 4 |
| `package.json` | `migrate:split-google-visibility` path | 5a |
| `scripts/encryptPlaintextCredentials.js` and its test | import `GoogleConnection.js` | 5a |
| `server.js` | imports `businessProfileReviewSnapshotScheduler.js` | 5d |
| `.claude/settings.local.json` (outside this repo) | allowed commands name two old paths; only a permission prompt is affected | 5a |
| Frontend: `lib/subscription.js`, `subscription/plans/custom/page-content.jsx`, `GoogleAdsDateRangeSelector.jsx`, `pdf/src/reportPages.jsx`, `project/[projectId]/report/page.jsx` | comments only | 2, 5c |
| `docs/` (project root) and `docs/serp-40101-report.md` | old audit notes; leave them as history | none |

These paths into the backend are fixed and no stage may move them:

- `python_workers`: `storage/screenshots`, and the fixtures in `src/modules/author_schema_fix/__fixtures__`.
- `video`: `public/`, `public/audio`, and `src/modules/user/service/tokenService.js`.
- `odito-wordpress-plugin/tests`: files in `src/modules/external_integration/`.

### Tests to add first

Before each stage, add the tests below and commit them separately. They must pass on the old layout first.

**Stage 2: written (commit `03a5a6c`).** 28 tests in five files, using a shared kit, `src/testing/routeTestKit.js`. 27 pass. The 28th showed a missing ownership check, fixed in `6db0f6d`, and passes now.

**Stage 3: written (commit `d13a9cb`).** 34 tests in two files: `authRoutes.codes.test.js` (19) and `videoRoutes.test.js` (15). Tests named "today:" record faults that already exist. The tests for stages 5b and 5c are written too (commit `95c414a`).

| Before stage | Routes with no test | Tests to add |
|---|---|---|
| 2 | `/api/export` (3), `/api/accessibility` (2), `/api/homepage-audit-pdf` (2), custom plan requests, and `businessRankingService` | Signed out gives 401. Another user's project is refused. A valid call reaches the service and returns its response. PDFs save in `reports/` |
| 3 | `/api/video/data` (2), `/api/video/ai-generated` (5), `/api/ai-video` (2), `/api/debug` (3), and forgot and reset password | The same access checks. `POST /ai-video/video` returns `jobId`. Debug routes are refused in production and for non-admins. Reset codes expire and work once |
| 5b | Search Console (9) and Analytics (13) | The same access checks. Saved data comes back without calling Google. A sync calls the fake Google client once |
| 5c | Google Ads (27) | The same access checks. Lists and details map the fake response. No test may publish or change a campaign |

Mock at the edge: PDF browser, Google, DataForSEO, email, AI and worker calls. Each suite must also fail if anything tries to reach the internet. Use a throwaway local database through `testDbGuard.js`.

### Checks after every stage

1. **Imports:** run `node scripts/checkImports.mjs` and compare with the baseline (no problems since stage 1b). It needs `@babel/parser`, which is not in `package.json`: run `npm install --no-save @babel/parser` first. `node --check` is not enough, because it does not resolve imports.
2. **Leftovers:** search `src`, `scripts`, `package.json`, `docs` and `.github` for old paths.
3. **Tests:** run the tests for the affected modules and everything that imports them, then compare with the baseline. `npm test` is only a placeholder that fails; use `node --test`.
4. **Start-up:** start the server and check `/healthz` and `/readyz`.
5. **Commit:** one local commit per green stage, so any stage can be undone alone.

**Safety:** starting the server also starts schedulers that can publish posts, send email and buy data. Use a throwaway local database with those switches off. Database tests must use the existing `testDbGuard.js`, never `odito_dev`.

### Stage 0: baseline

Record which tests pass today, the import check result and a clean start. Nothing moves. Without this, an old failure would look like a new one.
### Stage 1: test helpers, docs and stray models

- **Update:** imports in the test files and in `ranking/standard`, `schema-evidence` and `issue-context`.
- **Test:** `node --test` for `agent`, `ai-investigation`, `aiCampaign`, `external_integration`, `issue-context`, `ranking`, `schema-evidence` and `social_meta`.

**Files to move**

- To `src/modules/ai-investigation/testSupport/`:
  - `src/modules/ai-investigation/testKit.js`
- To `src/modules/aiCampaign/testSupport/`:
  - `src/modules/aiCampaign/providers/mockClaudeCampaignProvider.js`
  - `src/modules/aiCampaign/providers/mockGoogleAdsPublishProvider.js`
- To `src/modules/issue-context/service/`:
  - `src/modules/audit/services/PageTypeDetector.js`
- To `src/modules/external_integration/testSupport/`:
  - `src/modules/external_integration/service/seoBridgeTestFixtures.js`
- To `docs/pdf/`:
  - `src/modules/pdf/API_RESPONSE_EXAMPLE.md`
  - `src/modules/pdf/UNIFIED_JSON_SERVICE_COMPLETE.md`
- To `src/modules/ranking/model/`:
  - `src/modules/ranking/standard/SerpStandardTask.js`
- To `src/modules/schema-evidence/model/`:
  - `src/modules/schema-evidence/SchemaBreadcrumbEvidence.js`
  - `src/modules/schema-evidence/SchemaOrganizationAddress.js`
- To `src/modules/social_meta/testSupport/`:
  - `src/modules/social_meta/service/aiDesign/designHeadlineTestKit.js`


### Stage 1b: video endpoint and `/ai-video` routes

**Done on 28 Dec 2026 (commit `88b4ace`).** The template route and its handler are gone, and one `/ai-video` route file remains.

- I compared 63 responses before and after (status, headers and body): signed out, another user, and the owner, with good, missing and invalid data. 61 are identical. The other two are the removed template URL, which now answers 404 instead of 500 when signed in.
- The full route list went from 700 entries to 696. The list counts shared checks as well as endpoints; 665 of today's 696 are endpoints. The four that went:
  1. `GET /api/video/template/:slideType`: always failed, and nothing called it.
  2. `POST /api/ai-video/video`, second copy: never reached. The first copy answers as before.
  3. `GET /api/ai-video/data/:projectId`, second copy: the same.
  4. The score-only check of that second file. It is not an endpoint, and it never ran.
- The import check now finds no problems.

What was there before:

**What I found**

- **`GET /api/video/template/:slideType` always fails, and nothing calls it.** I searched the frontend, `video`, `python_workers` and both plugins. Its comment says "for testing". The file it loads was deleted from the video project in commit `83cd735`.
- **Both `/ai-video` route files use the same two handlers.** Only the first one mounted, `aiScript.routes.js`, ever answers. The second adds a score-only check that has therefore never run. The main video handler already does that check on its success responses.
- **The frontend uses only `POST /api/ai-video/video`** and expects `{ success, jobId }`. It then reads `/jobs/:id/status` and `/video/ai-generated/:projectId`.
- **`GET /api/ai-video/data/:projectId` has no caller.** Both files mark it deprecated.
- **Also broken:** `GET /api/video/ai-generated/stats` can never answer, because `/:projectId` is declared above it and takes the request. Nothing calls it either.

**What was done**

1. Removed the template route and its handler.
2. Kept one `/ai-video` file with the behaviour that was live: the content of `aiScript.routes.js`, now named `aiVideo.routes.js` and mounted once. The extra check stays off, because it could turn working responses into errors.

**Left as they were (not approved yet)**

- The deprecated `/ai-video/data` route. Check the production access log for calls before removing it.
- `/ai-generated/stats`, which still can never answer.

### Stage 2: services and utilities with one owner

**Done (commit `7b13243`).** 14 files moved. `src/modules/export/` still holds `exportRoutes.test.js`, which was not in the approved list; move it to `pdf/routes/` in stage 3. The CI file is outside every git repository on this computer, so its change is on disk only.

- **Path constants:** `REPORTS_DIR` in `puppeteerPdfService.js:34` and `homepageAuditPuppeteerService.js:35` is relative to the file. Change `'..', '..'` to four levels up, or PDFs are saved in the wrong folder.
- **Also update:** `src/routes/index.js` for the export routes, and the `ssrfGuard.js` paths in `.github/workflows/backend-competitors-db-tests.yml` (two places).
- **Keep together:** `pdfReadiness.test.js` reads `puppeteerPdfService.js` as text, so both move at once. The `ssrfGuard` tests can stay where they are, with updated imports.
- **Test:** `accessibility`, `pdf`, `homepageAuditPdf`, `subscription`, `user`, `ai-investigation`, `competitors` and `src/utils`. Create one report PDF and one Quick Audit PDF.

**Files to move**

- To `src/utils/`:
  - `src/modules/ai-investigation/net/ssrfGuard.js`
- To `src/modules/pdf/controller/`:
  - `src/modules/export/exportController.js`
- To `src/modules/pdf/routes/`:
  - `src/modules/export/exportRoutes.js`
- To `src/modules/accessibility/service/`:
  - `src/services/accessibilityIssuesService.js`
  - `src/services/fastAccessibilityService.js`
- To `src/modules/app_user/service/`:
  - `src/services/businessRankingService.js`
- To `src/modules/homepageAuditPdf/service/`:
  - `src/services/homepageAuditPuppeteerService.js`
- To `src/modules/pdf/service/`:
  - `src/services/pdfGeneratorService.js`
  - `src/services/pdfReadiness.js`
  - `src/services/pdfReadiness.test.js`
  - `src/services/puppeteerPdfService.js`
- To `src/modules/subscription/service/`:
  - `src/utils/creditService.js`
- To `src/modules/subscription/validator/`:
  - `src/utils/customPlanRequestValidation.js`
- To `src/modules/user/utils/`:
  - `src/utils/oauthState.js`


### Stage 3: merge small modules into their owner

**Done on 28 Dec 2026 (commit `617a0be`).** 19 files moved: the 18 below and `exportRoutes.test.js`, now in `pdf/routes/`. The folders `aiVideo`, `otp`, `password_reset` and `export` are gone. Only import lines, one path in a test and two comments changed. The routes are the same and in the same order.

**Old paths elsewhere:** none in the frontend, `python_workers`, `video`, the plugins or the CI file. `docs/mobile-auth-api-audit.md` and `PROJECT_COST_REPORT.md` in the main project folder still name the old folders. They are dated reports, so I left them.

- **Update:** `src/routes/index.js`, `jobDispatcher.js` and imports inside `user` and `video`.
- **Do not change:** the order in which routes are mounted. `/ai-video` was already merged into one file in stage 1b.
- **Test:** `user`, `video` and `jobs` tests. Try sign-up code, password reset, creating a video and downloading it.
- **Also move:** `src/modules/export/exportRoutes.test.js` to `src/modules/pdf/routes/`, next to the routes it tests. Then delete the empty `export` folder.

**Still to do, needs approval: remove three dead endpoints (separate commit, because this changes behaviour)**

I searched the frontend, `python_workers`, the video worker and both plugins for callers and found none.

| Endpoint | Today | Remove |
|---|---|---|
| `GET /api/video/data/:projectId` | 500 once the project has a script | Route and `getVideoData` in `videoData.controller.js` |
| `GET /api/video/data/:projectId/:pageType` | Always 404, or 500 for `ai` | Route, `getPageVideoData`, and `getPageVideoData` in `videoData.service.js` |
| `GET /api/video/ai-generated/stats` | Always 500, because `/:projectId` takes the request | Route in `aiGeneratedVideo.routes.js`. The address keeps answering 500 until `/:projectId` also checks that the ID is valid; add that check in the same commit |

- Without the two data routes, `videoData.controller.js` is empty, so delete it. **Keep `VideoDataService.getVideoData`:** creating a video uses it.
- Change the checks for these endpoints in `videoRoutes.test.js` and `securityStep1.test.js` to expect "not found".
- `GET /api/ai-video/data/:projectId` works, but nothing calls it and its message points to an endpoint that goes away. Remove it in the same commit if you agree.
- **Not removed yet.** First search the production access log, because a search of the code cannot see outside callers. On the server, for nginx with its usual log folder:

```bash
sudo zgrep -hE '/api/video/data/|/api/video/ai-generated/stats' /var/log/nginx/access.log*
```

  No output means no calls in the period the logs cover; check how far back they go with `ls -l /var/log/nginx/`. Aim for at least 30 days. Any line shows the caller's address, the time and the program. If another program answers for the website, use its log folder. If there is no access log, search the backend's own output for `AISCRIPT DATA CHECK` and `VIDEO_DATA_CTRL`; that finds only the two data endpoints.

### Separate task: image removal for Business Profile posts

Not part of any stage. Do both halves in one commit, because fixing only the route would open the ownership gap.

- **Route:** the frontend calls `DELETE .../business-profile/posts/media/<filename>` (`frontend/lib/apiService.js:3840`), which does not exist. The backend has `DELETE .../posts/media`, declared after `DELETE .../posts/:postId`, which takes the request first. Add `/posts/media/:filename` above `/posts/:postId` and remove the unreachable route.
- **Ownership:** check access to the project, and delete only inside that project's own folder. Build the path from the project ID and a plain file name; refuse anything else.
- **In use:** refuse to delete an image that a published or scheduled post still uses.
- **Tests:** the owner can delete; another user is refused; another project's file name and a name containing `..` are refused; deleting a post still works. Use a temporary folder.

**Files to move**

- To `src/modules/video/controller/`:
  - `src/modules/aiVideo/controllers/aiScript.controller.js`
- To `src/modules/video/models/`:
  - `src/modules/aiVideo/models/aiScript.model.js`
- To `src/modules/video/routes/`:
  - `src/modules/aiVideo/routes/aiVideo.routes.js`
  - `src/modules/aiVideo/routes/debug.routes.js`
- To `src/modules/video/services/`:
  - `src/modules/aiVideo/services/AiHubSnapshotService.js`
  - `src/modules/aiVideo/services/aiData.service.js`
  - `src/modules/aiVideo/services/aiScript.service.js`
  - `src/modules/aiVideo/services/debugAuditFlow.service.js`
  - `src/modules/aiVideo/services/narrationGenerator.service.js`
  - `src/services/gemini.service.js`
  - `src/services/groq.service.js`
  - `src/services/scoreOnlyResponse.service.js`
  - `src/services/videoData.service.js`
- To `src/modules/user/model/`:
  - `src/modules/otp/model/Otp.js`
  - `src/modules/password_reset/model/PasswordResetSession.js`
- To `src/modules/user/service/`:
  - `src/modules/otp/service/otpService.js`
  - `src/modules/password_reset/service/passwordResetSessionService.js`
- To `src/modules/user/validator/`:
  - `src/modules/otp/validator/otpValidator.js`


### Services by folder (decision of 28 December, replaces the moves in stages 4 and 5)

The owner chose folders inside `src/services` instead of moving this code to `src/modules/google` and `src/modules/ranking`. Controllers, models and routes stay in `app_user` and `keyword_research`. The move lists in stages 4 and 5a to 5d below, and the targets in section 7, are kept only as history.

| Folder in `src/services/` | Files | Holds |
|---|---:|---|
| `google/business_profile/` | 28 | Posts, reviews, review word lists |
| `google/ads/` | 7 | Google Ads |
| `google/shared/` | 6 | Connection, tokens, saved reports |
| `google/places/` | 2 | Google Places |
| `google/search_console/`, `google/analytics/` | 1 each | One service each |
| `ranking/` | 12 | Ranking history, location lookup |
| `ai/` | 4 | `llm.js`, the only file that may call Claude, and its tests |
| `issues/` | 4 | Issue totals, on-page issues |
| `website/` | 3 | Website extraction, brand assets |
| `payments/` | 1 | Stripe |
| `security/` | 1 | Security event log |
| `tests/` | 2 | Tests that cover several services |

**Rules for new files**

1. Only one feature uses it: put it in that feature's folder in `src/modules/`.
2. Several features use it, and it calls an outside service or the database: put it in the matching folder in `src/services/`. Never leave a file at the top of `src/services/`.
3. No folder fits: make one named after the service or job, not `misc` or `common`.
4. A test goes beside the file it tests. Only tests that cover several services go in `tests/`.
5. A new call to Claude goes through `src/services/ai/llm.js`.

**Tests written first (commit `95c414a`):** 66 tests for the 49 Search Console, Analytics and Google Ads routes.

### Schema evidence by folder (done 28 December)

30 loose files in `src/modules/schema-evidence` moved into folders. Section 7 still shows their old places. It stays a module because it has its own models.

| Folder | Files | Holds |
|---|---:|---|
| `evidence/` | 10 | Proven facts for a page, schema type choice, image checks |
| `organization/` | 10 | Address, business entity, Business Profile facts |
| `breadcrumbs/` | 9 | Finding, storing and building breadcrumb trails |
| `sameAs/` | 10 | Social profile links (unchanged) |
| `checks/` | 4 | AI output guard, live fix verification |
| `shared/` | 2 | `schemaGraph.js`, reads JSON-LD |
| `model/`, `__fixtures__/` | 2, 3 | Unchanged |

### Stage 4: keyword ranking

**Agreed: `keyword_research` merges into `ranking` in this stage.** Despite its name it does no keyword research: all 11 files check, compare or show keyword positions.

- Its code already depends on `ranking` (`DataForSeoService`, `RankingParserService`, `deviceSerpScan`, `serpDevices`) and on models that move there in this stage.
- Its services are used by `seoOnboardingController.js` and `seoOnboardingRoutes.js`, which also move to `ranking`, and by `businessInfoController.js`. Left alone, the two folders would import each other.
- Its files go to `ranking/controller`, `ranking/routes`, `ranking/services` and `ranking/tests`. No file names clash.
- URLs stay the same. I found no frontend calls to its five `/api/keywords/rankings/*` routes. Check the production access log before removing any of them; that is not part of this stage.

- **Update:** `src/routes/index.js`, and the `seed:ranking-history` path in `package.json`.
- **Watch:** `page16Service.js` finds the `SeoRanking` model by name, so the model must still be loaded at start-up.
- **Test:** `ranking`, `keyword_research`, `ai_visibility`, `pdf`, `weekly_tasks` and `app_user` tests, using the scripted DataForSEO responses, not paid calls.

**Files to move**

- To `src/modules/ranking/controller/`:
  - `src/modules/keyword_research/controller/keywordRankingController.js`
  - `src/modules/keyword_research/controller/rankingComparisonController.js`
  - `src/modules/keyword_research/controller/trackedKeywordDetailsController.js`
  - `src/modules/app_user/controller/seoOnboardingController.js`
  - `src/modules/app_user/controller/seoOnboardingController.locationGuard.test.js`
  - `src/modules/app_user/controller/seoRankings.http.integration.test.js`
- To `src/modules/ranking/model/`:
  - `src/modules/app_user/model/KeywordRankingHistory.js`
  - `src/modules/app_user/model/SeoRanking.js`
  - `src/modules/app_user/model/SeoRankingCurrent.js`
- To `src/modules/ranking/routes/`:
  - `src/modules/keyword_research/routes/keywordResearchRoutes.js`
  - `src/modules/app_user/routes/seoOnboardingRoutes.js`
- To `src/modules/ranking/scripts/`:
  - `src/modules/app_user/scripts/seedRankingHistory.js`
- To `src/modules/dataforseo-api/shared/`:
  - `src/services/dataforseoLocationService.js`
- To `src/modules/ranking/services/`:
  - `src/modules/keyword_research/service/keywordOverviewProvider.js`
  - `src/modules/keyword_research/service/keywordRankingService.js`
  - `src/modules/keyword_research/service/rankingComparisonService.js`
  - `src/modules/keyword_research/service/trackedKeywordDetailsService.js`
  - `src/modules/keyword_research/service/trackedLocationSync.js`
  - `src/services/localLocationResolver.js`
  - `src/services/localLocationResolver.test.js`
  - `src/services/rankingHistoryService.js`
  - `src/services/rankingHistoryService.mobile.test.js`
  - `src/services/rankingHistoryService.partialResults.test.js`
  - `src/services/rankingHistoryService.resolution.test.js`
  - `src/services/rankingHistoryService.scanState.test.js`
  - `src/services/rankingHistoryService.test.js`
  - `src/services/serpCoverage.test.js`
  - `src/services/serpProductionRegression.test.js`
  - `src/services/websiteLocationResolverService.js`
  - `src/utils/keywordValidation.js`
- To `src/modules/ranking/tests/`:
  - `src/modules/keyword_research/tests/rankingComparison.test.js`
  - `src/modules/keyword_research/tests/trackedKeywordDetails.test.js`

### Stage 5a: Google shared connection

- **Update:** about 48 files import these, mainly for `GoogleConnection.js`. Update the `migrate:split-google-visibility` path in `package.json`.
- **Do not change:** model or collection names. The token encryption code moves unchanged, so stored tokens stay readable.
- **Test:** `app_user`, `user`, `agent`, `aiCampaign` and `social_meta` tests.

**Files to move**

- To `src/modules/google/shared/model/`:
  - `src/modules/app_user/model/GoogleConnection.js`
  - `src/modules/app_user/model/GoogleSavedReport.js`
- To `src/modules/google/shared/scripts/`:
  - `src/modules/app_user/scripts/splitGoogleVisibilityConnections.js`
- To `src/modules/google/shared/service/`:
  - `src/modules/app_user/service/googleAccountConnectionService.js`
  - `src/modules/app_user/service/googleAccountConnectionService.test.js`
  - `src/modules/app_user/service/googleTokenRevocationService.js`
  - `src/services/googleApiService.js`
  - `src/services/googleSavedReports.js`
  - `src/services/googleSavedReports.test.js`


### Stage 5b: Search Console and Analytics

- **Update:** `src/routes/index.js` (two imports).
- **Test:** `agent` and `app_user` tests. Open both report pages with saved data.

**Files to move**

- To `src/modules/google/analytics/controller/`:
  - `src/modules/app_user/controller/analyticsController.js`
- To `src/modules/google/search_console/controller/`:
  - `src/modules/app_user/controller/searchConsoleController.js`
- To `src/modules/google/analytics/mapper/`:
  - `src/modules/app_user/mapper/analyticsMapper.js`
- To `src/modules/google/analytics/model/`:
  - `src/modules/app_user/model/AnalyticsData.js`
- To `src/modules/google/search_console/model/`:
  - `src/modules/app_user/model/SearchConsoleBreakdown.js`
  - `src/modules/app_user/model/SearchConsoleData.js`
  - `src/modules/app_user/model/SearchConsoleTrend.js`
- To `src/modules/google/analytics/routes/`:
  - `src/modules/app_user/routes/analyticsRoutes.js`
- To `src/modules/google/search_console/routes/`:
  - `src/modules/app_user/routes/searchConsoleRoutes.js`
- To `src/modules/google/analytics/service/`:
  - `src/services/analyticsService.js`
- To `src/modules/google/search_console/service/`:
  - `src/services/searchConsoleService.js`


### Stage 5c: Google Ads

- **Update:** `src/routes/index.js`, and the providers in `aiCampaign`.
- **Test:** `aiCampaign` and `jobs` tests. Do not run a live publish.

**Files to move**

- To `src/modules/google/ads/controller/`:
  - `src/modules/app_user/controller/googleAdsController.js`
- To `src/modules/google/ads/model/`:
  - `src/modules/app_user/model/GoogleAdsAd.js`
  - `src/modules/app_user/model/GoogleAdsAudiencePerformance.js`
  - `src/modules/app_user/model/GoogleAdsBudgetAlert.js`
  - `src/modules/app_user/model/GoogleAdsCampaign.js`
  - `src/modules/app_user/model/GoogleAdsCampaignMetrics.js`
  - `src/modules/app_user/model/GoogleAdsCampaignSnapshot.js`
  - `src/modules/app_user/model/GoogleAdsConversionAction.js`
  - `src/modules/app_user/model/GoogleAdsDevicePerformance.js`
  - `src/modules/app_user/model/GoogleAdsGeoPerformance.js`
  - `src/modules/app_user/model/GoogleAdsKeyword.js`
  - `src/modules/app_user/model/GoogleAdsOptimizationHistory.js`
  - `src/modules/app_user/model/GoogleAdsRecommendation.js`
  - `src/modules/app_user/model/GoogleAdsSearchTerm.js`
- To `src/modules/google/ads/routes/`:
  - `src/modules/app_user/routes/googleAdsRoutes.js`
- To `src/modules/google/ads/service/`:
  - `src/services/googleAdsActivityService.js`
  - `src/services/googleAdsBudgetService.js`
  - `src/services/googleAdsCapabilityService.js`
  - `src/services/googleAdsHealthService.js`
  - `src/services/googleAdsService.js`
  - `src/services/googleAdsSyncService.js`
  - `src/utils/googleAdsDateRange.js`


### Stage 5d: Business Profile

- **Update:** `server.js` (snapshot scheduler) and `src/routes/index.js`.
- **Text paths:** `agent/tools/definitions/draftTools.test.js:144-152` names two of these files as text. This is a safety test that stops the agent replying to reviews directly, so update its paths; never delete or weaken it.
- **Test:** `npm run test:gbp` runs the whole suite despite its name, so run the Business Profile, `agent` and `app_user` tests by path. Do not send a real review reply.

**Files to move**

- To `src/modules/google/business_profile/config/`:
  - `src/config/reviewTextStopWords.js`
  - `src/config/reviewThemeTaxonomy.js`
- To `src/modules/google/business_profile/controller/`:
  - `src/modules/app_user/controller/businessProfileAnalytics.test.js`
  - `src/modules/app_user/controller/businessProfileController.discovery.test.js`
  - `src/modules/app_user/controller/businessProfileController.js`
  - `src/modules/app_user/controller/businessProfilePost.test.js`
  - `src/modules/app_user/controller/businessProfilePostController.js`
  - `src/modules/app_user/controller/businessProfileReply.test.js`
- To `src/modules/google/business_profile/model/`:
  - `src/modules/app_user/model/BusinessProfileData.js`
  - `src/modules/app_user/model/BusinessProfileMedia.js`
  - `src/modules/app_user/model/BusinessProfileMetadata.js`
  - `src/modules/app_user/model/BusinessProfilePost.js`
  - `src/modules/app_user/model/BusinessProfileReview.js`
  - `src/modules/app_user/model/BusinessProfileReviewSnapshot.js`
- To `src/modules/google/business_profile/routes/`:
  - `src/modules/app_user/routes/businessProfileRoutes.js`
- To `src/modules/google/business_profile/scripts/`:
  - `src/modules/app_user/scripts/diagnoseReviewCount.js`
- To `src/modules/google/business_profile/service/`:
  - `src/services/businessProfileMediaService.js`
  - `src/services/businessProfilePostInsights.test.js`
  - `src/services/businessProfilePostMediaService.js`
  - `src/services/businessProfilePostService.js`
  - `src/services/businessProfileReviewAnalyticsService.js`
  - `src/services/businessProfileReviewComparison.db.test.js`
  - `src/services/businessProfileReviewComparison.test.js`
  - `src/services/businessProfileReviewComparisonMetrics.js`
  - `src/services/businessProfileReviewComparisonService.js`
  - `src/services/businessProfileReviewCounts.db.test.js`
  - `src/services/businessProfileReviewKeywordService.js`
  - `src/services/businessProfileReviewMetrics.js`
  - `src/services/businessProfileReviewMetrics.test.js`
  - `src/services/businessProfileReviewReconcile.js`
  - `src/services/businessProfileReviewReconcile.test.js`
  - `src/services/businessProfileReviewSentimentService.js`
  - `src/services/businessProfileReviewService.js`
  - `src/services/businessProfileReviewSnapshot.db.test.js`
  - `src/services/businessProfileReviewSnapshot.test.js`
  - `src/services/businessProfileReviewSnapshotScheduler.js`
  - `src/services/businessProfileReviewSnapshotService.js`
  - `src/services/businessProfileReviewSync.test.js`
  - `src/services/businessProfileReviewTextInsights.test.js`
  - `src/services/businessProfileReviewTextInsightsService.js`
  - `src/services/businessProfileReviewThemeService.js`
  - `src/services/businessProfileService.js`


### Stage 6: group the social media services (optional)

`social_meta/service` has 65 loose files beside its subfolders. This stage makes them easier to find, but it has the most import edits and the least benefit. Skipping it is reasonable.

- **Path constants:** `brandFontService.js:26` and `:122` climb four levels to the project root and will need five. If missed, the server looks for customers' brand fonts in the wrong folder. `brandFontProbe.mjs` must move with it.
- **Update:** `server.js` (social scheduler), controllers and `testSupport`.
- **Test:** all `social_meta` and `src/monitoring` tests, with publishing off.

**Files to move**

- To `src/modules/social_meta/service/publishing/`:
  - `src/modules/social_meta/service/approvalWorkflow.js`
  - `src/modules/social_meta/service/approvalWorkflow.test.js`
  - `src/modules/social_meta/service/publicationLifecycle.js`
  - `src/modules/social_meta/service/socialPublishConfig.js`
  - `src/modules/social_meta/service/socialPublishConfig.test.js`
  - `src/modules/social_meta/service/socialPublishPipeline.test.js`
  - `src/modules/social_meta/service/socialPublishRecoveryService.js`
  - `src/modules/social_meta/service/socialPublishRecoveryService.test.js`
  - `src/modules/social_meta/service/socialPublishing.canRetry.test.js`
  - `src/modules/social_meta/service/socialPublishingReliability.test.js`
  - `src/modules/social_meta/service/socialPublishingService.importMeta.test.js`
  - `src/modules/social_meta/service/socialPublishingService.js`
  - `src/modules/social_meta/service/socialPublishingService.test.js`
  - `src/modules/social_meta/service/socialScheduledEdit.test.js`
  - `src/modules/social_meta/service/socialSchedulerService.js`
  - `src/modules/social_meta/service/socialSchedulerService.runOnce.test.js`
  - `src/modules/social_meta/service/socialSchedulerService.test.js`
  - `src/modules/social_meta/service/socialScheduling.test.js`
- To `src/modules/social_meta/service/brandProfile/`:
  - `src/modules/social_meta/service/brandFont.test.js`
  - `src/modules/social_meta/service/brandFontProbe.mjs`
  - `src/modules/social_meta/service/brandFontService.js`
  - `src/modules/social_meta/service/brandKitMerge.js`
  - `src/modules/social_meta/service/brandKitMerge.test.js`
  - `src/modules/social_meta/service/catalogLive.test.js`
  - `src/modules/social_meta/service/catalogPure.test.js`
  - `src/modules/social_meta/service/catalogValidation.js`
  - `src/modules/social_meta/service/socialBusinessProfile.test.js`
  - `src/modules/social_meta/service/socialBusinessProfileResolver.js`
  - `src/modules/social_meta/service/socialBusinessProfileService.js`
  - `src/modules/social_meta/service/socialProductService.js`
- To `src/modules/social_meta/service/bulkImport/`:
  - `src/modules/social_meta/service/bulkImportService.js`
  - `src/modules/social_meta/service/bulkImportService.test.js`
  - `src/modules/social_meta/service/bulkImportService.validateUpload.test.js`
- To `src/modules/social_meta/service/meta/`:
  - `src/modules/social_meta/service/dateRangeUtil.js`
  - `src/modules/social_meta/service/facebookAccountService.js`
  - `src/modules/social_meta/service/facebookInsightsService.js`
  - `src/modules/social_meta/service/facebookInsightsService.test.js`
  - `src/modules/social_meta/service/facebookOverviewService.js`
  - `src/modules/social_meta/service/facebookPageDataService.js`
  - `src/modules/social_meta/service/facebookPageDataService.test.js`
  - `src/modules/social_meta/service/instagramInsightsService.js`
  - `src/modules/social_meta/service/instagramInsightsService.test.js`
  - `src/modules/social_meta/service/instagramMediaService.js`
  - `src/modules/social_meta/service/instagramOverviewService.js`
  - `src/modules/social_meta/service/instagramOverviewService.test.js`
  - `src/modules/social_meta/service/metaApiService.errorKind.test.js`
  - `src/modules/social_meta/service/metaApiService.js`
  - `src/modules/social_meta/service/metaErrorClassifier.js`
  - `src/modules/social_meta/service/metaErrorClassifier.rateLimit.test.js`
  - `src/modules/social_meta/service/metaErrorClassifier.test.js`
  - `src/modules/social_meta/service/metaInstagramService.js`
  - `src/modules/social_meta/service/metaOAuthService.js`
  - `src/modules/social_meta/service/metaOAuthService.test.js`
  - `src/modules/social_meta/service/metaOAuthStateService.js`
  - `src/modules/social_meta/service/metaPageDiscovery.test.js`
  - `src/modules/social_meta/service/metaPageService.js`
  - `src/modules/social_meta/service/metaPageService.test.js`
  - `src/modules/social_meta/service/metaTokenService.js`
  - `src/modules/social_meta/service/metaTokenService.test.js`
  - `src/modules/social_meta/service/socialFeedService.js`
  - `src/modules/social_meta/service/socialFeedService.test.js`
  - `src/modules/social_meta/service/socialPostMapper.js`
  - `src/modules/social_meta/service/socialPostMapper.test.js`
  - `src/modules/social_meta/service/socialSyncService.js`
  - `src/modules/social_meta/service/socialSyncService.test.js`


### Stage 7: split the large files (separate approval)

This moves functions between files, so it goes beyond "locations and imports only". I suggest one file at a time, in this order:

1. `aiGeneratedVideo.routes.js`, `jobRoutes.js`, `urlSelectionController.js` and `weeklyTaskController.js`: small and well bounded.
2. `server.js`: move scheduler start-up to `src/startup/schedulers.js` and sockets to `src/socket/index.js`. Keep the order exactly, because the Stripe webhook must come before JSON parsing. `privateFiles.test.js` reads `server.js` as text.
3. `aiHubController.js`, `taskController.js` and `seoProjectController.js`.
4. The Google controllers, `seoOnboardingController.js` and `rankingHistoryService.js`.
5. `oauth.routes.js`: sign-in is sensitive, so add tests first.
6. `jobService.js` and `jobDispatcher.js` last: every audit depends on them.

`crawlMetrics.test.js` reads `jobRoutes.js` as text, so update it with that split.

## 6. Questions for you

**Your decisions so far:** delete `cleanCollections.js` (done). Remove the three campaign mocks (done). Keep `reanalyseService.js`, `issueFixStrategies.js`, `/fix-logs` and `approvalPolicy.js`. Skip stage 6. Stage 7 needs separate approval. Stage 1b is done. `keyword_research` merges into `ranking` in stage 4. The original questions are kept below for reference.

1. **Customer files:** can you make the GitHub repository private now? Should I then plan removing the 309 files from git and its history? Any copies already made by others cannot be recalled.
2. **`cleanCollections.js`:** delete it, or keep it with a confirmation and a production guard?
3. **Fix logs:** is the old `/fix-logs` API still needed? The frontend client still has the calls.
4. **`approvalPolicy.js`:** nothing in the running app uses it, though docs call it the gate for future auto-approval. Keep it for later, or connect it?
5. **Possibly unused files:** may I remove the three campaign mocks after a final check? Should `reanalyseService.js` and `issueFixStrategies.js` stay?
6. **Video routes:** which `/ai-video` file is correct?
7. **Optional work:** do you want stage 6 and stage 7?
8. **Scope:** I covered `odito_backend` only. Do you want the same audit for `python_workers`?

## 7. Every file

How to read this:

- "Same" means the file is already in the right folder.
- Every JavaScript file was parsed, and its imports were traced. Most descriptions come from the file's own header comment, its exports or its routes. I read the entry point and route index in full, and the relevant parts of files with a proposed action or an unclear description. I did not read every line of all 1,900 files.
- For tests, the description is the name of the first test or group.
- Customer files are grouped by folder at the end.

### Root, scripts, assets and plugin files (65)

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `.env.example` | Project file | same | Keep | Project root file |
| `.gitignore` | Project file | same | Keep | Project root file |
| `assets/fonts/DM_Sans/DMSans-Bold.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/DM_Sans/DMSans-Medium.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/DM_Sans/DMSans-Regular.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/DM_Sans/DMSans-SemiBold.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/Inter.var.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/Manrope.var.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/Montserrat.var.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/OpenSans-OFL.txt` | Text data | same | Keep | Runtime asset, found by path |
| `assets/fonts/OpenSans.var.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/Poppins-Bold.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/Poppins-ExtraBold.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/Poppins-Medium.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/Poppins-Regular.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/Poppins-SemiBold.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `assets/fonts/README.md` | Documentation | same | Keep | Runtime asset, found by path |
| `assets/fonts/Sora.var.ttf` | Font file | same | Keep | Runtime asset, found by path |
| `cleanCollections.js` | Deletes all documents from every collection except users | — | Needs my decision | Deletes every document except users in whatever MONGO_URI points to; no confirmation, no production guard, prints the full URI. Delete it, or guard it and move it to scripts/ |
| `docs/serp-40101-report.md` | Documentation | same | Keep | Project root file |
| `migrations/20261216_add_query_indexes.db.test.js` | Test: every index is named idx_&lt;collection>_&lt;fields> and no two share a collection +… | same | Keep | Beside the code it tests |
| `migrations/20261216_add_query_indexes.js` | Migration 2026-12-16: indexes for query shapes that had no usable index (found by scanning every find / update /… | same | Keep | Run by hand; right place |
| `package-lock.json` | JSON data | same | Keep | Project root file |
| `package.json` | JSON data | same | Keep | Project root file |
| `scripts/agentChangeSmoke.js` | DEV-ONLY end-to-end smoke check for AI SEO agent changes, against YOUR dev backend and YOUR dev WordPress site… | same | Keep | Run by hand; right place |
| `scripts/agentChangeSmoke.test.js` | Test: a complete dev configuration passes the gate | same | Keep | Beside the code it tests |
| `scripts/agentCostReport.js` | Agent cost report (admin, READ ONLY): estimated Claude spend of AI Agent runs from agent_runs.costEstimate. | same | Keep | Run by hand; right place |
| `scripts/agentQuestionEval.js` | DEV-ONLY question eval for the agent's dataset tools (agent data access). | same | Keep | Run by hand; right place |
| `scripts/agentQuestionEval.test.js` | Test: at least 40 questions, every module covered, every expected dataset exists and… | same | Keep | Beside the code it tests |
| `scripts/agentRunSmoke.js` | DEV-ONLY end-to-end smoke check of an AI SEO agent RUN (Phase 4 Step 9d/9e), against YOUR dev database, YOUR dev… | same | Keep | Run by hand; right place |
| `scripts/agentRunSmoke.test.js` | Test: agentRunSmoke refuses production, oditoai.com anywhere, bad ids, missing page… | same | Keep | Beside the code it tests |
| `scripts/agentToolsCheck.js` | DEV-ONLY check of the AI SEO agent's tool layer (Phase 3), against YOUR dev database and YOUR dev project's real… | same | Keep | Run by hand; right place |
| `scripts/agentToolsCheck.test.js` | Test: refuses production, an oditoai.com database or page, and a missing or invalid… | same | Keep | Beside the code it tests |
| `scripts/ai-visibility-openai/README.md` | Documentation | same | Keep | Run by hand; right place |
| `scripts/ai-visibility-openai/normalize.js` | Pure helpers for the OpenAI AI-visibility research test: parse the model's JSON, normalise and validate the… | same | Keep | Run by hand; right place |
| `scripts/ai-visibility-openai/normalize.test.js` | Test: parses the mocked response and extracts citations and search sources | same | Keep | Beside the code it tests |
| `scripts/ai-visibility-openai/runNashikTest.js` | OpenAI AI-visibility research test (standalone; does not start the Odito server and does not use DataForSEO). | same | Keep | Run by hand; right place |
| `scripts/aiUsageVerify.js` | DEV-ONLY check of the central AI usage log: runs ONE real, read-only agent question (real Claude call, costs a few… | same | Keep | Run by hand; right place |
| `scripts/bridge170DevChecks.js` | DEV-ONLY checks of the Odito SEO Bridge 1.7.0 on YOUR dev WordPress site (Phase 4 Step 9a). | same | Keep | Run by hand; right place |
| `scripts/countJsonLdAffectedIssues.js` | READ-ONLY report: open on-page issues per project from the rules affected by the JSON-LD crawler fix (rules… | same | Keep | Run by hand; right place |
| `scripts/encryptPlaintextCredentials.js` | One-off migration: encrypt credentials that are still stored as plaintext (rows saved before field-level… | same | Keep | Run by hand; right place |
| `scripts/encryptPlaintextCredentials.test.js` | Test: encryptPlaintextCredentials | same | Keep | Beside the code it tests |
| `scripts/ensureLlmUsageIndexes.js` | One-off / deploy step: creates the AI usage indexes. | same | Keep | Run by hand; right place |
| `scripts/reportWordPressPush.js` | How many connected WordPress sites block Odito's signed requests (and would need the pull queue)? | same | Keep | Run by hand; right place |
| `scripts/serp-validation/validate-serp-ranking.mjs` | Controlled validation of Odito's SERP ranking engine against ONE keyword, Desktop and Mobile independently. | same | Keep | Run by hand; right place |
| `scripts/weeklyTasksDevRun.js` | Weekly Tasks — dev-only real run on LOCAL dev data (Step 1 check). | same | Keep | Run by hand; right place |
| `server.js` | Starts the app: config, sockets, database, schedulers, middleware, routes | same | Split | 780 lines: start-up checks, sockets, 20 schedulers, middleware and debug routes. Take out src/startup/schedulers.js, src/socket/index.js and a debug route file |
| `storage/plugin/odito-lead-capture.zip` | Packaged WordPress plugin | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/admin/assets/css/admin.css` | Stylesheet | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/admin/assets/js/admin.js` | Odito Lead Capture — admin settings page. | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/admin/views/settings.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/includes/class-odito-admin.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/includes/class-odito-api.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/includes/class-odito-cf7-capture.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/includes/class-odito-connection.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/includes/class-odito-divi-capture.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/includes/class-odito-forms.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/includes/class-odito-queue.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/includes/class-odito-security.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/includes/class-odito-submission-dispatcher.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/languages/README.md` | Documentation | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/odito.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/readme.txt` | Text data | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-lead-capture/uninstall.php` | PHP code | same | Keep | Runtime asset, found by path |
| `storage/plugin/odito-seo-bridge.zip` | Packaged WordPress plugin | same | Keep | Runtime asset, found by path |

### src/config (20)

Paths are inside `src/config/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `database.js` | Connects to MongoDB and hides credentials in logs | same | Keep | Shared app code |
| `env.js` | Reads and validates environment variables at start-up | same | Keep | Shared app code |
| `env.test.js` | Test: validateEnvironment — production BACKEND_URL warning | same | Keep | Beside the code it tests |
| `industries.js` | Industry taxonomy: the stable, machine-readable values a project's `industry` may hold, with their display labels. | same | Keep | Shared app code |
| `industries.test.js` | Test: the frontend industry list mirrors the backend taxonomy exactly | same | Keep | Beside the code it tests |
| `issueMetadata.js` | Issue Metadata Configuration Maps issue_code -> difficulty level for the On-Page Issues dashboard and the… | same | Keep | Shared app code |
| `issueMetadata.test.js` | Test: ISSUE_METADATA keys | same | Keep | Beside the code it tests |
| `llmModels.clients.test.js` | Test: HTTP clients: Sonnet / Haiku only | same | Keep | Beside the code it tests |
| `llmModels.js` | Claude model per feature: ONE place. | same | Keep | Shared app code |
| `llmModels.test.js` | Test: llmModels: every Claude call uses Haiku 5.5 (owner decision 2026-12-05) | same | Keep | Beside the code it tests |
| `modelPrices.js` | Claude prices for the central usage log (src/services/llm.js, the `llm_calls` collection and… | same | Keep | Shared app code |
| `passwordPolicy.js` | Single source of truth for the minimum password length. | same | Keep | Shared app code |
| `plans.js` | Central subscription plan configuration. | same | Keep | Shared app code |
| `plans.recrawls.test.js` | Test: plan manual recrawl allowance (config) | same | Keep | Beside the code it tests |
| `reviewTextStopWords.js` | Stop words + token rules for review keyword extraction. | `src/modules/google/business_profile/config/` | Move | Word lists used only by review analysis |
| `reviewThemeTaxonomy.js` | Review theme taxonomy - deterministic, configurable topic definitions. | `src/modules/google/business_profile/config/` | Move | Word lists used only by review analysis |
| `seoRulesVersions.js` | User-facing notes for on-page SEO rule versions. | same | Keep | Shared app code |
| `seoRulesVersions.test.js` | Test: current version matches the python auditor and every python version has a note | same | Keep | Beside the code it tests |
| `socialAiAllowance.js` | Social Media AI - monthly calendar allowance per subscription plan. | same | Keep | Shared app code |
| `socialAiAllowance.test.js` | Test: carries the entitlement | same | Keep | Beside the code it tests |

### src/middleware (17)

Paths are inside `src/middleware/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `auth.middleware.js` | Project ownership and admin checks (validateProjectAccess, requireAdmin) | same | Keep | Shared app code |
| `auth.middleware.test.js` | Test: resolveProjectId: single source is returned | same | Keep | Beside the code it tests |
| `cspReport.js` | Routes (1): POST /csp-report | same | Keep | Shared app code |
| `fileRoutes.js` | The only files this server hands out without a login header. | same | Keep | Shared app code |
| `hideInternalErrors.js` | Keeps internal details out of error responses in production. | same | Keep | Shared app code |
| `hideInternalErrors.test.js` | Test: internal text in a 5xx answer is replaced, and the stack is dropped | same | Keep | Beside the code it tests |
| `httpCache.js` | HTTP caching headers (2026-12-16). | same | Keep | Shared app code |
| `httpCache.test.js` | Test: GET /api/plans: public 5 min with an ETag, a revalidation is a 304 | same | Keep | Beside the code it tests |
| `privateFiles.test.js` | Test: post images and avatars stay open; every other stored file has no address | same | Keep | Beside the code it tests |
| `publicApi.js` | Deny by default: every /api request needs a signed-in user, unless it is on PUBLIC_API below. | same | Keep | Shared app code |
| `publicApi.test.js` | Test: the walk finds the routes (guards against a broken walk passing vacuously) | same | Keep | Beside the code it tests |
| `securityStep1.test.js` | Test: worker route needs the secret: ${m} ${p} | same | Keep | Beside the code it tests |
| `securityStep5.test.js` | Test: turnstile: without a secret, production refuses and development lets through | same | Keep | Beside the code it tests |
| `securityStep6.test.js` | Test: session cookie options | same | Keep | Beside the code it tests |
| `turnstile.js` | Cloudflare Turnstile check (security hardening step 5) for public forms that bots abuse: sign-up, forgot password… | same | Keep | Shared app code |
| `validate.js` | Terminates a request with a 400 if any express-validator check in the preceding chain failed. | same | Keep | Shared app code |
| `workerAuth.js` | Worker-to-backend authentication (and the header the backend sends to the workers). | same | Keep | Shared app code |

### src/modules/accessibility (3)

Paths are inside `src/modules/accessibility/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/accessibilityController.js` | Get accessibility issues from seo_page_issues collection Uses the same aggregation logic as On-Page issues | same | Keep | HTTP layer in its feature |
| `controller/fastAccessibilityController.js` | Public endpoint for a quick accessibility scan | same | Keep | HTTP layer in its feature |
| `routes/accessibilityRoutes.js` | Routes (2): POST /fast-audit, GET /issues | same | Keep | Routes in its feature |

### src/modules/agent (111)

Paths are inside `src/modules/agent/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `capabilities.js` | The ONE list of what the AI agent can fix, and how. | same | Keep | In its feature |
| `capabilities.test.js` | Test: capability registry = the one source of truth | same | Keep | Beside the code it tests |
| `config.js` | Agent change settings. Every value has a safe default; env variables only tune them. | same | Keep | In its feature |
| `controller/agentCapabilities.conditions.db.test.js` | Test: theme / snippet entity -> not fixable, with the reason and manual steps; Rank… | same | Keep | Beside the code it tests |
| `controller/agentChangeController.js` | HTTP layer for AI SEO agent changes. | same | Keep | HTTP layer in its feature |
| `controller/agentRunController.js` | HTTP layer for AI SEO agent runs. | same | Keep | HTTP layer in its feature |
| `controller/agentSettingsController.js` | Agent settings and side data for the agent UI (Phase 5). | same | Keep | HTTP layer in its feature |
| `controller/agentSuggestionController.js` | HTTP layer for agent suggestions (service/suggestionService.js). | same | Keep | HTTP layer in its feature |
| `costControls.js` | Agent cost controls — ONE place for what each kind of agent task may spend. | same | Keep | In its feature |
| `costControls.test.js` | Test: classifyTask | same | Keep | Beside the code it tests |
| `data/catalog.test.js` | Test: catalog: no EXCLUDED or ASK-ME collection, no ASK-ME field, no field exposes… | same | Keep | Beside the code it tests |
| `data/catalog/define.js` | Dataset catalog definitions. | same | Keep | In its feature |
| `data/catalog/google.js` | Stored Google data (Search Console, GA4, Business Profile) and Google AI Overview visibility. | same | Keep | In its feature |
| `data/catalog/index.js` | The agent's dataset catalog: every per-project collection the agent may read, as named datasets (see define.js). | same | Keep | In its feature |
| `data/catalog/quality.js` | Performance, accessibility and the AI-search audit (AEO / AISO / GEO). | same | Keep | In its feature |
| `data/catalog/searchData.js` | Rankings, organic keywords, backlinks, DataForSEO overview snapshots and competitors. | same | Keep | In its feature |
| `data/catalog/siteAudit.js` | Site audit: crawl results (issues, page SEO, scores, links), technical checks, audit history, tasks and fixes. | same | Keep | In its feature |
| `data/catalog/work.js` | Tasks and fixes, social media and Google Ads. | same | Keep | In its feature |
| `data/datasetService.db.test.js` | Test: every dataset: only this project\'s rows, even with crafted filters;… | same | Keep | Beside the code it tests |
| `data/datasetService.js` | Runs catalog queries against MongoDB. | same | Keep | In its feature |
| `data/queryBuilder.js` | Builds aggregation pipelines for the dataset tools from the CATALOG ONLY. | same | Keep | In its feature |
| `llm/agentLlm.js` | agentLlm — the agent loop's adapter over the EXISTING Claude client (recommendations/service/claudeService.js… | same | Keep | In its feature |
| `llm/agentLlm.test.js` | Test: agentLlm retries | same | Keep | Beside the code it tests |
| `llm/fakeAgentLlm.js` | DEV-ONLY fake model for agent runs (Phase 5), so the agent UI can be exercised end to end without Anthropic… | same | Keep | In its feature |
| `llm/fakeAgentLlm.test.js` | Test: production guard | same | Keep | Beside the code it tests |
| `model/AgentChange.js` | Database model AgentChange | same | Keep | Model in its feature |
| `model/AgentChange.test.js` | Test: transition table (pure, no database) | same | Keep | Beside the code it tests |
| `model/AgentIndexStatusCache.js` | Database model AgentIndexStatusCache | same | Keep | Model in its feature |
| `model/AgentRun.js` | Database model AgentRun | same | Keep | Model in its feature |
| `model/AgentRunStep.js` | Database model AgentRunStep | same | Keep | Model in its feature |
| `model/AgentSearchConsoleCache.js` | Database model AgentSearchConsoleCache | same | Keep | Model in its feature |
| `model/AgentSuggestion.js` | Database model AgentSuggestion | same | Keep | Model in its feature |
| `model/AgentToolCall.js` | Database model AgentToolCall | same | Keep | Model in its feature |
| `model/AgentToolPolicy.js` | Database model AgentToolPolicy | same | Keep | Model in its feature |
| `model/AgentUsageCounter.js` | Database model AgentUsageCounter | same | Keep | Model in its feature |
| `model/ReviewReplyDraft.js` | Database model ReviewReplyDraft | same | Keep | Model in its feature |
| `prompt/agentPrompt.js` | The AI SEO agent's system prompt and task messages (Phase 4). | same | Keep | In its feature |
| `routes/agentChangeRoutes.js` | Routes (10): GET /:projectId/agent/changes, GET /:projectId/agent/changes/counts, … | same | Keep | Routes in its feature |
| `routes/agentChangeRoutes.test.js` | Test: agent change routes | same | Keep | Beside the code it tests |
| `routes/agentRunRoutes.js` | Routes (11): POST /:projectId/agent/runs, POST /:projectId/agent/author-fix, … | same | Keep | Routes in its feature |
| `routes/agentRunRoutes.test.js` | Test: agent run routes | same | Keep | Beside the code it tests |
| `routes/agentSettingsRoutes.js` | Routes (6): GET /:projectId/agent/tools, GET /:projectId/agent/capabilities, … | same | Keep | Routes in its feature |
| `routes/agentSettingsRoutes.test.js` | Test: GET /agent/capabilities | same | Keep | Beside the code it tests |
| `service/agentEvents.js` | Socket.IO progress events for agent runs. | same | Keep | In its feature |
| `service/agentRunRecovery.js` | Crash/restart recovery for agent runs (same pattern as the investigation and agent-change schedulers). | same | Keep | In its feature |
| `service/agentRunner.cost.db.test.js` | Test: precheck | same | Keep | Beside the code it tests |
| `service/agentRunner.costFollowups.db.test.js` | Test: run counting | same | Keep | Beside the code it tests |
| `service/agentRunner.db.test.js` | Test: happy path | same | Keep | Beside the code it tests |
| `service/agentRunner.js` | agentRunner — the AI SEO agent loop (Phase 4). | same | Keep | In its feature |
| `service/agentRunner.siteLine.test.js` | Test: siteLine: the project address the agent is given | same | Keep | Beside the code it tests |
| `service/agentRunner.textToolCall.db.test.js` | Test: text tool-call detection (pure) | same | Keep | Beside the code it tests |
| `service/approvalPolicy.js` | The single rule for whether an AgentChange may EVER be approved without a person. | — | Needs my decision | Only its test imports it, but docs call it the gate for future auto-approval. Not enforced anywhere today |
| `service/approvalPolicy.test.js` | Test: canAutoApprove is false whenever review.humanRequired is true | same | Keep | Beside the code it tests |
| `service/capabilityConditions.js` | The capability registry plus one project's site conditions, read from its open audit findings: `site: { fixable,… | same | Keep | In its feature |
| `service/changeScheduler.js` | Periodic sweep for agent changes. | same | Keep | In its feature |
| `service/changeService.breadcrumb.test.js` | Test: breadcrumb_schema: one site-wide change | same | Keep | Beside the code it tests |
| `service/changeService.js` | changeService: propose -> approve -> execute -> undo for AI SEO agent writes, on AgentChange records. | same | Keep | In its feature |
| `service/changeService.organization.test.js` | Test: organization_schema: one site-wide change | same | Keep | Beside the code it tests |
| `service/changeService.test.js` | Test: propose | same | Keep | Beside the code it tests |
| `service/issueRequest.js` | The first chat message for "Fix with AI" on an On-Page issue, written by the server (the WordPress plugin's… | same | Keep | In its feature |
| `service/suggestionService.js` | suggestionService: the owner's review of an agent suggestion in the chat, BEFORE it reaches the change log. | same | Keep | In its feature |
| `service/suggestionService.test.js` | Test: suggestions: dislike -> regenerate (max 3 kept) -> choose | same | Keep | Beside the code it tests |
| `service/toolCallLog.js` | Logs every agent tool call (allowed or refused) to agent_tool_calls and LoggerUtil. | same | Keep | In its feature |
| `service/toolCallLog.test.js` | Test: records are stored with a 30-day TTL index and redacted input | same | Keep | Beside the code it tests |
| `service/toolPolicyService.js` | Reads and saves which agent tools a project allows | same | Keep | In its feature |
| `service/toolPolicyService.test.js` | Test: default is "ask"; "never" is stored and read back per project and tool | same | Keep | Beside the code it tests |
| `service/usageCounterService.js` | Agent usage counters (agent_usage_counters): atomic $inc upserts for the project's month, the user's month and the… | same | Keep | In its feature |
| `testSupport/agentRunHarness.js` | Test harness for agent runs: a SCRIPTED fake Anthropic client, a fake website (Bridge readers/writers that record… | same | Keep | Test support beside its feature |
| `tools/altVision.js` | altVision — for alt-text tasks only (AGENT_ALT_TEXT_VISION=true): fetches the images a read_page_seo result lists… | same | Keep | In its feature |
| `tools/altVision.test.js` | Test: altVision | same | Keep | Beside the code it tests |
| `tools/context.js` | Builds the tool context (ctx) on the SERVER, from an authenticated request or a job, never from tool input. | same | Keep | In its feature |
| `tools/definitions/authorFixTools.js` | Author & Schema Auto-Fix in the AI Agent ("Fix with AI" on the On-Page list). | same | Keep | In its feature |
| `tools/definitions/authorFixTools.test.js` | Test: author_fix tools | same | Keep | Beside the code it tests |
| `tools/definitions/breadcrumbTools.js` | BreadcrumbList schema as ONE site-wide fix (Odito SEO Bridge 1.11.0). | same | Keep | In its feature |
| `tools/definitions/dataTools.js` | Dataset tools: answer questions about ANY data Odito stores for the project, through the safe dataset catalog… | same | Keep | In its feature |
| `tools/definitions/draftTools.db.test.js` | Test: stores a draft, re-drafting replaces the open draft; the review document is not… | same | Keep | Beside the code it tests |
| `tools/definitions/draftTools.js` | The v1 DRAFT tool: draft_review_reply. | same | Keep | In its feature |
| `tools/definitions/draftTools.test.js` | Test: draft_review_reply | same | Keep | Beside the code it tests |
| `tools/definitions/index.js` | The agent's v1 tool definitions (see ../toolDefinition.js): read tools (Phase 3 Step 4), propose tools (Step 5)… | same | Keep | In its feature |
| `tools/definitions/organizationTools.js` | Organization schema as ONE site-wide fix (Rank Math's Knowledge Graph / Local SEO settings: name, logo, business… | same | Keep | In its feature |
| `tools/definitions/organizationTools.test.js` | Test: organization_fix_preview / propose_organization_schema | same | Keep | Beside the code it tests |
| `tools/definitions/proposeTools.db.test.js` | Test: propose_meta_title stores a "proposed" AgentChange with the reason and writes… | same | Keep | Beside the code it tests |
| `tools/definitions/proposeTools.js` | The v1 PROPOSE tools. Each one only calls Phase 2's changeService.propose(): it reads the live value, validates… | same | Keep | In its feature |
| `tools/definitions/proposeTools.test.js` | Test: listing and policy | same | Keep | Beside the code it tests |
| `tools/definitions/readTools.db.test.js` | Test: findIssues: this project only, excluded left out, most severe first, total… | same | Keep | Beside the code it tests |
| `tools/definitions/readTools.js` | The v1 READ tools. They only read: Odito's own stored data (issues, crawl, reviews), the Bridge readers Phase 2's… | same | Keep | In its feature |
| `tools/definitions/readTools.test.js` | Test: listing: a missing connection hides the tool, it is not an error | same | Keep | Beside the code it tests |
| `tools/definitions/suggestTools.js` | suggest_change: one suggested value for one page field, which the owner reviews in the chat (AgentSuggestion):… | same | Keep | In its feature |
| `tools/definitions/suggestTools.test.js` | Test: suggest_change (no WordPress: a card with Copy + Connect WordPress) | same | Keep | Beside the code it tests |
| `tools/phase3.acceptance.test.js` | Test: 1. every tool call goes through runTool and nothing else | same | Keep | Beside the code it tests |
| `tools/refusal.js` | A deliberate, explainable refusal of a tool call. | same | Keep | In its feature |
| `tools/registry.js` | The agent tool registry and dispatcher. | same | Keep | In its feature |
| `tools/registry.test.js` | Test: tool definitions are checked at registration | same | Keep | Beside the code it tests |
| `tools/resultTrim.js` | resultTrim — makes a SUCCESSFUL read tool result smaller before it goes back to the model (agent cost controls). | same | Keep | In its feature |
| `tools/resultTrim.test.js` | Test: requestRefs / pathOf / imageKey | same | Keep | Beside the code it tests |
| `tools/siteText.js` | Wraps every piece of site text in a tool result with Phase 1's helper (utils/untrustedText.js) before the model… | same | Keep | In its feature |
| `tools/toolConfig.js` | Agent tool limits. Defaults are safe; env variables only tune them. | same | Keep | In its feature |
| `tools/toolDefinition.js` | The shape of an agent tool, checked when a tool is registered (a malformed tool fails at startup, not at call… | same | Keep | In its feature |
| `tools/validation.js` | The checks runTool applies before a tool's handler (agent/tools/registry.js). | same | Keep | In its feature |
| `tools/validation.test.js` | Test: forbidden fields | same | Keep | Beside the code it tests |
| `tools/writerContract.js` | The contract between the change service (agent/service/changeService.js) and one writer per tool… | same | Keep | In its feature |
| `tools/writers/breadcrumbSchemaWriter.js` | Agent writer for Odito's site-wide BreadcrumbList output (Odito SEO Bridge 1.11.0: GET/PUT /odito/v1/breadcrumbs). | same | Keep | In its feature |
| `tools/writers/common.js` | Shared pieces of the agent writers: how a failure from the WordPress / Bridge services becomes a WriterError of… | same | Keep | In its feature |
| `tools/writers/faqSchemaWriter.js` | Agent writer for FAQPage schema through the Odito SEO Bridge (/odito/v1/faq-schema/{postId}). | same | Keep | In its feature |
| `tools/writers/imageAltWriter.js` | Agent writer for an image's alt text in the WordPress media library, through the Odito SEO Bridge (1.5.0+):… | same | Keep | In its feature |
| `tools/writers/index.js` | Registry of agent writers, one per tool (see ../writerContract.js). | same | Keep | In its feature |
| `tools/writers/organizationSchemaWriter.js` | Agent writer for the site's Organization schema: Rank Math's Knowledge Graph / Local SEO settings (name, logo,… | same | Keep | In its feature |
| `tools/writers/organizationSchemaWriter.shared.test.js` | Test: home: Rank Math + the snippet under one @id with the address -> verified | same | Keep | Beside the code it tests |
| `tools/writers/seoFieldWriters.js` | Agent writers for the per-post SEO fields the Odito SEO Bridge exposes on PUT /odito/v1/seo/{postId}: meta title… | same | Keep | In its feature |
| `tools/writers/wixHomepageSeoWriter.js` | Writers for the SEO title + meta description of a Wix page, changed in ONE Wix "Set Item SEO Tags" call (publish:… | same | Keep | In its feature |
| `tools/writers/writers.test.js` | Test: SEO field writers (Bridge /seo/{postId}) | same | Keep | Beside the code it tests |

### src/modules/ai-investigation (48)

Paths are inside `src/modules/ai-investigation/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `README.md` | Documentation | same | Keep | In its feature |
| `capabilities/fixCapabilities.js` | fixCapabilities — what Odito can ACTUALLY do about an issue, from its own registries. | same | Keep | In its feature |
| `contract/contractAndPrompt.test.js` | Test: extractJson: plain, fenced and prose-wrapped; rejects garbage | same | Keep | Beside the code it tests |
| `contract/evidenceBasis.js` | evidenceBasis — how well each material statement of a diagnosis is supported, decided by the SERVER from the… | same | Keep | In its feature |
| `contract/investigationContract.js` | investigationContract — the validated shape of an investigation result, and the guards between the model and… | same | Keep | In its feature |
| `controller/investigationController.js` | Investigation HTTP handlers. | same | Keep | HTTP layer in its feature |
| `evidence/evidence.test.js` | Test: inspectHtml: reads JSON-LD (valid + broken), visible breadcrumb, images without… | same | Keep | Beside the code it tests |
| `evidence/evidenceCollector.js` | evidenceCollector — gathers the evidence an investigation plan asks for, into an EvidenceLedger. | same | Keep | In its feature |
| `evidence/evidenceLedger.js` | EvidenceLedger — the traceable record of everything an investigation looked at. | same | Keep | In its feature |
| `evidence/investigationPlans.js` | investigationPlans — which evidence an issue needs. | same | Keep | In its feature |
| `evidence/pageInspector.js` | pageInspector — turns HTML into a bounded, category-agnostic set of page facts. | same | Keep | In its feature |
| `evidence/renderComparison.js` | renderComparison — what JavaScript changed: raw HTML facts vs rendered DOM facts (both produced by the SAME… | same | Keep | In its feature |
| `evidence/renderDecision.js` | renderDecision — should this investigation pay for a browser render? | same | Keep | In its feature |
| `integration/api.integration.test.js` | Test: route -> controller -> service -> MongoDB | same | Keep | Beside the code it tests |
| `integration/harness.mjs` | Integration harness: seeds an ISOLATED test database (never the dev/prod one), mints real Odito JWTs, and talks to… | same | Keep | In its feature |
| `integration/liveCheck.mjs` | LIVE check (real external services). | same | Keep | In its feature |
| `integration/liveEvidence.mjs` | LIVE evidence check (real website, no model, no database). | same | Keep | In its feature |
| `integration/liveOrgCapture.mjs` | LIVE capture (real site + real Claude + real server), opt-in. | same | Keep | In its feature |
| `integration/liveRender.mjs` | LIVE render check (real website, real Chrome, production SSRF policy). | same | Keep | In its feature |
| `llm/investigationLlm.js` | investigationLlm — thin adapter over the EXISTING Claude provider (recommendations/service/claudeService.js). | same | Keep | In its feature |
| `model/Investigation.js` | Database model Investigation | same | Keep | Model in its feature |
| `net/__fixtures__/tlsChild.mjs` | Child process for tls.integration.test.js. | same | Keep | Test support beside its feature |
| `net/ssrfGuard.js` | ssrfGuard — the only way the investigation engine touches the network. | `src/utils/` | Move | Security helper used by 4 features and 2 shared services, so shared code imports a feature today |
| `net/ssrfGuard.test.js` | Test: isBlockedIp: private, loopback, link-local, metadata and reserved IPv4 are… | same | Keep | Beside the code it tests |
| `net/tls.integration.test.js` | Test: pinned TLS: certificate + SNI are validated against the ORIGINAL hostname; a… | same | Keep | Beside the code it tests |
| `net/transport.test.js` | Test: transport: connects to the PINNED address even though the URL host would… | same | Keep | Beside the code it tests |
| `prompt/masterPrompt.js` | masterPrompt — the ONE versioned prompt used for every issue category. | same | Keep | In its feature |
| `render/investigationRenderer.js` | investigationRenderer — the `deps.renderPage` implementation: Odito's existing shared Chromium (pdfBrowserService)… | same | Keep | In its feature |
| `render/navigationPolicy.js` | navigationPolicy — what a rendered page is allowed to request. | same | Keep | In its feature |
| `render/render.browser.test.js` | Test: rendered DOM differs from raw HTML: JSON-LD and breadcrumb nav that only exist… | same | Keep | Beside the code it tests |
| `routes/investigationRoutes.js` | Routes (7): POST /investigations, GET /investigations/:investigationId, … | same | Keep | Routes in its feature |
| `service/approvalRuntime.js` | Process-wide approval service on the real store and the real capability rules. | same | Keep | In its feature |
| `service/approvalService.js` | approvalService — approval of ONE exact proposal, enforced by the backend at the moment of applying. | same | Keep | In its feature |
| `service/defaultDeps.js` | defaultDeps — production wiring of the engine's dependencies onto Odito's EXISTING services. | same | Keep | In its feature |
| `service/fixPreparationService.js` | fixPreparationService — the bridge from a finished investigation to Odito's EXISTING fix workflow. | same | Keep | In its feature |
| `service/investigationOrchestrator.js` | investigationOrchestrator — the pipeline (diagnosis only; it never executes a fix): validate issue -> plan ->… | same | Keep | In its feature |
| `service/investigationStore.js` | investigationStore — persistence for investigations. | same | Keep | In its feature |
| `service/lifecycleAndHttp.test.js` | Test: capabilities: an issue with no adapter is not_supported with a manual-plan… | same | Keep | Beside the code it tests |
| `service/lifecycleService.js` | lifecycleService — the honest "proposed -> applied -> verified" state of an investigation's fix. | same | Keep | In its feature |
| `service/pipeline.test.js` | Test: BreadcrumbList missing: investigates the live page, sibling and homepage,… | same | Keep | Beside the code it tests |
| `service/proposalBinding.js` | proposalBinding — ties a proposal to the exact (investigation, project, issue, page) it was made for. | same | Keep | In its feature |
| `service/recoveryScheduler.js` | Crash/restart recovery for investigations. | same | Keep | In its feature |
| `structuredData/breadcrumbAnalyzer.js` | breadcrumbAnalyzer — establishes (or honestly fails to establish) a page's breadcrumb hierarchy from evidence, and… | same | Keep | In its feature |
| `structuredData/breadcrumbHierarchy.test.js` | Test: VERIFIED: the page is a top-level item of the homepage menu -> Home is its… | same | Keep | Beside the code it tests |
| `structuredData/organizationAddress.test.js` | Test: missing Organization address, no confirmed address: entity recognised, NO… | same | Keep | Beside the code it tests |
| `structuredData/organizationAddressAnalyzer.js` | organizationAddressAnalyzer — "the Organization entity has no (complete) address". | same | Keep | In its feature |
| `structuredData/registry.js` | Structured-data analyzers: plug-ins that derive verified facts for one schema family from the evidence ledger and… | same | Keep | In its feature |
| `testKit.js` | Test fixtures for the investigation engine: a scripted website, a scripted model, an in-memory store. | `src/modules/ai-investigation/testSupport/` | Move | Test helper, not product code |

### src/modules/aiCampaign (98)

Paths are inside `src/modules/aiCampaign/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `constants/aiCampaignEnums.js` | AI Campaign Builder — shared enums, controlled vocabularies, and the status transition table. | same | Keep | In its feature |
| `constants/automationConfig.js` | Phase 8 automation guardrail limits — every value here is a CEILING the server enforces regardless of what a… | same | Keep | In its feature |
| `constants/automationEnums.js` | Automation & Autonomous Optimization Controls — Phase 8 controlled vocabulary. | same | Keep | In its feature |
| `constants/editableStatuses.js` | Draft statuses AI conversational editing (Phase 4) is allowed to touch. | same | Keep | In its feature |
| `constants/editingConfig.js` | Conversational AI campaign editing — configuration (Phase 4). | same | Keep | In its feature |
| `constants/generationConfig.js` | AI Campaign Generation — configuration (Phase 2). | same | Keep | In its feature |
| `constants/optimizationConfig.js` | Configurable thresholds for the deterministic opportunity detector and AI cost/safety controls (Phase 7, spec… | same | Keep | In its feature |
| `constants/optimizationEnums.js` | Google Ads Performance + AI Optimization — controlled vocabulary (Phase 7). | same | Keep | In its feature |
| `constants/proposalEnums.js` | AI Campaign Change Proposal — controlled vocabulary (Phase 4). | same | Keep | In its feature |
| `constants/publishEnums.js` | Google Ads Publish Pipeline — controlled vocabulary (Phase 6). | same | Keep | In its feature |
| `constants/validationEnums.js` | Pre-publish validation — controlled vocabulary (Phase 5). | same | Keep | In its feature |
| `controller/campaignAutomationController.js` | AI Campaign Automation controller (Phase 8) — THIN, same discipline as every prior phase's controller: auth +… | same | Keep | HTTP layer in its feature |
| `controller/campaignDraftController.js` | AI Campaign Draft controller — THIN. | same | Keep | HTTP layer in its feature |
| `controller/campaignGenerationController.js` | AI Campaign Generation controller (Phase 2) — THIN. | same | Keep | HTTP layer in its feature |
| `controller/campaignOptimizationController.js` | AI Campaign Performance + Optimization controller (Phase 7) — THIN. | same | Keep | HTTP layer in its feature |
| `controller/campaignProposalController.js` | AI Campaign Change Proposal controller (Phase 4) — THIN. | same | Keep | HTTP layer in its feature |
| `controller/campaignPublishController.js` | AI Campaign Publish controller (Phase 6) — THIN. | same | Keep | HTTP layer in its feature |
| `controller/campaignValidationController.js` | AI Campaign Validation controller (Phase 5) — THIN. | same | Keep | HTTP layer in its feature |
| `middleware/aiCampaignRateLimiter.js` | Rate limiting for the AI campaign generation endpoint (spec §26). | same | Keep | In its feature |
| `model/AiCampaignAutomationPolicy.js` | Database model AiCampaignAutomationPolicy | same | Keep | Model in its feature |
| `model/AiCampaignAutomationRun.js` | Database model AiCampaignAutomationRun | same | Keep | Model in its feature |
| `model/AiCampaignChangeProposal.js` | Database model AiCampaignChangeProposal | same | Keep | Model in its feature |
| `model/AiCampaignDraft.js` | Database model AiCampaignDraft | same | Keep | Model in its feature |
| `model/AiCampaignOptimizationExecution.js` | Database model AiCampaignOptimizationExecution | same | Keep | Model in its feature |
| `model/AiCampaignOptimizationOpportunity.js` | Database model AiCampaignOptimizationOpportunity | same | Keep | Model in its feature |
| `model/AiCampaignOptimizationRecommendation.js` | Database model AiCampaignOptimizationRecommendation | same | Keep | Model in its feature |
| `model/AiCampaignPublishAttempt.js` | Database model AiCampaignPublishAttempt | same | Keep | Model in its feature |
| `model/AiCampaignValidationResult.js` | Database model AiCampaignValidationResult | same | Keep | Model in its feature |
| `prompts/campaignOutputSchema.js` | Single source of truth for the STRUCTURED OUTPUT contract Claude must return (spec §10/§11/§12). | same | Keep | In its feature |
| `prompts/editCampaignPrompt.js` | Campaign-EDITING prompt (Phase 4) — the ONLY place this prompt's text and version live. | same | Keep | In its feature |
| `prompts/generateCampaignPrompt.js` | Campaign-generation prompt — the ONLY place prompt text and the prompt version live (spec §10 / §22). | same | Keep | In its feature |
| `prompts/generateOptimizationPrompt.js` | Prompt for campaign optimisation advice | same | Keep | In its feature |
| `prompts/optimizationOutputSchema.js` | Structured-output contract for Claude optimization recommendations (Phase 7, spec §15). | same | Keep | In its feature |
| `prompts/proposalOutputSchema.js` | Single source of truth for the STRUCTURED OUTPUT contract of a campaign EDIT proposal (Phase 4, spec §15). | same | Keep | In its feature |
| `providers/claudeCampaignEditProvider.js` | ClaudeCampaignEditProvider — the ONLY code in Phase 4 that talks to the Anthropic API for conversational campaign… | same | Keep | In its feature |
| `providers/claudeCampaignOptimizationProvider.js` | ClaudeCampaignOptimizationProvider — the ONLY code in Phase 7 that talks to the Anthropic API for optimization… | same | Keep | In its feature |
| `providers/claudeCampaignProvider.js` | ClaudeCampaignProvider — the ONLY code in Phase 2 that talks to the Anthropic API. | same | Keep | In its feature |
| `providers/googleAdsOptimizationProvider.js` | googleAdsOptimizationProvider — Phase 7. | same | Keep | In its feature |
| `providers/googleAdsPublishProvider.assets.test.js` | Test: createCampaignAssets | same | Keep | Beside the code it tests |
| `providers/googleAdsPublishProvider.js` | googleAdsPublishProvider — Phase 6. | same | Keep | In its feature |
| `providers/mockClaudeCampaignEditProvider.js` | MockClaudeCampaignEditProvider — test double for ClaudeCampaignEditProvider. | — | Possibly unused | No file imports it, tests included |
| `providers/mockClaudeCampaignOptimizationProvider.js` | MockClaudeCampaignOptimizationProvider — test double for ClaudeCampaignOptimizationProvider. | — | Possibly unused | No file imports it, tests included |
| `providers/mockClaudeCampaignProvider.js` | MockClaudeCampaignProvider — the test double for ClaudeCampaignProvider. | `src/modules/aiCampaign/testSupport/` | Move | Test double, only tests import it |
| `providers/mockGoogleAdsOptimizationProvider.js` | MockGoogleAdsOptimizationProvider — test double for googleAdsOptimizationProvider.js. | — | Possibly unused | No file imports it, tests included |
| `providers/mockGoogleAdsPublishProvider.js` | MockGoogleAdsPublishProvider — test double for the combined (googleAdsPublishProvider + targetingResolver) surface… | `src/modules/aiCampaign/testSupport/` | Move | Test double, only tests import it |
| `routes/aiCampaignRoutes.js` | Routes (30): POST /generate, POST /drafts, … | same | Keep | Routes in its feature |
| `service/automation/automationGuardrails.js` | automationGuardrails — Phase 8. | same | Keep | In its feature |
| `service/automation/automationOrchestrator.js` | automationOrchestrator — Phase 8: runs exactly ONE policy for ONE scheduled window. | same | Keep | In its feature |
| `service/automation/automationPolicyService.js` | automationPolicyService — Phase 8. | same | Keep | In its feature |
| `service/automation/automationPreviewService.js` | automationPreviewService — Phase 8: a READ-ONLY "what would this policy do right now" preview. | same | Keep | In its feature |
| `service/automation/automationRuleEngine.js` | automationRuleEngine — Phase 8. | same | Keep | In its feature |
| `service/automation/automationRunService.js` | automationRunService — Phase 8. | same | Keep | In its feature |
| `service/automation/automationScheduleCalculator.js` | automationScheduleCalculator — Phase 8. | same | Keep | In its feature |
| `service/automation/automationScheduler.js` | automationScheduler — Phase 8. | same | Keep | In its feature |
| `service/campaignBriefValidator.js` | Campaign BRIEF validation + normalization (spec §8). | same | Keep | In its feature |
| `service/campaignContextBuilder.js` | Campaign CONTEXT builder (spec §7 / §16). | same | Keep | In its feature |
| `service/campaignDraftService.assets.test.js` | Test: campaignDraftService — sitelinks/callouts/structuredSnippets round-trip (Phase… | same | Keep | Beside the code it tests |
| `service/campaignDraftService.js` | campaignDraftService — business logic + MongoDB access for the AI Campaign Draft domain. | same | Keep | In its feature |
| `service/campaignEditingContextBuilder.js` | Campaign EDITING context builder (Phase 4, spec §13). | same | Keep | In its feature |
| `service/campaignGenerationService.js` | campaignGenerationService — orchestrates Claude campaign generation (spec §17 / §18 / §32 / §34). | same | Keep | In its feature |
| `service/campaignGenerationService.repair.test.js` | Test: generateCampaign — bounded creative-quality repair loop (spec §20/§21) | same | Keep | Beside the code it tests |
| `service/campaignOptimizationService.js` | campaignOptimizationService — Phase 7: Performance + AI Optimization orchestrator (spec §1-§4, §50). | same | Keep | In its feature |
| `service/campaignProposalApplier.js` | Change-proposal applier (Phase 4, spec §11 step 9 / §48 "Apply In Memory"). | same | Keep | In its feature |
| `service/campaignProposalService.js` | campaignProposalService — orchestrates conversational campaign editing (Phase 4, spec §2 / §11 / §17(analogue) /… | same | Keep | In its feature |
| `service/campaignPublishService.js` | campaignPublishService — Phase 6: Google Ads Publish Pipeline orchestrator (spec §1-§10, §40). | same | Keep | In its feature |
| `service/campaignValidationService.js` | campaignValidationService — Phase 5: the single authoritative pre-publish readiness gate (spec §1-§3, §49… | same | Keep | In its feature |
| `service/generatedCampaignMapper.js` | Map Claude's structured output onto the Phase 1 AiCampaignDraft input shape (`{ campaign, adGroups }` that… | same | Keep | In its feature |
| `service/optimization/executionRecordService.js` | executionRecordService — Phase 7. | same | Keep | In its feature |
| `service/optimization/opportunityDetector.js` | opportunityDetector — Phase 7 (spec §9/§10/§28). | same | Keep | In its feature |
| `service/optimization/optimizationExecutor.js` | optimizationExecutor — Phase 7 (spec §18 Layer 2, §21, §23). | same | Keep | In its feature |
| `service/optimization/performanceDataService.js` | performanceDataService — Phase 7 (spec §5-§8). | same | Keep | In its feature |
| `service/optimization/recommendationValidator.js` | recommendationValidator — Phase 7 (spec §16/§18 Layer 1, §24/§26). | same | Keep | In its feature |
| `service/proposalValidator.js` | Change-proposal validator (Phase 4, spec §7 / §11 / §12 / §52). | same | Keep | In its feature |
| `service/publish/publishAttemptService.js` | publishAttemptService — Phase 6. | same | Keep | In its feature |
| `service/publish/publishExecutor.assets.test.js` | Test: executePublishPlan — Step 6 (campaign assets) | same | Keep | Beside the code it tests |
| `service/publish/publishExecutor.js` | publishExecutor — Phase 6. | same | Keep | In its feature |
| `service/publish/publishPlanBuilder.js` | publishPlanBuilder — Phase 6 (spec §11-§14). | same | Keep | In its feature |
| `service/publish/publishPlanBuilder.test.js` | Test: buildGoogleAdsPublishPlan — campaign-level assets | same | Keep | Beside the code it tests |
| `service/publish/targetingResolver.js` | Targeting resolver (Phase 6) — the ONLY place in this pipeline that turns a free-text Odito location/language name… | same | Keep | In its feature |
| `service/sitelinkResolver.js` | sitelinkResolver — the ONE place a sitelink's destination URL comes from. | same | Keep | In its feature |
| `service/sitelinkResolver.test.js` | Test: resolveTrustedSitelinkUrls | same | Keep | Beside the code it tests |
| `service/validation/accountReadinessRules.js` | Google Ads account readiness rule (Phase 5, spec §11/§12). | same | Keep | In its feature |
| `service/validation/budgetRules.js` | Budget rule (Phase 5, spec §10). | same | Keep | In its feature |
| `service/validation/businessConsistencyRules.js` | Business-consistency rule (Phase 5, spec §14). | same | Keep | In its feature |
| `service/validation/contentRules.js` | Content-completeness + informational rules (Phase 5). | same | Keep | In its feature |
| `service/validation/duplicateRules.js` | Duplicate-content rule (Phase 5, spec §16). | same | Keep | In its feature |
| `service/validation/issueHelpers.js` | Shared helpers for Phase 5 validation rules. | same | Keep | In its feature |
| `service/validation/structureRules.js` | Structure rule (Phase 5) — the FIRST rule that runs (spec §49 order). | same | Keep | In its feature |
| `validator/campaignAutomationValidator.js` | Request-SHAPE validation for the Phase 8 automation HTTP edge. | same | Keep | In its feature |
| `validator/campaignDraftValidator.js` | Request-SHAPE validation for the AI Campaign Draft HTTP edge (express-validator chains). | same | Keep | In its feature |
| `validator/campaignOptimizationValidator.js` | Request-SHAPE validation for the Phase 7 performance/optimization HTTP edge. | same | Keep | In its feature |
| `validator/campaignProposalValidator.js` | Request-SHAPE validation for the Phase 4 conversational-editing HTTP edge. | same | Keep | In its feature |
| `validator/campaignPublishValidator.js` | Request-SHAPE validation for the Phase 6 publish HTTP edge. | same | Keep | In its feature |
| `validator/campaignStructureValidator.js` | Campaign draft STRUCTURE validator — the centralized domain validation layer (spec §19). | same | Keep | In its feature |
| `validator/campaignValidationValidator.js` | Request-SHAPE validation for the Phase 5 validation HTTP edge. | same | Keep | In its feature |
| `validator/creativeQualityValidator.js` | creativeQualityValidator — Phase 2 RSA/asset CREATIVE QUALITY gate. | same | Keep | In its feature |
| `validator/creativeQualityValidator.test.js` | Test: isNearDuplicate | same | Keep | Beside the code it tests |
| `validator/policyClaimsScanner.js` | Deterministic, conservative scan for ad copy that commonly runs into Google Ads policy trouble — unsupported… | same | Keep | In its feature |

### src/modules/aiVideo (9)

Paths are inside `src/modules/aiVideo/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controllers/aiScript.controller.js` | AI Script Controller Handles API endpoints for script generation | `src/modules/video/controller/` | Move | aiVideo and video are one feature and import each other |
| `models/aiScript.model.js` | Database model AIScript | `src/modules/video/models/` | Move | aiVideo and video are one feature and import each other |
| `routes/aiVideo.routes.js` | Routes (2): POST /video, GET /data/:projectId | `src/modules/video/routes/` | Move | The one `/ai-video` route file since stage 1b |
| `routes/debug.routes.js` | Routes (3): GET /audit/:projectId, GET /quick-audit/:projectId, … | `src/modules/video/routes/` | Move | aiVideo and video are one feature and import each other |
| `services/AiHubSnapshotService.js` | Builds AI hub score snapshots for video scripts | `src/modules/video/services/` | Move | aiVideo and video are one feature and import each other |
| `services/aiData.service.js` | AI Data Service Responsible for fetching and structuring audit data for script generation | `src/modules/video/services/` | Move | aiVideo and video are one feature and import each other |
| `services/aiScript.service.js` | AI Script Service Orchestrates the script generation pipeline: 1. | `src/modules/video/services/` | Move | aiVideo and video are one feature and import each other |
| `services/debugAuditFlow.service.js` | Debug Audit Flow Service Traces data loss in AI script generation pipeline | `src/modules/video/services/` | Move | aiVideo and video are one feature and import each other |
| `services/narrationGenerator.service.js` | Narration Generator Service Uses deterministic templates to generate professional video narration scripts Replaces… | `src/modules/video/services/` | Move | aiVideo and video are one feature and import each other |

### src/modules/ai_hub (9)

Paths are inside `src/modules/ai_hub/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/aeoPageRow.test.js` | Test: toAeoPageRow (the "Are your pages answer-ready?" row) | same | Keep | Beside the code it tests |
| `controller/aiHubController.aeoSignals.test.js` | Test: getAEOHubData — Answer Readiness signal scores use the correct… | same | Keep | Beside the code it tests |
| `controller/aiHubController.geoCounts.test.js` | Test: GEO rule stats from ai_scores | same | Keep | Beside the code it tests |
| `controller/aiHubController.geoRetired.test.js` | Test: retired GEO rules | same | Keep | Beside the code it tests |
| `controller/aiHubController.js` | AISO, AEO and GEO hub data and issue detail; queries and calculations inline | same | Split | 1,268 lines, 29 database calls, and the module has no service layer. One service per hub: AISO, AEO, GEO |
| `routes/aeoHubRoutes.js` | Routes (3): GET /:projectId, GET /:projectId/issues, … | same | Keep | Routes in its feature |
| `routes/aiHubRoutes.js` | Routes (3): GET /:projectId, GET /:projectId/issues, … | same | Keep | Routes in its feature |
| `routes/aiPagesRoutes.js` | Routes (1): GET /:projectId/issues | same | Keep | Routes in its feature |
| `routes/geoHubRoutes.js` | Routes (3): GET /:projectId, GET /:projectId/issues, … | same | Keep | Routes in its feature |

### src/modules/ai_visibility (70)

Paths are inside `src/modules/ai_visibility/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `google_aio_visibility/analysis/metrics.js` | Run metrics, computed ONLY from persisted evidence documents (never from the frontend, never from in-memory… | same | Keep | In its feature |
| `google_aio_visibility/analysis/overviewAnalysis.js` | Brand / domain / competitor analysis of ONE captured AI Overview. | same | Keep | In its feature |
| `google_aio_visibility/claude/claudeAnalysis.js` | Brand / domain / competitor analysis of ONE Claude answer. | same | Keep | In its feature |
| `google_aio_visibility/claude/claudeConfig.js` | Claude LLM Responses configuration (DataForSEO AI Optimization, Claude, Live). | same | Keep | In its feature |
| `google_aio_visibility/claude/claudeErrors.js` | Claude request errors. DataForSEO's status codes mean the same thing for every endpoint, so the Google AI Overview… | same | Keep | In its feature |
| `google_aio_visibility/claude/claudeEvidence.js` | Persistence of the Claude part of an evidence document (`claude` sub-document). | same | Keep | In its feature |
| `google_aio_visibility/claude/claudeMetrics.js` | Claude metrics of ONE run, computed ONLY from the persisted `claude` part of its evidence documents (never from… | same | Keep | In its feature |
| `google_aio_visibility/claude/claudeProvider.js` | Claude provider: ONE question = ONE paid LLM Responses request (plus bounded retries of transient transport… | same | Keep | In its feature |
| `google_aio_visibility/claude/claudeRequestBuilder.js` | Request construction for POST /v3/ai_optimization/claude/llm_responses/live. | same | Keep | In its feature |
| `google_aio_visibility/claude/claudeResponseParser.js` | Response validation and normalization for Claude LLM Responses (Live). | same | Keep | In its feature |
| `google_aio_visibility/claude/claudeStep.js` | The Claude step of a Google AI Overview run: after the five Google questions have settled, each of them (that… | same | Keep | In its feature |
| `google_aio_visibility/config/googleAioConfig.js` | Google AI Overview Visibility configuration. | same | Keep | In its feature |
| `google_aio_visibility/controllers/googleAioController.js` | Google AI Overview Visibility HTTP handlers. | same | Keep | HTTP layer in its feature |
| `google_aio_visibility/location/locationResolver.js` | Resolve the DataForSEO `location_code` for a visibility run from the project's saved market, through the… | same | Keep | In its feature |
| `google_aio_visibility/models/GoogleAioEvidence.js` | Database model GoogleAioEvidence | same | Keep | Model in its feature |
| `google_aio_visibility/models/GoogleAioRun.js` | Database model GoogleAioRun | same | Keep | Model in its feature |
| `google_aio_visibility/provider/googleAioProvider.js` | Google AI Overview provider: orchestrates ONE question = ONE paid SERP request (plus bounded retries of transient… | same | Keep | In its feature |
| `google_aio_visibility/provider/providerErrors.js` | Provider error vocabulary and classification for Google AI Overview Visibility. | same | Keep | In its feature |
| `google_aio_visibility/provider/requestBuilder.js` | Request construction for POST /v3/serp/google/organic/live/advanced. | same | Keep | In its feature |
| `google_aio_visibility/provider/responseParser.js` | Response validation, SERP normalization and AI Overview extraction for Google Organic SERP Live Advanced. | same | Keep | In its feature |
| `google_aio_visibility/routes/googleAioRoutes.js` | Routes (11): POST /projects/:id/runs, GET /projects/:id/question-selection, … | same | Keep | Routes in its feature |
| `google_aio_visibility/selection/questionSelection.js` | Choose the exactly-five questions of one Google AI Overview run from the project's APPROVED question set (the… | same | Keep | In its feature |
| `google_aio_visibility/services/events.js` | Socket.IO progress events for Google AI Overview Visibility. | same | Keep | In its feature |
| `google_aio_visibility/services/evidenceService.js` | Evidence persistence for Google AI Overview runs. | same | Keep | In its feature |
| `google_aio_visibility/services/reanalyseService.js` | Re-analyse a FINISHED run from what it already stored: the same analysis the worker runs when an answer arrives,… | — | Possibly unused | Only tests import it; no route, worker or script calls it |
| `google_aio_visibility/services/retryFailedService.js` | Retry ONLY the questions of a finished run whose request failed. | same | Keep | In its feature |
| `google_aio_visibility/services/runService.js` | Persistence and state transitions for Google AI Overview runs. | same | Keep | In its feature |
| `google_aio_visibility/services/startRunService.js` | Starting a run (user-initiated; there is no automatic trigger for paid Google SERP requests). | same | Keep | In its feature |
| `google_aio_visibility/tests/analysis.test.js` | Test: mention vs citation are separate signals | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/claude.db.test.js` | Test: starting a run with Claude | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/claude.test.js` | Test: claude config | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/claudeFoundPages.test.js` | Test: extractSearchResults | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/claudeRealResponse.test.js` | Test: a real Claude LLM Responses payload | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/domainAlias.test.js` | Test: deriveDomainAliases | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/execution.db.test.js` | Test: one failed question never blocks the others | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/fixtures.js` | Synthetic responses in the documented DataForSEO shape. | same | Keep | Test support beside its feature |
| `google_aio_visibility/tests/generationCap.test.js` | Test: generation size cap | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/profileFields.test.js` | Test: profile: country and state | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/provider.test.js` | Test: request construction | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/run.db.test.js` | Test: starting a run: exactly five questions, verified location | same | Keep | Beside the code it tests |
| `google_aio_visibility/tests/selection.test.js` | Test: exactly five questions | same | Keep | Beside the code it tests |
| `google_aio_visibility/workers/recoveryScheduler.js` | Recovery sweep for Google AI Overview Visibility (every minute by default, on every instance; every take-over is… | same | Keep | In its feature |
| `google_aio_visibility/workers/runWorker.js` | Executes ONE Google AI Overview run to a terminal state, durably and independently of the SEO audit pipeline. | same | Keep | In its feature |
| `shared/errors/visibilityErrors.js` | Provider-independent error vocabulary for the AI Visibility system. | same | Keep | In its feature |
| `shared/prompts/config/promptConfig.js` | Provider-independent prompt-system configuration. | same | Keep | In its feature |
| `shared/prompts/services/openAiPromptProvider.js` | Generic, provider-level helpers only (strict-schema conversion, SDK-error -> code-only error, structured-output… | same | Keep | In its feature |
| `shared/prompts/validators/promptValidator.js` | Prompt-set validation: the gate between "text a template or a model produced" and "a paid request is sent". | same | Keep | In its feature |
| `shared/questions/config/questionConfig.js` | Question-bank configuration (provider-independent). | same | Keep | In its feature |
| `shared/questions/controllers/profileController.js` | The business profile that AI-visibility questions are built from: GET shows what is stored (confirmed), what is… | same | Keep | HTTP layer in its feature |
| `shared/questions/controllers/questionSetController.js` | Question-set HTTP handlers. | same | Keep | HTTP layer in its feature |
| `shared/questions/models/AiVisibilityQuestionSet.js` | Database model AiVisibilityQuestionSet | same | Keep | Model in its feature |
| `shared/questions/routes/questionSetRoutes.js` | Routes (10): GET /question-bank, GET /projects/:id/profile, … | same | Keep | Routes in its feature |
| `shared/questions/services/questionGenerationService.js` | Provider-independent question generation (reusable by any answer-collection provider): 1. | same | Keep | In its feature |
| `shared/questions/services/questionInputs.js` | What the question generator may use, taken ONLY from the normalized business profile - which in turn reads the… | same | Keep | In its feature |
| `shared/questions/services/questionSetService.js` | Question-set persistence and the approval workflow (provider-independent). | same | Keep | In its feature |
| `shared/questions/services/questionTemplateService.js` | The same text normalization the set validator uses for DUPLICATE_QUESTION, so whatever survives here also passes… | same | Keep | In its feature |
| `shared/questions/templates/questionBank.js` | The question bank: reusable templates organised by customer intent, written the way a prospective customer would… | same | Keep | In its feature |
| `shared/questions/tests/profile.db.test.js` | Test: project creation / update: industry and profile fields (validation is pure) | same | Keep | Beside the code it tests |
| `shared/questions/tests/questionEngine.test.js` | Test: question inputs come only from the confirmed profile | same | Keep | Beside the code it tests |
| `shared/questions/tests/questionSet.db.test.js` | Test: question sets (isolated MongoDB) | same | Keep | Beside the code it tests |
| `shared/questions/validators/questionValidator.js` | Question validation: the gate between "text a template, a model or a user produced" and "a paid request is sent". | same | Keep | In its feature |
| `shared/services/answerAnalysisService.js` | Deterministic analysis of ONE saved provider answer. | same | Keep | In its feature |
| `shared/services/brandMatchingService.js` | Brand / competitor mention detection. | same | Keep | In its feature |
| `shared/services/businessProfileService.js` | The normalized, provider-independent business context every AI visibility provider works from. | same | Keep | In its feature |
| `shared/services/citationNormalizationService.js` | Citation URL normalization and target-domain matching. | same | Keep | In its feature |
| `shared/tests/brandAndCitation.test.js` | Test: brand matching | same | Keep | Beside the code it tests |
| `shared/tests/businessProfile.test.js` | Test: business profile: complete profiles | same | Keep | Beside the code it tests |
| `shared/tests/fixtures.js` | Plain-object project as SeoProject.lean() returns it. | same | Keep | Test support beside its feature |
| `shared/tests/testDb.js` | Test database connection helper | same | Keep | Test support beside its feature |
| `shared/utils/text.js` | Text hygiene for UNTRUSTED business data (customer-typed fields, website-extracted metadata) and for… | same | Keep | In its feature |

### src/modules/app_user (95)

Paths are inside `src/modules/app_user/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/analyticsController.js` | Google Analytics sync, properties, trends, events, health endpoints | `src/modules/google/analytics/controller/` | Move, then Split | Google Analytics feature. 1,003 lines, 10 database calls |
| `controller/brandAssetController.js` | GET /projects/:projectId/brand-asset Thin HTTP wrapper around brandAssetService.resolveProjectBrandAssets() - the… | same | Keep | HTTP layer in its feature |
| `controller/businessController.js` | Business Controller Handles business search and verification endpoints Integrates Google Places API with ranking… | same | Keep | HTTP layer in its feature |
| `controller/businessController.search.test.js` | Test: searchBusiness (onboarding) - success paths | same | Keep | Beside the code it tests |
| `controller/businessInfo.test.js` | Test: parseIdentity | same | Keep | Beside the code it tests |
| `controller/businessInfoController.js` | Project Settings → Business Information. | same | Keep | HTTP layer in its feature |
| `controller/businessProfileAnalytics.test.js` | Test: review analytics endpoint | `src/modules/google/business_profile/controller/` | Move | Google Business Profile feature |
| `controller/businessProfileController.discovery.test.js` | Test: GBP discovery - connection gating | `src/modules/google/business_profile/controller/` | Move | Google Business Profile feature |
| `controller/businessProfileController.js` | Business Profile Sync Controller Implements manual sync endpoint for Business Profile insights and reviews Flow… | `src/modules/google/business_profile/controller/` | Move, then Split | Google Business Profile feature. 1,742 lines, 34 database calls: sync, reviews, media, replies |
| `controller/businessProfilePost.test.js` | Test: GBP Local Posts - Validation | `src/modules/google/business_profile/controller/` | Move | Google Business Profile feature |
| `controller/businessProfilePostController.js` | List, create, edit and delete Business Profile posts | `src/modules/google/business_profile/controller/` | Move, then Split | Google Business Profile feature. 563 lines, 10 database calls |
| `controller/businessProfileReply.test.js` | Test: review reply - validation (nothing reaches Google) | `src/modules/google/business_profile/controller/` | Move | Google Business Profile feature |
| `controller/googleAdsController.js` | Google Ads Controller Phase 6.2 (foundation): connect -> select account -> validate -> campaign metadata, all… | `src/modules/google/ads/controller/` | Move | Google Ads feature |
| `controller/projectDataController.js` | Project links, pages, issues and checks; thin layer over services | same | Keep | HTTP layer in its feature |
| `controller/scrapingController.js` | Starts crawls, recrawls and URL verification | same | Keep | HTTP layer in its feature |
| `controller/scrapingController.startUrlVerification.test.js` | Test: startUrlVerification controller (live Mongo) | same | Keep | Beside the code it tests |
| `controller/scrapingController.startVerificationBatch.test.js` | Test: startVerificationBatch controller (live Mongo) | same | Keep | Beside the code it tests |
| `controller/searchConsoleController.js` | Search Console sync, sites, trends, breakdowns, sitemaps endpoints | `src/modules/google/search_console/controller/` | Move, then Split | Search Console feature. 880 lines, 14 database calls |
| `controller/seoOnboardingController.js` | Keyword generation, rank checks, add/rescan/delete keyword | `src/modules/ranking/controller/` | Move, then Split | Keyword generation and rank checks. 1,536 lines: keyword suggestions, rank checks, rescans |
| `controller/seoOnboardingController.locationGuard.test.js` | Test: checkRanking — never silently defaults to US for an unresolved location | `src/modules/ranking/controller/` | Move | Keyword generation and rank checks |
| `controller/seoProjectController.create.test.js` | Test: createSeoProject - manual website onboarding payload | same | Keep | Beside the code it tests |
| `controller/seoProjectController.js` | Project create/read/update, trash and restore, dashboard and overview | same | Split | 1,445 lines, 28 database calls. Separate project CRUD, trash and dashboard; move queries to services |
| `controller/seoRankings.http.integration.test.js` | Test: POST /seo/keywords/:projectId (add keyword → processKeyword) | `src/modules/ranking/controller/` | Move | Keyword generation and rank checks |
| `controller/urlSelectionController.getUrlPool.test.js` | Test: getUrlPool | same | Keep | Beside the code it tests |
| `controller/urlSelectionController.js` | URL pool, page failures and choosing which URLs to audit | same | Split | 14 database calls in the controller; add a service |
| `mapper/analyticsMapper.js` | Analytics Mapper Isolates every Google Analytics Data API / Admin API field name (dimensionValues/metricValues… | `src/modules/google/analytics/mapper/` | Move | Google Analytics feature |
| `model/AnalyticsData.js` | Database model AnalyticsData | `src/modules/google/analytics/model/` | Move | Google Analytics feature |
| `model/BusinessProfileData.js` | Database model BusinessProfileData | `src/modules/google/business_profile/model/` | Move | Google Business Profile feature |
| `model/BusinessProfileMedia.js` | Database model BusinessProfileMedia | `src/modules/google/business_profile/model/` | Move | Google Business Profile feature |
| `model/BusinessProfileMetadata.js` | Database model BusinessProfileMetadata | `src/modules/google/business_profile/model/` | Move | Google Business Profile feature |
| `model/BusinessProfilePost.js` | Database model BusinessProfilePost | `src/modules/google/business_profile/model/` | Move | Google Business Profile feature |
| `model/BusinessProfileReview.js` | Database model BusinessProfileReview | `src/modules/google/business_profile/model/` | Move | Google Business Profile feature |
| `model/BusinessProfileReviewSnapshot.js` | Database model BusinessProfileReviewSnapshot | `src/modules/google/business_profile/model/` | Move | Google Business Profile feature |
| `model/GoogleAdsAd.js` | Database model GoogleAdsAd | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsAudiencePerformance.js` | Database model GoogleAdsAudiencePerformance | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsBudgetAlert.js` | Database model GoogleAdsBudgetAlert | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsCampaign.js` | Database model GoogleAdsCampaign | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsCampaignMetrics.js` | Database model GoogleAdsCampaignMetrics | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsCampaignSnapshot.js` | Database model GoogleAdsCampaignSnapshot | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsConversionAction.js` | Database model GoogleAdsConversionAction | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsDevicePerformance.js` | Database model GoogleAdsDevicePerformance | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsGeoPerformance.js` | Database model GoogleAdsGeoPerformance | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsKeyword.js` | Database model GoogleAdsKeyword | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsOptimizationHistory.js` | Database model GoogleAdsOptimizationHistory | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsRecommendation.js` | Database model GoogleAdsRecommendation | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleAdsSearchTerm.js` | Database model GoogleAdsSearchTerm | `src/modules/google/ads/model/` | Move | Google Ads feature |
| `model/GoogleConnection.js` | Database model GoogleConnection | `src/modules/google/shared/model/` | Move | Shared by all Google services |
| `model/GoogleSavedReport.js` | Database model GoogleSavedReport | `src/modules/google/shared/model/` | Move | Shared by all Google services |
| `model/KeywordRankingHistory.js` | Database model KeywordRankingHistory | `src/modules/ranking/model/` | Move | Keyword ranking data; the ranking module owns the feature but not its models |
| `model/SearchConsoleBreakdown.js` | Database model SearchConsoleBreakdown | `src/modules/google/search_console/model/` | Move | Search Console feature |
| `model/SearchConsoleData.js` | Database model SearchConsoleData | `src/modules/google/search_console/model/` | Move | Search Console feature |
| `model/SearchConsoleTrend.js` | Database model SearchConsoleTrend | `src/modules/google/search_console/model/` | Move | Search Console feature |
| `model/SeoProject.js` | Database model SeoProject | same | Keep | Model in its feature |
| `model/SeoRanking.js` | Database model SeoRanking | `src/modules/ranking/model/` | Move | Keyword ranking data; the ranking module owns the feature but not its models |
| `model/SeoRankingCurrent.js` | Database model SeoRankingCurrent | `src/modules/ranking/model/` | Move | Keyword ranking data; the ranking module owns the feature but not its models |
| `routes/analyticsRoutes.js` | Routes (13): POST /:projectId/analytics/sync, GET /:projectId/analytics/status, … | `src/modules/google/analytics/routes/` | Move | Google Analytics feature |
| `routes/brandAssetRoutes.js` | Routes (1): GET /:projectId/brand-asset | same | Keep | Routes in its feature |
| `routes/businessInfoRoutes.js` | Routes (4): GET /:projectId/business-info, PUT /:projectId/business-info, … | same | Keep | Routes in its feature |
| `routes/businessProfileRoutes.js` | Routes (23): POST /:projectId/business-profile/sync, GET /:projectId/business-profile/status, … | `src/modules/google/business_profile/routes/` | Move | Google Business Profile feature |
| `routes/businessRoutes.js` | Routes (4): POST /business/search, POST /business/extract-from-website, … | same | Keep | Routes in its feature |
| `routes/googleAdsRoutes.js` | Routes (27): GET /:projectId/google-ads/accounts, POST /:projectId/google-ads/select, … | `src/modules/google/ads/routes/` | Move | Google Ads feature |
| `routes/scrapingRoutes.js` | Routes (7): POST /start-scraping, POST /start-verification, … | same | Keep | Routes in its feature |
| `routes/searchConsoleRoutes.js` | Routes (9): POST /:projectId/search-console/sync, GET /:projectId/search-console/status, … | `src/modules/google/search_console/routes/` | Move | Search Console feature |
| `routes/seoOnboardingRoutes.js` | Routes (11): POST /generate-keywords, POST /check-ranking, … | `src/modules/ranking/routes/` | Move | Keyword generation and rank checks |
| `routes/seoProjectRoutes.js` | Routes (36): POST /projects, GET /projects, … | same | Keep | Routes in its feature |
| `scripts/backfillRecrawlQuota.js` | One-time backfill for the manual Recrawl allowance (User.subscription.recrawls). | same | Keep | Run by hand; right place |
| `scripts/diagnoseReviewCount.js` | READ-ONLY diagnostic: where does the difference between Google's reported review total and the number Odito shows… | `src/modules/google/business_profile/scripts/` | Move | Google Business Profile feature |
| `scripts/reportProjectProfileIssues.js` | READ-ONLY report of existing projects whose business profile needs the customer's correction before AI-visibility… | same | Keep | Run by hand; right place |
| `scripts/seedRankingHistory.js` | Development seed: realistic keyword_ranking_history scan trajectory. | `src/modules/ranking/scripts/` | Move | Seeds ranking data |
| `scripts/splitGoogleVisibilityConnections.js` | One-time backfill: splits every legacy `purpose: 'google_visibility'` GoogleConnection (one row bundling Search… | `src/modules/google/shared/scripts/` | Move | Shared by all Google services |
| `service/aiVisibility.service.js` | AI Visibility Service Extracted from projectDataController.js - Phase 2 Refactoring Handles all AI Visibility (AI… | same | Keep | In its feature |
| `service/googleAccountConnectionService.js` | Shows and removes a user's Google connections | `src/modules/google/shared/service/` | Move | Shared by all Google services |
| `service/googleAccountConnectionService.test.js` | Test: googleAccountConnectionService — independent per-service Google connections | `src/modules/google/shared/service/` | Move | Shared by all Google services |
| `service/googleTokenRevocationService.js` | Revokes a Google token | `src/modules/google/shared/service/` | Move | Shared by all Google services |
| `service/issueCounts.service.js` | Issue Counts Service Thin wrapper around the canonical IssueAggregationService for the Overview dashboard's "Total… | same | Keep | In its feature |
| `service/issueCounts.service.test.js` | Test: IssueCountsService.getIssueCounts — ignores resolved issues (P3-002) | same | Keep | Beside the code it tests |
| `service/preAudit.service.js` | Small pre-audit lookup service | same | Keep | In its feature |
| `service/projectAuditService.h3-concurrency.test.js` | Test: H3 — URL Verification blocked by an active Full Audit or legacy verification… | same | Keep | Beside the code it tests |
| `service/projectAuditService.js` | Starts a project audit or recrawl and handles its billing | same | Keep | In its feature |
| `service/projectAuditService.recrawlBilling.test.js` | Test: Manual Recrawl billing (live Mongo) | same | Keep | Beside the code it tests |
| `service/projectCascadeDelete.calendar.test.js` | Test: deleteProjectCascade — content calendars | same | Keep | Beside the code it tests |
| `service/projectCascadeDelete.catalog.test.js` | Test: deleteProjectCascade — Product Catalog, services and brand logo | same | Keep | Beside the code it tests |
| `service/projectCascadeDelete.pageData.test.js` | Test: project delete removes its page audit rows | same | Keep | Beside the code it tests |
| `service/projectCascadeDelete.social.test.js` | Test: project deletion — social data and publishing safety | same | Keep | Beside the code it tests |
| `service/projectCascadeDelete.socialAI.test.js` | Test: deleteProjectCascade — Social Media AI documents | same | Keep | Beside the code it tests |
| `service/projectCascadeDeleteService.js` | Permanently deletes a project and everything it owns | same | Keep | In its feature |
| `service/projectIssues.service.js` | Project Issues Service Extracted from projectDataController.js - Phase 2 Refactoring Handles all project… | same | Keep | In its feature |
| `service/projectLinks.service.js` | Project Links Service Extracted from projectDataController.js - Phase 2 Refactoring Handles all project… | same | Keep | In its feature |
| `service/projectPages.service.js` | Project Pages Service Extracted from projectDataController.js - Phase 2 Refactoring Handles all project… | same | Keep | In its feature |
| `service/projectPerformance.service.js` | Project Performance Service Extracted from projectDataController.js - Phase 2 Refactoring Handles all project… | same | Keep | In its feature |
| `service/projectSummary.service.js` | Project Summary Service Extracted from projectDataController.js - Phase 2 Refactoring Handles all project… | same | Keep | In its feature |
| `service/projectVerificationService.js` | Starts a project-wide quick recheck | same | Keep | In its feature |
| `service/searchEscapeAndFieldFixes.db.test.js` | Test: search text is matched literally | same | Keep | Beside the code it tests |
| `service/technicalChecks.service.js` | Technical Checks Service Extracted from projectDataController.js - Phase 2 Refactoring Handles all technical SEO… | same | Keep | In its feature |
| `service/technicalChecks.service.test.js` | Test: TechnicalChecksService.getSSLCertificateCheck | same | Keep | Beside the code it tests |

### src/modules/audit (1)

Paths are inside `src/modules/audit/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `services/PageTypeDetector.js` | PageTypeDetector (Node.js) Server-side page type and framework detector used by IssueContextEngine when… | `src/modules/issue-context/service/` | Move | Only issue-context uses it; the audit module holds nothing else |

### src/modules/audit_history (7)

Paths are inside `src/modules/audit_history/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/AuditHistoryController.js` | Audit list, comparison, trends and AI impact endpoints | same | Keep | HTTP layer in its feature |
| `model/AuditRun.js` | Database model AuditRun | same | Keep | Model in its feature |
| `routes/auditHistoryRoutes.js` | Routes (5): GET /:projectId/audits, GET /:projectId/comparison/latest, … | same | Keep | Routes in its feature |
| `service/AiImpactService.js` | Measures the effect of AI fixes between audits | same | Keep | In its feature |
| `service/AuditComparisonService.js` | Compares two audit runs | same | Keep | In its feature |
| `service/AuditHistoryService.js` | Records and reads finished audit runs | same | Keep | In its feature |
| `service/TrendAnalyticsService.js` | Score and issue trends across audits | same | Keep | In its feature |

### src/modules/auditiq_requests (6)

Paths are inside `src/modules/auditiq_requests/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `auditIqRequests.e2e.test.js` | Test: validateCreateRequestInput (pure) | same | Keep | Beside the code it tests |
| `controller/auditIqRequestController.js` | Both handlers run AFTER auth + validateProjectAccess(): `req.user` is the authenticated user and `req.project` is… | same | Keep | HTTP layer in its feature |
| `model/AuditIqServiceRequest.js` | Database model AuditIqServiceRequest | same | Keep | Model in its feature |
| `routes/auditIqRoutes.js` | Routes (2): GET /service-requests, POST /service-requests | same | Keep | Routes in its feature |
| `service/auditIqRequestService.js` | Monthly Maintenance is deliberately NOT offered: no maintenance product, Stripe price or subscription exists in… | same | Keep | In its feature |
| `validator/auditIqRequestValidation.js` | Pure input validation for POST /auditiq/service-requests. | same | Keep | In its feature |

### src/modules/author_schema_fix (52)

Paths are inside `src/modules/author_schema_fix/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `collector/avatarCheck.js` | Does a Gravatar exist for this hash? | same | Keep | In its feature |
| `collector/pageFactsCollector.js` | Step 1 of the Author & Schema Auto-Fix: one facts document for one WordPress post. | same | Keep | In its feature |
| `collector/pageFactsCollector.test.js` | Test: naxonify: author Person id is the Article author reference, never the site node | same | Keep | Beside the code it tests |
| `collector/pageStructureClient.js` | Calls the python worker's POST /api/page-structure-signals: the auditor's own extractor run on the live page… | same | Keep | In its feature |
| `controller/authorFixEntryController.js` | Entry points of the Author & Schema Auto-Fix from the On-Page list: GET… | same | Keep | HTTP layer in its feature |
| `controller/schemaTypeCheckController.js` | "Schema type doesn't match page", all pages at once (AI Agent card). | same | Keep | HTTP layer in its feature |
| `executor/__fixtures__/fakeBridge.js` | In-memory stand-in for the Bridge 1.9.0 Author & Schema Auto-Fix routes, with the same compare-and-set rules (hash… | same | Keep | Test support beside its feature |
| `executor/executor.js` | Author & Schema Auto-Fix executor (Step 4). | same | Keep | In its feature |
| `executor/executor.test.js` | Test: units | same | Keep | Beside the code it tests |
| `executor/units.js` | Pure mapping from one validated issue to the Bridge 1.9.0 writes that apply it ("units"), in the order they run:… | same | Keep | In its feature |
| `middleware/authorPhotoUpload.js` | multer's cheap first layer for the author photo (Author & Schema Auto-Fix profile form): ONE file in the field… | same | Keep | In its feature |
| `model/AuthorPersonLedger.js` | Database model AuthorPersonLedger | same | Keep | Model in its feature |
| `model/AuthorSchemaFixPlan.js` | Database model AuthorSchemaFixPlan | same | Keep | Model in its feature |
| `model/SchemaTypeCheck.js` | Database model SchemaTypeCheck | same | Keep | Model in its feature |
| `rules/__fixtures__/facts.js` | Facts documents for the rule-engine tests. | same | Keep | Test support beside its feature |
| `rules/articleFacts.js` | Rule B: article_schema. WordPress is the source of truth for the Article facts. | same | Keep | In its feature |
| `rules/author.js` | Rules C, D, E, keyed per WordPress author (Person fixes are site-wide per author; the ledger is too). | same | Keep | In its feature |
| `rules/engine.js` | Author & Schema Auto-Fix rule engine (Step 2). | same | Keep | In its feature |
| `rules/engine.test.js` | Test: naxonify.com/technical-seo (real capture: Rank Math, Gutenberg, author "admin") | same | Keep | Beside the code it tests |
| `rules/factsHelpers.js` | Read-only helpers over the collector's facts document (collector/pageFactsCollector.js mergeFacts). | same | Keep | In its feature |
| `rules/headings.js` | Rules F (multiple_h1_tags) and G (heading_hierarchy_skipped), content area only. | same | Keep | In its feature |
| `rules/judgments.js` | The two judgment calls the rule engine may make, both on Haiku 5.5 through services/llm.js and both OFF unless… | same | Keep | In its feature |
| `rules/operations.js` | The 9 typed operations the Author & Schema Auto-Fix rule engine may emit. | same | Keep | In its feature |
| `rules/pageType.js` | Rule A: invalid_schema_type ("Schema type doesn't match page"). | same | Keep | In its feature |
| `rules/pasteSchema.js` | Ready schema for the owner to paste (rules/pageType.js decides what the page is): every checked page that needs a… | same | Keep | In its feature |
| `rules/pasteSchema.test.js` | Test: a page without any schema still gets a complete item from its address and title | same | Keep | Beside the code it tests |
| `rules/serviceNode.js` | The Service part of a service page (rules/pageType.js): ONE Service node, linked from the page's own WebPage node… | same | Keep | In its feature |
| `service/__fixtures__/slowPipeline.js` | A URL Verification run whose workers are slow, for crawlPageFresh / reverify tests on a throwaway MongoDB. | same | Keep | Test support beside its feature |
| `service/authorProfileService.js` | "Complete your author profile" (Author & Schema Auto-Fix, Step 6): reads and saves the facts Odito never invents… | same | Keep | In its feature |
| `service/authorProfileService.test.js` | Test: validateProfileFields: one message per field, nothing invented | same | Keep | Beside the code it tests |
| `service/eligibility.js` | "Who fixes" for the seven author & schema issues on the On-Page list, per project. | same | Keep | In its feature |
| `service/eligibility.test.js` | Test: site state | same | Keep | Beside the code it tests |
| `service/fixPlanService.js` | Author & Schema Auto-Fix: preview -> (approve) -> apply -> reverify, bound to a plan fingerprint. | same | Keep | In its feature |
| `service/fixPlanService.test.js` | Test: preview | same | Keep | Beside the code it tests |
| `service/fixTasks.js` | Shared steps of the Author & Schema Auto-Fix used by the task routes and the AI Agent: ensureFixTask the Task for… | same | Keep | In its feature |
| `service/pageCrawl.js` | Fresh single-page crawl for the Author & Schema Auto-Fix preview: starts the existing URL Verification run for… | same | Keep | In its feature |
| `service/pageCrawl.test.js` | Test: returns the issues this run\'s rules detected, in either URL form | same | Keep | Beside the code it tests |
| `service/pageStatus.test.js` | Test: pageStatusOf: one status per page | same | Keep | Beside the code it tests |
| `service/pageTypeServiceCheck.js` | Startup check: can the Python worker tell what type a page is? | same | Keep | In its feature |
| `service/pageTypeServiceCheck.test.js` | Test: each failure has its own code | same | Keep | Beside the code it tests |
| `service/reverifyScheduler.js` | Author & Schema Auto-Fix: automatic re-checks. | same | Keep | In its feature |
| `service/schemaPreview.test.js` | Test: schemaPreviewOf: current vs recommended schema (display only) | same | Keep | Beside the code it tests |
| `service/schemaTypeCheck.db.test.js` | Test: check: every affected page, read-only | same | Keep | Beside the code it tests |
| `service/schemaTypeCheck.js` | "Schema type doesn't match page" for all pages at once (the AI Agent's card): the pages the audit flagged AND… | same | Keep | In its feature |
| `service/verdict.js` | Reverify verdicts (pure). An applied issue is verified only when the audit rule that raised it passes on a fresh… | same | Keep | In its feature |
| `service/verdict.test.js` | Test: auditVerdict | same | Keep | Beside the code it tests |
| `staging/authorFixNodeE2E.mjs` | Manual end-to-end test on a local WordPress | same | Keep | Manual staging check, kept with its feature |
| `staging/authorFixWritesE2E.php` | PHP code | same | Keep | Manual staging check, kept with its feature |
| `staging/htmlBlockHeadingE2E.php` | PHP code | same | Keep | Manual staging check, kept with its feature |
| `staging/pageFactsE2E.php` | PHP code | same | Keep | Manual staging check, kept with its feature |
| `validator.js` | Author & Schema Auto-Fix validator (Step 3). | same | Keep | In its feature |
| `validator.test.js` | Test: plans straight from the rule engine pass | same | Keep | Beside the code it tests |

### src/modules/competitors (44)

Paths are inside `src/modules/competitors/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `config/domainRegistry.js` | The curated registry of well-known websites that are NOT business competitors for a local or regional business,… | same | Keep | In its feature |
| `config/enrichmentConfig.js` | My Competitors SEO enrichment: every limit in one place, all overridable by environment variable (read when asked,… | same | Keep | In its feature |
| `config/industryLexicon.js` | A small lexicon of words that signal each industry (config/industries.js values), used ONLY as a weak, secondary… | same | Keep | In its feature |
| `config/localCategories.js` | How a project's business maps to Google Places searches for Local Competitors. | same | Keep | In its feature |
| `config/localConfig.js` | Local Competitors limits, all overridable by environment variable (read when asked). | same | Keep | In its feature |
| `controller/assessmentController.js` | Business relevance of websites for a project. | same | Keep | HTTP layer in its feature |
| `controller/localController.js` | Local Competitors. Runs AFTER auth + validateProjectAccess(): `req.project` is a project the user owns. | same | Keep | HTTP layer in its feature |
| `controller/myCompetitorsController.js` | Runs AFTER auth + validateProjectAccess(): `req.project` is a project the authenticated user owns. | same | Keep | HTTP layer in its feature |
| `model/CompetitorAssessment.js` | Database model CompetitorAssessment | same | Keep | Model in its feature |
| `model/CompetitorDomainProfile.js` | Database model CompetitorDomainProfile | same | Keep | Model in its feature |
| `model/CompetitorEnrichmentUsage.js` | Database model CompetitorEnrichmentUsage | same | Keep | Model in its feature |
| `model/CompetitorLocalUsage.js` | Database model CompetitorLocalUsage | same | Keep | Model in its feature |
| `model/ProjectCompetitor.js` | Database model ProjectCompetitor | same | Keep | Model in its feature |
| `model/indexSpec.js` | The indexes the project_competitors collection must have. | same | Keep | Model in its feature |
| `routes/assessmentRoutes.js` | Routes (4): POST /:projectId/competitor-assessments/request, GET /:projectId/competitor-assessments, … | same | Keep | Routes in its feature |
| `routes/localRoutes.js` | Routes (2): GET /:projectId/local-competitors/options, POST /:projectId/local-competitors/search | same | Keep | Routes in its feature |
| `routes/myCompetitorsRoutes.js` | Routes (7): GET /:projectId/my-competitors, POST /:projectId/my-competitors, … | same | Keep | Routes in its feature |
| `scripts/inspectMyCompetitorIndexes.js` | READ-ONLY pre-deploy / post-deploy inspection of the `project_competitors` collection (My Competitors). | same | Keep | Run by hand; right place |
| `service/assessmentService.js` | Runs ONE claimed assessment: judge the domain from the registry first (free, no request), otherwise from its… | same | Keep | In its feature |
| `service/assessmentStore.js` | The assessment queue and the user's overrides, on project_competitor_assessments. | same | Keep | In its feature |
| `service/competitorIdentity.js` | Pure helpers for telling whether two records are the same business. | same | Keep | In its feature |
| `service/enrichmentMetrics.js` | Pure rules for My Competitors SEO enrichment: provider payload -> stored section, section statuses -> overall… | same | Keep | In its feature |
| `service/enrichmentService.js` | Enriches ONE claimed competitor with SEO metrics about its website, in the background. | same | Keep | In its feature |
| `service/enrichmentStore.js` | The enrichment queue, which is the project_competitors collection itself (status + lease fields), exactly like the… | same | Keep | In its feature |
| `service/localDiscoveryService.js` | Local Competitors: real businesses around the project's own location, from Google Places (the existing server-side… | same | Keep | In its feature |
| `service/myCompetitorsService.js` | A competitor the user SAVED gets its business relevance assessed too (one public homepage, no provider money). | same | Keep | In its feature |
| `service/projectProfile.js` | What the relevance classifier knows about the PROJECT: its own words for what it does and where it operates. | same | Keep | In its feature |
| `service/relevanceClassifier.js` | Business relevance of a website to a project: deterministic, evidence-based, and always explained. | same | Keep | In its feature |
| `service/siteFacts.js` | What a website says about itself, read from its HOMEPAGE only (never a crawl): title, description, headings,… | same | Keep | In its feature |
| `tests/assessment.db.test.js` | Test: Competitor relevance assessments (real MongoDB) | same | Keep | Beside the code it tests |
| `tests/competitorIdentity.test.js` | Test: matchKey: only a name AND a specific address can identify a business with no… | same | Keep | Beside the code it tests |
| `tests/enrichment.db.test.js` | Test: My Competitors enrichment, identity and refresh (real MongoDB) | same | Keep | Beside the code it tests |
| `tests/enrichmentMetrics.test.js` | Test: mapRankSection: a real value is kept, "no data" is never a zero | same | Keep | Beside the code it tests |
| `tests/indexSpec.test.js` | Test: diffIndexes (what MongoDB reports vs what My Competitors requires) | same | Keep | Beside the code it tests |
| `tests/local.db.test.js` | Test: Local Competitors (real MongoDB, fake Google) | same | Keep | Beside the code it tests |
| `tests/localCategories.test.js` | Test: suggestCategories: the project\'s OWN words drive the searches | same | Keep | Beside the code it tests |
| `tests/myCompetitorInput.test.js` | Test: parseCreateBody | same | Keep | Beside the code it tests |
| `tests/myCompetitors.db.test.js` | Test: My Competitors (real MongoDB) | same | Keep | Beside the code it tests |
| `tests/placesNearby.test.js` | Test: the requests sent to Google | same | Keep | Beside the code it tests |
| `tests/projectProfile.test.js` | Test: buildProfile: only what exists, and the Business Profile trust rule | same | Keep | Beside the code it tests |
| `tests/relevanceClassifier.test.js` | Test: the registry: explicit domains, never a suffix | same | Keep | Beside the code it tests |
| `validator/myCompetitorInput.js` | Pure input handling for My Competitors. | same | Keep | In its feature |
| `workers/assessmentWorker.js` | Drains the assessment queue (called by the same one-minute sweeper as the SEO enrichment, so there is one… | same | Keep | In its feature |
| `workers/enrichmentScheduler.js` | My Competitors enrichment sweeper (every minute by default, on every instance; every take-over is one conditional… | same | Keep | In its feature |

### src/modules/credit_purchase (5)

Paths are inside `src/modules/credit_purchase/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `config/creditPackPricing.js` | Backend source of truth for "Buy Credits" pricing and quantity bounds — the credits counterpart to… | same | Keep | In its feature |
| `controller/creditPurchaseController.js` | Starts Stripe checkout for credits | same | Keep | HTTP layer in its feature |
| `model/CreditPurchase.js` | Database model CreditPurchase | same | Keep | Model in its feature |
| `routes/creditPurchaseRoutes.js` | Routes (1): POST /credit-purchases/checkout | same | Keep | Routes in its feature |
| `service/creditPurchaseWebhookService.js` | Applies a paid credit purchase | same | Keep | In its feature |

### src/modules/dataforseo-api (97)

Paths are inside `src/modules/dataforseo-api/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `domain_overview/config.js` | Domain Overview (+ Traffic History, Organic Keywords, Competitors): the DataForSEO calls behind the pages, how… | same | Keep | In its feature |
| `domain_overview/controller/anchorSettingsController.js` | The project's saved anchor settings. | same | Keep | HTTP layer in its feature |
| `domain_overview/controller/backlinksExportController.js` | "Export with current filters" for the Backlinks page, done on the server: the same tab / group / sort / filters as… | same | Keep | HTTP layer in its feature |
| `domain_overview/controller/competitorSettingsController.js` | The project's saved competitor lists. | same | Keep | HTTP layer in its feature |
| `domain_overview/controller/domainListController.js` | The project's saved disavow / reviewed lists. | same | Keep | HTTP layer in its feature |
| `domain_overview/controller/domainOverviewController.js` | Runs AFTER auth + validateProjectAccess(): `req.user` is the authenticated user and `req.project` a project that… | same | Keep | HTTP layer in its feature |
| `domain_overview/controller/referringDomainsExportController.js` | "Export with current filters" for the Referring Domains page, done on the server: the same status / dofollow /… | same | Keep | HTTP layer in its feature |
| `domain_overview/controller/topPagesExportController.js` | "Export with current filters" for the Top Pages page, done on the server: the same sort / filters as the page,… | same | Keep | HTTP layer in its feature |
| `domain_overview/csv/backlinksCsv.js` | The CSV of the Backlinks export (built on the server, streamed). | same | Keep | In its feature |
| `domain_overview/csv/referringDomainsCsv.js` | The CSV of the Referring Domains export (built on the server, streamed). | same | Keep | In its feature |
| `domain_overview/csv/topPagesCsv.js` | The CSV of the Top Pages export (built on the server, streamed). | same | Keep | In its feature |
| `domain_overview/provider/domainOverviewProvider.js` | The five DataForSEO calls behind Domain Overview: the request each one sends, and a tolerant parser that keeps… | same | Keep | In its feature |
| `domain_overview/provider/pageMetrics.js` | The values computed from a page's own numbers, in ONE place (the server): the normalised URL, the status group,… | same | Keep | In its feature |
| `domain_overview/provider/referringDomainMetrics.js` | The values computed from a referring domain's own numbers, in ONE place (the server): quality tier, dofollow… | same | Keep | In its feature |
| `domain_overview/routes/domainOverviewRoutes.js` | Routes (13): GET /:projectId/domain-overview/:section, GET /:projectId/backlinks-export, … | same | Keep | Routes in its feature |
| `domain_overview/service/anchorSettingsService.js` | The Anchors page's two saved lists, kept on the project: `anchor_brand_terms` and `anchor_target_keywords`, plus… | same | Keep | In its feature |
| `domain_overview/service/competitorSettingsService.js` | The Competitors page's two saved lists, kept on the project: `tracked_competitors` (pinned for the Compare… | same | Keep | In its feature |
| `domain_overview/service/domainListService.js` | The Referring Domains page's two saved lists, kept on the project: `disavowed_domains` (the domains the user… | same | Keep | In its feature |
| `domain_overview/service/domainOverviewService.js` | One Domain Overview section for a project. | same | Keep | In its feature |
| `domain_overview/service/providerBudget.js` | A per-user budget of REAL provider calls, for the sections whose cache hits must stay free (the two profile-level… | same | Keep | In its feature |
| `domain_overview/service/sectionQuery.js` | A section's query string -> the validator's canonical query (undefined for sections that take none). | same | Keep | In its feature |
| `domain_overview/service/topPagesService.js` | The Top Pages page's sections, with the TRAFFIC joined on. | same | Keep | In its feature |
| `domain_overview/tests/anchors.test.js` | Test: anchors query: whitelists and canonical form | same | Keep | Beside the code it tests |
| `domain_overview/tests/backlinksList.test.js` | Test: backlinks list query: defaults and canonical form | same | Keep | Beside the code it tests |
| `domain_overview/tests/backlinksQuery.test.js` | Test: backlinks query: defaults and validation | same | Keep | Beside the code it tests |
| `domain_overview/tests/competitorsQuery.test.js` | Test: normalizeDomainInput: one clean form for every domain the user types | same | Keep | Beside the code it tests |
| `domain_overview/tests/domainOverview.e2e.test.js` | Test: Domain Overview API (real router + live Mongo cache, stubbed provider) | same | Keep | Beside the code it tests |
| `domain_overview/tests/domainOverview.test.js` | Test: request bodies | same | Keep | Beside the code it tests |
| `domain_overview/tests/fixtures.js` | DataForSEO-shaped payloads for tests (shapes per the v3 docs; the backlinks summary mirrors a real response for… | same | Keep | Test support beside its feature |
| `domain_overview/tests/headToHead.test.js` | Test: head-to-head request | same | Keep | Beside the code it tests |
| `domain_overview/tests/lastWindow.test.js` | Test: isoWeekStart | same | Keep | Beside the code it tests |
| `domain_overview/tests/rankedKeywordsQuery.test.js` | Test: limit / offset / order_by | same | Keep | Beside the code it tests |
| `domain_overview/tests/realAnchors.js` | REAL data: asgeyehospital.com anchors (backlinks/anchors/live), recorded from DataForSEO on 2026-10-27 and passed… | same | Keep | Test support beside its feature |
| `domain_overview/tests/realBacklinks.js` | REAL provider results for asgeyehospital.com (backlinks/summary/live, include_subdomains true, internal_list_limit… | same | Keep | Test support beside its feature |
| `domain_overview/tests/realBacklinksList.js` | REAL provider results for asgeyehospital.com (backlinks/backlinks/live), recorded 2026-10-27. | same | Keep | Test support beside its feature |
| `domain_overview/tests/realPages.js` | REAL data: asgeyehospital.com pages (backlinks/domain_pages/live), recorded from DataForSEO on 2026-10-28. | same | Keep | Test support beside its feature |
| `domain_overview/tests/realReferringDomains.js` | REAL data: asgeyehospital.com referring domains (backlinks/referring_domains/live), recorded from DataForSEO on… | same | Keep | Test support beside its feature |
| `domain_overview/tests/referringDomains.test.js` | Test: classifyDomainQuality: the tiers and every boundary | same | Keep | Beside the code it tests |
| `domain_overview/tests/topPages.test.js` | Test: normalizePageUrl: one page, however it was found | same | Keep | Beside the code it tests |
| `domain_overview/validator/anchorSettingsInput.js` | Pure input handling for the project's saved anchor settings: `brand_terms` and `target_keywords`. | same | Keep | In its feature |
| `domain_overview/validator/anchorsQuery.js` | Pure input handling for the anchors section (?status &limit &offset &order_by &filters). | same | Keep | In its feature |
| `domain_overview/validator/backlinksListQuery.js` | Pure input handling for the backlinks-list section (?status &mode &limit &offset &token &order_by &filters). | same | Keep | In its feature |
| `domain_overview/validator/backlinksQuery.js` | Pure input handling for the backlinks section (?status=live/lost/all &dofollow=1/0). | same | Keep | In its feature |
| `domain_overview/validator/bulkTrafficQuery.js` | Pure input handling for the bulk-traffic section (the Compare section): `?targets=a.com,b.com` = the competitors… | same | Keep | In its feature |
| `domain_overview/validator/competitorSettingsInput.js` | Pure input handling for the saved competitor lists. | same | Keep | In its feature |
| `domain_overview/validator/competitorsQuery.js` | Validates the competitors section query | same | Keep | In its feature |
| `domain_overview/validator/domainListInput.js` | Pure input handling for the project's disavow / reviewed lists. | same | Keep | In its feature |
| `domain_overview/validator/domainOverviewValidation.js` | Pure input handling for the Domain Overview API. | same | Keep | In its feature |
| `domain_overview/validator/domainPagesQuery.js` | Pure input handling for the domain-pages section (?limit &offset &order_by &filters). | same | Keep | In its feature |
| `domain_overview/validator/filterConditions.js` | The shared half of the paged sections' `filters` handling (ranked keywords, competitors). | same | Keep | In its feature |
| `domain_overview/validator/rankedKeywordsQuery.js` | Pure input handling for the ranked-keywords section's paging / sorting / filtering (?limit &offset &order_by… | same | Keep | In its feature |
| `domain_overview/validator/referringDomainsQuery.js` | Pure input handling for the referring-domains section (?status &dofollow &limit &offset &order_by &filters). | same | Keep | In its feature |
| `seo_data/config.js` | What a scan can collect. Every dataset is one domain-overview section with the EXACT query a page opens with, so a… | same | Keep | In its feature |
| `seo_data/controller/seoDatasetController.js` | Database-only listing endpoints for the stored datasets. | same | Keep | HTTP layer in its feature |
| `seo_data/controller/seoScanController.js` | Runs AFTER auth + validateProjectAccess(): `req.project` is a project the authenticated user owns. | same | Keep | HTTP layer in its feature |
| `seo_data/datasets/datasetCollector.js` | Collects one row-level dataset through the EXISTING section code (so the provider integration, its cache, its… | same | Keep | In its feature |
| `seo_data/datasets/datasetHistory.js` | History from what Odito itself stored: every comparison is between two complete row sets (two scans), found… | same | Keep | In its feature |
| `seo_data/datasets/datasetReader.js` | Answers the pages' existing section requests (ranked-keywords, backlinks-list, referring-domains) from the stored… | same | Keep | In its feature |
| `seo_data/datasets/definitions.js` | Everything that is specific to one stored dataset, in one place: the model, how a parsed provider row becomes a… | same | Keep | In its feature |
| `seo_data/datasets/derived.js` | Anchors and top linked pages computed FROM the stored backlink rows with MongoDB aggregation, so these views cost… | same | Keep | In its feature |
| `seo_data/datasets/mongoQuery.js` | Turns validated filter conditions into a MongoDB filter, and validated sort rules into a MongoDB sort. | same | Keep | In its feature |
| `seo_data/model/SeoBacklink.js` | Database model SeoBacklink | same | Keep | Model in its feature |
| `seo_data/model/SeoKeywordRanking.js` | Database model SeoKeywordRanking | same | Keep | Model in its feature |
| `seo_data/model/SeoProviderRequest.js` | Database model SeoProviderRequest | same | Keep | Model in its feature |
| `seo_data/model/SeoReferringDomain.js` | Database model SeoReferringDomainV2 | same | Keep | Model in its feature |
| `seo_data/model/SeoScanRun.js` | Database model SeoScanRun | same | Keep | Model in its feature |
| `seo_data/model/SeoSnapshot.js` | Database model SeoSnapshot | same | Keep | Model in its feature |
| `seo_data/routes/seoScanRoutes.js` | Routes (19): POST /:projectId/seo-scans, GET /:projectId/seo-data/status, … | same | Keep | Routes in its feature |
| `seo_data/scripts/migrateCacheTtl.js` | One-off, idempotent index migration for the DataForSEO cache. | same | Keep | Run by hand; right place |
| `seo_data/scripts/retention.js` | Retention for the stored SEO row sets (keywords, backlinks, referring domains) and the provider request ledger. | same | Keep | Run by hand; right place |
| `seo_data/scripts/verifyIndexes.js` | Index check for the SEO data collections: compares the indexes the models declare with the ones that really exist… | same | Keep | Run by hand; right place |
| `seo_data/service/freshnessPolicy.js` | How long each dataset counts as fresh. | same | Keep | In its feature |
| `seo_data/service/freshnessService.js` | Freshness of EACH dataset on its own. | same | Keep | In its feature |
| `seo_data/service/pageDataService.js` | Where one report page's saved data stands, and the one action that collects it again. | same | Keep | In its feature |
| `seo_data/service/providerLedger.js` | Provider request accounting. | same | Keep | In its feature |
| `seo_data/service/reportComparisonService.js` | "Now vs. N days ago" for the report cards and their chart, from what Odito saved (seo_snapshots). | same | Keep | In its feature |
| `seo_data/service/retentionService.js` | Retention for the stored row sets. | same | Keep | In its feature |
| `seo_data/service/scanEvents.js` | Socket.IO progress events for SEO scans. | same | Keep | In its feature |
| `seo_data/service/scanRunStore.js` | The MongoDB side of the scan queue, the per-project lock and scan state. | same | Keep | In its feature |
| `seo_data/service/seoScanService.js` | Explicit, deduplicated SEO data collection. | same | Keep | In its feature |
| `seo_data/service/snapshotService.js` | Append-only history of summary datasets. | same | Keep | In its feature |
| `seo_data/tests/collectOnCreate.unit.test.js` | Test: queueCollectionOnCreate | same | Keep | Beside the code it tests |
| `seo_data/tests/datasets.unit.test.js` | Test: mongoQuery: request values never become operators, fields or patterns | same | Keep | Beside the code it tests |
| `seo_data/tests/pageData.db.test.js` | Test: report pages (real routers + worker + MongoDB, stubbed provider) | same | Keep | Beside the code it tests |
| `seo_data/tests/pageData.unit.test.js` | Test: page requirements | same | Keep | Beside the code it tests |
| `seo_data/tests/retention.db.test.js` | Test: chooseScans (pure) | same | Keep | Beside the code it tests |
| `seo_data/tests/seoDataFirst.db.test.js` | Test: database-first page reads (real routers, real MongoDB, stubbed provider) | same | Keep | Beside the code it tests |
| `seo_data/tests/seoDatasets.db.test.js` | Test: Phase 2: permanent datasets, database paging, history (real routers + MongoDB,… | same | Keep | Beside the code it tests |
| `seo_data/tests/seoScan.unit.test.js` | Test: scan planning | same | Keep | Beside the code it tests |
| `seo_data/worker/seoScanWorker.js` | The SEO scan worker: claims queued scans from MongoDB and runs them, apart from the web request that queued them. | same | Keep | In its feature |
| `seo_data/worker/seoScanWorkerMain.js` | A stand-alone SEO scan worker: node src/modules/dataforseo-api/seo_data/worker/seoScanWorkerMain.js Connects to… | same | Keep | In its feature |
| `shared/DataForSeoCacheEntry.js` | Database model DataForSeoCacheEntry | same | Keep | A model outside a model folder, but this small shared folder is clear as it is |
| `shared/apiCache.js` | Get-or-fetch for billed DataForSEO calls. | same | Keep | In its feature |
| `shared/dates.js` | Date helpers shared by the sections whose cache key carries a date. | same | Keep | In its feature |
| `shared/providerErrors.js` | Failure vocabulary shared by every DataForSEO feature. | same | Keep | In its feature |
| `shared/targetDomain.js` | Pieces every DataForSEO feature needs before it can call the provider: a validation error type and the rule for… | same | Keep | In its feature |
| `shared/tests/apiCache.test.js` | Test: getOrFetch | same | Keep | Beside the code it tests |

### src/modules/export (2)

Paths are inside `src/modules/export/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `exportController.js` | Generate 30-page PDF for a project using Puppeteer Opens the frontend report page directly with auth token | `src/modules/pdf/controller/` | Move | Two-file module that only downloads the PDF report |
| `exportRoutes.js` | Routes (3): POST /projects/:projectId/export/:type, GET /projects/:projectId/export/:type, … | `src/modules/pdf/routes/` | Move | Two-file module that only downloads the PDF report |

### src/modules/external (10)

Paths are inside `src/modules/external/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/externalController.js` | Public Quick Audit endpoints: audit, PageSpeed, video, business search | same | Keep | HTTP layer in its feature |
| `controller/externalController.searchBusinesses.test.js` | Test: searchBusinessCandidatesController - input validation | same | Keep | Beside the code it tests |
| `model/HomepageAudit.js` | Database model HomepageAudit | same | Keep | Model in its feature |
| `model/PageSpeedCache.js` | Database model PageSpeedCache | same | Keep | Model in its feature |
| `routes/externalRoutes.js` | Routes (10): POST /local-seo, POST /discover-business, … | same | Keep | Routes in its feature |
| `service/businessDiscoveryService.js` | Finds basic business details from a website address | same | Keep | In its feature |
| `service/externalService.js` | Runs the Quick Audit through the Python worker, with retries | same | Keep | Right place. The module is really "Quick Audit"; a rename is optional |
| `service/homepageAuditKeywords.service.js` | Quick Audit page-1 keywords, kept on the audit (snapshot.top_keywords). | same | Keep | In its feature |
| `service/homepageAuditVideo.autoStart.test.js` | Test: HomepageAuditVideoService.autoStart | same | Keep | Beside the code it tests |
| `service/homepageAuditVideo.service.js` | Homepage Audit Video Service Orchestrates Homepage Audit video generation using the ONE existing job system. | same | Keep | In its feature |

### src/modules/external_integration (169)

Paths are inside `src/modules/external_integration/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `adapters/aioseoAdapter.js` | AioseoAdapter — All in One SEO has an official, actively maintained, free REST API (since AIOSEO 4.9.8) that… | same | Keep | In its feature |
| `adapters/index.js` | Provider -> adapter map, keyed by WordPressConnection.detected_seo_provider. | same | Keep | In its feature |
| `adapters/rankMathAdapter.js` | RankMathAdapter — NO official REST write support exists (Rank Math's own support explicitly states there is no… | same | Keep | In its feature |
| `adapters/seoProviderAdapter.js` | SeoProviderAdapter — base class every provider adapter extends. | same | Keep | In its feature |
| `adapters/seopressAdapter.js` | SeopressAdapter — SEOPress ships an official REST API (since v5.0) with CONFIRMED write endpoints (verified… | same | Keep | In its feature |
| `adapters/wordpressCoreAdapter.js` | WordPressCoreAdapter — the always-available fallback. | same | Keep | In its feature |
| `adapters/wordpressCoreAdapter.media.test.js` | Test: readMediaById | same | Keep | Beside the code it tests |
| `adapters/yoastAdapter.js` | YoastAdapter — Yoast SEO ships an OFFICIAL, well-documented read-only REST field, `yoast_head_json`, which returns… | same | Keep | In its feature |
| `content/ContentAdapter.js` | WordPress CONTENT adapters: the safe, page-builder-specific way to change what a page actually says (as opposed to… | same | Keep | In its feature |
| `content/DiviAdapter.js` | Divi 4 (shortcode format) adapter — H1 only. | same | Keep | In its feature |
| `content/DiviAdapter.test.js` | Test: diviShortcodes — parser and single-tag editor | same | Keep | Beside the code it tests |
| `content/UnsupportedBuilderAdapters.js` | Builders Odito can RECOGNISE but does not yet change. | same | Keep | In its feature |
| `content/__fixtures__/diviAltContent.js` | Representative Divi 4.27.7 page content for the alt-text capability. | same | Keep | Test support beside its feature |
| `content/__fixtures__/seo_reseller_divi_content.txt` | Text data | same | Keep | Test support beside its feature |
| `content/contentAdapterRegistry.js` | Picks the content adapter for a page. | same | Keep | In its feature |
| `content/diviImageAlt.js` | diviImageAlt — which Divi 4 page-builder module controls an image's rendered alt text, and a minimal, provable… | same | Keep | In its feature |
| `content/diviImageAlt.test.js` | Test: the registry only names attributes that have evidence | same | Keep | Beside the code it tests |
| `content/diviShortcodes.js` | Divi 4 (shortcode) page content: a small, quote-aware tag parser and a minimal-edit writer. | same | Keep | In its feature |
| `content/diviVersion.js` | diviVersion — which Divi is installed, read from the theme's own public style.css header (the WordPress theme… | same | Keep | In its feature |
| `content/diviVersion.test.js` | Test: Divi version detection (read from the theme header; same-site fetch only) | same | Keep | Beside the code it tests |
| `content/renderedHtml.js` | Reads what a visitor (and a crawler) actually receives for a page and counts its H1s. | same | Keep | In its feature |
| `content/wordPressContentService.js` | WordPress CONTENT fixes (currently: the page H1), independent of any SEO plugin and of the Odito SEO Bridge. | same | Keep | In its feature |
| `content/wordPressContentService.test.js` | Test: getH1Context — read only | same | Keep | Beside the code it tests |
| `controller/wixController.js` | HTTP layer for the Wix connection. | same | Keep | HTTP layer in its feature |
| `controller/wordPressController.js` | WordPress connect, verify, status and disconnect endpoints | same | Keep | HTTP layer in its feature |
| `controller/wordPressPluginController.download.test.js` | Test: downloadSeoBridgePlugin — the endpoint behind the "Download Odito SEO Bridge"… | same | Keep | Beside the code it tests |
| `controller/wordPressPluginController.js` | Plugin pairing, heartbeat, forms, issues and fix endpoints | same | Keep | HTTP layer in its feature |
| `controller/wordPressSubmissionController.js` | Receives form submissions from the plugin | same | Keep | HTTP layer in its feature |
| `ledger/fixLedger.js` | fixLedger — the parts of the WordPressFixRecord ledger every typed WordPress fix shares: claiming a record exactly… | same | Keep | In its feature |
| `ledger/siteScope.js` | siteScope — a fix may only be planned and applied for a page that belongs to the WordPress site the project is… | same | Keep | In its feature |
| `mediaFix/__fixtures__/media.js` | Media-library fixtures shaped like WordPress's own REST media items (context=edit). | same | Keep | Test support beside its feature |
| `mediaFix/altDiagnosis.js` | altDiagnosis — what is ACTUALLY true about one image's alt text, and which mechanism could change it. | same | Keep | In its feature |
| `mediaFix/altDiagnosis.test.js` | Test: Example B — #130, the header logo: the library alt works elsewhere but the… | same | Keep | Beside the code it tests |
| `mediaFix/altFixPlan.js` | altFixPlan — decides, from verified evidence only, whether an image's alt text may be written, and exactly what. | same | Keep | In its feature |
| `mediaFix/altFixService.js` | altFixService — list / preview / apply / reverify / rollback of ONE image's alt text through the WordPress media… | same | Keep | In its feature |
| `mediaFix/altFixService.test.js` | Test: listing — only this task\'s own findings | same | Keep | Beside the code it tests |
| `mediaFix/altRecommendation.js` | altRecommendation — reuses the alt text the AI recommendation already produced for a page, one image at a time. | same | Keep | In its feature |
| `mediaFix/altRecommendation.test.js` | Test: file name and evidence | same | Keep | Beside the code it tests |
| `mediaFix/altTargetRollup.js` | altTargetRollup — one status per image (target), and an honest task-level summary derived from them. | same | Keep | In its feature |
| `mediaFix/altTargetRollup.test.js` | Test: deriveTargetStatus | same | Keep | Beside the code it tests |
| `mediaFix/altText.js` | altText — what may be written as alt text, and how a finding's own evidence is turned into SUGGESTIONS. | same | Keep | In its feature |
| `mediaFix/altText.test.js` | Test: validateProposedAlt — only publishable text | same | Keep | Beside the code it tests |
| `mediaFix/contentEmbedding.js` | contentEmbedding — does the PAGE'S OWN CONTENT carry this image's alt text, or is it read from the media library? | same | Keep | In its feature |
| `mediaFix/diviAltFix.js` | diviAltFix — the image-alt fix when the rendered alt is controlled by a DIVI PAGE MODULE, not the media library. | same | Keep | In its feature |
| `mediaFix/diviAltFix.test.js` | Test: Image B — the Divi Fullwidth Header module that shows attachment #301 | same | Keep | Beside the code it tests |
| `mediaFix/imageIdentity.js` | imageIdentity — decides WHICH WordPress media attachment an observed page image is. | same | Keep | In its feature |
| `mediaFix/imageIdentity.test.js` | Test: uploadsPath | same | Keep | Beside the code it tests |
| `mediaFix/imageIdentityResolver.js` | imageIdentityResolver — the I/O half of image identity: reads the media library through the core adapter and hands… | same | Keep | In its feature |
| `mediaFix/imageResource.js` | imageResource — what KIND of resource an observed image URL is. | same | Keep | In its feature |
| `mediaFix/imageResource.test.js` | Test: the shared fixture is present and non-trivial (a missing file must fail, not… | same | Keep | Beside the code it tests |
| `mediaFix/liveAlt.js` | liveAlt — what the LIVE page renders for one attachment right now. | same | Keep | In its feature |
| `mediaFix/staging/altE2E.mjs` | STAGING-ONLY end-to-end check of the image alt-text fix against a REAL (disposable, local) WordPress. | same | Keep | Manual staging check, kept with its feature |
| `mediaFix/staging/crawlHelper.py` | Python helper | same | Keep | Manual staging check, kept with its feature |
| `middleware/pluginAuth.middleware.js` | Authenticates a WordPress plugin request — the machine-to-machine equivalent of the JWT `auth` middleware, used… | same | Keep | In its feature |
| `model/PluginFixNotice.js` | Database model PluginFixNotice | same | Keep | Model in its feature |
| `model/WixConnection.js` | Database model WixConnection | same | Keep | Model in its feature |
| `model/WordPressConnection.js` | Database model WordPressConnection | same | Keep | Model in its feature |
| `model/WordPressFixRecord.js` | Database model WordPressFixRecord | same | Keep | Model in its feature |
| `model/WordPressForm.js` | Database model WordPressForm | same | Keep | Model in its feature |
| `model/WordPressPairingToken.js` | Database model WordPressPairingToken | same | Keep | Model in its feature |
| `model/WordPressPluginInstallation.js` | Database model WordPressPluginInstallation | same | Keep | Model in its feature |
| `model/WordPressSignedCall.js` | Database model WordPressSignedCall | same | Keep | Model in its feature |
| `net/wordPressHttp.js` | wordPressHttp — the ONLY way Odito's Node code talks to a customer's WordPress site. | same | Keep | In its feature |
| `net/wordPressHttp.test.js` | Test: refused targets: nothing is sent, credentials included | same | Keep | Beside the code it tests |
| `routes/wixRoutes.js` | Routes (7): POST /connect, GET /status, … | same | Keep | Routes in its feature |
| `routes/wordPressPluginRoutes.fix.test.js` | Test: POST /fix: who may call it | same | Keep | Beside the code it tests |
| `routes/wordPressPluginRoutes.issues.test.js` | Test: GET /issues: authentication | same | Keep | Beside the code it tests |
| `routes/wordPressPluginRoutes.js` | Routes (16): POST /pairing-token, GET /status, … | same | Keep | Routes in its feature |
| `routes/wordPressRoutes.disconnect.test.js` | Test: DELETE /api/wordpress/disconnect: the project it disconnects is always the one… | same | Keep | Beside the code it tests |
| `routes/wordPressRoutes.js` | Routes (10): POST /connect, GET /status, … | same | Keep | Routes in its feature |
| `schemaFix/breadcrumbFixAdapter.js` | breadcrumbFixAdapter — everything the shared fix engine (organizationFixService.js) needs to know about the… | same | Keep | In its feature |
| `schemaFix/breadcrumbFixPlan.js` | breadcrumbFixPlan — decides, from the trail the owner CONFIRMED, what the page outputs now, and what WordPress can… | same | Keep | In its feature |
| `schemaFix/breadcrumbFixPlan.test.js` | Test: ready: Rank Math would build exactly the confirmed trail → one change, the… | same | Keep | Beside the code it tests |
| `schemaFix/breadcrumbOutput.js` | breadcrumbOutput — the SITE-LEVEL breadcrumb fix through Odito's own BreadcrumbList output (Bridge 1.11.0,… | same | Keep | In its feature |
| `schemaFix/breadcrumbOutput.test.js` | Test: duplicate detection on the live page | same | Keep | Beside the code it tests |
| `schemaFix/organizationFixPlan.js` | organizationFixPlan — turns the verified schema INTENT + the live Rank Math state into the exact, minimal list of… | same | Keep | In its feature |
| `schemaFix/organizationFixPlan.test.js` | Test: planOrganizationFix — only verified, minimal, non-destructive changes | same | Keep | Beside the code it tests |
| `schemaFix/organizationFixService.address.test.js` | Test: preview — the exact address change, read-only | same | Keep | Beside the code it tests |
| `schemaFix/organizationFixService.breadcrumb.test.js` | Test: breadcrumb preview — read-only, deterministic, honest | same | Keep | Beside the code it tests |
| `schemaFix/organizationFixService.js` | organizationFixService — preview / apply / reverify / rollback of the Organization schema fix. | same | Keep | In its feature |
| `schemaFix/organizationFixService.sameAs.test.js` | Test: sameAs preview — read-only, deterministic, honest | same | Keep | Beside the code it tests |
| `schemaFix/organizationFixService.test.js` | Test: preview — the typed fix contract (read-only) | same | Keep | Beside the code it tests |
| `schemaFix/organizationGuidance.js` | Manual steps for the Organization schema, per SEO plugin and per situation. | same | Keep | In its feature |
| `schemaFix/sameAsFixAdapter.js` | sameAsFixAdapter — everything the shared Organization fix engine (organizationFixService.js) needs to know about… | same | Keep | In its feature |
| `schemaFix/sameAsFixPlan.js` | sameAsFixPlan — turns the URLs the owner SELECTED (after reviewing discovered candidates or typing their own) plus… | same | Keep | In its feature |
| `schemaFix/sameAsFixPlan.test.js` | Test: ready: absent sameAs on a Rank Math site-wide Organization → one add per… | same | Keep | Beside the code it tests |
| `schemaFix/staging/atomicE2E.php` | PHP code | same | Keep | Manual staging check, kept with its feature |
| `schemaFix/staging/breadcrumbNodeE2E.mjs` | STAGING-ONLY end-to-end check of the breadcrumb fix against a REAL (disposable, local) WordPress with the REAL… | same | Keep | Manual staging check, kept with its feature |
| `schemaFix/staging/breadcrumbOutputE2E.mjs` | STAGING-ONLY end-to-end check of Odito's own site-wide BreadcrumbList (Bridge 1.11.0) against the REAL local… | same | Keep | Manual staging check, kept with its feature |
| `schemaFix/staging/organizationAddressE2E.php` | PHP code | same | Keep | Manual staging check, kept with its feature |
| `schemaFix/staging/organizationAddressNodeE2E.mjs` | STAGING-ONLY end-to-end check of the Organization ADDRESS fix against a REAL (disposable, local) WordPress with… | same | Keep | Manual staging check, kept with its feature |
| `schemaFix/staging/organizationE2E.php` | PHP code | same | Keep | Manual staging check, kept with its feature |
| `schemaFix/staging/organizationKindE2E.mjs` | End-to-end check of the guided Organization fix on a REAL local WordPress (.tools/wordpress, Rank Math, Odito SEO… | same | Keep | Manual staging check, kept with its feature |
| `schemaFix/staging/organizationNodeE2E.mjs` | STAGING-ONLY end-to-end check of the Organization fix's reliability behaviour against a REAL (disposable, local)… | same | Keep | Manual staging check, kept with its feature |
| `schemaFix/staging/sameAsNodeE2E.mjs` | STAGING-ONLY end-to-end check of the Organization sameAs fix against a REAL (disposable, local) WordPress with the… | same | Keep | Manual staging check, kept with its feature |
| `scripts/packageLeadCapturePlugin.js` | Packages the Odito Lead Capture plugin (source: odito-wordpress-plugin/) into… | same | Keep | Run by hand; right place |
| `scripts/packageSeoBridgePlugin.js` | Packages the Odito SEO Bridge (canonical source: odito-seo-bridge/ at the repo root) into… | same | Keep | Run by hand; right place |
| `service/bridgeWrite.wire.test.js` | Test: redirects on the write routes | same | Keep | Beside the code it tests |
| `service/leadCapturePackage.js` | Builds the installable Odito Lead Capture ZIP from its source (odito-wordpress-plugin/ at the repo root), the same… | same | Keep | In its feature |
| `service/leadCapturePackage.test.js` | Test: the packaged ZIP in storage/plugin is not stale relative to the source | same | Keep | Beside the code it tests |
| `service/oditoSeoBridgeService.js` | OditoSeoBridgeService Thin, provider-agnostic client for the "Odito SEO Bridge" WordPress plugin… | same | Keep | In its feature |
| `service/oditoSeoBridgeService.test.js` | Test: oditoSeoBridgeService.getBridgeStatus() | same | Keep | Beside the code it tests |
| `service/pluginFix.db.test.js` | Test: a run stores its origin; roots, the daily count, follow-up runs and suggestions… | same | Keep | Beside the code it tests |
| `service/pluginFixDecision.js` | "Apply" / "Reject" pressed by an administrator in WordPress: takes ONE waiting change of a fix through the SAME… | same | Keep | In its feature |
| `service/pluginFixNotices.js` | Emails the project's owner that fixes started from WordPress wait for approval. | same | Keep | In its feature |
| `service/pluginFixNotices.test.js` | Test: first fix is emailed at once; the next ones wait and go out together when the… | same | Keep | Beside the code it tests |
| `service/pluginFixPreview.js` | What an administrator reads in WordPress before pressing "Apply": the whole change as plain text lines. | same | Keep | In its feature |
| `service/pluginFixRecheck.js` | After a fix is applied (author & schema fixes: or undone), checks that one page again so its issue clears without… | same | Keep | In its feature |
| `service/pluginFixService.js` | "Fix with AI" from the WordPress plugin: POST /wordpress/plugin/fix, GET /wordpress/plugin/fix/:runId and POST… | same | Keep | In its feature |
| `service/pluginFixStatus.js` | One status for a "Fix with AI" started from WordPress, computed on read from the real records: the chat's runs… | same | Keep | In its feature |
| `service/pluginIssuesService.js` | On-Page issues for the WordPress plugin (GET /api/wordpress/plugin/issues). | same | Keep | In its feature |
| `service/pluginTransport.db.test.js` | Test: which connection is used | same | Keep | Beside the code it tests |
| `service/pluginTransport.js` | The paired plugin as a WordPress connection. | same | Keep | In its feature |
| `service/providerCapabilityRegistry.js` | ProviderCapabilityRegistry The single source of truth for "which SEO fields can Odito safely automate through the… | same | Keep | In its feature |
| `service/providerCapabilityRegistry.test.js` | Test: providerCapabilityRegistry — supported fields | same | Keep | Beside the code it tests |
| `service/seoBridgePackage.js` | Builds the installable Odito SEO Bridge ZIP straight from the plugin's canonical source (odito-seo-bridge/ at the… | same | Keep | In its feature |
| `service/seoBridgePackage.test.js` | Test: the package built from the real odito-seo-bridge source | same | Keep | Beside the code it tests |
| `service/seoBridgeTestFixtures.js` | Test-only helper (deliberately not named *.test.js so the runner doesn't treat it as a suite): builds a throwaway… | `src/modules/external_integration/testSupport/` | Move | Test helper, not product code |
| `service/seoBridgeVersion.js` | Single owner of everything version-related about the Odito SEO Bridge. | same | Keep | In its feature |
| `service/seoBridgeVersion.test.js` | Test: compareVersions — semantic, never string order | same | Keep | Beside the code it tests |
| `service/sitePlatform.js` | Which platform a project's website is built on, decided from evidence Odito already has: no network call. | same | Keep | In its feature |
| `service/sitePlatform.test.js` | Test: a working connection wins over every other signal | same | Keep | Beside the code it tests |
| `service/wordPressFormService.js` | WordPress Form Service — sync + list only. | same | Keep | In its feature |
| `service/wordPressNotificationService.js` | WordPress Lead Notification Service — the first real notification capability for Lead Capture (Phase 3C). | same | Keep | In its feature |
| `service/wordPressPluginService.js` | WordPress Plugin Service — pairing, plugin-credential lifecycle, status, and revocation. | same | Keep | In its feature |
| `service/wordPressPluginService.pair.test.js` | Test: pairing: the plugin\'s site must be the project\'s website | same | Keep | Beside the code it tests |
| `service/wordPressSeoDataService.js` | WordPressSeoDataService (Phase 4, Step 1-2 of the locked architecture) Read-only: capability detection + live SEO… | same | Keep | In its feature |
| `service/wordPressSeoDataService.test.js` | Test: wordPressSeoDataService.getCapabilities() — faqSchemaSupported | same | Keep | Beside the code it tests |
| `service/wordPressSeoFixService.faqSchema.test.js` | Test: wordPressSeoFixService — faq_schema | same | Keep | Beside the code it tests |
| `service/wordPressSeoFixService.h1.test.js` | Test: h1_missing via WordPress — happy path | same | Keep | Beside the code it tests |
| `service/wordPressSeoFixService.integration.test.js` | Test: wordPressSeoFixService.applyFix() — integration (live Mongo, mocked WordPress… | same | Keep | Beside the code it tests |
| `service/wordPressSeoFixService.js` | WordPressSeoFixService (Phase 4, Step 4-9 of the locked architecture) Owns… | same | Keep | In its feature |
| `service/wordPressSeoFixService.ratingSchema.test.js` | Test: wordPressSeoFixService — aggregate_rating | same | Keep | Beside the code it tests |
| `service/wordPressSeoFixService.resolution.test.js` | Test: FAQ schema apply — the homepage now resolves | same | Keep | Beside the code it tests |
| `service/wordPressSeoFixService.sameAs.test.js` | Test: sameAs apply — adding the site owner\'s profiles | same | Keep | Beside the code it tests |
| `service/wordPressSeoFixService.test.js` | Test: Provider adapters — capability table shape (Phase 4) | same | Keep | Beside the code it tests |
| `service/wordPressService.connect.test.js` | Test: 401 from users/me while an Authorization header WAS sent | same | Keep | Beside the code it tests |
| `service/wordPressService.js` | WordPress Connection Service Owns everything WordPress-specific: talking to the WordPress REST API (verification,… | same | Keep | In its feature |
| `service/wordPressService.wire.test.js` | Test: what Odito sends for the credential check | same | Keep | Beside the code it tests |
| `service/wordPressSubmissionNormalizer.js` | WordPress Submission Normalizer Turns a raw plugin submission payload (arbitrary field names/values, one per… | same | Keep | In its feature |
| `service/wordPressSubmissionService.js` | WordPress Submission Service plugin-authenticated request (pluginAuth already resolved req.pluginInstallation) ->… | same | Keep | In its feature |
| `service/wordPressSubmissionService.phase3c.test.js` | Test: wordPressSubmissionService.captureSubmission (Phase 3C) | same | Keep | Beside the code it tests |
| `service/wordPressUrlResolver.js` | The ONE place a page URL is turned into a WordPress post/page. | same | Keep | In its feature |
| `service/wordPressUrlResolver.test.js` | Test: homepage — resolved from WordPress\'s own settings, never guessed | same | Keep | Beside the code it tests |
| `signing/phpGate.test.js` | Test: the gate for signed requests | same | Keep | Beside the code it tests |
| `signing/phpNonces.test.js` | Test: one request number, used once | same | Keep | Beside the code it tests |
| `signing/phpServiceNode.test.js` | Test: plugin: one Service node on a service page | same | Keep | Beside the code it tests |
| `signing/phpVerifier.test.js` | Test: the plugin verifies what Odito signs | same | Keep | Beside the code it tests |
| `signing/pushErrors.js` | A failed signed request in plain words: { code, title, message, steps, statusCode }. | same | Keep | In its feature |
| `signing/pushOutcome.js` | What happened to one signed request: did the plugin answer it and, if not, why not. | same | Keep | In its feature |
| `signing/requestSignature.js` | Signs Odito's requests to a paired WordPress site (HMAC-SHA256), instead of sending an Application Password. | same | Keep | In its feature |
| `signing/requestSignature.test.js` | Test: signRequest | same | Keep | Beside the code it tests |
| `signing/signatureVectors.json` | JSON data | same | Keep | In its feature |
| `signing/signedClient.js` | Sends one signed request to a paired site and says how it ended. | same | Keep | In its feature |
| `signing/signedClient.test.js` | Test: signedRequest | same | Keep | Beside the code it tests |
| `signing/signingKeys.db.test.js` | Test: pairing | same | Keep | Beside the code it tests |
| `signing/signingKeys.js` | The signing key of a paired plugin: issue, read, confirm, clear. | same | Keep | In its feature |
| `utils/sensitiveFieldFilter.js` | Shared sensitive-field-name filter — used by both wordPressFormService.js (Phase 3A structure sync) and… | same | Keep | In its feature |
| `validator/wordPressPluginValidator.js` | Validates plugin requests | same | Keep | In its feature |
| `validator/wordPressSubmissionValidator.js` | Validates form submissions | same | Keep | In its feature |
| `validator/wordPressValidator.js` | Validates WordPress connection requests | same | Keep | In its feature |
| `wix/wixApi.js` | wixApi: the ONLY place Odito's backend talks to the Wix REST API. | same | Keep | In its feature |
| `wix/wixApi.test.js` | Test: wixApi | same | Keep | Beside the code it tests |
| `wix/wixHomepageSeo.flow.test.js` | Test: Wix homepage SEO through the change service | same | Keep | Beside the code it tests |
| `wix/wixIndexing.flow.test.js` | Test: robots helpers | same | Keep | Beside the code it tests |
| `wix/wixPageSeo.flow.test.js` | Test: page index | same | Keep | Beside the code it tests |
| `wix/wixSeoTags.js` | wixSeoTags: pure logic for one Wix page's SEO tags. | same | Keep | In its feature |
| `wix/wixSeoTags.test.js` | Test: mergeTitleDescription | same | Keep | Beside the code it tests |
| `wix/wixService.js` | wixService: a project's Wix connection (connect / status / test / disconnect) and the homepage SEO editor's reads. | same | Keep | In its feature |

### src/modules/fix-logs (3)

Paths are inside `src/modules/fix-logs/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/fixLogController.js` | Marks issues fixed or reopened (deprecated API) | — | Needs my decision | Marked deprecated in favour of /tasks, but the frontend API client still has the calls |
| `model/AuditFixLog.js` | Database model AuditFixLog | — | Needs my decision | Goes with fix-logs |
| `routes/fixLogRoutes.js` | Routes (4): POST /fix, POST /reopen, … | — | Needs my decision | Goes with fix-logs |

### src/modules/homepageAuditPdf (7)

Paths are inside `src/modules/homepageAuditPdf/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `constants/homepageAuditConstants.js` | Homepage Audit — shared scoring/severity/CWV constants. | same | Keep | In its feature |
| `controller/homepageAuditPdfController.js` | Quick Audit PDF data and generate endpoints | same | Keep | HTTP layer in its feature |
| `repository/homepageAuditRepository.js` | Sole data-access point for HomepageAudit documents within the Homepage Audit PDF module. | same | Keep | In its feature |
| `routes/homepageAuditPdfRoutes.js` | Routes (2): GET /:auditId/data, POST /:auditId/generate | same | Keep | Routes in its feature |
| `service/homepageAuditPdfMapper.js` | Homepage Audit PDF — data mapper. | same | Keep | In its feature |
| `service/homepageAuditPdfMapper.keywords.test.js` | Test: PDF mapper: Google page-1 keywords | same | Keep | Beside the code it tests |
| `service/homepageAuditPdfService.js` | Builds the Quick Audit PDF data and starts rendering | same | Keep | In its feature |

### src/modules/issue-context (33)

Paths are inside `src/modules/issue-context/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `__fixtures__/naxonify-form-label-live.json` | JSON data | same | Keep | Test support beside its feature |
| `__fixtures__/naxonify-form-label-violations.json` | JSON data | same | Keep | Test support beside its feature |
| `__fixtures__/naxonify-home-keyboard-audit.json` | JSON data | same | Keep | Test support beside its feature |
| `accessibility.pipeline.integration.test.js` | Test: accessibility pipeline on the real Naxonify audit | same | Keep | Beside the code it tests |
| `accessibilityAudit.js` | Accessibility audit context — the structured, element-level view of a page's keyboard/focus audit… | same | Keep | In its feature |
| `accessibilityAudit.test.js` | Test: buildAccessibilityAudit — the real Naxonify homepage audit | same | Keep | Beside the code it tests |
| `controller/issueContextController.js` | Issue Context Controller Express handlers for the Issue Context Engine API. | same | Keep | HTTP layer in its feature |
| `extractors/AIVisibilityExtractor.js` | Reads stored AI visibility signals for one page | same | Keep | In its feature |
| `extractors/CrawlGraphExtractor.js` | Reads link and crawl-depth data for one page | same | Keep | In its feature |
| `extractors/HeadlessExtractor.js` | Reads headless-browser results for one page | same | Keep | In its feature |
| `extractors/PageDataExtractor.js` | Reads the stored crawl data of one page | same | Keep | In its feature |
| `extractors/TechnicalReportExtractor.js` | Reads the domain technical report | same | Keep | In its feature |
| `extractors/V2IssueExtractor.js` | Reads AI-hub (V2) issues for a page | same | Keep | In its feature |
| `resolvers/AccessibilityResolver.js` | AccessibilityResolver Handles accessibility issue types sourced from seo_headless_data: contrast, form labels,… | same | Keep | In its feature |
| `resolvers/AccessibilityResolver.test.js` | Test: AccessibilityResolver — keyboard_accessibility | same | Keep | Beside the code it tests |
| `resolvers/BaseResolver.js` | BaseResolver Abstract base class for all context resolvers. | same | Keep | In its feature |
| `resolvers/ContentResolver.js` | ContentResolver Handles all content-related issue types: title, meta description, H1, headings, word count,… | same | Keep | In its feature |
| `resolvers/DataPathResolver.js` | DataPathResolver Resolves a data_path string against a MongoDB source document and returns the actual detected… | same | Keep | In its feature |
| `resolvers/EntityResolver.js` | EntityResolver Handles entity, NAP, citation, and author issue types from the AI Visibility pipeline (and on-page… | same | Keep | In its feature |
| `resolvers/ImageResolver.js` | ImageResolver Handles all image-related issue types: alt text, file size, WebP format, dimensions, lazy loading. | same | Keep | In its feature |
| `resolvers/ImageResolver.uses.test.js` | Test: the real #130 shape: header use empty, footer use with alt — ONE row, and it… | same | Keep | Beside the code it tests |
| `resolvers/SchemaResolver.faq.test.js` | Test: SchemaResolver faq_schema — detected FAQ content is surfaced next to the… | same | Keep | Beside the code it tests |
| `resolvers/SchemaResolver.js` | SchemaResolver Handles all structured data / JSON-LD issue types from both pipelines: on-page schema issues + AI… | same | Keep | In its feature |
| `resolvers/SchemaResolver.organization.test.js` | Test: SchemaResolver — organization_schema / primary_organization_schema | same | Keep | Beside the code it tests |
| `resolvers/SchemaResolver.rating.test.js` | Test: SchemaResolver aggregate_rating_schema — structured detection payload | same | Keep | Beside the code it tests |
| `resolvers/TechnicalResolver.js` | TechnicalResolver Handles technical SEO issues: canonical, redirects, robots.txt, crawlability, links, OG/Twitter… | same | Keep | In its feature |
| `resolvers/V2IssueResolver.js` | V2IssueResolver Single resolver for ALL V2 ai_issues: AISO-*, AEO-*, GEO-*. | same | Keep | In its feature |
| `routes/issueContextRoutes.js` | Routes (3): GET /registry-check/:issueId, GET /:projectId/:issueId, … | same | Keep | Routes in its feature |
| `service/IssueContextEngine.formLabels.integration.test.js` | Test: form_labels through IssueContextEngine | same | Keep | Beside the code it tests |
| `service/IssueContextEngine.js` | Builds the full context of one issue on one page | same | Keep | In its feature |
| `service/IssueContextValidator.js` | IssueContextValidator Checks an IssueContext object for completeness and sets: - readinessScore : 0–100 -… | same | Keep | In its feature |
| `service/ResolverRegistry.coverage.test.js` | Test: every emitted rule id has an issue-context resolver | same | Keep | Beside the code it tests |
| `service/ResolverRegistry.js` | ResolverRegistry Central mapping of every supported issue_code / rule_id to: - resolver : which grouped resolver… | same | Keep | In its feature |

### src/modules/jobs (43)

Paths are inside `src/modules/jobs/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `chainingEngine.f4-016-project-aggregation.test.js` | Test: F4-016: job registration — Job model accepts the 3 new job types (live Mongo) | same | Keep | Beside the code it tests |
| `chainingEngine.js` | Chaining Engine (Config-Driven) Reads pipeline topology from pipelineConfig.js and executes job chaining with… | same | Keep | In its feature |
| `chainingEngine.p3-002-task-verification.test.js` | Test: chainingEngine.process — Task Verification runs exactly once (P3-002 Part 3) | same | Keep | Beside the code it tests |
| `chainingEngine.p3-004-completion.test.js` | Test: chainingEngine.process — URL Verification completion lifecycle split (P3-004) | same | Keep | Beside the code it tests |
| `chainingEngine.p3-006-events.test.js` | Test: chainingEngine.process — URL Verification realtime events (P3-006, live Mongo) | same | Keep | Beside the code it tests |
| `chainingEngine.p4-batch-barrier.test.js` | Test: chainingEngine._checkVerificationBatchBarrier — unit (live Mongo) | same | Keep | Beside the code it tests |
| `chainingEngine.test.js` | Test: chainingEngine.process — PAGE_SCRAPING mode-based CRAWL_GRAPH exclusion (P1-002) | same | Keep | Beside the code it tests |
| `constants/jobTypes.js` | Job types, statuses, retry and backoff settings | same | Keep | In its feature |
| `controller/jobCompletionHandler.js` | Production-safe job completion handler with defensive architecture Prevents cascading failures and ensures… | same | Keep | HTTP layer in its feature |
| `controller/jobController.js` | Job complete, fail and claim callbacks from workers | same | Keep | HTTP layer in its feature |
| `controller/jobController.p3-006-failure.test.js` | Test: failJob — URL Verification isolation (P3-006, live Mongo) | same | Keep | Beside the code it tests |
| `controller/workerController.js` | Lets a worker claim its next job | same | Keep | HTTP layer in its feature |
| `model/DomainTechnicalReport.js` | Database model DomainTechnicalReport | same | Keep | Model in its feature |
| `model/HeadlessData.js` | Database model HeadlessData | same | Keep | Model in its feature |
| `model/Job.js` | Database model Job | same | Keep | Model in its feature |
| `model/Job.test.js` | Test: Job schema — input_data.mode / target_url (P1-001) | same | Keep | Beside the code it tests |
| `model/JobGroup.js` | Database model JobGroup | same | Keep | Model in its feature |
| `model/UrlSelection.js` | Database model UrlSelection | same | Keep | Model in its feature |
| `p1-004-orchestration.test.js` | Test: run_id propagation across orchestration (P1-004, live Mongo, auto-skip) | same | Keep | Beside the code it tests |
| `pipelineConfig.js` | Pipeline Configuration Declarative graph of the SEO audit pipeline. | same | Keep | In its feature |
| `routes/jobRoutes.js` | Worker callbacks: status, progress, summaries, reports; logic inline | same | Split | 722 lines with 7 inline handlers and database code. Handlers go to jobs/controller, logic to jobs/service |
| `routes/workerRoutes.js` | Routes (1): POST /claim | same | Keep | Routes in its feature |
| `runSources.js` | Execution source of a project-wide pipeline run — the single vocabulary shared by job tracking… | same | Keep | In its feature |
| `service/auditProgressService.js` | Audit Progress Service Handles real-time progress tracking for SEO audit jobs Emits WebSocket events to connected… | same | Keep | In its feature |
| `service/auditProgressService.p3-006.test.js` | Test: auditProgressService — URL Verification events (P3-006) | same | Keep | Beside the code it tests |
| `service/deletedProjectPurgeScheduler.js` | Daily job that permanently deletes projects past their trash period | same | Keep | In its feature |
| `service/headlessReportService.js` | Persists a HEADLESS_ACCESSIBILITY worker report (one document per project+URL, upserted). | same | Keep | In its feature |
| `service/headlessReportService.test.js` | Test: the fixture is a real v2 audit | same | Keep | Beside the code it tests |
| `service/jobDispatcher.js` | Sends each job type to its worker | same | Split | 1,707 lines, one near-identical method per job type. One file per worker family |
| `service/jobFailureHandler.js` | F4-018: single, shared post-failure orchestration path. | same | Keep | In its feature |
| `service/jobService.f4-018-claim-retry.test.js` | Test: F4-018: JobService.claimJob reclaims retrying jobs (live Mongo) | same | Keep | Beside the code it tests |
| `service/jobService.h2-recovery.test.js` | Test: cleanupStaleLocks — H2 url_verification routing (live Mongo) | same | Keep | Beside the code it tests |
| `service/jobService.js` | Job storage, claiming, retries, stats, and creating each job type | same | Split | 2,278 lines: job storage, claiming, stats and 17 create-and-dispatch methods. Separate the creators from the store |
| `service/jobService.test.js` | Test: JobService.cleanupStaleLocks (live Mongo) | same | Keep | Beside the code it tests |
| `service/jobService.urlVerificationPropagation.test.js` | Test: createAndDispatchPageAnalysisJob — url_verification propagation (live Mongo,… | same | Keep | Beside the code it tests |
| `service/projectStatusService.db.test.js` | Test: single-page recheck | same | Keep | Beside the code it tests |
| `service/projectStatusService.js` | Project Status Service Handles SeoProject status updates during audit pipeline stages. | same | Keep | In its feature |
| `service/staleLockScheduler.js` | Releases jobs left locked by a crashed worker | same | Keep | In its feature |
| `service/staleLockScheduler.test.js` | Test: staleLockScheduler.runOnce | same | Keep | Beside the code it tests |
| `service/weeklyRecheckScheduler.js` | Daily job that starts due weekly rechecks | same | Keep | In its feature |
| `service/weeklyRecheckScheduler.test.js` | Test: Weekly Recheck scheduler (live Mongo) | same | Keep | Beside the code it tests |
| `utils/crawlMetrics.js` | Crawl summary metrics - one place that defines what each number means. | same | Keep | In its feature |
| `utils/crawlMetrics.test.js` | Test: crawl success rate vs discovery coverage | same | Keep | Beside the code it tests |

### src/modules/keyword_research (11)

Paths are inside `src/modules/keyword_research/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/keywordRankingController.js` | Keyword Ranking Controller Handles HTTP requests for keyword ranking operations | `src/modules/ranking/controller/` | Move | Agreed: merges into `ranking` in stage 4 |
| `controller/rankingComparisonController.js` | GET /api/seo/rankings/:projectId/comparison?range=7d/30d/90d/12m - saved positions now vs. | `src/modules/ranking/controller/` | Move | Agreed: merges into `ranking` in stage 4 |
| `controller/trackedKeywordDetailsController.js` | GET /api/seo/keywords/:projectId/:keywordId/details what is saved (never the provider) POST… | `src/modules/ranking/controller/` | Move | Agreed: merges into `ranking` in stage 4 |
| `routes/keywordResearchRoutes.js` | Routes (5): POST /rankings/check, GET /rankings/summary/:projectId, … | `src/modules/ranking/routes/` | Move | Agreed: merges into `ranking` in stage 4 |
| `service/keywordOverviewProvider.js` | The ONE DataForSEO call behind a tracked keyword's details: Labs keyword_overview for a single keyword in the… | `src/modules/ranking/services/` | Move | Agreed: merges into `ranking` in stage 4 |
| `service/keywordRankingService.js` | Keyword Ranking Service Handles keyword ranking checks using DataForSEO SERP API directly. | `src/modules/ranking/services/` | Move | Agreed: merges into `ranking` in stage 4 |
| `service/rankingComparisonService.js` | Tracked keyword positions now vs. | `src/modules/ranking/services/` | Move | Agreed: merges into `ranking` in stage 4 |
| `service/trackedKeywordDetailsService.js` | Everything one tracked keyword's expanded row shows, in one normalized answer. | `src/modules/ranking/services/` | Move | Agreed: merges into `ranking` in stage 4 |
| `service/trackedLocationSync.js` | Keeps the TRACKED keywords' location (seo_rankings_current: location, location_code, country - what every add /… | `src/modules/ranking/services/` | Move | Agreed: merges into `ranking` in stage 4 |
| `tests/rankingComparison.test.js` | Test: tracked keyword comparison (pure) | `src/modules/ranking/tests/` | Move | Agreed: merges into `ranking` in stage 4 |
| `tests/trackedKeywordDetails.test.js` | Test: keyword_overview request and parser | `src/modules/ranking/tests/` | Move | Agreed: merges into `ranking` in stage 4 |

### src/modules/lead (5)

Paths are inside `src/modules/lead/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/leadController.js` | Lead create, list, stats, update, delete endpoints | same | Keep | HTTP layer in its feature |
| `model/Lead.js` | Database model Lead | same | Keep | Model in its feature |
| `routes/leadRoutes.js` | Routes (6): GET /stats, POST /, … | same | Keep | Routes in its feature |
| `service/leadService.js` | Lead Service — business logic + MongoDB access for the Lead domain. | same | Keep | In its feature |
| `validator/leadValidator.js` | Validates lead requests | same | Keep | In its feature |

### src/modules/mail (24)

Paths are inside `src/modules/mail/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `constants/emailTypes.js` | Names of the email types | same | Keep | In its feature |
| `providers/resendProvider.js` | Sends email through Resend | same | Keep | In its feature |
| `services/mailService.js` | Sends templated emails through Resend | same | Keep | In its feature |
| `templates/audit/AuditCompleted.js` | Email template: Audit Completed | same | Keep | In its feature |
| `templates/auth/DeleteAccount.js` | Email template: Delete Account | same | Keep | In its feature |
| `templates/auth/ForgotPassword.js` | Email template: Forgot Password | same | Keep | In its feature |
| `templates/auth/VerifyEmail.js` | Email template: Verify Email | same | Keep | In its feature |
| `templates/billing/AdditionalPagesPurchased.js` | Email template: Additional Pages Purchased | same | Keep | In its feature |
| `templates/billing/BillingLayout.js` | Email template: Billing Layout | same | Keep | In its feature |
| `templates/billing/CreditsPurchased.js` | Email template: Credits Purchased | same | Keep | In its feature |
| `templates/billing/InvoiceAvailable.js` | Email template: Invoice Available | same | Keep | In its feature |
| `templates/billing/PaymentFailed.js` | Email template: Payment Failed | same | Keep | In its feature |
| `templates/billing/PaymentSuccess.js` | Email template: Payment Success | same | Keep | In its feature |
| `templates/billing/SubscriptionActivated.js` | Email template: Subscription Activated | same | Keep | In its feature |
| `templates/billing/SubscriptionCancelled.js` | Email template: Subscription Cancelled | same | Keep | In its feature |
| `templates/billing/SubscriptionPurchased.js` | Email template: Subscription Purchased | same | Keep | In its feature |
| `templates/billing/SubscriptionRenewed.js` | Email template: Subscription Renewed | same | Keep | In its feature |
| `templates/billing/SubscriptionResumed.js` | Email template: Subscription Resumed | same | Keep | In its feature |
| `templates/leads/NewWordPressLead.js` | Email template: New Word Press Lead | same | Keep | In its feature |
| `templates/sales/AuditIqRequestAdminNotification.js` | Email template: Audit Iq Request Admin Notification | same | Keep | In its feature |
| `templates/sales/CustomPlanRequestAdminNotification.js` | Email template: Custom Plan Request Admin Notification | same | Keep | In its feature |
| `templates/sales/CustomPlanRequestReceived.js` | Email template: Custom Plan Request Received | same | Keep | In its feature |
| `templates/weekly/WeeklyPlanReady.js` | Email template: Weekly Plan Ready | same | Keep | In its feature |
| `templates/wordpress/fixApprovalText.js` | Email template: fix Approval Text | same | Keep | In its feature |

### src/modules/otp (3)

Paths are inside `src/modules/otp/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `model/Otp.js` | Database model Otp | `src/modules/user/model/` | Move | Only the user module uses it, and the two import each other |
| `service/otpService.js` | Creates and checks one-time codes | `src/modules/user/service/` | Move | Only the user module uses it, and the two import each other |
| `validator/otpValidator.js` | Validates one-time-code requests | `src/modules/user/validator/` | Move | Only the user module uses it, and the two import each other |

### src/modules/page_purchase (5)

Paths are inside `src/modules/page_purchase/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `config/pagePackPricing.js` | Backend source of truth for "Buy More Pages" pricing and page-count bounds. | same | Keep | In its feature |
| `controller/pagePurchaseController.js` | Starts Stripe checkout for extra pages | same | Keep | HTTP layer in its feature |
| `model/PagePurchase.js` | Database model PagePurchase | same | Keep | Model in its feature |
| `routes/pagePurchaseRoutes.js` | Routes (1): POST /page-purchases/checkout | same | Keep | Routes in its feature |
| `service/pagePurchaseWebhookService.js` | Applies a paid page purchase | same | Keep | In its feature |

### src/modules/pagespeed (3)

Paths are inside `src/modules/pagespeed/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/pagespeedController.js` | PageSpeed rescan, status and event forwarding | same | Keep | HTTP layer in its feature |
| `routes/pagespeedRoutes.js` | Routes (3): POST /ws-event, POST /rescan/:projectId, … | same | Keep | Routes in its feature |
| `tests/pagespeedStatus.test.js` | Test: first scan in flight (no saved doc, active job) reads as running | same | Keep | Beside the code it tests |

### src/modules/password_reset (2)

Paths are inside `src/modules/password_reset/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `model/PasswordResetSession.js` | Database model PasswordResetSession | `src/modules/user/model/` | Move | Two-file module only the user module uses |
| `service/passwordResetSessionService.js` | Creates, checks and uses password reset sessions | `src/modules/user/service/` | Move | Two-file module only the user module uses |

### src/modules/pdf (45)

Paths are inside `src/modules/pdf/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `API_RESPONSE_EXAMPLE.md` | Documentation | `docs/pdf/` | Move | Documentation, not code |
| `UNIFIED_JSON_SERVICE_COMPLETE.md` | Documentation | `docs/pdf/` | Move | Documentation, not code |
| `controller/pdfDataController.js` | PDF Data Controller Handles HTTP requests for PDF data generation | same | Keep | HTTP layer in its feature |
| `mapper/pdfDataMapper.js` | PDF Data Mapper - Main Orchestrator Transforms raw data into frontend-ready PDF structure | same | Keep | In its feature |
| `mapper/sections/ai.mapper.js` | AI Visibility Mapper Transforms data for all AI-related sections | same | Keep | In its feature |
| `mapper/sections/content.mapper.js` | Content Mapper Transforms data for content readiness sections | same | Keep | In its feature |
| `mapper/sections/cover.mapper.js` | Cover Page Mapper Transforms data for the PDF cover page | same | Keep | In its feature |
| `mapper/sections/executive.mapper.js` | Executive Summary Mapper Maps aggregated data to executive summary format with optimized data reuse | same | Keep | In its feature |
| `mapper/sections/issues.mapper.js` | Issues Mapper Transforms data for all issue-related sections | same | Keep | In its feature |
| `mapper/sections/keywords.mapper.js` | Keywords Mapper Transforms data for keyword-related sections | same | Keep | In its feature |
| `mapper/sections/performance.mapper.js` | Performance Mapper Transforms data for performance-related sections | same | Keep | In its feature |
| `mapper/sections/technical.mapper.js` | Technical SEO Mapper Transforms data for technical SEO sections | same | Keep | In its feature |
| `render/chromePath.js` | Resolve the Chromium/Chrome executable used for PDF rendering. | same | Keep | In its feature |
| `render/downloadController.js` | Checks and streams the full audit PDF download | same | Keep | In its feature |
| `render/downloadRoute.test.js` | Test: GET /api/pdf/:projectId/download (real routes, real auth) | same | Keep | Beside the code it tests |
| `render/filename.js` | Safe, deterministic attachment filename: odito-full-audit-&lt;project>-audit&lt;N>-&lt;YYYY-MM-DD>.pdf Only [a-z0-9-]… | same | Keep | In its feature |
| `render/fonts.js` | Loads report fonts as inline CSS | same | Keep | In its feature |
| `render/fullAuditPdfService.js` | Creates the full audit PDF | same | Keep | In its feature |
| `render/pdfBrowserService.js` | Bounded, in-process Chromium renderer for HTML -> PDF. | same | Keep | In its feature |
| `render/pdfRender.test.js` | Test: filenames | same | Keep | Beside the code it tests |
| `render/vendor/reportDocument.cjs` | Prebuilt report renderer bundle | same | Keep | In its feature |
| `report/canonicalReportService.js` | CanonicalReportService (Phase 1) Builds the versioned canonical report payload for one project and one audit run. | same | Keep | In its feature |
| `report/canonicalReportService.test.js` | Test: canonical report: fully populated audit | same | Keep | Beside the code it tests |
| `report/defaultReportDeps.js` | Production wiring for the canonical report: binds each adapter dependency to the existing service / model it must… | same | Keep | In its feature |
| `report/hubViews.js` | Report-specific view models for the AEO / GEO / AISO hubs. | same | Keep | In its feature |
| `report/phase4Sections.test.js` | Test: hub view models | same | Keep | Beside the code it tests |
| `report/reportAdapters.js` | Section adapters for the canonical report. | same | Keep | In its feature |
| `report/reportContract.js` | Canonical report contract (Phase 1). | same | Keep | In its feature |
| `routes/pdfRoutes.js` | Routes (17): GET /health, GET /sections, … | same | Keep | Routes in its feature |
| `service/coverPageService.js` | Cover Page Service Handles cover page data generation for PDF reports | same | Keep | In its feature |
| `service/page08Service.js` | Page 08 Service - On-Page SEO Audit Handles aggregated issue data from seo_page_issues collection | same | Keep | In its feature |
| `service/page09Service.js` | Page 09 Service - Structured Data Analysis Handles schema analysis data from seo_page_data collection | same | Keep | In its feature |
| `service/page10Service.js` | Page 10 Service - Technical SEO Health Handles technical checks data from existing API | same | Keep | In its feature |
| `service/page11Service.js` | Page 11 Service - Crawlability Analysis Handles crawlability data from seo_page_data and seo_page_issues… | same | Keep | In its feature |
| `service/page16Service.js` | Page 16 Service - Keyword Ranking Analysis Provides keyword ranking insights from seo_rankings collection | same | Keep | In its feature |
| `service/pdfAggregationService.js` | PDF Data Aggregation Service Fetches all required database data in optimized queries | same | Keep | In its feature |
| `service/pdfAggregationService.test.js` | Test: PDFAggregationService — ignores resolved issues (P3-002) | same | Keep | Beside the code it tests |
| `service/pdfCalculationService.js` | PDF Data Calculation Service Handles all score calculations, aggregations, and derived metrics | same | Keep | In its feature |
| `service/pdfDataService.js` | PDF Data Service Main service orchestrator for PDF data generation | same | Keep | In its feature |
| `service/pdfFailureHandling.test.js` | Test: ExecutiveMapper failure handling | same | Keep | Beside the code it tests |
| `service/unifiedJsonService.js` | Unified JSON Report Service Generates clean, AI-friendly JSON reports by reusing existing services and mappers | same | Keep | In its feature |
| `utils/format.utils.js` | Data Formatting Utilities Handles safe data formatting and transformation | same | Keep | In its feature |
| `utils/grade.utils.js` | Grade Mapping Utilities Converts numeric scores to letter grades and status indicators | same | Keep | In its feature |
| `utils/percentage.utils.js` | Percentage Calculation Utilities Handles all percentage calculations and distributions | same | Keep | In its feature |
| `utils/score.utils.js` | Score Calculation Utilities Reusable scoring logic for all PDF sections | same | Keep | In its feature |

### src/modules/ranking (47)

Paths are inside `src/modules/ranking/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `services/DataForSeoService.js` | HTTP client for DataForSEO search results | same | Keep | In its feature |
| `services/DataForSeoService.partialResults.test.js` | Test: organic task outcomes | same | Keep | Beside the code it tests |
| `services/DataForSeoService.test.js` | Test: buildSerpOrganicPayload | same | Keep | Beside the code it tests |
| `services/DataForSeoService.transientRetry.test.js` | Test: task-level 40101 handling | same | Keep | Beside the code it tests |
| `services/KeywordDeduplicationService.js` | KeywordDeduplicationService — Onboarding keyword deduplication. | same | Keep | In its feature |
| `services/KeywordIntentScoringService.js` | KeywordIntentScoringService — Commercial intent scoring for onboarding keywords. | same | Keep | In its feature |
| `services/KeywordNoiseFilterService.js` | KeywordNoiseFilterService — Onboarding keyword noise removal. | same | Keep | In its feature |
| `services/MapsRankingService.js` | MapsRankingService — Google Maps business rank lookup. | same | Keep | In its feature |
| `services/RankingParserService.js` | RankingParserService — Pure parsing functions. | same | Keep | In its feature |
| `services/RankingParserService.organicMatch.test.js` | Test: parseOrganic — the logged SERP | same | Keep | Beside the code it tests |
| `services/SeedExpansionService.js` | SeedExpansionService — Onboarding keyword seed expansion. | same | Keep | In its feature |
| `services/dataForSeoRetry.js` | Retry policy for the shared DataForSEO HTTP client (DataForSeoService.post). | same | Keep | In its feature |
| `services/dataForSeoRetry.test.js` | Test: classifyDataForSeoError | same | Keep | Beside the code it tests |
| `services/deviceSerpScan.js` | Device-aware organic SERP scanning for one keyword. | same | Keep | In its feature |
| `services/deviceSerpScan.test.js` | Test: scanKeywordDevices | same | Keep | Beside the code it tests |
| `services/fixtures/organicSerpFixtures.js` | DataForSEO Google Organic Live Advanced response fixtures (serp/google/organic/live/advanced), shaped like the… | same | Keep | Test support beside its feature |
| `services/keywordSuggestion.service.js` | Onboarding keyword generation orchestrator. | same | Keep | In its feature |
| `services/mapsBusinessMatcher.js` | Google Maps listing -> tracked business identity matching. | same | Keep | In its feature |
| `services/mapsBusinessMatcher.test.js` | Test: the production bug: brand-only match | same | Keep | Beside the code it tests |
| `services/serpDevices.js` | SERP device configuration for DataForSEO Google organic rankings. | same | Keep | In its feature |
| `services/serpDomainMatcher.js` | Centralised tracked-domain vs SERP-result-host matching. | same | Keep | In its feature |
| `services/serpDomainMatcher.test.js` | Test: matchSerpResultDomain | same | Keep | Beside the code it tests |
| `services/serpMaskedResults.test.js` | Test: host resolution per item | same | Keep | Beside the code it tests |
| `services/serpProvider.js` | Organic SERP provider interface. | same | Keep | In its feature |
| `services/serpRankCalculator.js` | The single place that turns DataForSEO SERP items into rankings for a tracked domain. | same | Keep | In its feature |
| `services/serpRankCalculator.test.js` | Test: organic ranking | same | Keep | Beside the code it tests |
| `services/serpRankingValidation.test.js` | Test: conservative ranking status | same | Keep | Beside the code it tests |
| `services/serpRegular.test.js` | Test: Live rank check -> live/regular | same | Keep | Beside the code it tests |
| `services/serpResponseOutcome.js` | What a Google Organic SERP (live/regular or task_get/regular; older live/advanced answers read the same) response… | same | Keep | In its feature |
| `services/serpStepDown.js` | Step-down plan for Google Organic SERP requests that fail with a transient provider error (task 40101 "Internal SE… | same | Keep | In its feature |
| `services/serpStepDown.test.js` | Test: plan and depth (pure) | same | Keep | Beside the code it tests |
| `services/serpUrlResolver.js` | Centralised SERP result URL resolution. | same | Keep | In its feature |
| `services/serpUrlResolver.test.js` | Test: resolveSerpResultUrl | same | Keep | Beside the code it tests |
| `services/serpValidationReport.js` | Per-item SERP -> ranking audit report, built by the SAME engine that produces rankings (serpRankCalculator /… | same | Keep | In its feature |
| `standard/SerpStandardTask.js` | Database model SerpStandardTask | `src/modules/ranking/model/` | Move | Mongoose model sitting outside a model folder |
| `standard/config.js` | Provider mode and tuning for Google Organic SERP rankings (DataForSEO Live vs Standard task-based API). | same | Keep | In its feature |
| `standard/serpStandard.core.test.js` | Test: task_post items | same | Keep | Beside the code it tests |
| `standard/serpStandard.db.test.js` | Test: submission | same | Keep | Beside the code it tests |
| `standard/serpStandardClient.js` | The three DataForSEO Standard SERP calls (Google organic). | same | Keep | In its feature |
| `standard/serpStandardCore.js` | Pure rules of the Standard task lifecycle (no I/O): request building, provider status classification, retry… | same | Keep | In its feature |
| `standard/serpStandardDelivery.js` | Delivery of a Standard task's final answer to the keyword rows that subscribed to it… | same | Keep | In its feature |
| `standard/serpStandardFetcher.js` | The Standard counterpart of the Live organic request: same inputs, same OUTPUT. | same | Keep | In its feature |
| `standard/serpStandardRoutes.js` | Routes (1): GET /pingback | same | Keep | In its feature |
| `standard/serpStandardService.js` | Persistent lifecycle of DataForSEO Standard organic-SERP tasks. | same | Keep | In its feature |
| `standard/serpStandardWorker.js` | The Standard SERP worker: runs the task lifecycle (submit in batches -> learn what is ready -> fetch + persist ->… | same | Keep | In its feature |
| `standard/standardFirst.test.js` | Test: pure rules | same | Keep | Beside the code it tests |
| `standard/standardFirstScan.js` | Standard-first organic scan of ONE device for a saved keyword (Rescan, Add keyword, background). | same | Keep | In its feature |

### src/modules/recommendations (69)

Paths are inside `src/modules/recommendations/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `constants/recommendationTypes.js` | Recommendation Engine Constants Central definitions for the AI recommendation system. | same | Keep | In its feature |
| `context/DisplayTypeNormalizer.js` | DisplayTypeNormalizer Extracts a normalized `currentState` and `expectedState` section from a raw IssueContext… | same | Keep | In its feature |
| `context/MissingElementContextBuilder.js` | MissingElementContextBuilder Infers rich context for missing-element issues from available RC signals. | same | Keep | In its feature |
| `context/ObjectiveStrategyMap.js` | ObjectiveStrategyMap Maps every known issue ID to a precise RecommendationObjective. | same | Keep | In its feature |
| `context/RecommendationContextBuilder.js` | RecommendationContextBuilder Transforms a resolved IssueContext (from IssueContextEngine) into a normalized… | same | Keep | In its feature |
| `context/RecommendationContextCache.js` | RecommendationContextCache In-process LRU cache for built RecommendationContext objects. | same | Keep | In its feature |
| `context/RecommendationContextSchema.js` | RecommendationContextSchema Central constants and shape definitions for the RecommendationContext contract. | same | Keep | In its feature |
| `controller/breadcrumbController.js` | HTTP layer of the breadcrumb discovery that runs BEFORE any task exists. | same | Keep | HTTP layer in its feature |
| `controller/getRecommendationById.e2e.test.js` | Test: getRecommendationById() | same | Keep | Beside the code it tests |
| `controller/recommendationController.js` | Recommendation Controller Express route handlers for the recommendation engine. | same | Keep | HTTP layer in its feature |
| `controller/sameAsController.js` | HTTP layer of the Organization sameAs workflow that runs BEFORE a task exists: discover candidate profiles,… | same | Keep | HTTP layer in its feature |
| `model/Recommendation.js` | Database model Recommendation | same | Keep | Model in its feature |
| `model/RecommendationTemplate.js` | Database model RecommendationTemplate | same | Keep | Model in its feature |
| `normalizers/BeforeAfterBuilder.js` | BeforeAfterBuilder Builds BeforeState and AfterState deterministically. | same | Keep | In its feature |
| `normalizers/ChangeSummaryBuilder.js` | ChangeSummaryBuilder Generates a structured ChangeSummary deterministically from BeforeState and AfterState. | same | Keep | In its feature |
| `normalizers/ConfidenceCalculator.js` | ConfidenceCalculator Computes a ConfidenceScore for a generated recommendation. | same | Keep | In its feature |
| `prompts/GroupRegistry.js` | GroupRegistry Maps every known issue ID to one of 6 recommendation groups. | same | Keep | In its feature |
| `prompts/PromptBuilder.imageAlt.test.js` | Test: images_missing_alt_text prompt — one structured entry per listed image | same | Keep | Beside the code it tests |
| `prompts/PromptBuilder.js` | PromptBuilder Builds context-aware Claude prompts from a normalized RecommendationContext. | same | Keep | In its feature |
| `prompts/PromptBuilder.schemaEvidence.test.js` | Test: PromptBuilder — schema evidence | same | Keep | Beside the code it tests |
| `prompts/PromptBuilder.test.js` | Test: PromptBuilder._buildRepairBlock() — canonical markup repair branch | same | Keep | Beside the code it tests |
| `prompts/PromptBuilder.untrusted.test.js` | Test: PromptBuilder: site-derived text is wrapped and cannot break out | same | Keep | Beside the code it tests |
| `routes/recommendationRoutes.breadcrumb.test.js` | Test: the route is registered behind authentication and project ownership | same | Keep | Beside the code it tests |
| `routes/recommendationRoutes.breadcrumbDiscovery.test.js` | Test: the routes are registered behind authentication and project ownership | same | Keep | Beside the code it tests |
| `routes/recommendationRoutes.js` | Routes (13): POST /generate, POST /breadcrumb-hierarchy, … | same | Keep | Routes in its feature |
| `routes/recommendationRoutes.organizationAddress.test.js` | Test: the route is registered behind authentication and project ownership | same | Keep | Beside the code it tests |
| `routes/recommendationRoutes.sameAs.test.js` | Test: the routes are registered behind authentication and project ownership | same | Keep | Beside the code it tests |
| `routes/recommendationRoutes.wiring.test.js` | Test: GET /recommendations/:recommendationId — real route dispatch… | same | Keep | Beside the code it tests |
| `service/accessibilityRecommendation.js` | Deterministic recommendation for the `keyboard_accessibility` issue. | same | Keep | In its feature |
| `service/accessibilityRecommendation.test.js` | Test: the recommendation for the REAL Naxonify audit | same | Keep | Beside the code it tests |
| `service/breadcrumbRecommendation.js` | Deterministic recommendation for `breadcrumblist_schema` when the SITE OWNER supplied the hierarchy. | same | Keep | In its feature |
| `service/claudeService.js` | Claude Service Claude API integration for recommendation generation. | same | Keep | In its feature |
| `service/contextExtractor.js` | Context Extractor Pulls page/issue context from EXISTING MongoDB data. | same | Keep | In its feature |
| `service/faqSchemaRecommendation.js` | Deterministic recommendation for the `faq_schema` issue. | same | Keep | In its feature |
| `service/fingerprintService.js` | Fingerprint Service Creates deterministic hashes for recommendation deduplication. | same | Keep | In its feature |
| `service/fingerprintService.schemaEvidence.test.js` | Test: fingerprint includes the schema evidence | same | Keep | Beside the code it tests |
| `service/imageAltProposals.js` | Structured per-image alt-text proposals for `images_missing_alt_text`. | same | Keep | In its feature |
| `service/imageAltProposals.test.js` | Test: images asked about: exact URLs, no trackers, no repeats, capped | same | Keep | Beside the code it tests |
| `service/imageAltScope.js` | images_missing_alt_text: when the only thing the audit flagged was an analytics/advertising tracker (the Facebook… | same | Keep | In its feature |
| `service/imageAltScope.test.js` | Test: resolver: a tracker is never listed, and the scope says the finding was only a… | same | Keep | Beside the code it tests |
| `service/issueFixStrategies.js` | issueFixStrategies — for each issue type ODITO can act on, the stages of an evidence-driven fix and how complete… | — | Possibly unused | Only its test imports it. Its header says it is a living description, so it may be intentional |
| `service/issueFixStrategies.test.js` | Test: issueFixStrategies describes what exists — and cannot drift from it | same | Keep | Beside the code it tests |
| `service/organizationAddressContract.js` | organizationAddressContract — the typed, validated recommendation for ONE finding: "this Organization entity has… | same | Keep | In its feature |
| `service/organizationAddressContract.test.js` | Test: the contract for "Organization has no address" | same | Keep | Beside the code it tests |
| `service/organizationRecommendation.js` | Deterministic recommendation for `organization_schema` / `primary_organization_schema`, driven by the SCHEMA… | same | Keep | In its feature |
| `service/organizationRecommendation.test.js` | Test: deterministic organization recommendation — Organization | same | Keep | Beside the code it tests |
| `service/ratingSchemaRecommendation.js` | Deterministic recommendation for the `aggregate_rating_schema` issue. | same | Keep | In its feature |
| `service/recommendationNormalizer.js` | Recommendation Normalizer CRITICAL LAYER between AI output and database storage. | same | Keep | In its feature |
| `service/recommendationRefusal.js` | Base class for deliberate, user-facing refusals by a deterministic (non-LLM) recommendation builder — e.g. | same | Keep | In its feature |
| `service/recommendationService.js` | Recommendation Service — Orchestrator GENERATION MODES (environment-aware): DEVELOPMENT (NODE_ENV !==… | same | Keep | In its feature |
| `service/recommendationService.organizationFixes.test.js` | Test: coerceStructuredFields — structured model output becomes text instead of being… | same | Keep | Beside the code it tests |
| `service/recommendationService.organizationIntent.test.js` | Test: recommendationService — organization schema intent (deterministic,… | same | Keep | Beside the code it tests |
| `service/recommendationService.organizationSchema.test.js` | Test: recommendationService — organization_schema (PHP implementationCode regression) | same | Keep | Beside the code it tests |
| `service/recommendationService.sameAs.test.js` | Test: recommendationService — sameas_array (deterministic, discovery-driven) | same | Keep | Beside the code it tests |
| `service/recommendationService.schemaEvidence.test.js` | Test: recommendationService — Organization schema from verified evidence… | same | Keep | Beside the code it tests |
| `service/recommendationValidator.js` | Recommendation Validator Validates the final normalized sections before DB storage. | same | Keep | In its feature |
| `service/sameAsRecommendation.js` | Deterministic recommendation for the `sameas_array` issue ("Organization schema missing sameAs array"). | same | Keep | In its feature |
| `service/templateService.js` | Reads recommendation templates, cached | same | Keep | In its feature |
| `validators/AIVisibilityValidator.js` | AIVisibilityValidator — GROUPS 6, 7, 8 Validates recommendations for AI Visibility, Entity & E-E-A-T, and AEO &… | same | Keep | In its feature |
| `validators/AccessibilityValidator.js` | AccessibilityValidator — GROUP 5 (Accessibility) Validates recommendations for accessibility issues: text… | same | Keep | In its feature |
| `validators/BaseValidator.js` | BaseValidator Abstract base class for all recommendation validators. | same | Keep | In its feature |
| `validators/MissingElementValidator.js` | MissingElementValidator Context-aware validator for missing-element recommendations. | same | Keep | In its feature |
| `validators/SchemaValidator.graph.test.js` | Test: SchemaValidator — JSON-LD structure (@graph, arrays, inherited @context) | same | Keep | Beside the code it tests |
| `validators/SchemaValidator.js` | SchemaValidator — GROUP 4 (Schema) Validates recommendations for Schema.org / JSON-LD issues. | same | Keep | In its feature |
| `validators/SchemaValidator.test.js` | Test: SchemaValidator — sameas_array | same | Keep | Beside the code it tests |
| `validators/TechnicalValidator.js` | TechnicalValidator — GROUP 3 (Technical SEO) Validates recommendations for technical SEO issues: canonical, OG… | same | Keep | In its feature |
| `validators/TechnicalValidator.test.js` | Test: TechnicalValidator — canonical_tag_errors | same | Keep | Beside the code it tests |
| `validators/TextValidator.js` | TextValidator — GROUP 1 (Text Optimization) + GROUP 2 (Content Optimization) Validates recommendations for all… | same | Keep | In its feature |
| `validators/ValidatorRegistry.js` | ValidatorRegistry Routes to the correct context-aware validator by prompt group. | same | Keep | In its feature |

### src/modules/schema-evidence (50)

Paths are inside `src/modules/schema-evidence/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `SchemaBreadcrumbEvidence.js` | Database model SchemaBreadcrumbEvidence | `src/modules/schema-evidence/model/` | Move | Mongoose model sitting outside a model folder |
| `SchemaOrganizationAddress.js` | Database model SchemaOrganizationAddress | `src/modules/schema-evidence/model/` | Move | Mongoose model sitting outside a model folder |
| `__fixtures__/addressSite.js` | TEST DATA ONLY — every name, domain and address below is fictional (".example" is a reserved TLD). | same | Keep | Test support beside its feature |
| `__fixtures__/clinicSite.js` | Fixtures modelled on the structured data a real Rank Math site emits (observed on krishnaeyecentre.com during the… | same | Keep | Test support beside its feature |
| `__fixtures__/hospitalSite.js` | A multi-page hospital site shaped like the real crawl that exposed the Organization/LocalBusiness defect… | same | Keep | Test support beside its feature |
| `breadcrumbEvidenceStore.js` | Persistence for user-supplied breadcrumb evidence. | same | Keep | In its feature |
| `breadcrumbEvidenceStore.test.js` | Test: breadcrumbEvidenceStore | same | Keep | Beside the code it tests |
| `breadcrumbHierarchy.js` | breadcrumbHierarchy — validation and deterministic generation for a breadcrumb trail the SITE OWNER supplies (the… | same | Keep | In its feature |
| `breadcrumbHierarchy.test.js` | Test: validateBreadcrumbHierarchy — valid input | same | Keep | Beside the code it tests |
| `breadcrumbs/breadcrumbDiscovery.js` | breadcrumbDiscovery — finds out what breadcrumb trail a page really has, or can honestly be offered, when a user… | same | Keep | In its feature |
| `breadcrumbs/breadcrumbDiscovery.test.js` | Test: extraction: JSON-LD, microdata, visible breadcrumb, navigation tree and… | same | Keep | Beside the code it tests |
| `breadcrumbs/breadcrumbExtraction.js` | breadcrumbExtraction — what ONE already-fetched page says about its own breadcrumb trail and its site navigation. | same | Keep | In its feature |
| `breadcrumbs/breadcrumbTrails.js` | breadcrumbTrails — turns what pages say (breadcrumbExtraction.js facts) into honest, classified breadcrumb TRAILS… | same | Keep | In its feature |
| `breadcrumbs/breadcrumbVerification.js` | breadcrumbVerification — proves, from a page's RENDERED JSON-LD, that a breadcrumb fix is live. | same | Keep | In its feature |
| `businessProfileFacts.js` | Facts from the owner-connected Google Business Profile, as schema evidence — but ONLY when the profile… | same | Keep | In its feature |
| `businessProfileFacts.test.js` | Test: normalizeBusinessProfile — trusted ONLY when it belongs to this website | same | Keep | Beside the code it tests |
| `imageVerificationClient.js` | Client for the Python worker's SSRF-safe image verification (python_workers/api/logo_verification.py ->… | same | Keep | In its feature |
| `imageVerificationClient.test.js` | Test: verifyImageUrls | same | Keep | Beside the code it tests |
| `organizationAddress.js` | organizationAddress — what ODITO can PROVE about the postal address of the business, where each piece came from,… | same | Keep | In its feature |
| `organizationAddress.test.js` | Test: normalizePostalAddress — nothing is composed or guessed | same | Keep | Beside the code it tests |
| `organizationAddressStore.js` | Persistence for the owner-confirmed Organization address, plus the loader that gathers every other address source… | same | Keep | In its feature |
| `organizationEntitiesClient.js` | Calls the python worker's POST /api/organization-entities: the SAME Organization detection the crawler stores for… | same | Keep | In its feature |
| `organizationIntentStore.js` | Reads back the schema intent of the recommendation ODITO most recently generated for a task's page, so that… | same | Keep | In its feature |
| `organizationMarkup.js` | organizationMarkup — the JSON-LD an organization recommendation publishes, built ONLY from the verified evidence… | same | Keep | In its feature |
| `sameAs/profileCandidates.js` | profileCandidates — turns raw sightings (links on pages, sameAs already declared in JSON-LD, crawl-stored social… | same | Keep | In its feature |
| `sameAs/profileExtraction.js` | profileExtraction — what ONE already-fetched page says about the organization's profiles. | same | Keep | In its feature |
| `sameAs/profileUrl.js` | profileUrl — the ONE policy for what may become an Organization `sameAs` value. | same | Keep | In its feature |
| `sameAs/profileUrl.test.js` | Test: recognises the three real Sapphire footer profiles and normalises them | same | Keep | Beside the code it tests |
| `sameAs/sameAsDiscovery.js` | sameAsDiscovery — finds the organization's own profile links, from sources of decreasing reliability, when a user… | same | Keep | In its feature |
| `sameAs/sameAsDiscovery.test.js` | Test: extracts footer follow links with placement and the follow-block marker | same | Keep | Beside the code it tests |
| `sameAs/sameAsEntity.js` | sameAsEntity — which Organization entity a `sameas_array` finding is about, what its sameAs holds now, and whether… | same | Keep | In its feature |
| `sameAs/sameAsEntity.test.js` | Test: entity: absent sameAs on a shared Rank Math Organization → one site-wide… | same | Keep | Beside the code it tests |
| `sameAs/sameAsMarkup.js` | sameAsMarkup — the deterministic JSON-LD patch for an Organization's sameAs. | same | Keep | In its feature |
| `sameAs/sameAsVerification.js` | sameAsVerification — proves, from a page's RENDERED JSON-LD, that an Organization sameAs fix is live. | same | Keep | In its feature |
| `schemaEvidence.breadcrumbUser.test.js` | Test: breadcrumb hierarchy states | same | Keep | Beside the code it tests |
| `schemaEvidence.js` | schemaEvidence — what ODITO can actually PROVE about a page's Organization, breadcrumb trail and article, built… | same | Keep | In its feature |
| `schemaEvidence.test.js` | Test: evidenceKindsFor | same | Keep | Beside the code it tests |
| `schemaEvidencePrompt.js` | Renders schemaEvidence as the "VERIFIED SCHEMA EVIDENCE" block of a generation prompt. | same | Keep | In its feature |
| `schemaEvidenceService.js` | schemaEvidenceService — assembles the verified evidence for one page + issue. | same | Keep | In its feature |
| `schemaGraph.js` | schemaGraph — pure, dependency-free helpers for reading JSON-LD the way a crawler actually finds it: @type as a… | same | Keep | In its feature |
| `schemaGraph.test.js` | Test: typesOf / typeSatisfies — @type is a string OR an array, and subtypes count | same | Keep | Beside the code it tests |
| `schemaIntent.js` | schemaIntent — WHICH entity ODITO should recommend, decided from evidence and carried unchanged through the whole… | same | Keep | In its feature |
| `schemaIntent.pipeline.test.js` | Test: verification stays inspection-based and is intent-aware | same | Keep | Beside the code it tests |
| `schemaIntent.test.js` | Test: resolveSchemaIntent — Organization | same | Keep | Beside the code it tests |
| `schemaOutputGuard.js` | schemaOutputGuard — the deterministic backstop between "the model wrote some JSON-LD" and "ODITO shows it to a… | same | Keep | In its feature |
| `schemaOutputGuard.test.js` | Test: sanitizeGeneratedSchema — Organization | same | Keep | Beside the code it tests |
| `schemaVerification.js` | schemaVerification — decides whether a schema fix is really live and correct, by inspecting the JSON-LD the… | same | Keep | In its feature |
| `schemaVerification.test.js` | Test: appliesToVerification | same | Keep | Beside the code it tests |
| `siteEntity.js` | siteEntity — where the business entity lives across the WHOLE site, from the crawl's own stored structured data. | same | Keep | In its feature |
| `siteEntity.test.js` | Test: analyzeSiteEntity — the business entity of the WHOLE site | same | Keep | Beside the code it tests |

### src/modules/social_meta (351)

Paths are inside `src/modules/social_meta/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/bulkImportController.js` | BulkImportController — HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/bulkImportController.test.js` | Test: bulkImportController | same | Keep | Beside the code it tests |
| `controller/bulkImportImport.test.js` | Test: POST /bulk-upload/:batchId/import | same | Keep | Beside the code it tests |
| `controller/bulkImportValidate.test.js` | Test: POST /bulk-upload/validate | same | Keep | Beside the code it tests |
| `controller/facebookAccounts.test.js` | Test: persistDiscoveredFacebookPages — multi-Page persistence from a single OAuth… | same | Keep | Beside the code it tests |
| `controller/facebookController.js` | Facebook overview, account list and switch endpoints | same | Keep | HTTP layer in its feature |
| `controller/facebookOverview.test.js` | Test: getFacebookOverview — real service + real Mongo, mocked Graph responses | same | Keep | Beside the code it tests |
| `controller/facebookPageReconcile.test.js` | Test: reconnect reconciles Pages Meta no longer returns | same | Keep | Beside the code it tests |
| `controller/feedController.js` | Social feed list and sync endpoints | same | Keep | HTTP layer in its feature |
| `controller/feedController.test.js` | Test: getFeedsHandler — input validation | same | Keep | Beside the code it tests |
| `controller/instagramController.js` | InstagramController — HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/metaOAuth.env.test.js` | Test: Meta OAuth callback redirects to the CONFIGURED frontend (read per request,… | same | Keep | Beside the code it tests |
| `controller/metaOAuth.phase1.test.js` | Test: oauthState — signOAuthState / verifyOAuthState (pure functions,… | same | Keep | Beside the code it tests |
| `controller/metaOAuth.phase2.test.js` | Test: SocialAccount — token encryption (9 proof points) | same | Keep | Beside the code it tests |
| `controller/metaOAuth.phase3.test.js` | Test: discoverInstagramForPage — real service + real Mongo, mocked Graph responses | same | Keep | Beside the code it tests |
| `controller/metaOAuth.state.test.js` | Test: Meta OAuth state | same | Keep | Beside the code it tests |
| `controller/metaOAuth.tokenLifecycle.test.js` | Test: handleMetaCallback — long-lived user token exchange | same | Keep | Beside the code it tests |
| `controller/metaOAuthController.js` | Meta OAuth controller — HTTP request/response handling only; all Graph API/business logic lives in… | same | Keep | HTTP layer in its feature |
| `controller/socialAIContent.controller.test.js` | Test: AI content routes - wiring | same | Keep | Beside the code it tests |
| `controller/socialAIContentController.js` | SocialAIContentController - HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/socialAIDesign.controller.test.js` | Test: AI design routes - wiring | same | Keep | Beside the code it tests |
| `controller/socialAIDesignController.js` | SocialAIDesignController - HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/socialAIDesignStudio.controller.test.js` | Test: Creative Studio routes - wiring | same | Keep | Beside the code it tests |
| `controller/socialAIStrategy.controller.test.js` | Test: AI strategy routes — wiring | same | Keep | Beside the code it tests |
| `controller/socialAIStrategyController.js` | SocialAIStrategyController — HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/socialAccountController.js` | SocialAccountController — read-only connection STATUS, sourced entirely from MongoDB. | same | Keep | HTTP layer in its feature |
| `controller/socialAccountStatus.expired.test.js` | Test: GET /social/accounts — expired connections | same | Keep | Beside the code it tests |
| `controller/socialAccountStatus.test.js` | Test: getSocialAccountsStatus — real MongoDB-sourced connection status | same | Keep | Beside the code it tests |
| `controller/socialApproval.controller.test.js` | Test: approval routes — wiring | same | Keep | Beside the code it tests |
| `controller/socialBusinessProfile.controller.test.js` | Test: social business profile — route wiring | same | Keep | Beside the code it tests |
| `controller/socialBusinessProfileController.js` | SocialBusinessProfileController — HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/socialContentCalendar.api.test.js` | Test: Content Calendar API — wiring, authentication and isolation | same | Keep | Beside the code it tests |
| `controller/socialContentCalendarController.js` | SocialContentCalendarController — HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/socialContentCalendarItem.api.test.js` | Test: Content Calendar item API — wiring | same | Keep | Beside the code it tests |
| `controller/socialContentCalendarItemController.js` | SocialContentCalendarItemController - HTTP only, for the per-item workspace of the Content Calendar. | same | Keep | HTTP layer in its feature |
| `controller/socialMediaAI.integration.test.js` | Test: OAuth return target for /app/social-media/connect-accounts | same | Keep | Beside the code it tests |
| `controller/socialMediaUploadController.js` | SocialMediaUploadController — HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/socialMediaUploadController.test.js` | Test: uploadSocialMediaHandler | same | Keep | Beside the code it tests |
| `controller/socialMonthPlanController.js` | Calendar v5 month plan - HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/socialProduct.api.test.js` | Test: Product Catalog API — authentication and project isolation | same | Keep | Beside the code it tests |
| `controller/socialProductController.js` | SocialProductController — HTTP only. | same | Keep | HTTP layer in its feature |
| `controller/socialPublishingController.js` | SocialPublishingController — HTTP only, no Graph API calls, no direct DB access; all of that lives in… | same | Keep | HTTP layer in its feature |
| `controller/socialPublishingController.test.js` | Test: socialPublishingController — input validation | same | Keep | Beside the code it tests |
| `middleware/brandFontUpload.js` | multer's cheap FIRST layer for a brand font file (.ttf / .otf / .woff2). | same | Keep | In its feature |
| `middleware/bulkImportUpload.js` | Dedicated multer config for `POST /social/publishing/bulk-upload/validate`. | same | Keep | In its feature |
| `middleware/catalogImageUpload.js` | multer's cheap FIRST layer for a catalog image (product image or brand logo). | same | Keep | In its feature |
| `middleware/socialAIStrategyRateLimiter.js` | Abuse protection for the Social Media AI generation endpoints (AI Strategy, single-post AI content and AI design)… | same | Keep | In its feature |
| `middleware/socialMediaUpload.js` | multer's cheap FIRST layer for a social-post media upload — checks only the client-supplied mimetype/extension,… | same | Keep | In its feature |
| `model/MetaOAuthState.js` | Database model MetaOAuthState | same | Keep | Model in its feature |
| `model/PendingMetaConnection.js` | Database model PendingMetaConnection | same | Keep | Model in its feature |
| `model/SocialAICall.js` | Database model SocialAICall | same | Keep | Model in its feature |
| `model/SocialAIStrategy.js` | Database model SocialAIStrategy | same | Keep | Model in its feature |
| `model/SocialAIUsage.js` | Database model SocialAIUsage | same | Keep | Model in its feature |
| `model/SocialAccount.js` | Database model SocialAccount | same | Keep | Model in its feature |
| `model/SocialApprovalSettings.js` | Database model SocialApprovalSettings | same | Keep | Model in its feature |
| `model/SocialBusinessProfile.js` | Database model SocialBusinessProfile | same | Keep | Model in its feature |
| `model/SocialContentCalendar.js` | Database model SocialContentCalendar | same | Keep | Model in its feature |
| `model/SocialContentCalendarItem.js` | Database model SocialContentCalendarItem | same | Keep | Model in its feature |
| `model/SocialContentGeneration.js` | Database model SocialContentGeneration | same | Keep | Model in its feature |
| `model/SocialDesignGeneration.js` | Database model SocialDesignGeneration | same | Keep | Model in its feature |
| `model/SocialImportBatch.js` | Database model SocialImportBatch | same | Keep | Model in its feature |
| `model/SocialImportBatch.test.js` | Test: SocialImportBatch schema — required / defaults / enums | same | Keep | Beside the code it tests |
| `model/SocialImportRow.js` | Database model SocialImportRow | same | Keep | Model in its feature |
| `model/SocialImportRow.test.js` | Test: SocialImportRow schema — required / defaults / enums | same | Keep | Beside the code it tests |
| `model/SocialMonthPlan.js` | Database model SocialMonthPlan | same | Keep | Model in its feature |
| `model/SocialPost.js` | Database model SocialPost | same | Keep | Model in its feature |
| `model/SocialPostApproval.js` | Database model SocialPostApproval | same | Keep | Model in its feature |
| `model/SocialProduct.js` | Database model SocialProduct | same | Keep | Model in its feature |
| `model/SocialProjectCleanup.js` | Database model SocialProjectCleanup | same | Keep | Model in its feature |
| `model/SocialPublication.importBatch.test.js` | Test: SocialPublication — bulk-upload provenance fields (in-memory) | same | Keep | Beside the code it tests |
| `model/SocialPublication.js` | Database model SocialPublication | same | Keep | Model in its feature |
| `routes/facebookRoutes.js` | Routes (3): GET /overview, GET /accounts, … | same | Keep | Routes in its feature |
| `routes/feedRoutes.js` | Routes (2): GET /, POST /sync | same | Keep | Routes in its feature |
| `routes/instagramRoutes.js` | Routes (1): GET /overview | same | Keep | Routes in its feature |
| `routes/metaRoutes.js` | Routes (5): GET /start, GET /callback, … | same | Keep | Routes in its feature |
| `routes/socialAIContentRoutes.js` | Routes (2): POST /generate, GET /status | same | Keep | Routes in its feature |
| `routes/socialAIDesignRoutes.js` | Routes (12): POST /generate, GET /status, … | same | Keep | Routes in its feature |
| `routes/socialAIStrategyRoutes.js` | Routes (4): GET /, GET /status, … | same | Keep | Routes in its feature |
| `routes/socialAccountRoutes.js` | Routes (3): GET /, POST /verify, … | same | Keep | Routes in its feature |
| `routes/socialBusinessProfileRoutes.js` | Routes (6): GET /, PUT /, … | same | Keep | Routes in its feature |
| `routes/socialContentCalendarRoutes.js` | Routes (34): GET /, GET /status, … | same | Keep | Routes in its feature |
| `routes/socialMediaRoutes.js` | Routes (1): POST /upload | same | Keep | Routes in its feature |
| `routes/socialProductRoutes.js` | Routes (10): GET /, POST /, … | same | Keep | Routes in its feature |
| `routes/socialPublishingRoutes.js` | Routes (24): GET /, POST /, … | same | Keep | Routes in its feature |
| `scripts/diagnoseStrategyProvider.js` | Real-provider diagnostic for AI Strategy generation. | same | Keep | Run by hand; right place |
| `scripts/inspectSocialAiIndexes.js` | READ-ONLY pre-deploy / post-deploy inspection of the Social AI collections. | same | Keep | Run by hand; right place |
| `service/aiContent/aiContentPure.test.js` | Test: validateContentOutput - structured output validation | same | Keep | Beside the code it tests |
| `service/aiContent/contentConfig.js` | Single-post AI content generation - configuration. | same | Keep | In its feature |
| `service/aiContent/contentOutputSchema.js` | Single-post AI content - the ONE definition of the output contract. | same | Keep | In its feature |
| `service/aiContent/providers/contentProviderErrors.js` | Provider-neutral error vocabulary for single-post content generation. | same | Keep | In its feature |
| `service/aiContent/providers/index.js` | Which provider writes single posts. | same | Keep | In its feature |
| `service/aiContent/providers/openAIContentProvider.js` | OpenAIContentProvider - the ONLY place that talks to OpenAI for single-post generation. | same | Keep | In its feature |
| `service/aiContent/providers/openAIContentProvider.test.js` | Test: OpenAIContentProvider - the request | same | Keep | Beside the code it tests |
| `service/aiContent/socialContentGeneration.openai.test.js` | Test: single-post generation through the real OpenAI provider (scripted network) | same | Keep | Beside the code it tests |
| `service/aiContent/socialContentGenerationService.js` | socialContentGenerationService - ONE AI-written post -> a real SocialPublication DRAFT that then goes through the… | same | Keep | In its feature |
| `service/aiContent/socialContentGenerationService.test.js` | Test: single-post AI content generation (real MongoDB, scripted provider) | same | Keep | Beside the code it tests |
| `service/aiContent/socialContentPromptBuilder.js` | Single-post prompt - the ONLY place its prompt text and version live. | same | Keep | In its feature |
| `service/aiDesign/aiDesignPure.test.js` | Test: design request (brief + photograph prompt) | same | Keep | Beside the code it tests |
| `service/aiDesign/approvedInputs.js` | approvedInputs - what a design is made FROM for a calendar post that was approved with "Approve post": the… | same | Keep | In its feature |
| `service/aiDesign/compose/designComposer.js` | The deterministic half of the hybrid design pipeline. | same | Keep | In its feature |
| `service/aiDesign/compose/designComposer.test.js` | Test: fonts and palette | same | Keep | Beside the code it tests |
| `service/aiDesign/compose/designFonts.js` | The fonts the composer draws text with. | same | Keep | In its feature |
| `service/aiDesign/compose/designPalette.js` | Colour handling for the composer: the REAL brand colours are the source; everything else is a tint or shade of… | same | Keep | In its feature |
| `service/aiDesign/compose/designPrimitives.js` | Drawing primitives for the composer. | same | Keep | In its feature |
| `service/aiDesign/compose/layoutKit.js` | Shared building blocks of the layout templates: orientation classes, emphasis runs for headlines, rounded-corner… | same | Keep | In its feature |
| `service/aiDesign/compose/layoutNeeds.js` | What each layout template needs from a brief to be honest (pure data: no rendering, no imports), shared by the… | same | Keep | In its feature |
| `service/aiDesign/compose/layoutsPhoto.js` | Layouts that carry a PHOTOGRAPH (the AI-generated visual). | same | Keep | In its feature |
| `service/aiDesign/compose/layoutsStructured.js` | Layouts built from structure instead of a photograph: numbered / process infographics, data-insight cards, the… | same | Keep | In its feature |
| `service/aiDesign/concept/briefTaste.test.js` | Test: the style-mixing rule reads words in their real sense | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/captionList.js` | The list inside a caption (one carousel slide per item). | same | Keep | In its feature |
| `service/aiDesign/concept/carousel.js` | Plans and draws carousel designs | same | Keep | In its feature |
| `service/aiDesign/concept/carouselPoints.test.js` | Test: numbered points still work, in order | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/concept.test.js` | Test: creative brief validation | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/conceptConfig.js` | The concept-design pipeline (creative brief -> image -> Odito's own text overlay -> quality check): every rule and… | same | Keep | In its feature |
| `service/aiDesign/concept/conceptDesign.js` | Connects a post to the concept design pipeline | same | Keep | In its feature |
| `service/aiDesign/concept/conceptLayouts.js` | The single-image layouts of concept designs, drawn by Odito (never by the image model) over the generated picture:… | same | Keep | In its feature |
| `service/aiDesign/concept/conceptPipeline.js` | The CONCEPT pipeline (replaces the rule-based design for single images): creative brief (Claude, + headline judge)… | same | Keep | In its feature |
| `service/aiDesign/concept/conceptQuality.js` | The QUALITY CHECK of a finished concept design, before anyone sees it. | same | Keep | In its feature |
| `service/aiDesign/concept/creativeBrief.js` | The CREATIVE BRIEF: Claude turns a post into one or more design concepts - the visual idea, a short headline… | same | Keep | In its feature |
| `service/aiDesign/concept/designFormat.js` | WHICH FORMAT a post's design gets - one rule for Content Approvals (Generate / Regenerate design) and Creative… | same | Keep | In its feature |
| `service/aiDesign/concept/designFormat.test.js` | Test: every list style is detected, in order, with the marker removed | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/designPlanPipeline.test.js` | Test: approvedDirection reads the scene and style | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/designQualityFixes.test.js` | Test: QC: the visual must support the headline\'s MESSAGE, not just its keywords | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/designRequest.js` | The person's own description of a design ("Regenerate design" / "Regenerate this slide", 2026-12-09), split by ONE… | same | Keep | In its feature |
| `service/aiDesign/concept/designRequest.test.js` | Test: validateDesignRequest | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/headlineLines.js` | HEADLINE LINES (rule R7, 2026-12-14): the renderer (pango) wraps text itself and says nothing about where the… | same | Keep | Used by posterLayoutsV1.js |
| `service/aiDesign/concept/phase1Fixes.test.js` | Test: text zone: only the layout decides where the text goes | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/posterConfig.js` | POSTER LAYOUTS (social design "Phase 2", first version): graphic poster designs - templates A and B - in place of… | same | Keep | In its feature |
| `service/aiDesign/concept/posterLayouts.js` | POSTER TEMPLATES A and B (cover, point and CTA variants), drawn by Odito around ONE hero picture: every word,… | same | Keep | In its feature |
| `service/aiDesign/concept/posterLayouts.test.js` | Test: posterize: the layout swap | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/posterLayoutsV1.js` | FROZEN COPY (2026-12-14) of the poster templates as they were before the layout rules R1-R12: used only when… | same | Keep | Not unused: loaded when SOCIAL_AI_POSTER_SKELETON=v1. A frozen copy, so it duplicates posterLayouts.js |
| `service/aiDesign/concept/referenceDesign.js` | A design built FROM THE PERSON'S REFERENCE IMAGE (Regenerate design -> "Reference image", 2026-12-09). | same | Keep | In its feature |
| `service/aiDesign/concept/referenceDesign.test.js` | Test: reference words and prompt | same | Keep | Beside the code it tests |
| `service/aiDesign/concept/textZone.js` | ONE owner for the text zone: the LAYOUT decides where Odito's text goes and which part of the picture stays empty. | same | Keep | In its feature |
| `service/aiDesign/concept/webAddress.js` | Web addresses never appear as words on a design (live report, Nov 2026: "https://…/" was printed on an image). | same | Keep | In its feature |
| `service/aiDesign/conceptStudio.test.js` | Test: Concept Studio (real MongoDB + sharp + storage; Claude and the image model… | same | Keep | Beside the code it tests |
| `service/aiDesign/conceptStudioService.js` | CONCEPT STUDIO - Creative Studio on the concept pipeline (brief -> image -> overlay -> QC). | same | Keep | In its feature |
| `service/aiDesign/designAssets.test.js` | Test: reference photos and the logo are prepared before use | same | Keep | Beside the code it tests |
| `service/aiDesign/designBrief.js` | Brief -> requests. A design is built in two halves, and only ONE of them is a prompt: - the PHOTOGRAPH (when the… | same | Keep | In its feature |
| `service/aiDesign/designConfig.js` | AI design (image) generation - configuration. | same | Keep | In its feature |
| `service/aiDesign/designDirector.js` | The design director: turns a person's plain-language change request ("make it feel more premium, bigger headline,… | same | Keep | In its feature |
| `service/aiDesign/designDirector.test.js` | Test: validateDirection | same | Keep | Beside the code it tests |
| `service/aiDesign/designFormatSync.js` | After a design is attached: the content calendar must show the format that was actually made. | same | Keep | In its feature |
| `service/aiDesign/designHeadline.test.js` | Test: headline: the post\'s subject, not its call to action | same | Keep | Beside the code it tests |
| `service/aiDesign/designHeadlineTestKit.js` | Test-only: the headline / CTA helpers and a one-line way to build a design request for a caption (shared by… | `src/modules/social_meta/testSupport/` | Move | Test helper, not product code |
| `service/aiDesign/designMatrix.test.js` | Test: design-type matrix: path, headline, content, layout | same | Keep | Beside the code it tests |
| `service/aiDesign/designMedia.js` | The media pipeline for a generated design: inspect -> re-encode -> validate -> store. | same | Keep | In its feature |
| `service/aiDesign/designProducer.js` | Produces ONE finished design from a built request: the photograph (only when the layout carries one, from the… | same | Keep | In its feature |
| `service/aiDesign/designQuality.js` | Deterministic quality gates for a design, applied BEFORE it is saved and called successful. | same | Keep | In its feature |
| `service/aiDesign/designQuality.test.js` | Test: what counts as a statistic (the root cause) | same | Keep | Beside the code it tests |
| `service/aiDesign/designStrategy.js` | Design strategy - the DECISION layer between a post and a finished creative. | same | Keep | In its feature |
| `service/aiDesign/designStrategy.test.js` | Test: classification: the creative type follows the content, then the business purpose | same | Keep | Beside the code it tests |
| `service/aiDesign/designVisual.js` | The VISUAL half of a design: what photograph the image model is asked for. | same | Keep | In its feature |
| `service/aiDesign/imageModelCheck.js` | imageModelCheck - is the configured image model usable, and for how long? | same | Keep | In its feature |
| `service/aiDesign/imageModelCheck.test.js` | Test: image model startup check | same | Keep | Beside the code it tests |
| `service/aiDesign/providers/index.js` | Which provider draws design images. | same | Keep | In its feature |
| `service/aiDesign/providers/openAIImageFallback.test.js` | Test: image model defaults | same | Keep | Beside the code it tests |
| `service/aiDesign/providers/openAIImageProvider.js` | OpenAIImageProvider - the ONLY place that talks to OpenAI for design images. | same | Keep | In its feature |
| `service/aiDesign/providers/openAIImageProvider.test.js` | Test: OpenAIImageProvider - the request | same | Keep | Beside the code it tests |
| `service/aiDesign/referenceCarryOver.test.js` | Test: referenceCarryOver | same | Keep | Beside the code it tests |
| `service/aiDesign/socialDesignGenerationService.js` | socialDesignGenerationService - ONE AI design (image) for ONE approved publication, attached to that publication… | same | Keep | In its feature |
| `service/aiDesign/socialDesignGenerationService.test.js` | Test: AI design generation (real MongoDB + sharp + storage, scripted provider) | same | Keep | Beside the code it tests |
| `service/aiDesign/socialDesignStudio.test.js` | Test: Creative Studio (real MongoDB + sharp + storage, scripted provider) | same | Keep | Beside the code it tests |
| `service/aiDesign/socialDesignStudioService.js` | socialDesignStudioService - the real Creative Studio. | same | Keep | In its feature |
| `service/aiStrategy/aiStrategyPure.test.js` | Test: validateStrategyOutput — structured output validation | same | Keep | Beside the code it tests |
| `service/aiStrategy/claudeStrategyProvider.js` | ClaudeStrategyProvider — the only code that sends Social Media AI requests (AI Strategy, and single-post AI… | same | Keep | In its feature |
| `service/aiStrategy/claudeStrategyProvider.test.js` | Test: ClaudeStrategyProvider | same | Keep | Beside the code it tests |
| `service/aiStrategy/profileSnapshot.js` | Profile snapshot — turns the resolved Social Business Profile (socialBusinessProfileResolver.js) into the compact,… | same | Keep | In its feature |
| `service/aiStrategy/socialAIStrategyPromptBuilder.js` | Social AI Strategy prompt — the ONLY place its prompt text and version live. | same | Keep | In its feature |
| `service/aiStrategy/socialAIStrategyService.js` | socialAIStrategyService — AI Strategy generation, state and read model. | same | Keep | In its feature |
| `service/aiStrategy/socialAIStrategyService.test.js` | Test: AI Strategy service (real MongoDB, scripted provider) | same | Keep | Beside the code it tests |
| `service/aiStrategy/socialAiCallLog.js` | Records one social-media AI Claude call (model, purpose, tokens, estimated cost) in social_ai_calls. | same | Keep | In its feature |
| `service/aiStrategy/socialAiCallLog.test.js` | Test: socialAiCallLog | same | Keep | Beside the code it tests |
| `service/aiStrategy/strategyConfig.js` | AI Strategy generation — configuration. | same | Keep | In its feature |
| `service/aiStrategy/strategyContract.test.js` | Test: one contract: tool schema, prompt and validator agree | same | Keep | Beside the code it tests |
| `service/aiStrategy/strategyDiagnostics.js` | Safe diagnostics for a rejected strategy. | same | Keep | In its feature |
| `service/aiStrategy/strategyGaps.js` | strategyGaps - one list of what a strategy is missing, without duplicates. | same | Keep | In its feature |
| `service/aiStrategy/strategyOutputSchema.js` | AI Strategy output contract — the ONE definition of the strategy shape (schema version 2). | same | Keep | In its feature |
| `service/aiStrategy/strategyPlanning.js` | strategyPlanning - the person's content-planning choice made while creating a strategy: how many posts per week,… | same | Keep | In its feature |
| `service/aiStrategy/strategyPlanning.live.test.js` | Test: validateStrategyPlanning (pure: the planner is the authority) | same | Keep | Beside the code it tests |
| `service/aiStrategy/strategyPlanningPreview.js` | previewStrategyPlanning - what the strategy wizard shows BEFORE anything is generated: the planner's own count for… | same | Keep | In its feature |
| `service/aiStrategy/strategyV2.test.js` | Test: strategy schema v2 — structure | same | Keep | Beside the code it tests |
| `service/approvalWorkflow.js` | ApprovalWorkflow — the content/design approval state machine for a SocialPublication. | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/approvalWorkflow.test.js` | Test: content approval workflow | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/brandFont.test.js` | Test: brand font files: format, family name | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/brandFontProbe.mjs` | Test render of ONE font file in a FRESH process (run by brandFontService.rendersWith): the renderer's fallback… | `src/modules/social_meta/service/brandProfile/` | Move | Not unused: brandFontService starts it as a child process, so it must move with it |
| `service/brandFontService.js` | BRAND FONTS: a brand's own heading / body font files (regular + bold), uploaded in the Brand Kit and used by the… | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/brandKitMerge.js` | Brand Kit merged fields (pure, no I/O). | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/brandKitMerge.test.js` | Test: brandKitMerge — showing the old values in the new fields | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/bulkImport/bulkImportConstants.js` | Bulk Upload — Phase 2 constants: limits, canonical columns, error codes. | same | Keep | In its feature |
| `service/bulkImport/bulkImportCsv.js` | Bulk Upload — the ONE place CSV cells are escaped for files Odito EMITS (the template + the Phase 3 error report). | same | Keep | In its feature |
| `service/bulkImport/bulkImportCsv.test.js` | Test: csvCell — RFC-4180 quoting + formula-injection guard | same | Keep | Beside the code it tests |
| `service/bulkImport/bulkImportEvents.js` | Bulk Upload — Phase 5 real-time progress emitter. | same | Keep | In its feature |
| `service/bulkImport/bulkImportEvents.test.js` | Test: bulkImportEvents — payload contract | same | Keep | Beside the code it tests |
| `service/bulkImport/bulkImportExecutor.js` | Bulk Upload — Phase 3 executor: turn a READY import batch's validated rows into real SocialPublication records. | same | Keep | In its feature |
| `service/bulkImport/bulkImportExecutor.phase5.test.js` | Test: bulkImportExecutor — Phase 5 | same | Keep | Beside the code it tests |
| `service/bulkImport/bulkImportExecutor.test.js` | Test: bulkImportExecutor.importValidatedBatch | same | Keep | Beside the code it tests |
| `service/bulkImport/bulkImportNormalizer.js` | Bulk Upload — Phase 2 normalization: pure, no DB, no network. | same | Keep | In its feature |
| `service/bulkImport/bulkImportNormalizer.test.js` | Test: normalizeHeader | same | Keep | Beside the code it tests |
| `service/bulkImport/bulkImportRecoveryScheduler.js` | Recovers abandoned bulk imports | same | Keep | In its feature |
| `service/bulkImport/bulkImportRecoveryScheduler.test.js` | Test: bulkImportRecoveryScheduler | same | Keep | Beside the code it tests |
| `service/bulkImport/bulkImportRecoveryService.js` | Bulk Upload — Phase 5 stale-import recovery. | same | Keep | In its feature |
| `service/bulkImport/bulkImportRecoveryService.test.js` | Test: recoverStaleImportingBatches | same | Keep | Beside the code it tests |
| `service/bulkImport/bulkImportTime.js` | Bulk Upload — Phase 2 timezone handling. | same | Keep | In its feature |
| `service/bulkImport/bulkImportTime.test.js` | Test: isValidIanaZone | same | Keep | Beside the code it tests |
| `service/bulkImport/bulkImportValidator.js` | Bulk Upload — Phase 2 per-row business validation. | same | Keep | In its feature |
| `service/bulkImport/bulkImportValidator.test.js` | Test: validateRow — happy paths | same | Keep | Beside the code it tests |
| `service/bulkImport/parsers/csvParser.js` | Bulk Upload — Phase 2 CSV parser. | same | Keep | In its feature |
| `service/bulkImport/parsers/csvParser.test.js` | Test: parseCsv — well-formed | same | Keep | Beside the code it tests |
| `service/bulkImport/parsers/xlsxParser.js` | Bulk Upload — Phase 2 XLSX parser. | same | Keep | In its feature |
| `service/bulkImport/parsers/xlsxParser.test.js` | Test: parseXlsx — well-formed | same | Keep | Beside the code it tests |
| `service/bulkImportService.js` | BulkImportService — the ONLY place that reads or writes a SocialImportBatch / SocialImportRow. | `src/modules/social_meta/service/bulkImport/` | Move | A bulkImport folder already exists |
| `service/bulkImportService.test.js` | Test: bulkImportService | `src/modules/social_meta/service/bulkImport/` | Move | A bulkImport folder already exists |
| `service/bulkImportService.validateUpload.test.js` | Test: validateUpload | `src/modules/social_meta/service/bulkImport/` | Move | A bulkImport folder already exists |
| `service/calendar/bulkActions.js` | Bulk actions on calendar posts, built ONLY from the single-post operations (Section 5 of the redesign): approve… | same | Keep | In its feature |
| `service/calendar/bulkActions.live.test.js` | Test: Bulk approve + bulk design (real MongoDB, scripted AI, Meta never called) | same | Keep | Beside the code it tests |
| `service/calendar/calendarConfig.js` | Content Calendar planning — configuration. | same | Keep | In its feature |
| `service/calendar/calendarDurable.live.test.js` | Test: durable calendar generation (real MongoDB, scripted providers) | same | Keep | Beside the code it tests |
| `service/calendar/calendarGenerationRunner.js` | calendarGenerationRunner - the DURABLE half of calendar generation. | same | Keep | In its feature |
| `service/calendar/calendarHistory.live.test.js` | Test: calendar history (real MongoDB, scripted providers) | same | Keep | Beside the code it tests |
| `service/calendar/calendarHistoryService.js` | calendarHistoryService - the versions of a project's content calendar, as the person can actually reach them. | same | Keep | In its feature |
| `service/calendar/calendarItemLinks.js` | The two places a calendar item and a publication meet, kept in a tiny module (models only) so the content… | same | Keep | In its feature |
| `service/calendar/calendarItemPure.test.js` | Test: validateItemInput — only whitelisted fields can be written | same | Keep | Beside the code it tests |
| `service/calendar/calendarItemRules.js` | Rules for editing / creating ONE content-calendar item. | same | Keep | In its feature |
| `service/calendar/calendarItems.live.test.js` | Test: Content Calendar item workspace (real MongoDB, scripted providers) | same | Keep | Beside the code it tests |
| `service/calendar/calendarLimits.test.js` | Test: calendar size limits (configured, checked before any AI call) | same | Keep | Beside the code it tests |
| `service/calendar/calendarLive.test.js` | Test: Content Calendar generation (real MongoDB, scripted providers) | same | Keep | Beside the code it tests |
| `service/calendar/calendarMonths.test.js` | Test: periodEndDate — start inclusive, end inclusive, month ends clamped | same | Keep | Beside the code it tests |
| `service/calendar/calendarOutputSchema.js` | Calendar planning output contract — ONE definition, used twice from the same constants: 1. | same | Keep | In its feature |
| `service/calendar/calendarPlanner.js` | Calendar planner — the deterministic half of calendar generation. | same | Keep | In its feature |
| `service/calendar/calendarPlanningContext.js` | calendarPlanningContext - what BOTH halves of calendar generation share, kept apart from them so neither imports… | same | Keep | In its feature |
| `service/calendar/calendarPromptBuilder.js` | Content Calendar planning prompt — the ONLY place its prompt text and version live. | same | Keep | In its feature |
| `service/calendar/calendarPure.test.js` | Test: validateCalendarInput | same | Keep | Beside the code it tests |
| `service/calendar/calendarQuota.live.test.js` | Test: calendar usage limits and cost tracking (real MongoDB, scripted providers) | same | Keep | Beside the code it tests |
| `service/calendar/calendarQuotaInFlight.live.test.js` | Test: generations in flight per account (database-enforced safety cap) | same | Keep | Beside the code it tests |
| `service/calendar/calendarQuotaPlans.live.test.js` | Test: Social AI plan allowances (real MongoDB, scripted providers) | same | Keep | Beside the code it tests |
| `service/calendar/calendarQuotaService.js` | calendarQuotaService - usage limits and cost tracking for calendar generation, enforced in the DATABASE so they… | same | Keep | In its feature |
| `service/calendar/calendarRecoveryScheduler.js` | Content Calendar recovery sweep. | same | Keep | In its feature |
| `service/calendar/calendarSalvage.js` | calendarSalvage - the LAST step of a calendar batch, so a calendar never dead-ends on Odito's own checks (owner… | same | Keep | In its feature |
| `service/calendar/calendarSalvage.test.js` | Test: validator: unknown asset types are cleaned, never refused | same | Keep | Beside the code it tests |
| `service/calendar/calendarVariety.test.js` | Test: applyVariety is incremental | same | Keep | Beside the code it tests |
| `service/calendar/creativeDirection.js` | THE CREATIVE DIRECTION of a calendar post, written so the design is strong (2026-12-08). | same | Keep | In its feature |
| `service/calendar/creativeDirection.test.js` | Test: sceneProblems: a strong picture idea passes, weak ones are named | same | Keep | Beside the code it tests |
| `service/calendar/designPlan.js` | THE DESIGN PLAN of a calendar post (2026-12-09): the structured design idea next to the short `creativeDirection`… | same | Keep | In its feature |
| `service/calendar/designPlan.test.js` | Test: the calendar prompt asks for a concrete scene | same | Keep | Beside the code it tests |
| `service/calendar/designPlanUpgrade.js` | "Upgrade creative direction" for a calendar post that was planned before the design plan existed (2026-12-09): ONE… | same | Keep | In its feature |
| `service/calendar/postApproval.js` | postApproval - "Approve post" for ONE calendar post, and what an edit after approval does. | same | Keep | In its feature |
| `service/calendar/postApproval.live.test.js` | Test: Approve post (real MongoDB, scripted AI, Meta never called) | same | Keep | Beside the code it tests |
| `service/calendar/socialContentCalendarItemService.js` | socialContentCalendarItemService - the workspace for ONE planned post: read, edit, approve the PLAN, regenerate… | same | Keep | In its feature |
| `service/calendar/socialContentCalendarService.js` | Creates, reads and manages content calendars | same | Keep | In its feature |
| `service/calendar/v5/claims.js` | Calendar v5 - unsupported absolute words are CLAIMS (plan fix 9): "most", "always", "never fails", "guaranteed",… | same | Keep | In its feature |
| `service/calendar/v5/formatPlan.js` | Calendar v5 - the format of every post is decided in CODE, before any AI call (plan §3, fix 8 and 10). | same | Keep | In its feature |
| `service/calendar/v5/monthPlan.live.test.js` | Test: calendar v5 month plan (real MongoDB odito_test_calendar_v5, mocked AI) | same | Keep | Beside the code it tests |
| `service/calendar/v5/monthPlanPrompt.js` | Calendar v5 stage B prompt - the ONLY place its text and version live. | same | Keep | In its feature |
| `service/calendar/v5/monthPlanSchema.js` | Calendar v5 stage B - the month plan. | same | Keep | In its feature |
| `service/calendar/v5/monthPlanSchema.test.js` | Test: month plan validator | same | Keep | Beside the code it tests |
| `service/calendar/v5/monthPlanService.js` | Calendar v5 stage B service: the month plan. | same | Keep | In its feature |
| `service/calendar/v5/monthPlanSlots.js` | Calendar v5 - the month plan request and its slots, ALL decided in code before any AI call: dates (v4's seeded… | same | Keep | In its feature |
| `service/calendar/v5/postDetail.live.test.js` | Test: calendar v5 stage C (real MongoDB odito_test_calendar_v5c, mocked AI) | same | Keep | Beside the code it tests |
| `service/calendar/v5/postDetailPrompt.js` | Calendar v5 stage C prompt - the ONLY place its text and version live. | same | Keep | In its feature |
| `service/calendar/v5/postDetailPure.test.js` | Test: stage C schema per format (no Reels) | same | Keep | Beside the code it tests |
| `service/calendar/v5/postDetailRun.js` | Calendar v5 stage C - the run half: ONE AI call (+ one repair) per approved month plan row, each saved as a… | same | Keep | In its feature |
| `service/calendar/v5/postDetailSchema.js` | Calendar v5 stage C - the details of ONE post, from ONE approved month plan row. | same | Keep | In its feature |
| `service/calendar/v5/postDetailService.js` | Calendar v5 stage C - the request half: write posts an APPROVED month plan becomes a new calendar version (engine… | same | Keep | In its feature |
| `service/calendar/v5/postTime.js` | Calendar v5 - posting time and timezone, decided in code. | same | Keep | In its feature |
| `service/calendar/v5/requestInputs.js` | Calendar v5 - what the user tells Odito about THIS month (plan fix 5): key dates, offers and launches. | same | Keep | In its feature |
| `service/calendar/v5/topicSimilarity.js` | Calendar v5 - "no similar posts" (plan fix 7). | same | Keep | In its feature |
| `service/calendar/v5/v5Pure.test.js` | Test: format mix | same | Keep | Beside the code it tests |
| `service/catalogLive.test.js` | Test: Catalog + Brand Kit in the resolved profile and the AI strategy (real MongoDB) | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/catalogPure.test.js` | Test: catalogValidation | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/catalogValidation.js` | Shared field validators for the user-entered Social Media AI data (the business profile, services, brand kit and… | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/dateRangeUtil.js` | Shared Day/Week/Month range resolution for the Social Overview cards (Facebook Page Views, Instagram Comments vs… | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/facebookAccountService.js` | FacebookAccountService — connected-Facebook-Page LIST and ACTIVE-Page management. | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/facebookInsightsService.js` | FacebookInsightsService — the ONLY place a Meta Page Insights metric NAME is written down. | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/facebookInsightsService.test.js` | Test: getFacebookInsights | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/facebookOverviewService.js` | Facebook overview card data | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/facebookPageDataService.js` | Reads Page profile and posts from Meta | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/facebookPageDataService.test.js` | Test: getPagePosts | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/instagramInsightsService.js` | InstagramInsightsService — the ONLY place a real Meta Instagram Insights metric NAME is written down, mirroring… | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/instagramInsightsService.test.js` | Test: getInstagramInsightsSummary | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/instagramMediaService.js` | Reads Instagram media from Meta | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/instagramOverviewService.js` | Instagram overview card data | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/instagramOverviewService.test.js` | Test: getInstagramOverview — real service + real Mongo, mocked Graph responses | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/media/catalogMedia.js` | Catalog media pipeline — product images and the user's brand logo. | same | Keep | In its feature |
| `service/media/mediaStorageService.deleteByKey.test.js` | Test: mediaStorageService.deleteByKey | same | Keep | Beside the code it tests |
| `service/media/mediaStorageService.js` | MediaStorageService — the ONLY place that writes/deletes a social-post media file, behind a small… | same | Keep | In its feature |
| `service/media/mediaStorageService.test.js` | Test: mediaStorageService.upload / deleteByUrl | same | Keep | Beside the code it tests |
| `service/media/mediaValidationService.js` | MediaValidationService — the AUTHORITATIVE type/size check for an uploaded social-post media file. | same | Keep | In its feature |
| `service/media/mediaValidationService.test.js` | Test: mediaValidationService.validateImage | same | Keep | Beside the code it tests |
| `service/media/publicMediaUrl.test.js` | Test: where generated media URLs point | same | Keep | Beside the code it tests |
| `service/metaApiService.errorKind.test.js` | Test: metaApiService failure kinds (real sockets) | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaApiService.js` | MetaApiService — the single, reusable low-level client for every call this backend ever makes to Meta's Graph API… | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaErrorClassifier.js` | MetaErrorClassifier — the ONE place a failed Graph API call is turned into a structured, actionable classification. | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaErrorClassifier.rateLimit.test.js` | Test: rate limits are not authentication failures, whatever the HTTP status | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaErrorClassifier.test.js` | Test: metaErrorClassifier — authentication (code 190 family) | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaInstagramService.js` | Finds the Instagram account linked to a Page | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaOAuthService.js` | MetaOAuthService — the Meta-specific half of the OAuth flow: building the consent URL and exchanging an… | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaOAuthService.test.js` | Test: buildAuthorizationUrl — reconnect / auth_type | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaOAuthStateService.js` | metaOAuthStateService - the `state` of the Meta OAuth round trip. | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaPageDiscovery.test.js` | Test: discoverAdditionalPages (mocked Meta) | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaPageService.js` | Lists the Pages a user granted | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaPageService.test.js` | Test: getUserPages — Facebook Page discovery | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaTokenService.js` | Exchanges, checks and refreshes Meta tokens | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/metaTokenService.test.js` | Test: inspectToken (debug_token) | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/platformAdapters/adapters.reliability.test.js` | Test: facebookAdapter.publish — failure labelling | same | Keep | Beside the code it tests |
| `service/platformAdapters/facebookAdapter.js` | FacebookAdapter — the ONLY place that turns a SocialPublication into a real Meta Graph API call for Facebook. | same | Keep | In its feature |
| `service/platformAdapters/facebookAdapter.test.js` | Test: facebookAdapter.publish — text | same | Keep | Beside the code it tests |
| `service/platformAdapters/facebookPermalink.test.js` | Test: getPermalink - the request | same | Keep | Beside the code it tests |
| `service/platformAdapters/index.js` | Registry of platform adapters with a REAL, working publish implementation — only Facebook and Instagram exist here. | same | Keep | In its feature |
| `service/platformAdapters/instagramAdapter.js` | InstagramAdapter — real Meta Graph API two-step publish flow: create a media container, then publish it. | same | Keep | In its feature |
| `service/platformAdapters/instagramAdapter.test.js` | Test: instagramAdapter.publish — validation | same | Keep | Beside the code it tests |
| `service/projectLifecycleGuard.js` | projectLifecycleGuard - the ONE place that answers "may anything act for this project right now?" for the… | same | Keep | In its feature |
| `service/promptSafety.js` | promptSafety - ONE way every Social Media AI prompt (strategy, calendar, single post) turns text that a person or… | same | Keep | In its feature |
| `service/promptSafety.test.js` | Test: promptSafety | same | Keep | Beside the code it tests |
| `service/publicationLifecycle.js` | PublicationLifecycle — every state transition of a SocialPublication that happens AROUND a publish attempt: who… | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialBusinessProfile.test.js` | Test: SocialBusinessProfile — resolver + service (real MongoDB) | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/socialBusinessProfileResolver.js` | socialBusinessProfileResolver — builds the ONE normalized business profile Social Media AI works from, at request… | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/socialBusinessProfileService.js` | socialBusinessProfileService — validation + persistence of the USER-ENTERED Social Media AI business fields (see… | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/socialFeedService.js` | SocialFeedService — the read layer for GET /api/social/feeds. | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/socialFeedService.test.js` | Test: getProjectFeeds | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/socialPostMapper.js` | SocialPostMapper — pure functions only, no Graph API calls, no DB access. | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/socialPostMapper.test.js` | Test: mapFacebookPost — pure normalization, no network/DB | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/socialProductService.js` | socialProductService — validation + persistence for the project's Product Catalog (model/SocialProduct.js). | `src/modules/social_meta/service/brandProfile/` | Move | Groups the loose files: business profile, brand kit and products |
| `service/socialProjectCleanupService.js` | socialProjectCleanupService - removes everything the Social Media modules hold for ONE project when it is… | same | Keep | In its feature |
| `service/socialPublishConfig.js` | Social publishing reliability configuration — retry/backoff, stale-lock recovery, maximum lateness, reconciliation. | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialPublishConfig.test.js` | Test: socialPublishConfig — defaults and call-time env | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialPublishPipeline.test.js` | Test: scheduler -> real Facebook adapter -> published -> permalink (Meta HTTP stubbed) | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialPublishRecoveryService.js` | SocialPublishRecoveryService — the maintenance sweeps the existing social scheduler tick runs BEFORE it publishes… | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialPublishRecoveryService.test.js` | Test: recovery sweeps | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialPublishing.canRetry.test.js` | Test: publication.canRetry | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialPublishingReliability.test.js` | Test: socialPublishing reliability | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialPublishingService.importMeta.test.js` | Test: createPublication — import metadata is optional and inert when absent | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialPublishingService.js` | SocialPublishingService — the ONLY place that creates/edits/publishes a SocialPublication. | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialPublishingService.test.js` | Test: socialPublishingService | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialScheduledEdit.test.js` | Test: editing a scheduled post (real MongoDB, Meta adapters counted) | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialSchedulerService.js` | Publishes due posts every minute | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialSchedulerService.runOnce.test.js` | Test: runOnce — one scheduler tick | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialSchedulerService.test.js` | Test: startSocialScheduler — SOCIAL_SCHEDULER_ENABLED gating | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialScheduling.test.js` | Test: scheduling design-approved posts (real MongoDB, Meta adapters counted) | `src/modules/social_meta/service/publishing/` | Move | Groups the loose files: approval, scheduling and publishing |
| `service/socialSyncService.js` | Syncs Facebook and Instagram posts into MongoDB | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `service/socialSyncService.test.js` | Test: syncProjectSocialFeeds | `src/modules/social_meta/service/meta/` | Move | Groups the loose files: Facebook/Instagram accounts, insights and sync |
| `testSupport/aiStrategyFixtures.js` | Test fixtures for the Social AI Strategy: a VALID raw model output (what the forced tool call would return) and a… | same | Keep | Test support beside its feature |
| `testSupport/approvalFixtures.js` | Test fixtures for the approval workflow. | same | Keep | Test support beside its feature |
| `testSupport/designFixtures.js` | Test-only fixtures for AI design generation: REAL image bytes made with sharp (so the real media pipeline runs on… | same | Keep | Test support beside its feature |
| `testSupport/metaDebugTokenStub.js` | Test-only helper (not imported by production code). | same | Keep | Test support beside its feature |
| `testSupport/metaState.js` | Test-only helpers (not imported by production code): make the `state` a Meta callback would receive. | same | Keep | Test support beside its feature |
| `testSupport/openAIFixtures.js` | Test-only: OpenAI Responses API payloads and a scripted `fetch`, so the REAL OpenAIContentProvider and the REAL… | same | Keep | Test support beside its feature |
| `testSupport/projectFixture.js` | Test fixture: a minimal SeoProject row, so publishing code that (correctly) refuses to act for a project that does… | same | Keep | Test support beside its feature |
| `testSupport/scriptedDesignProviders.js` | Test / local-walkthrough only: scripted stand-ins for the two paid design services (Claude for the creative brief,… | same | Keep | Test support beside its feature |
| `testSupport/storedMedia.js` | Test-only: real stored media files on a PUBLIC https media origin. | same | Keep | Test support beside its feature |
| `testSupport/stubPermalinkLookup.js` | Test-only: replaces the Facebook adapter's post-publish permalink lookup with a stub that answers "no permalink",… | same | Keep | Test support beside its feature |

### src/modules/subscription (11)

Paths are inside `src/modules/subscription/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/adminCustomPlanRequestController.js` | Admin handling of custom plan requests | same | Keep | HTTP layer in its feature |
| `controller/adminSubscriptionController.js` | Admin changes to a user subscription | same | Keep | HTTP layer in its feature |
| `controller/subscriptionController.js` | Plans, checkout, cancel/resume and the Stripe webhook entry | same | Keep | HTTP layer in its feature |
| `model/CustomPlanRequest.js` | Database model CustomPlanRequest | same | Keep | Model in its feature |
| `model/SystemAdminAuditLog.js` | Database model SystemAdminAuditLog | same | Keep | Model in its feature |
| `model/Transaction.js` | Database model Transaction | same | Keep | Model in its feature |
| `model/WebhookEvent.js` | Database model WebhookEvent | same | Keep | Model in its feature |
| `routes/subscriptionRoutes.js` | Routes (13): GET /plans, GET /subscription, … | same | Keep | Routes in its feature |
| `service/customPlanRequestService.js` | Stores custom plan requests and emails sales | same | Keep | In its feature |
| `service/subscriptionLifecycle.js` | Single source of truth for "what is a user allowed to do while their subscription is in status X" — Phase 15 Task… | same | Keep | In its feature |
| `service/subscriptionWebhookService.js` | Handles Stripe subscription events | same | Keep | In its feature |

### src/modules/system_admin (21)

Paths are inside `src/modules/system_admin/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/systemAdminAiUsageController.js` | System Admin Ai Usage: HTTP handlers | same | Keep | HTTP layer in its feature |
| `controller/systemAdminCustomPlanRequestController.js` | System Admin Custom Plan Request: HTTP handlers | same | Keep | HTTP layer in its feature |
| `controller/systemAdminDashboardController.js` | System Admin Dashboard: HTTP handlers | same | Keep | HTTP layer in its feature |
| `controller/systemAdminOperationsController.js` | System Admin Operations: HTTP handlers | same | Keep | HTTP layer in its feature |
| `controller/systemAdminPaymentController.js` | System Admin Payment: HTTP handlers | same | Keep | HTTP layer in its feature |
| `controller/systemAdminProjectController.js` | System Admin Project: HTTP handlers | same | Keep | HTTP layer in its feature |
| `controller/systemAdminSubscriptionController.js` | System Admin Subscription: HTTP handlers | same | Keep | HTTP layer in its feature |
| `controller/systemAdminUserController.js` | System Admin User: HTTP handlers | same | Keep | HTTP layer in its feature |
| `controller/systemAdminVerificationOpsController.js` | System Admin Verification Ops: HTTP handlers | same | Keep | HTTP layer in its feature |
| `routes/systemAdminRoutes.js` | Routes (41): GET /system-admin/dashboard, GET /system-admin/users, … | same | Keep | Routes in its feature |
| `service/systemAdminAiUsageService.db.test.js` | Test: AI usage service | same | Keep | Beside the code it tests |
| `service/systemAdminAiUsageService.js` | System Admin Ai Usage: queries and actions | same | Keep | In its feature |
| `service/systemAdminCustomPlanRequestService.js` | System Admin Custom Plan Request: queries and actions | same | Keep | In its feature |
| `service/systemAdminDashboardService.js` | System Admin Dashboard: queries and actions | same | Keep | In its feature |
| `service/systemAdminOperationsService.js` | System Admin Operations: queries and actions | same | Keep | In its feature |
| `service/systemAdminPaymentService.js` | System Admin Payment: queries and actions | same | Keep | In its feature |
| `service/systemAdminProjectService.js` | System Admin Project: queries and actions | same | Keep | In its feature |
| `service/systemAdminSubscriptionService.js` | System Admin Subscription: queries and actions | same | Keep | In its feature |
| `service/systemAdminUserService.js` | System Admin User: queries and actions | same | Keep | In its feature |
| `service/systemAdminVerificationOpsService.js` | System Admin Verification Ops: queries and actions | same | Keep | In its feature |
| `service/systemAdminVerificationOpsService.test.js` | Test: systemAdminVerificationOpsService.listBatches / getBatchesSummary (live Mongo) | same | Keep | Beside the code it tests |

### src/modules/tasks (44)

Paths are inside `src/modules/tasks/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `aiVisibilityVerification.e2e.test.js` | Test: AI Visibility V2 Task Verification — real lifecycle E2E (live Mongo) | same | Keep | Beside the code it tests |
| `controller/linkTaskRecommendation.e2e.test.js` | Test: linkTaskRecommendation() — links a recommendation onto an already-existing task | same | Keep | Beside the code it tests |
| `controller/taskAuthorSchemaFix.js` | HTTP layer for the Author & Schema Auto-Fix (WordPress). | same | Keep | HTTP layer in its feature |
| `controller/taskAuthorSchemaFix.test.js` | Test: ownership and issue type come first | same | Keep | Beside the code it tests |
| `controller/taskAuthorization.e2e.test.js` | Test: Task authorization — cross-user access via the real controller + AuthUtil (live… | same | Keep | Beside the code it tests |
| `controller/taskAuthz.js` | For routes keyed only by :taskId (no projectId anywhere on the request), ownership can only be resolved after the… | same | Keep | HTTP layer in its feature |
| `controller/taskController.applyWordPressFix.h1.test.js` | Test: applyWordPressFix — page-content (H1) request shape | same | Keep | Beside the code it tests |
| `controller/taskController.applyWordPressFix.sameAs.test.js` | Test: applyWordPressFix — profile fields | same | Keep | Beside the code it tests |
| `controller/taskController.js` | Task create, list, history, WordPress apply and delete | same | Split | 766 lines, 13 database calls; create, list and apply logic belongs in tasks/service |
| `controller/taskHistoryQuery.e2e.test.js` | Test: getTaskById / getTaskHistory — MongoDB-side aggregation matches original… | same | Keep | Beside the code it tests |
| `controller/taskImageAltFix.js` | HTTP layer for the image alt-text fix. | same | Keep | HTTP layer in its feature |
| `controller/taskImageAltFix.test.js` | Test: ownership comes first | same | Keep | Beside the code it tests |
| `controller/taskWordPressSchemaFix.js` | HTTP layer for the typed schema fixes (today: Organization). | same | Keep | HTTP layer in its feature |
| `controller/taskWordPressSchemaFix.test.js` | Test: ownership and shape come first | same | Keep | Beside the code it tests |
| `model/Task.js` | Database model Task | same | Keep | Model in its feature |
| `model/Task.test.js` | Test: Task.isValidTransition | same | Keep | Beside the code it tests |
| `optimizationLifecycle.e2e.test.js` | Test: Optimization Center — real lifecycle E2E (live Mongo) | same | Keep | Beside the code it tests |
| `routes/taskRoutes.js` | Routes (30): GET /summary, GET /active-urls, … | same | Keep | Routes in its feature |
| `routes/taskRoutes.typedFix.test.js` | Test: the typed WordPress fix routes were found | same | Keep | Beside the code it tests |
| `service/TaskHistoryService.js` | TaskHistoryService Builds one immutable fixHistory entry each time a Task transitions into 'implemented' — real… | same | Keep | In its feature |
| `service/TaskHistoryService.test.js` | Test: TaskHistoryService._deriveExpectedAfterValue() | same | Keep | Beside the code it tests |
| `service/TaskVerificationService.faqSchema.test.js` | Test: TaskVerificationService — faq_schema value_diff | same | Keep | Beside the code it tests |
| `service/TaskVerificationService.imageAlt.test.js` | Test: TaskVerificationService — typed image_alt (per-image identity) | same | Keep | Beside the code it tests |
| `service/TaskVerificationService.js` | Checks whether a fixed task is really fixed after a crawl | same | Keep | In its feature |
| `service/TaskVerificationService.keyboard.test.js` | Test: _resolveAfterValue(keyboard_accessibility) | same | Keep | Beside the code it tests |
| `service/TaskVerificationService.ratingSchema.test.js` | Test: TaskVerificationService — aggregate_rating value_diff | same | Keep | Beside the code it tests |
| `service/TaskVerificationService.sameAs.test.js` | Test: _resolveAfterValue(same_as) — reading the rendered Organization JSON-LD | same | Keep | Beside the code it tests |
| `service/TaskVerificationService.sameAsTyped.test.js` | Test: TaskVerificationService — typed organization_same_as needs a post-write crawl | same | Keep | Beside the code it tests |
| `service/TaskVerificationService.schemaInspection.test.js` | Test: TaskVerificationService — schema tasks are verified by inspecting the deployed… | same | Keep | Beside the code it tests |
| `service/TaskVerificationService.test.js` | Test: TaskVerificationService.verifyImplementedTasks — reopened tasks | same | Keep | Beside the code it tests |
| `service/aggregateRatingSchema.js` | AggregateRating schema helpers — the single place that knows how to: - read the rating figures the crawler saw… | same | Keep | In its feature |
| `service/aggregateRatingSchema.test.js` | Test: sanitizeRating | same | Keep | Beside the code it tests |
| `service/aiVisibilityIssueIdentity.js` | Shared AI-visibility (V2 hub) issue-identity helpers — used by both TaskHistoryService (before-capture) and… | same | Keep | In its feature |
| `service/faqSchema.js` | FAQ schema helpers — the single place that knows how to: - read the FAQ Q/A pairs the crawler detected on a page,… | same | Keep | In its feature |
| `service/faqSchema.test.js` | Test: buildFaqPageJsonLd | same | Keep | Beside the code it tests |
| `service/h1Value.js` | H1 value normalization — the single definition of "a valid H1 to write". | same | Keep | In its feature |
| `service/h1Value.test.js` | Test: normalizeH1Value — accepted | same | Keep | Beside the code it tests |
| `service/issueSnapshotTypes.js` | Shared mapping between an issue's issueKey (== Python's rule_id / issue_code) and the structured before/after… | same | Keep | In its feature |
| `service/keyboardAccessibilityState.js` | The frozen, element-level before/after state of a keyboard_accessibility fix. | same | Keep | In its feature |
| `service/socialProfileUrls.js` | Social-profile URL validation/normalization for Organization `sameAs`. | same | Keep | In its feature |
| `service/socialProfileUrls.test.js` | Test: validateSocialProfileUrl | same | Keep | Beside the code it tests |
| `service/taskIssueContext.js` | Element-level context frozen onto a Task when it is created. | same | Keep | In its feature |
| `service/valueNormalization.js` | Shared value-comparison normalization (Phase 3 verification audit). | same | Keep | In its feature |
| `service/valueNormalization.test.js` | Test: normalizeTextValue() | same | Keep | Beside the code it tests |

### src/modules/user (34)

Paths are inside `src/modules/user/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `config/googleAudiences.js` | Single source of truth for the set of Google OAuth client IDs this backend will accept as the `aud` claim of an ID… | same | Keep | In its feature |
| `config/googleAudiences.test.js` | Test: buildGoogleAudiences — accepted Google ID-token audiences (H5 fix) | same | Keep | Beside the code it tests |
| `controller/authController.js` | Register, login, refresh, profile, password and account endpoints | same | Keep | HTTP layer in its feature |
| `middleware/auth.js` | Bearer-JWT authentication for every protected /api route. | same | Keep | In its feature |
| `middleware/auth.test.js` | Test: auth middleware — hardening (M1 / §9 / L1 / tokenVersion) | same | Keep | Beside the code it tests |
| `middleware/authRateLimiters.js` | Centralized rate limiting for the authentication surface (audit C1). | same | Keep | In its feature |
| `middleware/authRateLimiters.test.js` | Test: auth rate limiting (C1 fix) — 429 + Retry-After + stable code | same | Keep | Beside the code it tests |
| `middleware/avatarUpload.js` | No upload middleware existed anywhere in the codebase before this (see Phase 3's forensic check) — this is a new,… | same | Keep | In its feature |
| `model/RefreshToken.js` | Database model RefreshToken | same | Keep | Model in its feature |
| `model/RefreshToken.model.test.js` | Test: RefreshToken schema | same | Keep | Beside the code it tests |
| `model/SecurityEvent.js` | Database model SecurityEvent | same | Keep | Model in its feature |
| `model/User.js` | Database model User | same | Keep | Model in its feature |
| `routes/authRoutes.js` | Routes (22): POST /register, POST /login, … | same | Keep | Routes in its feature |
| `routes/oauth.routes.js` | Google sign-in and Google account linking; logic inline | same | Split | 858 lines with 16 database calls. Sign-in goes to user/controller, Google account linking to google/shared/controller |
| `routes/refreshEndpoints.integration.test.js` | Test: POST /api/auth/login — issues BOTH the legacy token and the mobile bundle | same | Keep | Beside the code it tests |
| `scripts/seedSystemAdmin.js` | Development seed: default System Admin account. | same | Keep | Right place. Contains a hardcoded admin password; blocked in production only by NODE_ENV |
| `service/accountDeletionService.js` | Confirms and starts account deletion | same | Keep | In its feature |
| `service/authCookie.js` | Web session cookie (security step 6). | same | Keep | In its feature |
| `service/authHardening.integration.test.js` | Test: H3 — email is stored and looked up with ONE canonical form | same | Keep | Beside the code it tests |
| `service/authService.js` | Sign-up, login, profile, password and avatar logic | same | Keep | In its feature |
| `service/refreshTokenService.js` | The opaque, rotating, server-stored refresh token (Phase 2). | same | Keep | In its feature |
| `service/refreshTokenService.test.js` | Test: refreshTokenService — token primitives | same | Keep | Beside the code it tests |
| `service/tokenService.accessToken.test.js` | Test: signAccessToken — short-lived mobile access token (Phase 2) | same | Keep | Beside the code it tests |
| `service/tokenService.js` | Centralized signing/verification for the app's authentication JWTs. | same | Keep | In its feature |
| `service/tokenService.test.js` | Test: tokenService — the single auth-JWT signer (JWT consistency, §12) | same | Keep | Beside the code it tests |
| `service/userCascadeDeleteService.js` | Permanently deletes a user and everything they own | same | Keep | In its feature |
| `utils/authEmail.js` | The ONE canonical email normalization for every authentication lookup and write path (register, login, OTP… | same | Keep | In its feature |
| `utils/authEmail.test.js` | Test: normalizeAuthEmail — the single canonical auth-email form (H3 fix) | same | Keep | Beside the code it tests |
| `utils/defaultAvatar.js` | Single source of truth for the ui-avatars.com fallback URL — extracted from User.js's schema `default` function… | same | Keep | In its feature |
| `validator/authValidator.js` | bcrypt (bcryptjs, the app's hasher — User.js pre-save hook) silently ignores every byte past the 72nd. | same | Keep | In its feature |
| `validator/authValidator.test.js` | Test: registerValidator + validate — POST /api/auth/register (H2 fix) | same | Keep | Beside the code it tests |
| `validator/changePasswordValidator.js` | POST /auth/change-password — purely syntactic checks only (required, length, confirm-matches-new). | same | Keep | In its feature |
| `validator/deleteAccountValidator.js` | POST /auth/account/delete/verify — format-level checks only. | same | Keep | In its feature |
| `validator/profileValidator.js` | IANA timezone names — Node's own Intl carries the canonical list, so no separate timezone-data dependency is… | same | Keep | In its feature |

### src/modules/verification (22)

Paths are inside `src/modules/verification/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `constants/batchStatus.js` | Verification Batch lifecycle status (F4-012 — infrastructure only). | same | Keep | In its feature |
| `controller/VerificationBatchController.js` | F4-018 §8 — read-only REST recovery API. | same | Keep | HTTP layer in its feature |
| `controller/VerificationBatchController.test.js` | Test: getVerificationBatch (F4-018) | same | Keep | Beside the code it tests |
| `controller/VerificationHistoryController.js` | Read-only URL Verification history endpoints (P3-007). | same | Keep | HTTP layer in its feature |
| `controller/VerificationHistoryController.test.js` | Test: getVerificationRun (P3-007) | same | Keep | Beside the code it tests |
| `model/PageVerificationRun.js` | Database model PageVerificationRun | same | Keep | Model in its feature |
| `model/PageVerificationRun.test.js` | Test: PageVerificationRun schema — required/optional/defaults/enum | same | Keep | Beside the code it tests |
| `model/VerificationBatch.js` | Database model VerificationBatch | same | Keep | Model in its feature |
| `model/VerificationBatch.test.js` | Test: VerificationBatch schema — required/optional/defaults/enum | same | Keep | Beside the code it tests |
| `routes/verificationHistoryRoutes.js` | Routes (5): GET /verification-runs/:runId, GET /projects/:projectId/verification-history, … | same | Keep | Routes in its feature |
| `service/VerificationFinalizer.js` | Finalizes a completed URL Verification run: loads the PageVerificationRun, reads its already-persisted BEFORE… | same | Keep | In its feature |
| `service/VerificationFinalizer.test.js` | Test: VerificationFinalizer — completed verification (live Mongo, auto-skip) | same | Keep | Beside the code it tests |
| `service/computeVerificationDelta.js` | Pure delta calculation between a PageVerificationRun's before/after metric snapshots. | same | Keep | In its feature |
| `service/computeVerificationDelta.test.js` | Test: computeVerificationDelta — score changes | same | Keep | Beside the code it tests |
| `service/pageMetricSnapshot.js` | Reads the CURRENT per-page metric snapshot for a project/URL from seo_page_scores and ai_scores. | same | Keep | In its feature |
| `service/urlVerificationService.js` | Starts and tracks a recheck of single URLs | same | Keep | In its feature |
| `service/urlVerificationService.test.js` | Test: startUrlVerification — happy path (live Mongo) | same | Keep | Beside the code it tests |
| `service/verificationBatchRecoveryScheduler.js` | Periodically resumes stuck verification batches | same | Keep | In its feature |
| `service/verificationBatchRecoveryService.js` | F4-018: Verification Batch recovery. | same | Keep | In its feature |
| `service/verificationBatchRecoveryService.test.js` | Test: reclaimDueProjectTaskVerificationJobs (live Mongo) | same | Keep | Beside the code it tests |
| `service/verificationFailureHandler.js` | Routes a failed url_verification-mode job through VerificationFinalizer's existing explicit-failure outcome and… | same | Keep | In its feature |
| `service/verificationStages.js` | URL Verification progress stage model (P3-006). | same | Keep | In its feature |

### src/modules/video (5)

Paths are inside `src/modules/video/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `controller/videoData.controller.js` | Video Data Controller Provides structured data for video generation without scripts | same | Keep | Right place, but getSlideTemplate calls require() on a file that does not exist, in an ES module, so the endpoint always fails |
| `models/aiGeneratedVideo.model.js` | Database model AIGeneratedVideo | same | Keep | Model in its feature |
| `routes/aiGeneratedVideo.routes.js` | Routes (5): GET /:projectId, GET /, … | same | Split | 5 inline handlers and file-system access. Move handlers to video/controller |
| `routes/videoData.routes.js` | Routes (3): GET /data/:projectId, GET /data/:projectId/:pageType, … | same | Keep | Routes in its feature |
| `services/aiGeneratedVideo.service.js` | AI Generated Videos Service Handles storage and retrieval of AI-generated video metadata | same | Keep | In its feature |

### src/modules/weekly_tasks (57)

Paths are inside `src/modules/weekly_tasks/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `config.js` | Weekly Tasks configuration (design: docs/weekly-tasks-design.md, §9 overrides). | same | Keep | In its feature |
| `controller/weeklyTaskController.js` | HTTP layer for Weekly Tasks. | same | Split | 9 database calls in the controller; the module already has services |
| `llm/explanationGuard.js` | Output guard for Claude-written task text (design §2.2 step 9). | same | Keep | In its feature |
| `llm/weeklyLlm.js` | Thin client for the Weekly Tasks Claude calls (Step 2B), over the shared claudeService._callAPI (same API key,… | same | Keep | In its feature |
| `llm/weeklyLlmService.js` | Claude for Weekly Tasks (design §2.2 steps 8–9). | same | Keep | In its feature |
| `model/WeeklyPlan.js` | Database model WeeklyPlan | same | Keep | Model in its feature |
| `model/WeeklySiteLock.js` | Database model WeeklySiteLock | same | Keep | Model in its feature |
| `model/WeeklyTask.js` | Database model WeeklyTask | same | Keep | Model in its feature |
| `model/WeeklyTaskEvent.js` | Database model WeeklyTaskEvent | same | Keep | Model in its feature |
| `model/WeeklyTaskSettings.js` | Database model WeeklyTaskSettings | same | Keep | Model in its feature |
| `model/weeklyTaskStatus.js` | Weekly task status machine (design §3). | same | Keep | Model in its feature |
| `routes/weeklyPublicRoutes.js` | Routes (1): POST /unsubscribe | same | Keep | Routes in its feature |
| `routes/weeklyTaskRoutes.js` | Routes (16): GET /:projectId/weekly-plans/current, GET /:projectId/weekly-plans, … | same | Keep | Routes in its feature |
| `rules/autoAlt.js` | AUTO-ALT (design §1.1). Pure: (context) -> { candidates, notes }. | same | Keep | In its feature |
| `rules/autoCtr.js` | AUTO-CTR (design §1.1). Pure: (context) -> { candidates, notes }. | same | Keep | In its feature |
| `rules/autoMeta.js` | AUTO-META (design §1.1): open meta_description_missing / _too_short / _too_long issues -> meta_description changes. | same | Keep | In its feature |
| `rules/autoTitle.js` | AUTO-TITLE (design §1.1): open title_missing / title_too_short / title_too_long issues -> meta_title changes. | same | Keep | In its feature |
| `rules/devBrokenLinks.js` | DEV-BROKEN-LINKS (design §1.3). | same | Keep | In its feature |
| `rules/diyAltText.js` | DIY-ALT-TEXT. Pure: (context) -> { candidates, notes }. | same | Keep | In its feature |
| `rules/diyAuthorProfile.js` | DIY-AUTHOR-PROFILE. Pure: (context) -> { candidates, notes }. | same | Keep | In its feature |
| `rules/diyGbpPost.js` | DIY-GBP-POST (design §1.2). | same | Keep | In its feature |
| `rules/diyHeadings.js` | DIY-HEADINGS. Pure: (context) -> { candidates, notes }. | same | Keep | In its feature |
| `rules/diyRankDrop.js` | DIY-RANK-DROP (design §1.2). | same | Keep | In its feature |
| `rules/diyReviewReply.js` | DIY-REVIEW-REPLY (design §1.2). | same | Keep | In its feature |
| `rules/diySchema.js` | DIY-SCHEMA. Pure: (context) -> { candidates, notes }. | same | Keep | In its feature |
| `rules/index.js` | Rule registry. Each rule is pure: (context) -> { candidates, notes }. | same | Keep | In its feature |
| `rules/pageFieldRule.js` | Factory for page-field auto rules (AUTO-TITLE, AUTO-META). | same | Keep | In its feature |
| `rules/pageIssueRule.js` | Shared shape for DIY tasks built from open site-audit findings grouped by page (DIY-HEADINGS, DIY-SCHEMA). | same | Keep | In its feature |
| `rules/titleSuggestion.js` | Where a suggested &lt;title> may come from in Step 1 (no model call): pure, deterministic. | same | Keep | In its feature |
| `rules/urlKey.js` | Comparison key for page URLs across collections (seo_page_issues.page_url, seo_page_data.url, ranking_urls[].url):… | same | Keep | In its feature |
| `scheduler/weeklyPlanScheduler.js` | Scheduled weekly plan creation and email | same | Keep | In its feature |
| `service/activity.js` | Project activity for the weekly scheduler (user decision 2026-11-30): a project counts as active when… | same | Keep | In its feature |
| `service/agentHandoff.js` | "Do with AI Agent". Pure helpers: the message that opens the agent conversation, and which AgentChanges of that… | same | Keep | In its feature |
| `service/auditTrigger.js` | Weekly plan after an audit — when a project's full audit finishes, this week's plan is made automatically, so the… | same | Keep | In its feature |
| `service/contextLoader.js` | Read-only loader of everything the rules need for one project. | same | Keep | In its feature |
| `service/explanations.js` | Plain-language title / why / steps for each task, built ONLY from the task's evidence (template text). | same | Keep | In its feature |
| `service/fields.js` | The fields each auto task writes, how a value is checked, and how a value is keyed in `suggestions` / preview… | same | Keep | In its feature |
| `service/generator.js` | Weekly plan generation (design §2.2 + §9). | same | Keep | In its feature |
| `service/notify.js` | Weekly plan email (user decisions 2026-11-30): ON by default, owner only, task titles only, with an unsubscribe… | same | Keep | In its feature |
| `service/preRefresh.js` | Pre-plan refresh (design §9, decision 2026-11-30): about 3 h before a project's weekly slot, Weekly Tasks 1. | same | Keep | In its feature |
| `service/selector.js` | Scoring and selection (design §2.2 steps 5 and 7). | same | Keep | In its feature |
| `service/sitePlatform.js` | How a weekly auto task reaches the site. | same | Keep | In its feature |
| `service/taskEvents.js` | Audit log (task_events) + Socket.IO notifications for weekly tasks. | same | Keep | In its feature |
| `service/taskService.js` | Weekly task actions: refresh (link AI Agent changes, mirror AgentChange statuses, verify), preview / approve /… | same | Keep | In its feature |
| `service/verifier.js` | Verification (design §5). Reads Mongo only; never calls a site, Google or DataForSEO. | same | Keep | In its feature |
| `service/week.js` | ISO weeks in a project's timezone. | same | Keep | In its feature |
| `service/weekText.js` | "30 Nov – 6 Dec" for a week period in its timezone (same text as the board header). | same | Keep | In its feature |
| `tests/weeklyTasks.auditTrigger.unit.test.js` | Test: generateAfterAudit | same | Keep | Beside the code it tests |
| `tests/weeklyTasks.authorProfile.test.js` | Test: DIY-AUTHOR-PROFILE rule | same | Keep | Beside the code it tests |
| `tests/weeklyTasks.db.test.js` | Test: weekly tasks on a real local MongoDB | same | Keep | Beside the code it tests |
| `tests/weeklyTasks.diyAudit.test.js` | Test: DIY-ALT-TEXT rule | same | Keep | Beside the code it tests |
| `tests/weeklyTasks.step2a.db.test.js` | Test: Step 2A on a real local MongoDB | same | Keep | Beside the code it tests |
| `tests/weeklyTasks.step2a.unit.test.js` | Test: fields | same | Keep | Beside the code it tests |
| `tests/weeklyTasks.step2b.db.test.js` | Test: Step 2B on a real local MongoDB | same | Keep | Beside the code it tests |
| `tests/weeklyTasks.step2b.unit.test.js` | Test: facts sent to Claude | same | Keep | Beside the code it tests |
| `tests/weeklyTasks.unit.test.js` | Test: status machine | same | Keep | Beside the code it tests |
| `tests/weeklyTasks.wix.db.test.js` | Test: This week on a Wix site | same | Keep | Beside the code it tests |

### src/monitoring (8)

Paths are inside `src/monitoring/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `buildInfo.js` | Which code this process runs, for /healthz: the commit and when it was built. | same | Keep | Shared app code |
| `buildInfo.test.js` | Test: env BUILD_COMMIT / BUILD_TIME win (a deploy script sets them); git is not called | same | Keep | Beside the code it tests |
| `healthRoutes.js` | Routes (3): GET /healthz, GET /readyz, … | same | Keep | Shared app code |
| `healthRoutes.test.js` | Test: liveness | same | Keep | Beside the code it tests |
| `metrics.js` | A deliberately small Prometheus-format metrics registry (no dependency): counters, gauges and one histogram type. | same | Keep | Shared app code |
| `metrics.test.js` | Test: metrics registry | same | Keep | Beside the code it tests |
| `socialAiMetrics.js` | Social Media AI operational metrics - what an operator needs to be told about: stuck or partial calendars,… | same | Keep | Shared app code |
| `socialAiMetrics.live.test.js` | Test: Social AI operational metrics (real MongoDB, scripted providers) | same | Keep | Beside the code it tests |

### src/routes (1)

Paths are inside `src/routes/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `index.js` | Mounts every feature router under /api | same | Keep | Shared app code |

### src/services (78)

Paths are inside `src/services/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `accessibilityIssuesService.js` | Groups a project's accessibility issues | `src/modules/accessibility/service/` | Move | Accessibility feature code; that module has no service layer today |
| `analyticsService.js` | Analytics API Service Google Analytics GA4 Data API and Admin API - property discovery and performance data… | `src/modules/google/analytics/service/` | Move | Google Analytics feature |
| `brandAssetService.js` | Brand Asset Resolution Service Centralized "what logo should we show for this project" resolver, reused across the… | same | Keep | Shared by several features |
| `businessProfileMediaService.js` | Business Profile Media (Photos/Videos) Service Media items (photos/videos) live exclusively on the legacy My… | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfilePostInsights.test.js` | Test: reportInsights request (documented shape) | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfilePostMediaService.js` | Business Profile Post Media Service Dedicated, modular media storage and validation service for Google Business… | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfilePostService.js` | Business Profile Local Posts Service Implements Google My Business API v4 Local Posts integration: -… | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewAnalyticsService.js` | Review analytics: ONE MongoDB aggregation ($facet) over the already-synced reviews, then pure JS shaping… | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewComparison.db.test.js` | Test: MoM / YoY against a real MongoDB | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewComparison.test.js` | Test: period calculation | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewComparisonMetrics.js` | Month-over-month / year-over-year review comparison - PURE logic (no DB). | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewComparisonService.js` | Month-over-month / year-over-year comparison, read ENTIRELY from the daily snapshots: no review is scanned,… | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewCounts.db.test.js` | Test: period counts at exact boundaries (UTC) | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewKeywordService.js` | Deterministic keyword + phrase extraction for review text. | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewMetrics.js` | Business Profile review analytics - PURE metric logic (no DB, no I/O). | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewMetrics.test.js` | Test: date range | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewReconcile.js` | Review count reconciliation - PURE (no DB, no Google). | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewReconcile.test.js` | Test: reconcileReviewIds - names the exact review behind a one-review gap | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewSentimentService.js` | Review sentiment rules (Business Profile reviews). | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewService.js` | Business Profile Review Service Responsibilities: business metadata, reviews (with capability detection,… | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewSnapshot.db.test.js` | Test: review snapshot against a real MongoDB | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewSnapshot.test.js` | Test: snapshot day semantics (timezone) | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewSnapshotScheduler.js` | Hourly job that stores one review snapshot per location per day | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewSnapshotService.js` | Historical review snapshots (one row per project + location + local day). | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewSync.test.js` | Test: fetchAllReviews completeness | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewTextInsights.test.js` | Test: keywords - normalization and filtering | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewTextInsightsService.js` | Keyword cloud + review themes for one project/location/date range. | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileReviewThemeService.js` | Deterministic review themes / topics. | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessProfileService.js` | Business Profile API Service Implementation for Google My Business APIs APIs Used: - Account Management API:… | `src/modules/google/business_profile/service/` | Move | Google Business Profile feature |
| `businessRankingService.js` | Business Ranking Service Ranks Google Places API results by relevance to user's search query Uses weighted scoring… | `src/modules/app_user/service/` | Move | Only the business search controller uses it |
| `dataforseoLocationService.js` | DataForSEO Location Mapping Service Dynamically maps Google Places lat/lng to nearest DataForSEO location_code… | `src/modules/dataforseo-api/shared/` | Move | DataForSEO location lookup shared by three features |
| `fastAccessibilityService.js` | Fast Accessibility Audit Service Lightweight Puppeteer + axe-core accessibility scanner. | `src/modules/accessibility/service/` | Move | Accessibility feature code; that module has no service layer today |
| `gemini.service.js` | Gemini AI Service Handles integration with Google Gemini API for AI script generation | `src/modules/video/services/` | Move | Only the video feature uses it |
| `googleAdsActivityService.js` | Google Ads Recent Activity Feed (Gap #7, frontend integration audit) Entirely derived from data this codebase… | `src/modules/google/ads/service/` | Move | Google Ads feature |
| `googleAdsBudgetService.js` | Google Ads Budget Analytics (Phase 6.5, extended per the frontend integration audit's Gap #5) Entirely computed… | `src/modules/google/ads/service/` | Move | Google Ads feature |
| `googleAdsCapabilityService.js` | Google Ads Capability Matrix (Phase 6.5, enriched per the frontend integration audit's Gap #8) "The frontend… | `src/modules/google/ads/service/` | Move | Google Ads feature |
| `googleAdsHealthService.js` | Google Ads Campaign Health Engine (Phase 6.4) Pure, server-side computation over already-synced MongoDB data —… | `src/modules/google/ads/service/` | Move | Google Ads feature |
| `googleAdsService.js` | Google Ads API Service Foundation layer for the Google Ads integration (Phase 6.2). | `src/modules/google/ads/service/` | Move | Google Ads feature |
| `googleAdsSyncService.js` | Google Ads Sync Orchestrator (Phase 6.3 campaign metrics + Phase 6.4 keywords/search terms/optimization… | `src/modules/google/ads/service/` | Move | Google Ads feature |
| `googleApiService.js` | Google API Service - Centralized Token Management Responsibilities: - Validate token expiry - Refresh access… | `src/modules/google/shared/service/` | Move | Shared by all Google services |
| `googlePlacesService.js` | Google Places API Service Uses Google Places API (v1) for business search Reuses patterns from… | same | Keep | Shared by several features |
| `googlePlacesService.test.js` | Test: searchBusinesses - success paths | same | Keep | Beside the code it tests |
| `googleSavedReports.js` | Saved copies of Google reports. | `src/modules/google/shared/service/` | Move | Shared by all Google services |
| `googleSavedReports.test.js` | Test: saved Google reports | `src/modules/google/shared/service/` | Move | Shared by all Google services |
| `groq.service.js` | Groq AI Service Handles integration with Groq API for AI script generation Primary AI provider with intelligent… | `src/modules/video/services/` | Move | Only the video feature uses it |
| `homepageAuditPuppeteerService.js` | Homepage Audit Puppeteer PDF Service Generates the Homepage Audit PDF by opening the dedicated frontend render… | `src/modules/homepageAuditPdf/service/` | Move | Only homepageAuditPdf uses it |
| `issueAggregationService.js` | Issue Aggregation Service — the ONE canonical source of truth for "how many issues does this project have." Root… | same | Keep | Shared by several features |
| `issueAggregationService.test.js` | Test: IssueAggregationService — canonical issue counting | same | Keep | Beside the code it tests |
| `llm.boundary.test.js` | Test: only src/services/llm.js calls the Anthropic API | same | Keep | Beside the code it tests |
| `llm.js` | The ONE place Odito sends HTTP requests to the Anthropic Messages API, and the central AI usage log. | same | Keep | Shared by several features |
| `llm.test.js` | Test: computeCostUsd | same | Keep | Beside the code it tests |
| `llmUsageIndexes.js` | Indexes for the AI usage log (src/services/llm.js) and the System Admin "AI Usage" page. | same | Keep | Shared by several features |
| `localLocationResolver.js` | Local SEO Location Resolver Single, deterministic resolution path for local-scope keyword ranking. | `src/modules/ranking/services/` | Move | Keyword ranking logic |
| `localLocationResolver.test.js` | Test: resolveLocalLocationCode — never silently guesses US | `src/modules/ranking/services/` | Move | Keyword ranking logic |
| `nPlusOneQueries.db.test.js` | Test: Google Ads: campaign metrics are read once per list, not once per campaign | same | Keep | Beside the code it tests |
| `nPlusOneQueries.round2.db.test.js` | Test: author-fix: plan reads batched across tasks | same | Keep | Beside the code it tests |
| `onPageIssuesService.js` | Groups a project's on-page issues | same | Keep | Shared by several features |
| `onPageIssuesService.test.js` | Test: onPageIssuesService — ignores resolved issues (P3-002) | same | Keep | Beside the code it tests |
| `pdfGeneratorService.js` | PDF Generator Service Bridges the job completion handler to the Puppeteer PDF automation. | `src/modules/pdf/service/` | Move | PDF report feature code |
| `pdfReadiness.js` | Readiness contract between the report page (`/project/:id/report?export=true`) and the Puppeteer/email PDF capture. | `src/modules/pdf/service/` | Move | PDF report feature code |
| `pdfReadiness.test.js` | Test: report readiness contract (real Chromium, no sleeps in the code under test) | `src/modules/pdf/service/` | Move | PDF report feature code |
| `puppeteerPdfService.js` | Puppeteer PDF Service Directly opens the frontend report page with proper authentication to generate the same… | `src/modules/pdf/service/` | Move | PDF report feature code |
| `rankingHistoryService.js` | Saves keyword rankings and history; add, rescan and delete keyword | `src/modules/ranking/services/` | Move, then Split | Keyword ranking logic. 1,379 lines: pure rank maths mixed with storage |
| `rankingHistoryService.mobile.test.js` | Test: desktop + mobile ranking persistence | `src/modules/ranking/services/` | Move | Keyword ranking logic |
| `rankingHistoryService.partialResults.test.js` | Test: nextChannelScan with provider outcome (pure) | `src/modules/ranking/services/` | Move | Keyword ranking logic |
| `rankingHistoryService.resolution.test.js` | Test: nextChannelScan unresolved_candidates (pure) | `src/modules/ranking/services/` | Move | Keyword ranking logic |
| `rankingHistoryService.scanState.test.js` | Test: nextChannelScan (pure) | `src/modules/ranking/services/` | Move | Keyword ranking logic |
| `rankingHistoryService.test.js` | Test: rankingHistoryService — scan_error preserves prior rank state | `src/modules/ranking/services/` | Move | Keyword ranking logic |
| `scoreOnlyResponse.service.js` | Score-Only Response Service Enforces strict score-only data structure for all API responses Blocks any script or… | `src/modules/video/services/` | Move | Only the video feature uses it |
| `searchConsoleService.js` | Search Console API Service Site discovery, explicit property selection, and performance data fetching with… | `src/modules/google/search_console/service/` | Move | Search Console feature |
| `securityEvents.js` | Security event log writer (security hardening step 5). | same | Keep | Shared by several features |
| `serpCoverage.test.js` | Test: coverage: requested depth vs what the response establishes | `src/modules/ranking/services/` | Move | Keyword ranking logic |
| `serpProductionRegression.test.js` | Test: Issue 1: which provider is used | `src/modules/ranking/services/` | Move | Keyword ranking logic |
| `stripeService.js` | Centralized Stripe integration. | same | Keep | Shared by several features |
| `videoData.service.js` | Video Data Service Provides structured data for video generation without scripts Replaces script-based approach… | `src/modules/video/services/` | Move | Only the video feature uses it |
| `websiteExtractionService.js` | Website Extraction Service Orchestrates website scraping and business data extraction for the "Website Manual… | same | Keep | Shared by several features |
| `websiteExtractionService.test.js` | Test: validateUrl | same | Keep | Beside the code it tests |
| `websiteLocationResolverService.js` | WebsiteLocationResolverService Inspects extracted website metadata and address strings to determine the business's… | `src/modules/ranking/services/` | Move | Keyword ranking logic |

### src/socket (2)

Paths are inside `src/socket/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `roomAuthorization.js` | Socket.IO room authorization. | same | Keep | Shared app code |
| `roomAuthorization.test.js` | Test: resolveSocketIdentity | same | Keep | Beside the code it tests |

### src/testing (3)

Paths are inside `src/testing/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `localPhp.js` | The local PHP that tests use to run the WordPress plugin's own code: .tools/php at the root of the project, or the… | same | Keep | Shared app code |
| `testDbGuard.js` | Test database guard: import this FIRST in every test file that touches MongoDB. | same | Keep | Shared app code |
| `testDbGuard.test.js` | Test: refusalReason: odito_dev and remote hosts refused, local throwaway allowed | same | Keep | Beside the code it tests |

### src/utils (31)

Paths are inside `src/utils/`.

| Current path | What the code does | Correct folder | Action | Reason |
|---|---|---|---|---|
| `AuthUtil.js` | Authentication Utility - AUTH ONLY Single responsibility: Project access validation | same | Keep | Reads SeoProject, so it is really access control. Used by 9 modules; moving it gains little |
| `ErrorUtil.js` | Error Utility - Typed Error Creation Eliminates error creation duplication across 30+ service files | same | Keep | Shared app code |
| `LoggerUtil.js` | Logger Utility - Structured Logging Replaces all console.log with structured, searchable logging | same | Keep | Shared app code |
| `LoggerUtil.redaction.test.js` | Test: LoggerUtil redaction | same | Keep | Beside the code it tests |
| `ResponseUtil.js` | Response Utility - Standard API Responses Eliminates response format duplication across all services | same | Keep | Shared app code |
| `browserSsrfGuard.js` | browserSsrfGuard — keeps a Puppeteer page that opens a user-supplied URL away from internal addresses. | same | Keep | Shared app code |
| `cache.js` | Small in-process read cache: getOrSet(key, ttlSeconds, fetchFn). | same | Keep | Shared app code |
| `cache.test.js` | Test: miss then hit: fetch runs once, value returned on both | same | Keep | Beside the code it tests |
| `cachedReads.db.test.js` | Test: recommendation template: second resolve hits the cache, and a model update is… | same | Keep | Beside the code it tests |
| `creditService.js` | Subscription quota operations — two independent resources, both stored the same way on the User document: {limit,… | `src/modules/subscription/service/` | Move | Reads and writes User quotas; a utility must not touch the database |
| `customPlanRequestValidation.js` | Pure, DB-free validation for the Custom Plan request form (Phase 4). | `src/modules/subscription/validator/` | Move | Validation for one subscription form |
| `decryptFailureLog.js` | One place for "a stored credential could not be decrypted" warnings. | same | Keep | Shared app code |
| `decryptFailureLog.test.js` | Test: WordPressConnection.application_password: failed decrypt returns null and warns… | same | Keep | Beside the code it tests |
| `googleAdsDateRange.js` | Shared dynamic date-range resolver for every Google Ads read endpoint (googleAdsController.js) - Phase 2… | `src/modules/google/ads/service/` | Move | Google Ads feature |
| `keywordValidation.js` | Pure, DB-free helpers for the new Add/Delete Keyword feature. | `src/modules/ranking/services/` | Move | Only the keyword endpoints use it |
| `launchUntrustedBrowser.js` | launchUntrustedBrowser — starts Chrome for pages whose URL came from a user. | same | Keep | Shared app code |
| `launchUntrustedBrowser.test.js` | Test: a page cannot use prefetch/prerender hints to reach a blocked address | same | Keep | Beside the code it tests |
| `normalizeUrl.js` | Normalize a URL to a consistent cache key. | same | Keep | Shared app code |
| `normalizeUrl.test.js` | Test: withDefaultScheme adds https:// only when no scheme was typed | same | Keep | Beside the code it tests |
| `oauthState.js` | Signed, short-lived state token shared by every OAuth flow in this backend (Google, Meta, and any future provider). | `src/modules/user/utils/` | Move | Only the user OAuth routes import it |
| `publicUrlCheck.js` | Single, dependency-free source of truth for "is this a URL Meta's servers (or any external provider) could… | same | Keep | Shared app code |
| `publicWebsiteUrl.js` | Syntactic check for "a customer website we may later fetch server-side". | same | Keep | Shared app code |
| `publicWebsiteUrl.test.js` | Test: checkPublicWebsiteUrl | same | Keep | Beside the code it tests |
| `regexSearch.js` | Safe "contains" search for user-typed text. | same | Keep | Shared app code |
| `regexSearch.test.js` | Test: escapeRegex escapes every metacharacter | same | Keep | Beside the code it tests |
| `signedAccess.js` | Signed access to private files and Quick Audits, for people who cannot send a login header (a &lt;video> tag, a… | same | Keep | Shared app code |
| `siteHost.js` | Site host and page URL identity, shared by the WordPress plugin pairing check and the plugin's issue lookups. | same | Keep | Imports websiteExtractionService (utils importing services). Move normalizeUrl down when next touched |
| `siteHost.test.js` | Test: normalizeSiteHost | same | Keep | Beside the code it tests |
| `ssrfEndpoints.test.js` | Test: public fetch endpoints never contact an internal address | same | Keep | Beside the code it tests |
| `untrustedText.js` | Untrusted text in model prompts. | same | Keep | Shared app code |
| `untrustedText.test.js` | Test: closing-tag injection cannot close the wrapper | same | Keep | Beside the code it tests |

### Customer files tracked in git

| Folder | Files | Correct place | Action | Reason |
|---|---|---|---|---|
| `private_storage/brand_fonts/` | 4 | Server disk or object storage, not git | Needs my decision | Generated or uploaded customer file; .gitignore lists it, but it was committed earlier |
| `public/videos/` | 7 | Server disk or object storage, not git | Needs my decision | Generated or uploaded customer file; .gitignore lists it, but it was committed earlier |
| `reports/` | 13 | Server disk or object storage, not git | Needs my decision | Generated or uploaded customer file; .gitignore lists it, but it was committed earlier |
| `storage/avatars/` | 1 | Server disk or object storage, not git | Needs my decision | Generated or uploaded customer file; .gitignore lists it, but it was committed earlier |
| `storage/business_profile_posts/` | 45 | Server disk or object storage, not git | Needs my decision | Not customer files: 45 copies of one 292-byte test image. Remove them in the same clean-up; .gitignore lists it, but it was committed earlier |
| `storage/social_media/` | 239 | Server disk or object storage, not git | Needs my decision | Generated or uploaded customer file; .gitignore lists it, but it was committed earlier |

## 8. Security follow-up

### Secrets in git history

I scanned every version of every text file on all branches of the four repositories. All four are public. No values are shown here. "Still in use" compares fingerprints with today's local `.env` files.

| Repository | File | Commit | Type | Still in use |
|---|---|---|---|---|
| `python_workers` | `env.txt`, `.env` | `33935b1` (8 Apr 2026) | Google PageSpeed API key | Still in the file, but not used: a newer key on a later line replaces it |
| `python_workers` | `.env` | `8e11d47` (8 Sep 2026) | DataForSEO login and password | Still in the file, but no Python code reads it. The backend has a different pair |
| `python_workers` | `env.txt`, `.env` | `33935b1` (8 Apr 2026) | Older DataForSEO login and password | Not in local files |
| `python_workers` | `.env` | `62d096e` (15 Apr 2026) | Older DataForSEO login and password | Not in local files |
| `python_workers` | `env.txt`, `.env` | `33935b1` (8 Apr 2026) | MongoDB address with login | Not in local files |
| `video` | `env.txt` | `536843f` (8 Apr 2026) | ElevenLabs API key | Not in local files |
| `video` | `env.txt` | `536843f` (8 Apr 2026) | MongoDB address with login | Not in local files |
| `odito_backend` | `src/modules/user/scripts/seedSystemAdmin.js` | `94f416b` (10 Aug 2026) | Hardcoded admin password | Removed from the code |

The frontend has none. The backend's `.env.example` contains only placeholders. A scan finds known key formats and password-like names, so it cannot prove that nothing else is there. "Not in local files" does not mean cancelled: production may still use a value, or it may still work.

**Do this before any history clean-up:** replace every key in the table at its provider. Rewriting history does not make a copied key safe.

### Plan: remove the customer files from git and history

**Backup, done.** `D:\Projects\Odito_backups\customer-files-2026-12-28` holds all 309 current files, 71 more versions that exist only in history, a list with fingerprints, and a full copy of the repository. I checked every file against its fingerprint and restored the repository copy as a test. The backup is on the same drive as the project, so copy it to another disk.

**Nothing below has been done. It needs your approval.**

1. **Make the repository private.** Check whether anyone has forked it; forks keep their own copy.
2. **Protect the live files first.** When a server runs `git pull` on a commit that stops tracking these files, **git deletes them from that server's disk**. Published posts may still link to them. On every server, copy `reports/`, `public/videos/`, `storage/` and `private_storage/` elsewhere before the pull, and put them back after it.
3. **Stop tracking them.** Use `git rm -r --cached` on all 309 listed files and commit. That is at most 264 customer files plus the 45 placeholder images, which stay on the list. They stay on this computer, and `.gitignore` already covers them. Keep `storage/plugin/` and `assets/fonts/`: those are part of the app.
4. **Freeze work.** Everyone pushes or saves their branches. Branches: `main`, `hemanshu` and `dhaneshvari` on GitHub, plus `phase1-safety` and `phase2-changes` on this computer.
5. **Rewrite a fresh copy, not this folder.** In a new mirror clone, run `git filter-repo --invert-paths` for `reports/`, `public/audio/`, `public/videos/`, `storage/avatars/`, `storage/business_profile_posts/`, `storage/screenshots/`, `storage/social_media/` and `private_storage/`. The tool is not installed yet.
6. **Check the copy.** None of those paths may appear in any commit. The current code must be identical except for the removed files. The import check must pass.
7. **Force-push all branches**, after a separate yes from you.
8. **Ask GitHub Support** to clear cached commits and old pull request views. Old commit links can keep working until then.
9. **Everyone clones again.** A pull from an old copy, or a push from one, would bring the files back.

Copies that other people already made cannot be recalled. Whether customers must be told is a question for you or a legal adviser.

The `python_workers` and `video` repositories need the same treatment for their old `.env` and `env.txt` files.

### Found during the baseline

- **Baseline:** 547 of 574 test files pass. 27 fail, all before any change. 8,712 tests: 8,661 pass, 49 fail, 2 skipped.
- **After stage 1:** 546 pass and 28 fail. The differences come from unstable tests, not the moves. Run nine times each on the old and the new code, `calendarDurable.live.test.js` failed 3 of 9 on both, and `nPlusOneQueries.db.test.js` failed 5 of 9 on both.
- **Also unstable:** `execution.db.test.js` and `bulkActions.live.test.js`. Compare these by repeated runs, not one.

- **Puppeteer, fixed on this computer.** `package.json` and the lockfile agree on 26.2.0. The version was raised on 18 Dec 2026 (commit `316f2fc`), but packages here were last installed on 24 Nov 2026. `mongoose` was behind too (7.8.9 instead of 9.13.6), so the baseline above ran on the old packages. After `npm ci`, all PDF tests pass. npm 12 blocks Puppeteer's own Chrome download, so Chrome must be installed separately.
- **Full run on the lockfile packages, with stage 1b and the new tests:** 556 of 579 files pass and 23 fail. No steady failure is new.
- **`securityStep5.test.js` does not import `testDbGuard.js`**, so the guard's own test fails. Its header says it uses no database, so this looks like a missing line, not a danger.

### Test files that failed before stage 1, by cause

27 files. "Covers" lists stages 2 to 5 where the test itself moves or imports a file that moves. None of these are fixed except group A, which the package install fixed.

| Group | Test file | Why | Covers |
|---|---|---|---|
| **A. Old packages (5), now pass** | `ai-investigation/render/render.browser.test.js` | Old Puppeteer | **2** |
| | `utils/ssrfEndpoints.test.js` | Old Puppeteer | **2** (5a, 5d indirectly) |
| | `utils/launchUntrustedBrowser.test.js` | Old Puppeteer | **2** (indirectly) |
| | `pdf/render/pdfRender.test.js` | Old Puppeteer | - |
| | `pdf/render/downloadRoute.test.js` | Old Puppeteer | - |
| **B. Setting missing in the clean test run (6), pass when it is set** | `config/env.test.js` | `PORT` | - |
| | `jobs/p1-004-orchestration.test.js` | `USE_PULL_MODEL=true` | - |
| | `app_user/controller/scrapingController.startUrlVerification.test.js` | `USE_PULL_MODEL=true` | - |
| | `verification/service/urlVerificationService.test.js` | `USE_PULL_MODEL=true` | - |
| | `social_meta/service/calendar/calendarQuotaPlans.live.test.js` | A fake AI key | - |
| | `social_meta/service/aiDesign/socialDesignGenerationService.test.js` | A fake AI key | - |
| **C. The code changed, the test did not (13)** | `services/serpProductionRegression.test.js` | Counts requests by device name; desktop requests no longer send one | **4** (moves itself) |
| | `social_meta/controller/socialBusinessProfile.controller.test.js` | Expects a different source for the business name | **5a, 5d** |
| | `social_meta/service/socialBusinessProfile.test.js` | New `calendarSettings` field | **5a, 5d** |
| | `social_meta/controller/socialContentCalendar.api.test.js` | New routes and changed rules | 2 to 5 (loads all routes) |
| | `social_meta/controller/socialContentCalendarItem.api.test.js` | New routes and changed rules | 2 to 5 (loads all routes) |
| | `ranking/standard/serpStandard.db.test.js` | Expects desktop and mobile together; they now run one after the other | - |
| | `scripts/agentToolsCheck.test.js` | Its list lacks newer agent tools | - |
| | `schema-evidence/imageVerificationClient.test.js` | Requests now carry the worker secret header | - |
| | `ai_visibility/google_aio_visibility/tests/claude.db.test.js` | Expects the old Claude model | - |
| | `social_meta/service/aiDesign/concept/designRequest.test.js` | Expects a white background | - |
| | `social_meta/service/aiDesign/concept/posterLayouts.test.js` | Expects a white background | - |
| | `social_meta/service/socialScheduling.test.js` | A different account in the request is now refused (409) | - |
| | `monitoring/socialAiMetrics.live.test.js` | Expects a partial calendar, gets a complete one. Probably because missing posts are now requested again; not confirmed | - |
| **D. Project rule (1)** | `testing/testDbGuard.test.js` | `securityStep5.test.js` lacks the guard import | - |
| **E. Unstable (2)** | `ai_visibility/google_aio_visibility/tests/execution.db.test.js` | Fails only sometimes | - |
| | `social_meta/service/calendar/bulkActions.live.test.js` | Fails only sometimes | - |

Also unstable, though they passed in the baseline: `calendarDurable.live.test.js`, `calendarLive.test.js` (failed once in the full run, then passed 5 of 5) and `nPlusOneQueries.db.test.js`.

### Ownership gaps

**Fixed (commit `6db0f6d`):** `GET /api/accessibility/issues` now checks who owns the project.

**Found in the check of all other routes:**

| Route | Problem | State |
|---|---|---|
| `POST /api/seo/cancel-audit` | With a `job_id`, nothing checked who owned the job | **Fixed** (`315bd6d`). Only someone with access to the job's own project can cancel it |
| `POST /api/tasks` and `PATCH /api/tasks/:taskId/status` | `recommendationId` was loaded without checking its project | **Fixed** (`a774c40`). A recommendation from another project gets 422. I reproduced the PATCH case first: it returned the other project's text |
| `DELETE /api/projects/:projectId/business-profile/posts/media` | The image address is not compared with the project | Not reachable today. Part of the image removal task |

**Correction on cancel-audit:** I first rated it medium to high, but it could not be used on a real audit. The route looks for jobs in the states `PROCESSING`, `QUEUED` and `CLAIMED`, while jobs are stored in small letters. My first proof used a test job with capitals.

### Other faults found, not fixed

- **Cancelling an audit never finds a real job, even for the owner:** it always answers 404, because of the capital letters above. No screen uses it today. Fixing it changes behaviour, so it needs your approval. The ownership check is already in place for that day.
- `GET /api/video/data/:projectId` returns 500 once the project has a video script.
- `GET /api/video/data/:projectId/:pageType` always returns 404, and 500 for the page type `ai`.
- `GET /api/video/ai-generated/stats` always returns 500, because `/:projectId` is declared first. Nothing calls these three; their removal is part of stage 3.
- Removing an uploaded Business Profile image never works: the frontend calls `posts/media/<filename>`, which has no route. It has its own task after stage 3.
- **Fixed (`ea02dd9`):** `businessProfilePost.test.js` wrote a 292-byte image into the real `storage/` folder on every run. It now uses a temporary folder and checks that the real one is unchanged.

### Baseline before and after stage 2 (packages from the lockfile)

| Check | Before (`6db0f6d`) | After |
|---|---|---|
| Test files | 556 of 579 pass | 556 of 579 pass |
| Import check | 0 problems | 0 problems |
| Server start, 696 routes, 128 models | OK | Identical |

The full run after the move swapped two unstable files: `calendarDurable.live` failed and `bulkActions.live` passed. Side by side, `calendarDurable.live` passed 20 of 24 runs on the old code and 18 of 24 on the new (13 of 16 on both in the larger sample).

### The 13 out-of-date tests: test or code?

**All fixed** (`587fa63` for the 12 tests, `3eb5994` for the script). No check was removed. Where the older behaviour still exists, it stays tested next to the new one.

No bug in the app was found. In 12 the test is wrong. In `agentToolsCheck` the test is right and a developer script is out of date.

| Test | Verdict | Why |
|---|---|---|
| `serpProductionRegression` | Test | Counts requests by device name, but desktop requests no longer send one. It also expects fewer retries; the limit is now 4 |
| `serpStandard.db` | Test | Waits for desktop and mobile together; mobile now starts after desktop |
| `socialBusinessProfile.controller` | Test | Its sample business is not verified, so the source is now `seo_project` |
| `socialBusinessProfile` | Test | Its field list lacks `calendarSettings` |
| `socialContentCalendar.api` | Test | Its route list lacks the newer routes; planning for unconnected platforms is now allowed |
| `socialContentCalendarItem.api` | Test | Same, and one approval now creates the draft at once |
| `socialAiMetrics.live` | Test | Missing posts are now requested again, so the calendar ends `ready`, not `partial` |
| `socialScheduling` | Test | Expects another account's id to be ignored; it is now refused with 409 |
| `imageVerificationClient` | Test | Requests now carry the worker secret header |
| `claude.db` | Test | Expects Sonnet; the rule is Haiku 5.5 only |
| `designRequest` | Test | Expects a white background; posters now use a full scene |
| `posterLayouts` | Test | Same |
| `agentToolsCheck` | Developer script | `scripts/agentToolsCheck.js` misses six newer agent tools |

### Server checklist

**1. Replace keys at the provider first, then update `.env`**

| `.env` of | Names |
|---|---|
| `python_workers` | `PSI_API_KEY` (it appears twice in the local file: delete the first, leaked line), `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` (leaked, and no Python code reads them: change the password at DataForSEO, then remove both lines) |
| `python_workers` | `MONGODB_URI`, if the server still uses the leaked database login |
| `odito_backend` | `MONGO_URI`, in the same case. `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD`, if they belong to the leaked account |
| `video` | `ELEVENLABS_API_KEY`, and `MONGO_URI` / `MONGODB_URI` if they use the leaked login |

`SYSTEM_ADMIN_SEED_PASSWORD` is only needed when someone runs the seed script. Do not keep it on the server.

**2. Restart** each service whose `.env` changed: the backend (`server.js`), the Python workers (`main.py`) and the video worker (`worker.js`). Restart the backend after every pull or `npm ci`.

**3. Check the packages,** in the backend folder: `npm ls puppeteer mongoose` should show 26.2.0 and 9.13.6. If not, stop the backend, run `npm ci`, and start it again. `node --version` must be at least 22.12. Then check Chrome: `google-chrome-stable --version`, or that `CHROME_PATH` points to a real file.

**4. Back up before pulling the clean-up commit,** because git deletes these files from the server: `reports/`, `public/videos/`, `storage/avatars/`, `storage/business_profile_posts/`, `storage/social_media/` and `private_storage/`. Pull, copy them back, then open one published post image and one video to check. The clean-up commit does not exist yet.

## 9. Release

Not pushed and not deployed. **The release is the tag `release-ready` (`ea02dd9`), not the latest `main`.** It contains the 15 local commits after `cb2a02b`, in the backend only. Stage 3 is a later commit and stays local. The frontend, Python workers and WordPress plugin have nothing new. In `video`, three files have uncommitted changes that are not from this work.

### Checks

| Check | After stage 2 | Release |
|---|---|---|
| Test files passing | 556 of 579 | 573 of 583 |
| Tests failing | 33 | 12 |
| Import check | 0 problems | 0 problems |
| Server start, 696 route entries, 128 models | OK | Identical |

The 10 files that still fail were all known before:

- **Setting missing in the clean test run (6):** `env`, `scrapingController.startUrlVerification`, `p1-004-orchestration`, `urlVerificationService`, `calendarQuotaPlans.live`, `socialDesignGenerationService`.
- **Unstable (3):** `calendarDurable.live` passed 7 of 8 repeats. `nPlusOneQueries.db` passed 1 of 12 on the old code and 1 of 12 on the new. `socialProduct.api` passed 3 of 12 on the old and 2 of 12 on the new.
- **Project rule (1):** `testDbGuard`, because `securityStep5.test.js` lacks one import.

**Left out of earlier runs:** eight files contain database tests that are skipped unless a separate address is set. I ran them on `cb2a02b` and on the release, with the same result: 182 of 183 pass. The one failure is a 14th out-of-date test, in `myCompetitors.db.test.js`. It sends another project's ID in the body and expects it to be ignored; since 18 December that is refused with 400. Not changed yet.

The PDF code is unchanged since the two test PDFs of stage 2, so I did not create new ones. The PDF tests pass.

### Checks after stage 3 (not in the release)

| Check | Release | After stage 3 |
|---|---|---|
| Test files passing | 573 of 583 | 571 of 583 in one run |
| Import check | 0 problems | 0 problems |
| 696 route entries and 128 models | - | Identical, in the same order |
| The 34 stage 3 tests | 34 pass | 34 pass |
| Database tests that need their own address | 182 of 183 | 182 of 183 |

The two extra failures are unstable tests, not the moves:

- `bulkActions.live`, already on the unstable list: 12 of 12 repeats pass on both versions.
- `wordPressSubmissionService.phase3c`, **new on the unstable list**. All 47 files it loads are identical in both versions. In the larger comparison it passed 34 of 36 on both. It expects one lead from repeated submissions. Probably it starts before the database has finished building the unique index that guarantees this.

### What changes in production

**A. From this release**

| Change | Effect |
|---|---|
| `GET /api/accessibility/issues` | Another user is refused. Without a project ID it answers 400 |
| `POST /api/seo/cancel-audit` | Only someone with access to the job's project |
| `POST /api/tasks`, `PATCH /api/tasks/:taskId/status` | 422 for a recommendation from another project |
| `GET /api/video/template/:slideType` | Removed. It always failed |
| Admin seed script | Needs `SYSTEM_ADMIN_SEED_PASSWORD`. It is the only new `.env` name. Set it only while running the script |
| `cleanCollections.js` | Deleted |
| 25 moved files | No effect. PDFs are saved in the same folder |

Packages, the lockfile and the database are not changed by this release.

**B. From earlier commits, only if production runs a version older than 18 December (`316f2fc`)**

These are already on GitHub, but arrive on the server with the same pull.

| Change | What to know |
|---|---|
| Node | Must be 22.12 or newer (Puppeteer needs it) |
| Mongoose 7 to 9 | Needs MongoDB server 4.4 or newer. The code was adapted in `316f2fc` |
| Puppeteer 21.11 to 26.2 | Chrome is not installed by `npm ci`. Install it at `/usr/bin/google-chrome-stable` or set `CHROME_PATH` |
| `WORKER_SHARED_SECRET` | **Required.** The same random value, 32 characters or more, in the backend, Python and video `.env`. Without it no audit or video can finish |
| `HOST` | The server now listens on `127.0.0.1` only. Set it if a proxy on another machine or container connects |
| `FRONTEND_URL`, `AUTH_ALLOWED_ORIGINS` | Requests that change data are refused from websites not listed here or in `CORS_ORIGIN` |
| `AUTH_COOKIE_DOMAIN`, `AUTH_COOKIE_SAMESITE`, `AUTH_COOKIE_SECURE` | Needed only if the frontend and API use different domains |
| `TURNSTILE_SECRET_KEY` | Optional check against robots |
| `CHROME_NO_SANDBOX` | Set to `true` only if Chrome cannot start otherwise |
| `ODITO_OUTBOUND_IPS`, `HOMEPAGE_VIDEO_AUTO`, `PLUGIN_FIX_EMAIL_ENABLED`, `WEEKLY_TASKS_AUTO_ON_AUDIT`, `WORDPRESS_SIGNED_PUSH_ENABLED`, `AUTHOR_FIX_LLM_ENABLED`, `AUTHOR_FIX_REVERIFY_SCHEDULER`, `AUTHOR_FIX_REVERIFY_BACKOFF_MS`, `WORDPRESS_ALLOW_PRIVATE_HOSTS`, `SOCIAL_AI_POSTER_SKELETON` | Optional. Each has a default |

To see which case applies, run this on the server, in the backend folder. `cb2a02b` means part A only.

```bash
git rev-parse --short HEAD; node --version; npm ls puppeteer mongoose
```

### Deploy steps

Try these on a copy of production first.

1. Make all four repositories private. **Then check that the server can still pull:** a server that pulled without signing in needs a read-only deploy key.
2. Replace the leaked keys (section 8, server checklist).
3. Approve the push. From this computer, push **only the release commit**, then its tag. Do not use a plain `git push`: it would send stage 3 too.

   ```bash
   git push origin ea02dd9:refs/heads/main
   git push origin refs/tags/release-ready
   git ls-remote origin refs/heads/main
   ```

   The last command must show a commit that starts with `ea02dd9`.
4. On the server, note the current commit. Back up the database with `mongodump`, the `.env` files and the four file folders. This release does not delete uploaded files; the later clean-up commit will.
5. For part B, set the `.env` names and install Node and Chrome.
6. Wait until no audit, video or social post is running. Stop the backend.
7. Move the server to the tag, not to whatever is newest. If `package-lock.json` changed, run `npm ci`.

   ```bash
   git fetch origin --tags
   git switch main
   git merge --ff-only release-ready
   git rev-parse --short HEAD
   ```

   The last command must show `ea02dd9`. If the merge is refused, stop: the server has changes of its own.
8. Start the backend. Restart the Python and video workers if their `.env` changed.
9. `/healthz` and `/readyz` must answer 200. Look for a `WORKER_SHARED_SECRET` or "Missing required" message in the log.
10. Do the short test: sign in, open a project, run one audit, download one PDF.
11. Watch the log for an hour for 403, 422 and 500 answers.

### Rollback

Roll back if sign-in, audits or payments fail and the cause is not clear within 15 minutes.

1. Stop the backend.
2. `git switch --detach <the commit noted in step 4>`.
3. If the lockfile differs between the two versions, run `npm ci`. Between this release and `cb2a02b` it does not.
4. Restore the old `.env` files only if step 5 changed them. Keep the new keys: the leaked ones no longer work.
5. Start the backend and check `/readyz`.

Do not restore the database for this release: it changes no data format, and a restore would lose everything saved since. Keep the dump for real damage only. When production was older than 18 December, going back to Mongoose 7 is not tested, so test it on the copy first.

### Tests on a copy of production

**Make the copy safe before starting it.** It holds real customers' access tokens, and starting it as it is could publish posts, change websites and send emails.

- Empty these collections in the copy: `googleconnections`, `socialaccounts`, `pendingmetaconnections`, `wordpressconnections`. Connect test accounts instead.
- In the copy's `.env`: use its own database, leave `RESEND_API_KEY` empty, and use Stripe **test** keys. Set `SOCIAL_SCHEDULER_ENABLED`, `WEEKLY_TASKS_SCHEDULER_ENABLED`, `WEEKLY_RECHECK_ENABLED`, `PROJECT_PURGE_ENABLED` and `AI_CAMPAIGN_AUTOMATION_ENABLED` to `false`.
- Sign-up codes and password reset need email. For those two tests only, set a Resend test key and use your own address.

| Area | Do | Must happen |
|---|---|---|
| Sign-in | Sign up, enter the code, sign out and in, reset the password, sign in with Google | Each works. A wrong password is refused, and the old password stops working |
| Projects | Create, open, edit, move to trash and restore a project. Open its address as a second user | The second user is refused |
| Audit | Run one on a small test website. Open issues, accessibility and tasks. Mark a task as done | It reaches 100% and the results open |
| Ownership | As the second user, open the first user's accessibility issues | Refused (403 or 404) |
| PDF | Download one report and one Quick Audit | Both open, with logo, charts and text |
| Video | Create one | It plays and downloads |
| Social posting | On a test Page: write, approve and design a post, then publish it. Schedule another with the scheduler on for that test only | Each appears once, on the test Page only. An unapproved post cannot be published |
| Payment (Stripe test mode) | Subscribe with Stripe's test card `4242 4242 4242 4242`, then try the declined card `4000 0000 0000 0002`. Upgrade, then cancel. Resend one webhook from the Stripe dashboard | The plan and credits change once. The declined card changes nothing. The resent webhook adds nothing |

For Stripe, set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_STARTER_PRICE_ID`, `STRIPE_PRO_PRICE_ID` and `STRIPE_PREMIUM_PRICE_ID` to test-mode values. The webhook address is `/api/subscription/webhook`.

### The CI file

**It has never run on GitHub.** `D:\Projects\Odito\.github\workflows\backend-competitors-db-tests.yml` is in a folder that is not a git repository, and none of the four repositories has a `.github` folder.

**Recommendation:** split it, because it has one job for the backend and one for the frontend, and those are separate repositories.

| Repository | File | Change |
|---|---|---|
| `odito_backend` | `.github/workflows/competitors-tests.yml` | Keep the `competitors-backend` job. Remove `odito_backend/` from every path, the `working-directory` setting and the frontend paths |
| `frontend` | `.github/workflows/competitors-tests.yml` | Keep the `competitors-frontend` job. Remove `frontend/` from every path, the `working-directory` setting and the backend paths |

In both, correct the workflow's own file name in the path list. The backend job uses only a fake sign-in key and its own MongoDB, so no GitHub secret is needed. In a private repository, runs use the account's included minutes. Later, add `node scripts/checkImports.mjs` to the backend job. Then delete the old file. The backend job would fail on its first run until the out-of-date test in `myCompetitors.db.test.js` is updated.
