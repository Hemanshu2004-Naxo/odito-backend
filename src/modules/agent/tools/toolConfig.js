/** Agent tool limits. Defaults are safe; env variables only tune them. */
const int = (raw, fallback, min = 1) => {
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= min ? n : fallback;
};

export function toolConfig(env = process.env) {
  return Object.freeze({
    /** Tool calls one agent run may make (every call counts, refused ones included). */
    maxCallsPerRun: int(env.AGENT_MAX_TOOL_CALLS_PER_RUN, 40),
    /** Successful propose/draft calls per project per 15 minutes. */
    maxProposalsPer15m: int(env.AGENT_MAX_PROPOSALS_PER_15M, 30),
    /** Whole tool input, serialized: anything larger is refused before validation. */
    maxInputChars: int(env.AGENT_MAX_TOOL_INPUT_CHARS, 20_000, 100),
    /** Site text inside one result value is cut to this many characters before it is wrapped. */
    maxSiteTextChars: int(env.AGENT_MAX_SITE_TEXT_CHARS, 2_000, 50),
    /** Real URL Inspection calls (cache misses) per project per rolling 24 hours; Google allows ~2,000/property/day. */
    maxIndexInspectionsPerDay: int(env.AGENT_MAX_INDEX_INSPECTIONS_PER_DAY, 200),
    /** read_search_console results are reused for this many minutes per project + parameters; 0 turns the cache off. */
    searchConsoleCacheMinutes: int(env.AGENT_SEARCH_CONSOLE_CACHE_MINUTES, 60, 0),
  });
}

export default toolConfig;
