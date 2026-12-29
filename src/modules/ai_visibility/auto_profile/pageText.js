import * as cheerio from 'cheerio';

/** One HTML page as plain text plus the signals that say where a business is. Pure; the result is untrusted data. */
const squash = (s) => String(s || '').replace(/[\u0000-\u001f\u200b-\u200f\u2028\u2029\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();

const BLOCK = 'p,div,li,br,h1,h2,h3,h4,h5,h6,td,th,tr,section,article,header,footer,nav,a,button,address,option,dt,dd,span';

export function readPage(html, url) {
  const $ = cheerio.load(String(html || ''));
  const schema = $('script[type="application/ld+json"]').map((_, el) => squash($(el).text()).slice(0, 4_000)).get().filter(Boolean).slice(0, 8);
  const links = [];
  $('a[href]').each((_, el) => { if (links.length < 1_500) links.push({ href: $(el).attr('href'), text: squash($(el).text()).slice(0, 80) }); });
  const phones = [...new Set($('a[href^="tel:"]').map((_, el) => String($(el).attr('href')).slice(4).replace(/[^\d+]/g, '')).get())].slice(0, 6);
  const hreflang = [...new Set($('link[hreflang]').map((_, el) => String($(el).attr('hreflang')).trim()).get())].slice(0, 40);
  const lang = squash($('html').attr('lang')).slice(0, 10) || null;
  const title = squash($('title').first().text()).slice(0, 300);
  const description = squash($('meta[name="description"]').attr('content')).slice(0, 500);
  $('script,style,svg,noscript,template,iframe').remove();
  $(BLOCK).before(' ').after(' ');
  const footer = squash($('footer,address,[class*="footer"]').map((_, el) => $(el).text()).get().join(' ')).slice(0, 2_000);
  const text = squash($('body').text() || $.root().text()).slice(0, 60_000);
  return { url, title, description, lang, hreflang, schema, phones, footer, text, links };
}

const CHALLENGE = /(just a moment|attention required|verify (that )?you are (a )?human|checking your browser|enable javascript and cookies to continue|access denied|request unsuccessful|are you a robot|captcha|pardon our interruption)/i;
/** A page that is the site's bot check, not the site. */
export const looksLikeChallenge = (page) => page.text.length < 1_500 && CHALLENGE.test(`${page.title} ${page.text}`);

export default { readPage, looksLikeChallenge };
