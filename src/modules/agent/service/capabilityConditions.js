/**
 * The capability registry plus one project's site conditions, read from its open audit findings:
 * `site: { fixable, needsInput, reason, manual }` on a capability with notFixableSources / needsInputWhenMissing.
 * A finding whose Organization entity is printed by the theme or a code snippet is not fixable by Odito.
 * No live page is fetched here; the agent re-checks the live site before proposing.
 *
 * Used by GET /agent/capabilities (the dashboard's "Fix with AI" buttons) and by the WordPress plugin (ai_fixable and
 * POST /wordpress/plugin/fix), so both always offer the same fixes.
 */
import mongoose from 'mongoose';
import { capabilitiesForClient } from '../capabilities.js';

/** Never throws: when the conditions cannot be read, the plain registry is returned. */
export async function capabilitiesForProject(projectId) {
  const capabilities = capabilitiesForClient();
  try {
    const conditional = capabilities.filter((c) => c.notFixableSources.length || c.needsInputWhenMissing.length);
    if (conditional.length && projectId) {
      const [{ organizationManualSteps }, { entitySourceLabel, rankMathOrganizationId }] = await Promise.all([
        import('../../external_integration/schemaFix/organizationGuidance.js'),
        import('../../schema-evidence/organization/organizationEntitiesClient.js'),
      ]);
      const codes = conditional.flatMap((c) => c.issueCodes);
      const rows = await mongoose.connection.db.collection('seo_page_issues')
        .find({ projectId: new mongoose.Types.ObjectId(String(projectId)), status: 'open', issue_code: { $in: codes } }, { projection: { issue_code: 1, context: 1, page_url: 1 } })
        .limit(200).toArray();
      for (const c of conditional) {
        const orgs = rows.filter((r) => c.issueCodes.includes(r.issue_code) && r.context?.organization).map((r) => ({ ...r.context.organization, url: r.page_url }));
        if (!orgs.length) continue; // audited before sources were recorded: unknown, the agent checks the live site
        // A theme / snippet entity under Rank Math's own @id (<home>/#organization) is the same entity: Rank Math completes it.
        const foreign = orgs.find((o) => c.notFixableSources.includes(o.source) && !(o.source !== 'yoast' && o.entity_id && o.entity_id === rankMathOrganizationId(o.url)));
        const missing = [...new Set(orgs.flatMap((o) => o.missing || []))];
        if (foreign) {
          c.site = {
            fixable: false, needsInput: false,
            reason: `The Organization schema is printed by ${entitySourceLabel(foreign.source)}, not by your SEO plugin, so Odito cannot change it.`,
            manual: organizationManualSteps({ provider: foreign.source === 'yoast' ? 'yoast' : 'rank_math', missing, foreign: foreign.source === 'yoast' ? null : { source: foreign.source, id: foreign.entity_id, types: foreign.types }, personBy: foreign.seo_plugin_person }),
          };
        } else {
          c.site = { fixable: true, needsInput: missing.some((f) => c.needsInputWhenMissing.includes(f)) || orgs.some((o) => o.status === 'missing' && o.seo_plugin_person), reason: null, manual: [] };
        }
      }
    }
  } catch (error) {
    console.warn('[AGENT] capability site conditions unavailable:', error?.message);
  }
  return capabilities;
}

export default { capabilitiesForProject };
