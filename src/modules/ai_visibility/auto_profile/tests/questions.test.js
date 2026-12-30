import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { planMarkets, forbiddenWords, factList, checkQuestion, tooSimilar, TYPE_NAMES } from '../questionRules.js';
import { writeQuestions } from '../questionWriter.js';
import { getAutoConfig } from '../config.js';
import { normalizeBusinessProfile } from '../../shared/services/businessProfileService.js';

const project = (o = {}) => ({ _id: 'p', project_name: 'Infiniite Global', business_name: 'Infiniite Global', main_url: 'https://infiniiteglobal.com', canonical_host: 'infiniiteglobal.com', industry: 'marketing_advertising', sub_industry: 'digital marketing agency', country: 'US', target_city: 'Houston', target_state: 'Texas', location_source: 'website_evidence', seo_scope: null, visibility_profile: { services: ['SEO', 'website development', 'Acme CRM (InfiniteFlow)'], customer_problems: ['traffic that does not become leads'], language: 'en' }, ...o });
const setup = (o, scope = 'local_and_national') => { const p = project(o); const market = planMarkets({ project: p, scope }); const profile = normalizeBusinessProfile({ project: p }); const forbidden = forbiddenWords(profile); return { market, forbidden, facts: factList(profile, forbidden) }; };

describe('where questions are asked', () => {
  test('an office city plus the whole country: three and three', () => {
    const { market } = setup();
    assert.equal(market.split, 'both');
    assert.deepEqual(TYPE_NAMES.map((t) => market.levels[t]), ['city', 'city', 'country', 'country', 'country', 'city']);
  });
  test('local: the city; national, international or no city: the country; no country: nothing', () => {
    assert.equal(setup({}, 'local').market.split, 'city');
    assert.equal(setup({}, 'national').market.split, 'country');
    assert.equal(setup({}, 'international').market.city, null);
    assert.equal(setup({ target_city: null, location_source: null }, 'local').market.split, 'country');
    assert.equal(planMarkets({ project: project({ country: null }), scope: 'local' }), null);
  });
});

describe("the customer's own Local or National choice", () => {
  test('it decides, whatever the website says', () => {
    for (const website of ['international', 'national', 'local_and_national', 'local', null]) {
      const city = setup({ seo_scope: 'local', country: 'IN', target_city: 'Nashik', target_state: null, location_source: 'google_places' }, website).market;
      assert.deepEqual([city.split, city.city, new Set(Object.values(city.levels)).size], ['city', 'Nashik', 1], String(website));
      assert.equal(setup({ seo_scope: 'national' }, website).market.split, 'country', String(website));
    }
  });
  test('local without a known city: the country', () => assert.equal(setup({ seo_scope: 'local', target_city: null, location_source: null }, 'local').market.split, 'country'));
});

describe('checks on one question', () => {
  const s = setup();
  const check = (type, question, facts_used = [1]) => checkQuestion({ type, question, facts_used }, s);
  test('a normal question passes', () => {
    assert.deepEqual(check('best_provider', 'Which digital marketing agencies in Houston are good for small firms?'), []);
    assert.deepEqual(check('problem', 'Which agencies in the US can turn website traffic into real leads?'), []);
  });
  test('refused, with the reason', () => {
    const cases = [
      ['best_provider', 'Is Infiniite Global the best digital marketing agency in Houston?', 'NAMES_THE_BUSINESS'],
      ['best_provider', 'Is infiniiteglobal the best digital marketing agency in Houston?', 'NAMES_THE_BUSINESS'],
      ['service', 'Which firms in Houston can set up InfiniteFlow for us?', 'NAMES_THE_BUSINESS'],
      ['best_provider', 'Which digital marketing agencies are good for small firms?', 'PLACE_MISSING'],
      ['problem', 'Which agencies in Houston in the United States turn traffic into leads?', 'WRONG_PLACE'],
      ['service', 'Which agencies in Houston offer a free SEO audit?', 'CLAIM_NOT_IN_PROFILE'],
      ['price', 'Which agencies in Houston build websites for under $500?', 'TOO_SPECIFIC'],
      ['service', 'Which agencies in Houston have 25 years of SEO experience?', 'NUMBER_NOT_IN_PROFILE'],
      ['service', 'Houston SEO agencies', 'SHAPE'],
      ['service', 'Which Houston agencies do SEO, and see www.example.com?', 'NOT_ALLOWED_TEXT'],
      ['service', `Which agencies in Houston ${'really '.repeat(80)}do SEO?`, 'SHAPE'],
    ];
    for (const [type, q, reason] of cases) assert.ok(check(type, q).includes(reason), `${q} -> ${check(type, q)}`);
    assert.ok(check('service', 'Which agencies in Houston offer SEO for shops?', [99]).includes('NO_FACTS'));
  });
  test('product names never reach the writer; near copies are the same question', () => {
    assert.ok(!s.facts.some((f) => /infinite/i.test(f.value)));
    assert.ok(tooSimilar('Which SEO agencies in Houston are good?', 'Which good SEO agencies are in Houston?'));
    assert.ok(!tooSimilar('Which SEO agencies in Houston are good?', 'Who builds online shops in Houston for restaurants?'));
  });
});

