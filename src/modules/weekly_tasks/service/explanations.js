/**
 * Plain-language title / why / steps for each task, built ONLY from the task's evidence (template text). The LLM layer
 * (Step 2B) may replace these, but must pass a guard against the same evidence; this file is its fallback.
 * When one task type is split into several tasks in a plan, the title gets "(1 of 2)" (task.batch).
 */
const pathOf = (url) => {
  try { const u = new URL(url); return decodeURIComponent(u.pathname) || '/'; } catch { return url; }
};
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const ISSUE_WHY = {
  title_missing: 'has no title, so Google writes its own',
  title_too_short: 'has a very short title that tells searchers little',
  title_too_long: 'has a title longer than Google shows, so it gets cut off',
  meta_description_missing: 'has no meta description, so Google picks any text from the page',
  meta_description_too_short: 'has a very short meta description',
  meta_description_too_long: 'has a meta description longer than Google shows, so it gets cut off',
};

const isWix = (task) => task?.fix?.platform === 'wix';
const autoSteps = (what, bounds, wix = false) => [
  `Check the suggested ${what} for each item and edit it if you want${bounds ? ` (${bounds})` : ''}.`,
  'Press Preview: Odito reads the live value from your site and shows the before and after.',
  wix ? 'Press Approve & apply. Odito saves and publishes the changes through your Wix connection, one page at a time.' : 'Press Approve & apply. Odito writes the changes through the Odito plugin, one at a time.',
  'You can undo each change with one click. Odito confirms the result after the next site crawl.',
];
const manualSteps = (what, bounds, wix = false) => (wix ? [
  `Open your site in the Wix editor and go to each page's SEO settings (Page settings → SEO basics; blog posts and products have their own SEO settings).`,
  `Replace the ${what} with the suggested one shown below, or write your own${bounds ? ` (${bounds})` : ''}.`,
  'Publish the site. Odito checks it after the next site crawl.',
  'Tip: connect Wix in Odito to apply these changes with one click next time.',
] : [
  `Open each page in your WordPress editor (or your SEO plugin's settings for that page).`,
  `Replace the ${what} with the suggested one shown below, or write your own${bounds ? ` (${bounds})` : ''}.`,
  'Save the page. Odito checks it after the next site crawl.',
  'Tip: connect WordPress in Odito to apply these changes with one click next time.',
]);

function pageField(task, { field, noun, bounds }) {
  const pages = task.evidence?.values?.pages || [];
  const n = pages.length;
  const first = pages[0];
  const title = n === 1 ? `Fix the ${noun} of ${pathOf(first.url)}` : `Fix the ${noun}s of ${n} pages`;
  const why = n === 1
    ? `This page ${ISSUE_WHY[first.issueCode] || `has a ${noun} problem`}${first.currentLength ? ` (${first.currentLength} characters now)` : ''}. ${field === 'title' ? 'A clear title of 30–60 characters is what people see in Google before they click.' : 'A meta description of 70–160 characters is the text under your link in Google.'}`
    : `These ${n} pages have ${noun} problems found in your last site audit (missing, too short or too long). ${field === 'title' ? 'A clear title of 30–60 characters is what people see in Google before they click.' : 'A meta description of 70–160 characters is the text under your link in Google.'}`;
  return { title, why, steps: task.manualFallback ? manualSteps(noun, bounds, isWix(task)) : autoSteps(noun, bounds, isWix(task)) };
}

function autoAlt(task) {
  const images = task.evidence?.values?.images || [];
  const pages = new Set(images.map((i) => i.pageUrl));
  return {
    title: `Add alt text to ${plural(images.length, 'image')}`,
    why: `${plural(images.length, 'image')} on ${plural(pages.size, 'page')} have no alt text. Alt text describes an image for people using screen readers and for search engines.`,
    steps: task.manualFallback && isWix(task)
      ? ['Open your site in the Wix editor and click each image listed below.', 'Open the image\'s settings and fill in "What\'s in the image?" with a short plain description of what it shows.', 'Publish the site. Odito checks it after the next site crawl.']
      : task.manualFallback
      ? ['Open WordPress → Media Library and find each image listed below.', 'Fill in "Alternative Text" with a short plain description of what the image shows.', 'Save. Odito checks it after the next site crawl.', 'Tip: connect WordPress in Odito to apply alt text with one click next time.']
      : ['Write a short plain description of what each image shows (no keyword stuffing).', 'Press Preview: Odito reads the current alt text from your media library and shows the change.', 'Press Approve & apply. Odito updates the media library, one image at a time.', 'You can undo each change with one click. Odito confirms the result after the next site crawl.'],
  };
}

