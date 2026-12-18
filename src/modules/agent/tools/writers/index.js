/**
 * Registry of agent writers, one per tool (see ../writerContract.js). The change service refuses any tool that is not
 * listed here with UNKNOWN_TOOL.
 */
import { createSeoFieldWriter } from './seoFieldWriters.js';
import { createFaqSchemaWriter } from './faqSchemaWriter.js';
import { createImageAltWriter } from './imageAltWriter.js';
import { createBreadcrumbSchemaWriter } from './breadcrumbSchemaWriter.js';
import { createOrganizationSchemaWriter } from './organizationSchemaWriter.js';
import { createWixHomepageSeoWriter, createWixPageSeoWriter } from './wixHomepageSeoWriter.js';

export function createWriters(deps = {}) {
  return Object.freeze({
    meta_title: createSeoFieldWriter('meta_title', deps),
    meta_description: createSeoFieldWriter('meta_description', deps),
    canonical: createSeoFieldWriter('canonical', deps),
    faq_schema: createFaqSchemaWriter(deps),
    image_alt: createImageAltWriter(deps),
    wix_homepage_seo: createWixHomepageSeoWriter(deps.wix || {}),
    wix_page_seo: createWixPageSeoWriter(deps.wix || {}),
    breadcrumb_schema: createBreadcrumbSchemaWriter(deps.breadcrumb || {}),
    organization_schema: createOrganizationSchemaWriter(deps.organization || {}),
  });
}

export const WRITERS = createWriters();

export default WRITERS;
