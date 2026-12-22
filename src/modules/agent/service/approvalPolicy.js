/**
 * The single rule for whether an AgentChange may EVER be approved without a person.
 *
 * Nothing auto-approves in v1: tool policies can only be "ask" or "never" (agent/model/AgentToolPolicy.js), and every
 * approval goes through changeService.approve() for a person: a signed-in user in Odito, or an administrator of the paired
 * WordPress site (external_integration/service/pluginFixDecision.js). Any future automatic path MUST call
 * canAutoApprove(change) first and treat false as "a person must approve this".
 *
 * Returns false when:
 *   - there is no change, or it is not in "proposed"
 *   - the proposal has expired
 *   - review.humanRequired is true (e.g. medical FAQ answers): a person must read the content itself
 * A true result only says the change itself does not forbid automation; the project's policy must allow it too.
 */
export function canAutoApprove(change, { now = new Date() } = {}) {
  if (!change || change.status !== 'proposed') return false;
  if (change.review?.humanRequired === true) return false;
  if (change.expiresAt && new Date(change.expiresAt).getTime() <= now.getTime()) return false;
  return true;
}

export default { canAutoApprove };