function autoCtr(task) {
  const v = task.evidence?.values || {};
  const pct = (x) => `${Math.round(x * 1000) / 10}%`;
  return {
    title: `Get more clicks on ${pathOf(v.pageUrl)}`,
    why: `This page appears in Google ${v.impressions} times at about position ${v.position}, but only ${pct(v.ctr)} of searchers click it — less than half of what that position usually gets (${pct(v.expectedCtr)}). A clearer title or description can earn more clicks without ranking higher.`,
    steps: task.manualFallback
      ? [isWix(task) ? 'Open the page\'s SEO settings in the Wix editor (Page settings → SEO basics).' : 'Open the page in WordPress (or your SEO plugin settings).', 'Rewrite the SEO title (30–60 characters) and/or meta description (70–160 characters) so it says exactly what the page offers.', 'Save. Odito checks the new text after the next crawl and compares clicks after 2–4 weeks.']
      : ['Write a new title (30–60 characters) and/or meta description (70–160 characters) that says exactly what the page offers. Leave one empty to keep it.', 'Press Preview, then Approve & apply.', 'Odito checks the new text after the next crawl and compares clicks after 2–4 weeks.'],
  };
}

function diyGbpPost(task) {
  const v = task.evidence?.values || {};
  const days = v.daysSinceLastPost;
  const why = days === null || days === undefined
    ? 'Your Google Business Profile has no live posts. Regular posts show customers you are active and give Google fresh information about your business.'
    : `Your last Google Business Profile post was ${days} days ago. A post every week shows customers you are active and gives Google fresh information about your business.`;
  return {
    title: 'Publish a Google Business Profile post this week',
    why,
    steps: [
      'Open your Business Profile on Google (search your business name while signed in, or use business.google.com).',
      'Choose "Add update". Write 2–4 sentences about something real: a service, a recent project, a tip or an event.',
      'Add one clear photo of your own (not a stock image) and, if it fits, a button such as "Call now" or "Learn more".',
      'Publish, then press "Mark done" here. Odito checks for the new post at the next Business Profile sync.',
    ],
  };
}

function diyReviewReply(task) {
  const v = task.evidence?.values || {};
  return {
    title: `Reply to ${plural(v.count || 0, 'review')}`,
    why: `${plural(v.count || 0, 'review')} from the last ${v.windowDays || 90} days ${v.count === 1 ? 'has' : 'have'} no reply${v.lowRated ? `, including ${plural(v.lowRated, 'low rating')}` : ''}. Replies show customers and Google that you listen.`,
    steps: [
      'Open Business Profile → Reviews in Odito (or in Google).',
      'Thank happy customers by name and mention what they liked.',
      'For 1–2 star reviews: apologise, do not argue, and offer a way to talk offline (phone or email).',
      'Press "Mark done" here. Odito checks the replies at the next Business Profile sync.',
    ],
  };
}

function diyRankDrop(task) {
  const v = task.evidence?.values || {};
  return {
    title: `Win back “${v.keyword}” (#${v.weekAgoRank} → #${v.currentRank})`,
    why: `Your page ${pathOf(v.rankingUrl)} dropped ${v.drop} places for “${v.keyword}” in about a week (desktop). Refreshing the page often helps it recover.`,
    steps: [
      `Search “${v.keyword}” and look at the top 3 results: what do they cover that your page does not?`,
      'Update your page: answer the searcher\'s question early, add the missing points, and refresh any outdated facts.',
      'Link to this page from 2 related pages on your site.',
      'Press "Mark done". Odito compares the rank at the next keyword scan.',
    ],
  };
}

