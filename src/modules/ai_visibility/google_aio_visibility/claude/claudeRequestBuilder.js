import { RequestConfigError } from '../provider/requestBuilder.js';
import { getClaudeConfig, CLAUDE_ENDPOINT_PATH } from './claudeConfig.js';

/**
 * Request construction for POST /v3/ai_optimization/claude/llm_responses/live. Pure.
 *
 * The body is exactly what the manual check sent: user_prompt, model_name, max_output_tokens, temperature, web_search and, when
 * web search is on, web_search_country_iso_code. The approved question is sent as the prompt, verbatim: no system message and no
 * mention of the tracked business, so Claude answers the way a customer's question would be answered.
 */

const COUNTRY = /^[A-Z]{2}$/;

/**
 * @param {{ question: string, countryIso?: string|null, config?: object }} input
 * @throws {RequestConfigError} for an empty or over-long question (no request is made)
 */
export function buildClaudeRequest({ question, countryIso = null, config = getClaudeConfig() }) {
  const prompt = typeof question === 'string' ? question.trim() : '';
  if (!prompt) throw new RequestConfigError('EMPTY_QUESTION', 'The question is empty');
  if (prompt.length > 700) throw new RequestConfigError('QUESTION_TOO_LONG', 'The question exceeds the length limit of 700 characters');
  const body = {
    user_prompt: prompt,
    model_name: config.modelName,
    max_output_tokens: config.maxOutputTokens,
    web_search: Boolean(config.webSearch),
  };
  if (config.temperature != null) body.temperature = config.temperature;
  const iso = typeof countryIso === 'string' ? countryIso.trim().toUpperCase() : '';
  if (config.webSearch && COUNTRY.test(iso)) body.web_search_country_iso_code = iso;
  return body;
}

/** What is stored as "provider request metadata": the body without the prompt (stored as the question) and without any credential. */
export function claudeRequestMetadata(body) {
  const { user_prompt, ...rest } = body; // eslint-disable-line no-unused-vars
  return { method: 'POST', endpoint: CLAUDE_ENDPOINT_PATH, ...rest };
}

export default { buildClaudeRequest, claudeRequestMetadata };
