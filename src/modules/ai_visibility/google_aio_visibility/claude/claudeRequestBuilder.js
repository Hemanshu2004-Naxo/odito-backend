import { RequestConfigError } from '../provider/requestBuilder.js';
import { MAX_QUESTION_LENGTH } from '../config/googleAioConfig.js';
import { getClaudeConfig, CLAUDE_ENDPOINT_PATH } from './claudeConfig.js';
import { claudeCountry } from './claudePlace.js';

/**
 * Request construction for POST /v3/ai_optimization/claude/llm_responses/live. Pure.
 *
 * The body is exactly what the manual check sent: user_prompt, model_name, max_output_tokens, temperature, web_search and, when
 * web search is on, web_search_country_iso_code (supported countries only) with web_search_city for a city question. The approved question is sent as the prompt, verbatim: no system message and no
 * mention of the tracked business, so Claude answers the way a customer's question would be answered.
 */

/**
 * @param {{ question: string, countryIso?: string|null, city?: string|null, config?: object }} input
 * @throws {RequestConfigError} for an empty or over-long question (no request is made)
 */
export function buildClaudeRequest({ question, countryIso = null, city = null, config = getClaudeConfig() }) {
  const prompt = typeof question === 'string' ? question.trim() : '';
  if (!prompt) throw new RequestConfigError('EMPTY_QUESTION', 'The question is empty');
  if (prompt.length > MAX_QUESTION_LENGTH) throw new RequestConfigError('QUESTION_TOO_LONG', `The question exceeds the limit of ${MAX_QUESTION_LENGTH} characters`);
  const body = {
    user_prompt: prompt,
    model_name: config.modelName,
    max_output_tokens: config.maxOutputTokens,
    web_search: Boolean(config.webSearch),
  };
  if (config.temperature != null) body.temperature = config.temperature;
  const iso = claudeCountry(countryIso);
  if (config.webSearch && iso) {
    body.web_search_country_iso_code = iso;
    // A city without its country would be ambiguous, so it is sent only together with it.
    if (typeof city === 'string' && city.trim()) body.web_search_city = city.trim();
  }
  return body;
}

/** What is stored as "provider request metadata": the body without the prompt (stored as the question) and without any credential. */
export function claudeRequestMetadata(body) {
  const { user_prompt, ...rest } = body; // eslint-disable-line no-unused-vars
  return { method: 'POST', endpoint: CLAUDE_ENDPOINT_PATH, ...rest };
}

export default { buildClaudeRequest, claudeRequestMetadata };
