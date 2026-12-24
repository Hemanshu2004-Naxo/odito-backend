/**
 * Shared steps of the Author & Schema Auto-Fix used by the task routes and the AI Agent:
 *   ensureFixTask     the Task for (project, issue, page): the same one the issue page creates ("ai_fix" origin)
 *   startTaskPreview  the connected site + the WordPress post behind the task's page, then fixPlanService.startPreview
 * Nothing here plans or writes on its own: startPreview returns { plan, run } and the caller decides when run() runs.
 */
import mongoose from 'mongoose';
import Task from '../../tasks/model/Task.js';
import wordPressService from '../../external_integration/service/wordPressService.js';
import { pageBelongsToSite } from '../../external_integration/ledger/siteScope.js';
import fixPlanService, { FixPlanError } from './fixPlanService.js';
import { AUTHOR_FIX_ISSUE_CODES } from './eligibility.js';

const ISSUE_NAMES = Object.freeze({
  invalid_schema_type: 'Schema type doesn\'t match page', article_schema: 'Article schema', author_name_bio: 'Author name and bio',
  person_schema_linked: 'Author expertise in schema', author_photo: 'Author photo', multiple_h1_tags: 'Multiple H1 headings',
  heading_hierarchy_skipped: 'Skipped heading levels',
});

export async function ensureFixTask({ projectId, issueCode, pageUrl, userId = null }, deps = {}) {
  const T = deps.Task || Task;
  if (!AUTHOR_FIX_ISSUE_CODES.includes(issueCode)) throw new FixPlanError('FIELD_NOT_WRITABLE', 'This issue type has no author & schema fix.', 422);
  const pid = new mongoose.Types.ObjectId(String(projectId));
  const existing = await T.findOne({ projectId: pid, issueKey: issueCode, pageUrl, isDeleted: { $ne: true } });
  if (existing) return existing;
  return T.create({
    projectId: pid, issueKey: issueCode, issueName: ISSUE_NAMES[issueCode] || issueCode, issueCategory: 'EEAT',
    pageUrl, status: 'task_created', origin: 'ai_fix', createdBy: userId || null,
  });
}

/** The connected site for the task's project; the page must be on it. */
export async function resolveTarget(task, deps = {}) {
  const wp = deps.wordPressService || wordPressService;
  const connection = await wp.getHydratedConnectionOrThrow(task.projectId);
  if (!pageBelongsToSite(task.pageUrl, connection.site_url)) {
    throw new FixPlanError('PAGE_NOT_ON_SITE', 'This page is not on the connected WordPress site.', 422);
  }
  return connection;
}

export async function resolvePost(connection, task, deps = {}) {
  const wp = deps.wordPressService || wordPressService;
  const post = await wp.resolvePostIdFromUrl(connection, task.pageUrl);
  if (!post?.postId) throw new FixPlanError('POST_NOT_FOUND', 'Odito could not find this page in WordPress (it may be unpublished, or not a post or page).', 404);
  return post;
}

/** -> { plan, run }: the plan in "planning"; run() does the fresh crawl, page facts, engine and validator. */
export async function startTaskPreview(task, { userId = null, onlyIssue = null, chosenType = null, serviceName = null, serviceEdits = null, existingService = null, confirmed = false } = {}, deps = {}) {
  const service = deps.service || fixPlanService;
  const connection = await resolveTarget(task, deps);
  const post = await resolvePost(connection, task, deps);
  return service.startPreview({
    projectId: task.projectId, connectionId: connection._id, connection, taskId: task._id, postId: post.postId, pageUrl: task.pageUrl, userId, onlyIssue, chosenType, serviceName, serviceEdits, existingService, confirmed,
  });
}

export default { ensureFixTask, startTaskPreview, resolveTarget, resolvePost };
