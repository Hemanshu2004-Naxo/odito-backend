/**
 * Injected spam on a hacked site: a page full of gambling / pharmacy terms, on a site whose home page is about something else.
 * A business that really is a casino or a pharmacy says so on its home page and is never flagged. Found on a real customer site.
 */
const TERMS = /\b(slot(?:s)?|gacor|judi|togel|casino|kasino|maxwin|scatter|rtp|bandar|poker|baccarat|sbobet|taruhan|jackpot|betting|sportsbook|viagra|cialis|levitra|payday loans?|replica watches|porn|xxx|escorts?)\b/gi;

const measure = (page) => {
  const text = `${page.title} ${page.description} ${page.text}`;
  const hits = text.match(TERMS) || [];
  return { hits: hits.length, distinct: new Set(hits.map((h) => h.toLowerCase())).size, titleHits: (page.title.match(TERMS) || []).length };
};
const spammy = (m) => m.distinct >= 3 && m.hits >= 5 && (m.titleHits > 0 || m.hits >= 15);

/** @returns {{ clean: object[], spam: string[], homeSpam: boolean }} spam: the addresses that were left out */
export function splitSpam(pages) {
  const [home, ...rest] = pages;
  if (!home) return { clean: [], spam: [], homeSpam: false };
  const h = measure(home);
  // The terms on the home page itself, title included: that is the business. Without them in its title it is an injection there too.
  const isTheBusiness = h.titleHits > 0 && h.distinct >= 1;
  const homeSpam = !isTheBusiness && spammy({ ...h, titleHits: 0 });
  const clean = homeSpam ? [] : [home];
  const spam = homeSpam ? [home.url] : [];
  for (const p of rest) (!isTheBusiness && spammy(measure(p)) ? spam.push(p.url) : clean.push(p));
  return { clean, spam, homeSpam };
}

export default { splitSpam };
