/**
 * The agent's v1 tool definitions (see ../toolDefinition.js): read tools (Phase 3 Step 4), propose tools (Step 5) and
 * the draft tool (Step 6). Only tools listed here exist for the agent.
 */
import { createReadTools } from './readTools.js';
import { createProposeTools } from './proposeTools.js';
import { createDraftTools } from './draftTools.js';
import { createDataTools } from './dataTools.js';
import { createSuggestTools } from './suggestTools.js';
import { createAuthorFixTools } from './authorFixTools.js';
import { createBreadcrumbTools } from './breadcrumbTools.js';
import { createOrganizationTools } from './organizationTools.js';

export const TOOL_DEFINITIONS = Object.freeze([...createReadTools(), ...createProposeTools(), ...createDraftTools(), ...createDataTools(), ...createSuggestTools(), ...createAuthorFixTools(), ...createBreadcrumbTools(), ...createOrganizationTools()]);

export default TOOL_DEFINITIONS;
