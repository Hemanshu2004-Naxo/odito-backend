/**
 * The agent's dataset catalog: every per-project collection the agent may read, as named datasets (see define.js).
 * Collections that hold credentials, users, billing, logs, job state or agent internals (EXCLUDED), and personal data of
 * visitors/customers or health information about people (ASK_ME, waiting for the owner's decision) can never be in it:
 * the catalog refuses to load if one is listed.
 */
import siteAudit from './siteAudit.js';
import quality from './quality.js';
import searchData from './searchData.js';
import google from './google.js';
import work from './work.js';

export const EXCLUDED_COLLECTIONS = Object.freeze([
  // credentials, identities, connections
  'users', 'refreshtokens', 'otps', 'passwordresetsessions', 'googleconnections', 'wordpressconnections', 'wordpresspairingtokens',
  'wordpressplugininstallations', 'wordpress_signed_calls', 'socialaccounts', 'meta_oauth_states', 'pendingmetaconnections',
  // billing / admin
  'transactions', 'creditpurchases', 'pagepurchases', 'webhookevents', 'customplanrequests', 'systemadminauditlogs', 'auditiq_service_requests',
  // job state, queues, provider logs, caches, usage
  'jobs', 'job_groups', 'url_selections', 'seo_scan_runs', 'seo_provider_requests', 'seo_audit_url_pool', 'seo_page_failures',
  'serp_standard_control', 'serp_standard_tasks', 'verification_batches', 'page_verification_runs', 'audit_fix_logs',
  'dataforseo_api_cache', 'pagespeed_cache', 'competitor_enrichment_usage', 'competitor_local_usage', 'social_ai_usage', 'social_cleanup_records',
  'ai_visibility_auto_profiles', 'ai_visibility_auto_runs', 'ai_visibility_spend_days', 'ai_visibility_spend_reservations',
  // agent internals
  'agent_changes', 'agent_runs', 'agent_run_steps', 'agent_tool_calls', 'agent_tool_policies', 'agent_usage_counters',
  'agent_review_reply_drafts', 'agent_search_console_cache', 'agent_index_status_cache',
  // internal generation / config / legacy
  'ai_campaign_automation_policies', 'ai_campaign_automation_runs', 'ai_campaign_change_proposals', 'ai_campaign_drafts',
  'ai_campaign_optimization_executions', 'ai_campaign_optimization_opportunities', 'ai_campaign_optimization_recommendations',
  'ai_campaign_publish_attempts', 'ai_campaign_validation_results', 'ai_investigations', 'aiscripts', 'ai_generated_videos',
  'seoprojects', 'homepage_audits', 'wordpressforms', 'ai_visibility_question_sets', 'ai_visibility_prompt_sets',
  'chatgpt_visibility_runs', 'ai_visibility_evidence', 'seo_rankings', 'seo_referring_domains', 'seo_page_summary', 'ai_pages',
  'social_ai_strategies', 'social_content_calendars', 'socialbusinessprofiles', 'social_design_generations', 'social_products',
  'social_content_generations', 'socialapprovalsettings', 'socialimportbatches', 'socialimportrows',
])

/** Personal data of the site's visitors/customers, or health information about people: excluded until the owner decides. */
export const ASK_ME_COLLECTIONS = Object.freeze(['leads'])
/** Fields excluded from an otherwise included collection for the same reason (never catalog paths). */
export const ASK_ME_FIELDS = Object.freeze({
  business_profile_reviews: ['comment', 'reviewer_name', 'reviewer_photo_url', 'reply.comment'],
})

const ALL = [...siteAudit, ...quality, ...searchData, ...google, ...work]

function build(list) {
  const map = new Map()
  for (const d of list) {
    if (map.has(d.name)) throw new Error(`Duplicate dataset: ${d.name}`)
    if (EXCLUDED_COLLECTIONS.includes(d.collection)) throw new Error(`Dataset ${d.name} reads an EXCLUDED collection (${d.collection})`)
    if (ASK_ME_COLLECTIONS.includes(d.collection)) throw new Error(`Dataset ${d.name} reads an ASK-ME collection (${d.collection})`)
    const banned = ASK_ME_FIELDS[d.collection] || []
    for (const [name, fd] of Object.entries(d.fields)) {
      if (banned.some((b) => fd.path === b || fd.path.startsWith(`${b}.`))) throw new Error(`Dataset ${d.name} field ${name} exposes an ASK-ME field (${fd.path})`)
    }
    map.set(d.name, d)
  }
  return map
}

export const CATALOG = build(ALL)
export const MODULES = Object.freeze([...new Set(ALL.map((d) => d.module))])
export const getDataset = (name) => (typeof name === 'string' ? CATALOG.get(name) || null : null)
export const datasetsInModule = (module) => [...CATALOG.values()].filter((d) => !module || d.module === module)
export { build as buildCatalog }

export default CATALOG