const GOOD = { best_provider: 'Which digital marketing agencies in Houston are good for small firms?', service: 'Who offers website development in Houston for restaurants?', problem: 'Which agencies in the United States can turn website traffic into leads?', comparison: 'Which SEO companies in the United States are the leading options and how do they compare?', requirement: 'Which marketing partners in the US handle a website and its search ranking together?', price: 'What does SEO cost in Houston and which agencies should I consider?' };
const reply = (value) => ({ status: 200, data: { model: 'claude-haiku-5-5', usage: { input_tokens: 1_000, output_tokens: 1_000 }, content: [{ type: 'text', text: JSON.stringify(value) }] } });
/** write(round) -> candidates; judge(question) -> overrides of a good verdict */
export function scriptedWriter({ write = () => Object.entries(GOOD).map(([type, question]) => ({ type, question, facts_used: [1] })), judge = () => ({}) } = {}) {
  let round = 0;
  const calls = { write: 0, judge: 0 };
  return { calls, send: async (body) => {
    const text = body.messages[0].content;
    if (body.system.startsWith('You check')) { calls.judge += 1; return reply({ checks: text.split('\n').map((l, i) => ({ number: i + 1, names_businesses: 'yes', natural: true, one_business: false, brand: false, language: 'en', ...judge(l) })) }); }
    calls.write += 1; round += 1;
    return reply({ questions: write(round) });
  } };
}
const write = (w) => writeQuestions(setup(), { config: getAutoConfig({}), send: w.send, sleep: async () => {} });

describe('writing six questions', () => {
  test('one of each kind, in a fixed order, with the facts behind it', async () => {
    const w = scriptedWriter();
    const r = await write(w);
    assert.deepEqual(r.questions.map((q) => q.type), TYPE_NAMES);
    assert.ok(r.questions.every((q) => q.facts.length && ['city', 'country'].includes(q.level)));
    assert.deepEqual(w.calls, { write: 1, judge: 1 });
    assert.ok(Math.abs(r.cost - 0.0012) < 1e-9);
  });
  test('weak ones are replaced in one second round, never padded', async () => {
    const weak = 'How do I choose an SEO company in the United States to work with?';
    const w = scriptedWriter({ write: (n) => Object.entries(GOOD).map(([type, question]) => ({ type, question: type === 'comparison' && n === 1 ? weak : question, facts_used: [1] })), judge: (l) => (l.includes('How do I choose') ? { names_businesses: 'maybe' } : {}) });
    const r = await write(w);
    assert.equal(r.questions.length, 6);
    assert.equal(w.calls.write, 2);
    assert.deepEqual(r.rejected.find((x) => x.question === weak).reasons, ['NO_LIST_OF_PROVIDERS']);
    const never = await write(scriptedWriter({ judge: (l) => (/Houston/.test(l) ? {} : { names_businesses: 'no' }) }));
    assert.equal(never.questions.length, 3);
  });
  test('wrong language, brand names and an unchecked question are not used', async () => {
    for (const bad of [{ language: 'de' }, { brand: true }, { one_business: true }, { natural: false }, { number: 99 }]) {
      const r = await write(scriptedWriter({ judge: () => bad })); // eslint-disable-line no-await-in-loop
      assert.equal(r.questions.length, 0, JSON.stringify(bad));
    }
  });
});