function devBrokenLinks(task) {
  const pages = task.evidence?.values?.pages || [];
  const links = pages.reduce((n, p) => n + (p.brokenLinks?.length || 0), 0);
  if (!links) {
    return {
      title: `Fix ${plural(pages.length, 'page')} returning an error`,
      why: `Your last site audit got an error (4xx) from ${plural(pages.length, 'page')}. Visitors and Google cannot open a page that returns an error.`,
      steps: [
        'Send this list to your developer (use "Copy for developer").',
        'For each page: make it open normally again. If it moved, add a 301 redirect to the new address.',
        'Press "Mark done" when finished. Odito confirms it after the next site crawl.',
      ],
    };
  }
  return {
    title: `Fix broken links on ${plural(pages.length, 'page')}`,
    why: `Your last site audit found ${links ? plural(links, 'broken link') : 'broken links'} on ${plural(pages.length, 'page')}. Broken links waste visitors' clicks and Google's crawl.`,
    steps: [
      'Send this list to your developer (use "Copy for developer").',
      'For each broken link: update it to the right page, or remove it. If a page moved, add a 301 redirect from the old address.',
      'Pages answering 5xx are server errors: check the server or hosting logs.',
      'Press "Mark done" when finished. Odito confirms it after the next site crawl.',
    ],
  };
}

const AUTHOR_FIELD_LABELS = {
  display_name: 'real name', bio: 'short bio', avatar: 'photo', job_title: 'job title', knows_about: 'topics they know well',
  same_as: 'profile links (such as LinkedIn)', works_for_site: 'whether they work for your business',
};

function diyAuthorProfile(task) {
  const v = task.evidence?.values || {};
  const n = v.pageCount || (v.pages || []).length;
  const fields = (v.missingFields || []).map((f) => AUTHOR_FIELD_LABELS[f] || f.replace(/_/g, ' '));
  const missing = fields.length ? `Odito still needs the author's ${fields.join(', ')}.` : 'They show no clear author name, bio or photo.';
  return {
    title: 'Complete your author profile',
    why: `Your last check found ${plural(n, 'post')} where readers and Google cannot see who wrote ${n === 1 ? 'it' : 'them'}. ${missing} A real author with a name, photo and short bio makes your content easier to trust. Odito never invents these details.`,
    steps: v.wordpressConnected
      ? [
        'Open one of the posts below in Odito, go to its author issue and choose "Complete your author profile".',
        'Fill in the author\'s real name, a photo, job title, a short bio, the topics they know well and their profile links. Tick "works for this site" only if it is true.',
        'Press Save profile. Odito saves it to the author\'s WordPress profile, and one profile covers all of that author\'s posts.',
        'If your theme shows no author, turn on Odito\'s author box. Then preview and apply the fixes; Odito checks the live page.',
      ]
      : [
        'In WordPress, open Users → Profile for the author of the posts below.',
        'Set "Display name publicly as" to the author\'s real name, add a short bio under Biographical Info and a profile photo.',
        'Make sure your theme shows the author name and bio on posts (most themes have an author box setting).',
        'Press "Mark done". Odito checks the posts after the next site crawl. Tip: connect WordPress in Odito to fill this in from Odito next time.',
      ],
  };
}

/** "Where to edit" wording for the site's platform (task.fix.platform: wordpress | wix | unknown). */
const editorOf = (task) => {
  const p = task?.fix?.platform;
  if (p === 'wix') return 'the Wix editor';
  if (p === 'wordpress') return 'your WordPress editor';
  return 'your website editor (or ask your developer)';
};

function diyAltText(task) {
  const v = task.evidence?.values || {};
  const images = v.images || [];
  const pages = new Set(images.map((i) => i.pageUrl));
  return {
    title: `Add alt text to ${plural(images.length, 'image')}`,
    why: `${plural(images.length, 'image')} on ${plural(pages.size, 'page')} have no alt text. Alt text describes an image for people using screen readers and for search engines. Odito cannot change these images for you, so this one is yours.`,
    steps: [
      `Open each page listed below in ${editorOf(task)} and find the image (the file name is shown).`,
      'In the image settings, fill in the alt text ("alternative text") with a short plain description of what the image shows, such as "Two people planning a website on a laptop". Do not stuff keywords.',
      'Images that are only decoration (lines, background shapes) can keep an empty alt text.',
      'Save and publish, then press "Mark done". Odito checks the images after the next site crawl.',
    ],
  };
}

const HEADING_PROBLEM = {
  h1_missing: 'has no main heading (H1)',
  multiple_h1_tags: 'has more than one main heading (H1)',
  heading_hierarchy_skipped: 'skips heading levels (for example H3 straight to H5)',
};

