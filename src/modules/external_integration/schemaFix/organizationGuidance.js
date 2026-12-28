/**
 * Manual steps for the Organization schema, per SEO plugin and per situation. One place, so the fix engine, the AI agent and
 * the capability registry say the same thing. Pure.
 *
 * Rank Math (2026): the address, business type and opening hours are only published while the "Local SEO" module is on
 * (Rank Math SEO → Dashboard → Modules). The Person / Company switch and the details are in Rank Math SEO → Titles & Meta →
 * Local SEO. Yoast: Yoast SEO → Settings → Site representation; a postal address needs the paid Yoast Local SEO add-on.
 */
import { entitySourceLabel } from '../../schema-evidence/organization/organizationEntitiesClient.js';

const RANK_MATH_STEPS = (needs) => [
  ...(needs.module ? ['In WordPress, open Rank Math SEO → Dashboard → Modules and switch on "Local SEO" (Rank Math only publishes an address while it is on).'] : []),
  `Open Rank Math SEO → Titles & Meta → Local SEO.${needs.company ? ' Set "Person or Company" to Company.' : ''}`,
  `Fill in ${needs.fields.length ? needs.fields.join(', ') : 'the missing details'}, then press Save Changes.`,
];

const YOAST_STEPS = (needs) => [
  `Open Yoast SEO → Settings → Site representation.${needs.company ? ' Choose "Organization" instead of "Person".' : ''} Enter the organization name and logo, then save.`,
  ...(needs.fields.includes('address') ? ['Yoast publishes a postal address only with its paid Local SEO add-on (Yoast SEO → Local SEO → Business info). Without it, Yoast cannot add an address.'] : []),
];

const NO_PLUGIN_STEPS = () => [
  'This site has no SEO plugin that manages the Organization schema. Install Rank Math (free) and set it up under Rank Math SEO → Titles & Meta → Local SEO, or ask your developer to add an Organization JSON-LD block to the theme.',
];

const FIELD_WORDS = { address: 'the business address (street, city, region, postal code, country)', logo: 'the logo', name: 'the organization name', url: 'the website URL' };

/**
 * @param {{provider?: string, missing?: string[], company?: boolean, module?: boolean, foreign?: object|null, personBy?: string|null}} p
 * @returns {string[]} numbered-ready steps
 */
export function organizationManualSteps({ provider = null, missing = [], company = false, module = false, foreign = null, personBy = null } = {}) {
  const fields = missing.map((f) => FIELD_WORDS[f] || f);
  if (foreign) {
    const what = `${(foreign.types || []).join(' + ') || 'Organization'}${foreign.id ? ` (${foreign.id})` : ''}`;
    const steps = [
      `The Organization entity on your site, ${what}, is printed by ${entitySourceLabel(foreign.source)}, not by your SEO plugin. Odito cannot edit that code safely.`,
      foreign.source === 'microdata'
        ? 'Find the itemscope Organization markup in your theme (often the footer) and add the missing details there.'
        : 'Find that JSON-LD block: usually in Appearance → Theme File Editor (header.php or functions.php) or a header-code plugin such as WPCode or "Insert Headers and Footers".',
      ...(missing.includes('address') ? ['Add an "address": {"@type": "PostalAddress", "streetAddress": "…", "addressLocality": "…", "addressRegion": "…", "postalCode": "…", "addressCountry": "…"} property to it with your real business address.'] : (fields.length ? [`Add ${fields.join(' and ')} to it.`] : [])),
    ];
    if (personBy) steps.push(`${entitySourceLabel(personBy)} also publishes the site as a Person. Two identities confuse Google: keep one source (either that code, or ${entitySourceLabel(personBy)} set to Company with the same details, then remove the code).`);
    return steps;
  }
  if (provider === 'rank_math') return RANK_MATH_STEPS({ fields, company, module });
  if (provider === 'yoast') return YOAST_STEPS({ fields: missing, company });
  return NO_PLUGIN_STEPS();
}

export default { organizationManualSteps };
