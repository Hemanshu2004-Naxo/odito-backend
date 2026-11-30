# DataForSEO organic rank scans: 40101 "Internal SE Server Error"

Date: 2026-11-30. Keyword: `asg krishna eye center near me`, location_code 1007785 (Mumbai), language `en`, endpoint `serp/google/organic/live/advanced`.
Nothing is committed. The running :5000 server still has the old code until it is restarted.

## TL;DR

- **The fix is not proven to work live.** The one integration rescan after the change still got 40101 on both devices. The code is faster, honest and better instrumented; it is not yet more successful.
- **The cause is upstream, at DataForSEO.** For this one local brand query, DataForSEO fails to fetch Google result pages beyond page 1. This is not about our account, the location, parallel calls or the `advanced` endpoint: the control keyword "eye hospital mumbai" works at depth 100 with the same credentials and location.
- **Page 1 almost always works.** Requests that need pages 2+ fail intermittently: 6 of 8 failed with 40101, and one more returned 40106 with page 1 only. Failed requests are free but slow (14–45 s each). Re-sending the same params 3 times made each device wait about 75–100 s for the same failure.
- **The change.** The retry now asks for less each time instead of repeating itself: depth 100 → 30 → 10 (with GPS coordinates when known) → the Standard queue. Branded and "near me" keywords start at depth 10, then 10 with coordinates, then Standard (update 2; it was 30 before).
  - Each scan record now stores the effective params: method, depth actually checked, location mode, step, attempts and cost.
  - A rank kept through a failure is flagged `rank_stale`.
  - The SERP call sits behind a provider interface.
- **The integration run in detail.** It used the plan as it stood then (30 → 10 + coordinates): 2 requests per device, 42 s total for desktop + mobile + Maps instead of about 75 s or more per device. The stored mobile #1 was kept and marked stale, with its date. I then added a depth-10 step using location_code to the "near me" plan, because that is the request that succeeded in the diagnosis. That final plan has unit-test coverage but **no live run** (it would need a second real rescan, which was not in the allowed budget).

## Update 3 (2026-11-30, evening): Standard-first scans, after DataForSEO support's reply

**Status: code and tests done. The two real rescans were NOT run yet (usage limit). The :5000 server must be restarted first: its old worker code shares the `serp_standard_tasks` collection and would submit new tasks with the old rules.**