function diyHeadings(task) {
  const pages = task.evidence?.values?.pages || [];
  const n = pages.length;
  const first = pages[0];
  const one = n === 1 ? `This page ${(first.issueCodes || [first.issueCode]).map((c) => HEADING_PROBLEM[c] || 'has a heading problem').join(' and ')}.` : null;
  return {
    title: n === 1 ? `Fix the headings of ${pathOf(first.url)}` : `Fix the headings of ${n} pages`,
    why: `${one || `These ${n} pages have heading problems found in your last site audit: a missing or extra main heading, or skipped heading levels.`} Headings work like a table of contents: one clear H1 and levels in order help Google and screen readers understand the page.`,
    steps: [
      `Open each page listed below in ${editorOf(task)}.`,
      'Keep exactly one H1: the main title of the page. If a page has two, turn the second one into an H2 (or plain text if it is not a section title).',
      'Use heading levels in order: H2 for sections, H3 inside an H2 section, and so on, without jumping from H3 to H5. Change the level, not the words.',
      'Save and publish, then press "Mark done". Odito checks the headings after the next site crawl.',
    ],
  };
}

const SCHEMA_PROBLEM = {
  schema_markup: 'has no structured data at all',
  organization_schema: 'describes your business without some recommended details',
  breadcrumblist_schema: 'shows breadcrumbs but has no breadcrumb markup',
  logo_url_returns_200: 'points to a logo address that does not open as an image',
};

function diySchema(task) {
  const pages = task.evidence?.values?.pages || [];
  const n = pages.length;
  const first = pages[0];
  const missing = [...new Set(pages.flatMap((p) => p.details?.organization_schema?.missingFields || []))];
  const one = n === 1 ? `This page ${(first.issueCodes || [first.issueCode]).map((c) => SCHEMA_PROBLEM[c] || 'has a structured data problem').join(', ')}.` : `These ${n} pages have structured data problems found in your last site audit.`;
  const wp = task?.fix?.platform === 'wordpress';
  return {
    title: n === 1 ? `Fix the structured data of ${pathOf(first.url)}` : `Fix the structured data of ${n} pages`,
    why: `${one}${missing.length ? ` Your business details are missing: ${missing.join(', ')}.` : ''} Structured data (schema) tells Google and AI assistants exactly who you are and how your pages fit together.`,
    steps: [
      wp
        ? 'Open your SEO plugin (such as Yoast or Rank Math) and fill in your business details: name, logo, address and social profiles. Most of this markup comes from there.'
        : 'Send this list to your developer (or whoever built the site), or use your website builder\'s SEO or schema settings if it has them.',
      'Business markup (Organization or LocalBusiness): add the missing details listed in the evidence, using your real business name, address and logo only.',
      'Breadcrumb markup: add BreadcrumbList markup that matches the breadcrumb links already shown on the page. The logo address must open the logo image itself.',
      'Check one page with Google\'s Rich Results Test, then press "Mark done". Odito checks the pages after the next site crawl.',
    ],
  };
}

const BUILDERS = {
  'AUTO-TITLE': (t) => pageField(t, { field: 'title', noun: 'page title', bounds: '30–60 characters' }),
  'AUTO-META': (t) => pageField(t, { field: 'meta_description', noun: 'meta description', bounds: '70–160 characters' }),
  'AUTO-ALT': autoAlt,
  'AUTO-CTR': autoCtr,
  'DIY-GBP-POST': diyGbpPost,
  'DIY-REVIEW-REPLY': diyReviewReply,
  'DIY-RANK-DROP': diyRankDrop,
  'DEV-BROKEN-LINKS': devBrokenLinks,
  'DIY-AUTHOR-PROFILE': diyAuthorProfile,
  'DIY-ALT-TEXT': diyAltText,
  'DIY-HEADINGS': diyHeadings,
  'DIY-SCHEMA': diySchema,
};

export function templateExplanation(task) {
  const build = BUILDERS[task.catalogId];
  if (!build) return { title: task.catalogId, why: null, steps: [], source: 'template', promptVersion: null };
  const out = build(task);
  const b = task.batch;
  const title = b?.of > 1 ? `${out.title} (${b.index} of ${b.of})` : out.title;
  return { ...out, title, source: 'template', promptVersion: null };
}

export default { templateExplanation };