**Costs** (https://dataforseo.com/pricing/serp/google-organic-serp-api), per SERP page of up to 10 results:

| Method | Cost per page | Typical turnaround |
|---|---|---|
| Standard, normal priority | $0.0006 | about 5 min average, 45 min target |
| Standard, high priority (`priority: 2`) | $0.0012 | up to 1 min average |
| Live | $0.002 | up to 6 s average |

Deeper requests are billed per page of 10. A Rescan now buys high-priority Standard **and** one Live request: at depth 10 that is $0.0012 + $0.002 = $0.0032 per device, even when Live succeeds.

**Flow:**
- **Rescan and Add keyword:** a high-priority Standard task is posted, and ONE Live request at the configured depth goes out at the same time.
  - If Live answers, its result is used. The Standard task keeps running (it was already bought) but is unsubscribed from the row, so it never overwrites it.
  - If Live fails (40101 or anything else), nothing steps down: the device is saved as `pending` (rank fields untouched, `pending_task_id`, `pending_since`) and the UI shows "Checking…".
- **Background scans:** normal-priority Standard only. No background or scheduled organic scan exists yet.
- **Exceptions (your choice):** onboarding `check-ranking` and the keyword-research ranking API keep Live with the step-down, because they have no saved keyword row to deliver to.
- **Kill switch:** `DATAFORSEO_SERP_STANDARD_FIRST=false` restores the previous Live flow.
- **Standard retry policy:** after 40101 / 40103 / 5xxxx, the task is resubmitted after 60 s (±10%), at most 2 more times. Only then does the depth step down 100 → 30 → 10, one submission each (`DATAFORSEO_SERP_STANDARD_STEP_DOWN=false` disables this). "Near me" and branded keywords are already at 10, so they have no step-down.
- **Polling:**
  - `tasks_ready` from 5 s, plus a direct `task_get` every 15–20 s from 15 s after posting.
  - A high-priority task times out after 10 min; normal priority keeps 90 min.
  - Pingback is used only when `DATAFORSEO_SERP_PINGBACK_BASE_URL` and `DATAFORSEO_SERP_PINGBACK_SECRET` are set. They are not in `.env`, and a dev machine isn't reachable from DataForSEO, so it polls.
- **Restart safety:** pending tasks and the keyword rows waiting for them (`subscribers`) are stored on `serp_standard_tasks`. The worker's new `deliverDue` step writes each ended task to its rows with `deliveryPending` kept in MongoDB, so a restart resumes and never loses a delivery. An identical active request joins the running task (`reused=active`), adds itself as a subscriber, and raises a not-yet-submitted task to priority 2. The worker now ticks every 2 s regardless of `DATAFORSEO_SERP_MODE`.
- **Devices are independent:** each device's task is delivered to that device only (`mergeSingleKeywordRescan({ onlyDevice })`); Maps and the other device are untouched.
- **Socket:** `keyword:rank_updated` is emitted to the `project-<id>` room. The keyword table refetches on it, and also every 20 s while a device is "Checking…" in case an event was missed. A pending mark older than 15 min is ignored by the UI.
- **Logs:** a still-running Standard task is now classified `pending`, not `provider_permanent`.

**Files:**
- New:
  - `src/modules/ranking/standard/standardFirstScan.js`
  - `src/modules/ranking/standard/serpStandardDelivery.js`
  - `src/modules/ranking/standard/standardFirst.test.js` (9 tests)
  - `frontend/hooks/useKeywordRankLive.js`
- Changed:
  - Standard module: model, core, config, service, worker.
  - `deviceSerpScan.js`, `dataForSeoRetry.js`, `rankingHistoryService.js`.
  - `SeoRankingCurrent.js`: additive `pending_task_id` and `pending_since`.
  - `seoOnboardingController.js`: rescan and Add keyword only, with your OK.
  - `frontend/.../UserAddedKeywords.jsx`: "Checking…" plus the hook.
  - Tests updated for intended changes: `serpStandard.core.test.js` (flat polling), `serpStandard.db.test.js` (step-down; `stepDown: false` in 2 final-failure cases).
- `DataForSeoService.js` was approved but needed no change.

**Tests:**
- New: `standardFirst.test.js` 9 of 9 pass. It covers posted → pending → ready → delivered with the socket event, the 60 s retries (fake `Date` timers) then 100 → 30 → 10 → failed with the rank kept and stale, restart resume, joining an active task, live success not overwritten, desktop saved while mobile is pending, and `pending` classification.
- Ranking area: 347 of 348; the 1 failure is the known breaker flake.
- Frontend keyword tests: 5 of 5 files pass.
- The full backend suite was not rerun after these changes.

**Real runs (2026-11-30, 10:42–10:56 UTC, dev DB, `scripts/integration-rescan-serp.js`; the :5000 server was stopped, so the script ran the Standard worker itself):**
- "asg krishna eye center near me" was a **Rescan**.
- "top ai company in nashik" was only tracked misspelled ("compaany"), so a Rescan would have returned 404. It ran as **Add keyword** (`manual_add`, the same Standard-first path). This added the correctly spelled keyword to the wowinfotech dev project; the misspelled one was left alone.

| Keyword | Device | Method that answered | Time to result (from click) | Live attempt | Standard submissions | Result | Cost as posted |
|---|---|---|---|---|---|---|---|
| asg krishna eye center near me (depth 10) | mobile | **Live** fast path | **2.8 s** | 20000, 2.7 s | 2 (the task kept running, not delivered to the row) | not in top 9 | $0.002 Live + $0.0024 Standard |
| asg krishna eye center near me (depth 10) | desktop | **Standard** (priority 2) | **3 min 24 s** | 40101 after 16.6 s → pending | 2: the 1st failed, resubmitted after 60 s, the 2nd answered in 33 s | not in top 8 | $0 Live + $0.0024 Standard |
| top ai company in nashik (depth 100) | desktop | **Standard** (priority 2) | **2 min 54 s** | 40101 after 15.0 s → pending | 1, which took 172 s in the high-priority queue | 40106 partial: 76 of 100 returned, site not in them (`not_found_partial`) | $0 Live + $0.012 Standard |
| top ai company in nashik (depth 100) | mobile | **Standard** (priority 2) after the step-down | **10 min 12 s** | 40101 after 23.2 s → pending | 4: three at depth 100 failed, 60 s apart; stepped down to 30; the 4th answered in 34 s | **#6** (27 results returned) | $0 Live + $0.0396 Standard |

What this shows:
- **Nothing showed "Scan Error".** Every device either answered on the Live fast path or went "Checking…" and was answered by Standard. Each answer was delivered to its row on its own: desktop arrived 7 minutes before mobile on the Nashik keyword.
- **The 60 s retry worked as designed.** Asg desktop needed 2 submissions, Nashik mobile 4.
- **The step-down produced the only result for Nashik mobile.** Depth 100 failed three times on Standard too; depth 30 found the site at #6.
- **High priority is not always fast here.** It ranged from 15 s to 172 s per submission. With 60 s retries, a device can take about 10 min, which is close to the UI's 15-minute "Checking…" limit.
- **Live succeeded for 1 of 4 devices this time**, with 40101 on the rest.

**Cost: what we can and can't confirm.** "Cost as posted" is the task_post cost DataForSEO reported at submission:
- $0.0012 per page × 10 pages at depth 100.
- So Nashik mobile's three failed depth-100 submissions were billed $0.036 at posting.

Support says failed 40101 tasks are not charged. If they are refunded, the real cost is:
- Nashik mobile: $0.0036 (the depth-30 task).
- Asg desktop: $0.0012.

Not verified: nobody checked the DataForSEO balance or the transaction history.

For comparison, the morning's Live-only flow cost $0 per failed scan, but always ended in "Scan Error".

**Not done / open:**
- The full backend suite was not rerun after update 3 (only the ranking area: 347 of 348, the breaker flake).
- No browser check of "Checking…" or the socket refresh: the frontend dev server was not running.
- Restart the :5000 backend before using the app, so its worker has the new code.

Task ids for DataForSEO support (Standard, all 40101 before success):
- Nashik mobile: 11301045-2891-0066-0000-647e2e0b70f3, 11301049-…-688421bc17ae, 11301052-…-7ec8fbb59f4d (the depth-30 task that succeeded: 11301055-…-2d28c88cfda6).
- Asg: 11301042-2891-0066-0000-fc63e56650d3 (desktop) and 11301042-…-7a40f0a0bd94 (mobile).
- Live 40101s: 11301042-2891-0139-0000-c796be67f436, 11301045-…-3901c088e531, 11301045-…-d89e8aff632a.

## Update 2 (2026-11-30, afternoon): stored mobile #1, partial results, depth 10, frontend

**The stored mobile #1 is a real organic match, not a local-pack leak.**
- **Which scan wrote it.** A `manual_rescan` at 05:32:57 UTC, mobile, depth 100. It returned about 94 organic results (`tracked_depth` 94).
- **What it matched.** Four organic results that Google displayed as `krishnaeyecentre.com`: `rank_group` 1 (`rank_absolute` 4, just after 2 local-pack slots and an AI overview), 8, 15 and 25. All four are masked `google.com/goto` links, matched through their breadcrumb (the host Google prints above the result). The history row at 05:32:57.092 shows the same four URLs. Desktop in the same run found the site nowhere.
- **The parser never counted non-organic items as organic rank.** `calculateSerpRankings` only ranks items with `type === 'organic'`. Local-pack elements feed the separate `local_pack_rank`; Maps, knowledge graph, AI overview, featured snippet and people-also-ask are ignored. The first committed version of the parser had the same type gate, so no stored rank in this codebase can have come from a local pack.
- **What can't be proven.** Mobile responses were never logged item by item (only desktop was), and no raw response was kept. So whether Google really showed the site at mobile #1 at 05:32 cannot be checked now. Today's mobile page 1 (diagnosis #6) and desktop top 48 (#4) don't contain it. The likeliest explanation is a volatile mobile SERP. The 2 directory listings titled "ASG Krishna Eye Centre" (magicpin) are read as magicpin, not as the site.
- **Changed:**
  - Mobile results are now logged item by item like desktop (`[DATAFORSEO_ORGANIC_ITEM] device=mobile ...`), so a future disputed rank can be traced.
  - A regression test puts the site in a local pack (×2), Maps, knowledge graph, AI-overview references, a featured snippet and people-also-ask, but in no organic result. It expects organic rank null and `ranking_urls` empty.
- **Other keywords to look at.** In the dev DB (production was not read), no stored rank lacks organic URL evidence, and none rests on a low-confidence brand-name match. These real projects have desktop and mobile disagreeing (one device ranked, the other not, or 10+ positions apart). That is not proof of a wrong rank, but worth a fresh scan:

| Project | Domain | Keyword | Desktop | Mobile | Mobile match basis |
|---|---|---|---|---|---|
| 6ac4bf78867ae9b647ec8478 | krishnaeyecentre.com | asg krishna eye center near me | – | 1 (stale) | breadcrumb |
| 6a9bfc3abbc4bff6fe3aa1fa | drushtieye.com | best eye hospital near me | 26 | – | – |
| 6aeafa2843d824f10634b62e | wowinfotech.com | best software company near me | 5 (breadcrumb) | – (not found) | – |
| 6aeafa2843d824f10634b62e | wowinfotech.com | top ai compaany in nashik | – | 37 | domain |
| 6aeafa2843d824f10634b62e | wowinfotech.com | all software company in nashik | 29 | 10 | breadcrumb |

  The dev DB also holds about 68 test-fixture leftovers (`kw` on `site.com` / `krishnaeyecentre.com`) written by older tests that used `odito_dev` directly; they were left untouched.

**40106 partial is a successful scan.**
- With the site found it is stored as `partial_success`; without it, as `not_found_partial`. Both are completed checks: `error` stays null, `rank_stale` is false, and `last_successful_scan_at` advances. Only a 40106 with no organic items at all is a scan_error.
- New field `depth_reached` (= the deepest organic position returned), stored next to `requested_depth`.
- New end-to-end test: a 40106 with 9 results is saved as `partial_success` (#3) on desktop and `not_found_partial` on mobile, with `depth_reached` 9 and `requested_depth` 100, and no error.

**Depth for branded / "near me" keywords is now 10.** The plan is 10 → 10 with coordinates (when the verified business location is known) → Standard (only when a worker runs). Generic keywords keep 100 → 30 → 10.
- "Branded" = the keyword contains a distinctive word of the business name. Generic category and legal words ("eye", "centre", "hospital", "pvt", ...) are ignored, as are words under 3 letters and domain words ("com"). So "asg krishna eye centre" is branded; "eye hospital mumbai" is not.
- Override with `DATAFORSEO_SERP_LOCAL_DEPTH`. The brand name comes from the same match context as the parser: the verified business name, else the project name.

**Frontend (`frontend/components/dashboard/keywords/components/UserAddedKeywords.jsx`, which had no uncommitted changes):**
- A rank kept through a failed scan shows as a grey "Last known #N · Nov 30" label instead of the coloured rank badge, on desktop and mobile. Desktop's status column then shows "Scan Error" instead of "Page 1". It reads `scan.rank_stale` and `last_successful_scan_at`; older records without the flag fall back to "scan failed and a rank is stored".
- "checked top N" appears under a rank when `depth_reached` is below the tracked depth (`scan_params.configured_depth`, else `requested_depth`).
- **Expanded detail panel** (`TrackedKeywordDetails.jsx` / `mapTrackedKeywordDetails.js`; these hold uncommitted work, and the change was made with your approval):
  - A retained position now reads "Last known #N · Nov 30" in grey, in the device card and in the summary facts (desktop/mobile position). The explanation "Previous position retained…" is unchanged.
  - A ranked position checked to fewer positions than tracked gets a "checked top N" line.
  - This is frontend-only, from fields the details endpoint already sends: `status`, `position`, `lastVerifiedAt`, `deepestOrganicRank`, `requestedDepth`. It also reads `rankStale`, `depthReached` and `configuredDepth` if the endpoint starts sending them. `trackedKeywordDetailsService.js` (also uncommitted work) was not touched. Until it sends `configuredDepth`, a stepped-down check is compared with the depth it asked for (so a depth-10 step-down that returned 8 shows "checked top 8", not "checked top 8 of 100").
  - 1 new panel test; keyword tests 73 of 73 pass; ESLint is clean on these files.

**Tests (update 2):**
- Backend `serpStepDown.test.js`: 23 of 23 pass.
- Backend ranking area: 338 of 339 pass; the 1 failure is the known serpStandard breaker timing flake.
- Frontend keyword tests (`vitest run components/dashboard/keywords`): 72 of 72 pass.
- ESLint on the changed frontend files: 3 errors, all pre-existing, on line 697 (unescaped quotes in the delete dialog's text; not touched).
- Full frontend suite (`vitest run`): 284 of 289 files pass. The 5 failing files are `pdf/src/reportPages.test.jsx`, `app/onpage/.../VerificationHistoryPanel.test.jsx`, `components/dashboard/competitors/Competitors.test.jsx`, `components/dashboard/issues/IssueDetailView.unified.test.jsx` and `components/dashboard/shared/aiQuestions.test.jsx`. None of them imports the keyword table, and they sit in areas with uncommitted work from outside this task, so they are not caused by this change.

**Live rescan after the restart (2026-11-30 09:03 UTC, one rescan, `scripts/integration-rescan-serp.js`, real `rescanKeyword()` path, dev DB):**

| Device | Plan | Request that answered | Task status | Time | Organic returned | Result | Cost | Task id |
|---|---|---|---|---|---|---|---|---|
| desktop | 10 code → 10 coordinate | step 1 (depth 10, location_code) | 20000 | 4.3 s | 8 (coverage full) | **#1** (krishnaeyecentre.com, breadcrumb match, high confidence; the contact page also at #8) | $0.002 | 11300902-2891-0139-0000-1741aac11a41 |
| mobile | 10 code → 10 coordinate | step 1 (depth 10, location_code) | 20000 | 14.8 s | 9 (coverage full) | not found in top 9 (all directories: magicpin, justdial, instagram, hospitalnear, hexahealth) | $0.002 | 11300902-2891-0139-0000-1de5712f0b82 |
| Maps | – | – | ok | – | – | #2 | – | – |

- **Both devices succeeded on the first request.** There were no 40101s and no step-down was needed. The whole rescan took 15 s for $0.004. The 3 morning attempts (depth 100/30) all failed with 40101 after about 42–100 s per device.
- **Stored:**
  - Desktop: `success`, current_rank 1, `rank_stale` false, `requested_depth` 10, `scan_params` {live_advanced, depth 10, configured 10, code, step 1, attempts 1, cost 0.002}.
  - Mobile: `not_found`, current_rank null (the 05:32 "#1" was replaced by a completed check), `rank_stale` false.
  - The table now shows desktop #1, and mobile as "Not in top 9".
- **The new mobile item log shows the SERP moving.** At 09:03 the site was organic #1 on **desktop**, while at 05:32 it was #1 on **mobile** and absent on desktop. Both were real organic results under the site's own breadcrumb. This supports the earlier explanation for the mobile #1 (a volatile SERP, not a parser fault).
- **One run is not a success rate.** Page-1-only requests for this keyword have now succeeded 4 times in 5 (diagnosis #1, #6's page 1, and both devices here); the integration run's depth-10 coordinate requests failed twice. The trade-off is that the check now only covers the top 10 for this keyword (shown as "checked top N" when it reaches less than the tracked depth).

## 1. Root cause: what the evidence shows

### Phase 1: how the scan worked before the fix

**Request** (`DataForSeoService.getSerpOrganic` → `buildSerpOrganicPayload`). Every request sent `keyword`, `location_code`, `language_code`, `depth` (env `DATAFORSEO_SERP_DEPTH`, set to 100 in `.env`), `device` and `os` (windows / android). Timeout 90 s. Live mode unless `DATAFORSEO_SERP_MODE=standard` (it is unset). Concurrency was capped by `DATAFORSEO_SERP_MAX_CONCURRENT` (default 6).

**Retries.** `post()` made up to 3 attempts with **identical params**. A 40101 counts as transient, so there was exponential backoff with jitter (4 s base) between attempts. In addition, `scanDeviceSerp` re-requested once when a 40106 partial did not contain the site. 40102 and 40106 are accepted as completed tasks, never resubmitted.

**Devices.** Desktop and mobile ran in parallel (`Promise.all` in `scanKeywordDevices`), also in parallel with Maps. The onboarding check runs 5 keywords in parallel.

**Parsing** (`RankingParserService.parseOrganic` → `calculateSerpRankings`):
- The rank is the `rank_group` of the best matching item with `type: 'organic'`.
- Masked `google.com/goto` results are resolved through their breadcrumb.
- `tracked_depth` is the deepest organic `rank_group` returned. That is where **"Not in top 8"** comes from: a depth-10 SERP held 11 items, but the local pack and AI overview took 3 of them, leaving 8 organic.

**Unreadable** is `unresolvedOrganic + matchedWithoutRank`: organic results that are Google redirects with no readable destination, plus matches without a usable rank. If any exist, a miss is reported as `not_ranked_uncertain` ("Not in top N (X unreadable)").

**Partial results** were parsed correctly. A 40106 with the site found is `partial_success`; without the site it is `not_ranked_partial`; with nothing usable it is a scan_error.

**One coverage bug, now fixed.** A complete task whose organic count was below the depth was marked `short` even when SERP features had filled the remaining slots (depth 10 → 11 items, 8 organic; depth 50 → 51 items, 48 organic). The depth *was* read, so this is now counted as full coverage.

**Scheduler.** No scheduler runs organic rank scans. The weekly recheck runs verification only. Every organic scan today is user-initiated: onboarding `check-ranking`, Add keyword, Rescan, and the keyword-research ranking API.

### Phase 2: real calls (`scripts/diagnose-serp.js`, 18 of the 20-call budget, total $0.042, raw data in `scripts/diagnose-output.json`)

| # | Request | Device | Task status | Time | Items / organic | Cost | Task id |
|---|---|---|---|---|---|---|---|
| 1 | live/advanced depth 10, location_code | desktop | **20000** | 1.6 s | 11 / 8 | $0.002 | 11300724-2891-0139-0000-62589faf4e81 |
| 2 | live/advanced depth 20 | desktop | 40101 | 13.9 s | 0 | $0 | 11300724-2891-0139-0000-cd0d69a1cf47 |
| 3 | live/advanced depth 30 | desktop | 40101 | 32.3 s | 0 | $0 | 11300724-2891-0139-0000-05c2b13283c3 |
| 4 | live/advanced depth 50 | desktop | **20000** | 9.3 s | 51 / 48 | $0.010 | 11300725-2891-0139-0000-d11ab444d1fa |
| 5 | live/advanced depth 100 (sequential, 1st) | desktop | 40101 | 35.1 s | 0 | $0 | 11300725-2891-0139-0000-ec1076137ef5 |
| 6 | live/advanced depth 100 (sequential, 2nd) | mobile | 40106 partial | 29.3 s | 13 / 9 (page 1 only) | $0.002 | 11300726-2891-0139-0000-0d75d360bdb7 |
| 7 | live/advanced depth 100 (parallel) | desktop | 40101 | 15.9 s | 0 | $0 | 11300726-2891-0139-0000-a07dfc13ac01 |
| 8 | live/advanced depth 100 (parallel) | mobile | 40101 | 44.7 s | 0 | $0 | 11300726-2891-0139-0000-fc27a2de9e61 |
| 9 | live/advanced depth 20, location_coordinate 19.0,72.84,2000 | desktop | **20000** | 11.2 s | 22 / 18 | $0.004 | 11300727-2891-0139-0000-038b2a4ed90d |
| 10 | live/**regular** depth 20 | desktop | 40101 | 35.7 s | 0 | $0 | 11300727-2891-0121-0000-9afe204618cc |
| 11 | **Control** "eye hospital mumbai", depth 100 | desktop | **20000** | 12.4 s | 93 / 82 | $0.018 | 11300728-2891-0139-0000-2d0f520b13e0 |
| 12 | Standard task_post, depth 100 | desktop | 20100 created | 0.2 s | – | $0.006 | 11300728-2891-0066-0000-03a7fcce427c |
| 13–17 | task_get/advanced polls at 46, 77, 108, 139, 169 s | | 40602 in queue | | | $0 | same |
| 18 | task_get about 4 min after posting | | 40602 in queue | | | $0 | same |

What this proves, and what it does not:
- **Keyword-specific, not account or location.** Same credentials and location: the control keyword worked at depth 100. Maps worked too, both in the diagnosis and in the integration run.
- **Page 1 always comes back.** It did in all 3 requests where a result came back at all (#1, #6, #9). Requests needing pages 2+ failed 6 times out of 8 (#2, #3, #5, #7, #8, #10); #4 (depth 50) and #9 (coordinates, depth 20) succeeded. **It is intermittent, not a hard depth limit**: depth 50 worked while depth 20 and 30 failed.
- **Parallel calls do not cause it.** The depth-100 pair failed in parallel, and also when sent one after the other: mobile got 40106 that time. Desktop and mobile therefore **stay parallel**.
- **The `advanced` endpoint does not cause it.** live/regular failed the same way.
- **Coordinates are not proven to help.** 1 success out of 1 in the diagnosis, 0 out of 2 in the integration run.
- **Standard is slow here.** The task was still queued after about 4 minutes. Its result is **unknown**, so Standard is not proven to avoid 40101.
- **Failed tasks cost $0.** The cost of the old behaviour was time, not money.
- **The site is not in organic page 1 for this keyword at all.** All page-1 results are directories (magicpin, justdial, instagram, hexahealth) and the ASG corporate site. The business ranks in the local pack (#1/#2) and in Maps (#2). The parser resolved every masked result through its breadcrumb and found no `krishnaeyecentre.com` URL.

  The stored **mobile #1** in the dev database dates from 05:32 today and is not reproduced by any response captured here. Its origin was not traced: it could be a brand-name low-confidence match or a genuine #1 at that moment. Worth checking before anyone trusts that number.

## 2. What changed (file by file)

- `src/modules/ranking/services/serpStepDown.js` (new): plan builder (never two identical requests), step-down loop (moves on only after a transient failure), "near me" depth rule (`DATAFORSEO_SERP_LOCAL_DEPTH`, default 30), `location_coordinate` formatting, effective-params record.
- `src/modules/ranking/services/serpProvider.js` (new): the `getOrganic(keyword, device, location, options)` interface, with DataForSEO as the only provider and a swap hook for a future backup.
- `src/modules/ranking/services/DataForSeoService.js`:
  - `getSerpOrganic` runs the step-down plan, one request per step instead of `post()`'s 3 identical retries.
  - `serpPathFor`: manual Rescan → Live, `background` → Standard, anything else → `DATAFORSEO_SERP_MODE`.
  - Adds the Standard step only when Mongo and a Standard worker are up.
  - Attaches `dfsScanParams`.
  - `buildSerpOrganicPayload` takes depth and coordinate.
  - The uncommitted Claude LLM endpoint additions in this file were left untouched.
- `src/modules/ranking/services/deviceSerpScan.js`: the default fetcher goes through the provider interface; `scan_params` is carried on every device result; the single 40106 partial retry is now **one** request (`maxSteps: 1`), not a second plan.
- `src/modules/ranking/services/serpResponseOutcome.js`: coverage counts all SERP items against the depth (bug above).
- `src/modules/ranking/standard/serpStandardFetcher.js`: accepts the depth to request (it previously always used the global depth).
- `src/modules/ranking/standard/serpStandardWorker.js`: `isStandardWorkerActive()`, so no task is queued that no worker will collect.
- `src/services/rankingHistoryService.js`: `nextChannelScan` writes `rank_stale` (true when a failed scan keeps a rank) and `scan_params`; `guardShortCoverage` keeps a previous rank deeper than a stepped-down scan looked (an unverified scan_error, never a false "not found"); desktop and mobile pass `scan_params` through.
- `src/modules/app_user/model/SeoRankingCurrent.js`: **schema, additive only.** Channel scan (`desktop_scan`, `mobile.scan`, and `maps_scan` through the shared fields) gains `rank_stale: Boolean` and `scan_params { method, depth, configured_depth, location_mode, step, attempts, cost }`. No migration and no existing field changed; existing documents simply lack the fields until their next scan.
- `src/modules/app_user/controller/seoOnboardingController.js`:
  - `processKeyword` takes a scan context: trigger, plus the verified business lat/lng as the coordinate.
  - Rescan passes `trigger: 'manual_rescan'`.
  - Rescan, Add keyword and save-ranking pass `scan_params` through.
- Tests:
  - `serpStepDown.test.js` (new, 20 tests).
  - `DataForSeoService.partialResults.test.js`: pins `DATAFORSEO_SERP_LOCAL_DEPTH=100` so those cases keep testing the depth-100 plan.
  - `serpProductionRegression.test.js`: a 40106 on the 3rd step now records requested_depth 10, not 100.
  - `rankingHistoryService.scanState.test.js`: expects `rank_stale: false`.
- Scripts: `scripts/diagnose-serp.js` and `scripts/diagnose-output.json` (Phase 2), plus `scripts/integration-rescan-serp.js` (Phase 4). Both refuse a production `MONGO_URI`.

New environment variables (all optional):

| Variable | Default | Effect |
|---|---|---|
| `DATAFORSEO_SERP_LOCAL_DEPTH` | 30 | First-request depth for "near me" keywords |
| `DATAFORSEO_SERP_COORDINATE_STEP` | on | `false` turns off the coordinate step |
| `DATAFORSEO_SERP_STEPDOWN_STANDARD` | on | `false` turns off the final Standard step |
| `DATAFORSEO_SERP_STEPDOWN_STANDARD_WAIT_MS` | about 0 | How long an interactive caller waits for that Standard task |

`DATAFORSEO_MAX_ATTEMPTS` still caps the number of Live steps.

## 3. Test results

- **New unit tests**: `serpStepDown.test.js`, 20 of 20 pass. DataForSEO is mocked, and the persistence case uses a throwaway Mongo database that is dropped afterwards. They cover:
  - success
  - 40101 then success on a step-down (asserting the retry asks for less)
  - 40101 ×2 then depth 10 with coordinates (`location_code` replaced)
  - 50401 and an HTTP timeout
  - every step failing: error details, and on Mongo the rank preserved with `rank_stale: true` and `last_successful_scan_at` unchanged on both devices
  - a 40106 with 8 results
  - an 8-organic / 11-item complete SERP counted as full coverage
  - a stepped-down scan not clearing a deeper previous rank
  - unreadable (opaque redirect) results
  - the provider interface and path selection
  - Standard polling, success and timeout
- **Ranking area** (ranking module, rankingHistoryService, serp tests, keyword_research, location guard), run one file at a time: 335 of 336 pass; before the change it was 316 of 316. The 1 failure is `serpStandard.db.test.js` 22/23 (circuit breaker). That test only exercises the Standard service against a 120 ms breaker window, imports nothing changed in its path, and fails alone too. It is the pre-existing "serpStandard breaker" failure.
- **Full backend suite** (`src/**` + `scripts/**`, concurrency 2): 7461 tests, **7452 pass, 8 fail, 1 skipped**. Of the 8:
  - 3 are the known pre-existing failures: calendarDurable D10, calendarQuotaInFlight #1, serpStandard breaker.
  - 5 more (calendarQuota.live #120, chainingEngine p3-002, 3 urlVerificationService cases) **pass when their files run alone** (15/15, 4/4, 54/54) and import none of the changed modules, so they are parallel-load flakes.

  The full run happened just before the last plan tweak, which touched only `serpStepDown.js` and its test; both were re-run afterwards.
- **Lint / typecheck**: the backend has none configured (no eslint config, no TypeScript, `npm test` is a placeholder). Instead: `node --check` on the edited files, and an import smoke test of the onboarding routes (passes).
- **Integration** (`node scripts/integration-rescan-serp.js 6ac4bf78867ae9b647ec8478 "asg krishna eye center near me"`): one real rescan through `rescanKeyword()`, against the local `odito_dev` database. Key log lines:

```
[DATAFORSEO_ORGANIC_REQUEST] ... device=desktop | depth=30 | trigger=manual_rescan | plan=live:30:code>live:10:coordinate
[DATAFORSEO_ATTEMPT] {"device":"mobile","depth":30,"locationMode":"code","step":1,"outcome":"provider_transient","willStepDown":true,"providerCode":40101,"taskId":"11300745-2891-0139-0000-417935f1fb16","durationMs":16368}
[DATAFORSEO_ATTEMPT] {"device":"desktop","depth":30,"locationMode":"code","step":1,"outcome":"provider_transient","willStepDown":true,"providerCode":40101,"taskId":"11300745-2891-0139-0000-1822d5d7d5be","durationMs":17281}
[DATAFORSEO_ATTEMPT] {"device":"desktop","depth":10,"locationMode":"coordinate","step":2,"outcome":"provider_transient","providerCode":40101,"taskId":"11300746-2891-0139-0000-99ff611fd763","durationMs":18637}
[DATAFORSEO_ATTEMPT] {"device":"mobile","depth":10,"locationMode":"coordinate","step":2,"outcome":"provider_transient","providerCode":40101,"taskId":"11300746-2891-0139-0000-37db5fc2086d","durationMs":24536}
[MAPS_SAVE] maps_rank=2
[INTEGRATION] http=200 | success=true | totalMs=42078
[INTEGRATION] desktop current_rank=null | desktop_scan={"status":"scan_error","rank_stale":false,"last_successful_scan_at":"2026-11-30T05:32:40.779Z","scan_params":{"method":"live_advanced","depth":10,"configured_depth":30,"location_mode":"coordinate","step":2,"attempts":2,"cost":0}}
[INTEGRATION] mobile current_rank=1 | mobile.scan={"status":"scan_error","current_rank":1,"rank_stale":true,"last_successful_scan_at":"2026-11-30T05:32:57.041Z","scan_params":{...same...}}
```

  Result: **organic still failed (40101 on both steps, both devices)**; Maps succeeded (#2). The rank was preserved and marked stale. The Standard step was not in that plan: the script does not start a Standard worker, which is the intended gating. After this run, the "near me" plan became 30 → 10 (location_code) → 10 (coordinates); that version was **not** run live.

## 4. Before vs after

| | Before | After (measured) |
|---|---|---|
| Organic requests per device on a persistent 40101 | 3, identical | 2–3, each one shallower; Standard queued last when a worker runs |
| Time per failed scan | about 75–100 s per device (3 × 14–45 s plus backoff) | 42 s for desktop + mobile + Maps in parallel (2 steps) |
| Success rate, this keyword | 0% | 0% in the one integration run (n = 2 devices). The diagnosis suggests page-1 requests succeed often, so the depth-10 step should help, but **this is not measured live** |
| Cost per scan | $0 on failure; $0.002/page on success (about $0.018 at depth 100 when it works) | $0 on failure; $0.002 at depth 10, about $0.006 at depth 30 |
| What the UI can know | "Scan Error" beside a fresh-looking #1 | `rank_stale: true` + `last_successful_scan_at` ("Last known #1 · <date>"), plus the actual depth checked (`requested_depth` / `scan_params.depth`) |

## 5. Remaining risks and what could not be verified

- **Live success after the fix is unproven.** The final plan (with depth-10 location_code) was never run live. The 40101 is upstream and intermittent; on a bad day every step can fail.
- **The frontend does not read `rank_stale` or `scan_params` yet.** The frontend branch has the user's own uncommitted work and was not touched. Until it reads these fields, the page still shows the kept #1 beside "Scan Error".
- **Standard queue.** Its outcome for this keyword is unknown: the task was still queued at about 4 minutes. For interactive scans the final step only queues the task; its result is reused by an identical request within the reuse window (`DATAFORSEO_SERP_STANDARD_REUSE_MS`, 30 min) only if that request also reaches the Standard step. Background scans go to Standard directly, but **no background or scheduled organic scan exists today**, so `trigger: 'background'` has no caller yet.
- **The coordinate step changes location semantics.** It is a point near the business (2 km radius), not the city-level location. A rank from that step is a point-based rank; `scan_params.location_mode` records it.
- **A stepped-down scan is shallower.** "Not found" then means "not in the top 10/30". Previous ranks deeper than the checked range are kept as an unverified scan_error, never cleared.
- **"Near me" now defaults to depth 30.** Not-found results for those keywords cover the top 30 only (configurable). The evidence that depth 30 by itself avoids 40101 is weak: depth 30 failed once.
- **Onboarding `check-ranking`.** `scan_params` only survives if the frontend echoes it back to save-ranking. It currently does not, so onboarding records won't have it.
- **The stored mobile #1 is unexplained** (section 1).
- **Unchanged and pre-existing:** the 40106 fixture shape was never captured live before; this diagnosis captured one, in #6 of `diagnose-output.json`.

## 6. Recommended next steps

1. **Restart the :5000 backend** (it does not hot-reload), then rescan this keyword once more to measure the final plan live.
2. **Frontend:** when `scan.status === 'scan_error' && scan.rank_stale`, show "Last known #N · <last_successful_scan_at>". Show "checked top `scan.requested_depth`" when `scan_params.depth < scan_params.configured_depth`.
3. **Send DataForSEO support:**
   - Failing task ids: 11300724-2891-0139-0000-cd0d69a1cf47, -05c2b13283c3, 11300725-2891-0139-0000-ec1076137ef5, 11300726-2891-0139-0000-a07dfc13ac01, -fc27a2de9e61, 11300727-2891-0121-0000-9afe204618cc (live/regular), and the integration ids 11300745-2891-0139-0000-417935f1fb16, -1822d5d7d5be, 11300746-2891-0139-0000-99ff611fd763, -37db5fc2086d.
   - The original ids from the report: 11300716-2891-0139-0000-e4a46dbadc06 and -baeb1b636c2f.
   - The partial one: 11300726-2891-0139-0000-0d75d360bdb7.
   - The Standard task still queued: 11300728-2891-0066-0000-03a7fcce427c.
   - What to tell them: same keyword and location, page 1 is retrieved, pages 2+ fail with 40101 for this keyword only; the control keyword works at depth 100. Ask whether Google is serving a captcha or blocked page to their crawler for page 2 of this query, and whether `priority: 2` or a different `se_domain` helps.
4. **Backup provider:** worth adding behind `serpProvider.js` (SerpApi or Serper) **only for depth > 10 after DataForSEO steps fail**, if support cannot fix it. It was not implemented, as asked.
5. **If organic scans are ever scheduled**, call `processKeyword(..., { trigger: 'background' })` so they use the cheaper Standard queue.
