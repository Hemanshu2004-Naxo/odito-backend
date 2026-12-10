import { fitText } from '../aiStrategy/strategyOutputSchema.js';

/**
 * THE CREATIVE DIRECTION of a calendar post, written so the design is strong (2026-12-08).
 *
 * Before: the calendar AI was told to describe "a typographic / editorial treatment", so almost every post got "Clean single image.
 * Off-white background, dark navy headline, simple sans-serif type" - and the design step obeyed it, making pale, empty pictures. Type,
 * headline and layout are Odito's job (its templates draw every word); the direction must give the PICTURE.
 *
 * Now the AI writes ONE concrete picture idea - { object, action, setting } + a picture style - and the code writes the direction from it
 * ("Scene: ... Style: ..."), the same for v4, v5 and a per-post regenerate. A weak idea (a generic notebook, a plain background, people at
 * a laptop, writing inside the picture, a mood instead of an action) is sent back with the reason, like any other refused field.
 *
 * Pure: no AI, no database.
 */

export const SCENE_LIMITS = Object.freeze({ object: 80, action: 100, setting: 80 });
/**
 * v4 picture styles (2026-12-09): 3d_render (the default), photo, photo_object (one real object shot like a product photo) and
 * flat_illustration - flat only when the business's own visual style is illustrated (`allowFlat`), never as a default.
 * (v5 keeps its own list for its stored posts.)
 */
export const DIRECTION_STYLES = Object.freeze(['3d_render', 'photo', 'photo_object', 'flat_illustration']);
const STYLE_LABELS = { photo: 'photo', '3d_render': '3D render', photo_object: 'photo of a real object', flat_illustration: 'flat illustration', illustration: 'illustration', flat_graphic: 'flat graphic' };

/** The style a post gets: an unknown one, or flat when the brand is not illustrated, becomes 3d_render. Returns { style, changed }. */
export function pictureStyleFor(style, { allowFlat = false } = {}) {
  if (!DIRECTION_STYLES.includes(style)) return { style: '3d_render', changed: true };
  if (style === 'flat_illustration' && !allowFlat) return { style: '3d_render', changed: true };
  return { style, changed: false };
}

/** True when the business's own words ask for an illustrated / flat look (brand kit visual style, strategy brand rules). */
export const ILLUSTRATED_BRAND_RE = /\b(illustrat\w*|flat (design|style|graphics?|art)|cartoon\w*|hand[- ]drawn)\b/i;

/** The schema of a scene (shared by every tool that asks for one). */
export const sceneSchema = () => ({
  type: 'object', additionalProperties: false, required: ['object', 'action', 'setting'],
  description: 'The picture of this post: ONE concrete scene that SHOWS its point, so a viewer gets it before reading a word. No words, logos or readable screens in it.',
  properties: {
    object: { type: 'string', maxLength: SCENE_LIMITS.object, description: 'The hero: a specific physical object (or a hand / person doing something), e.g. "a glossy search-result card", "a phone", "a chain".' },
    action: { type: 'string', maxLength: SCENE_LIMITS.action, description: 'What is VISIBLY happening to it that shows the point, e.g. "its description line glows orange while the others stay grey", "one link snaps open".' },
    setting: { type: 'string', maxLength: SCENE_LIMITS.setting, description: 'Where, in a few words, e.g. "floating over a bright desk", "on a white table".' },
  },
});

/** The prompt rule every calendar call gets (v4 batch, v4 regenerate). */
export const CREATIVE_DIRECTION_RULE = `THE PICTURE (scene + pictureStyle): Odito draws every word, the headline, the logo, callouts and the layout itself, so you never describe type, fonts, headline colours, backgrounds or layout. You give the PICTURE: "scene" is ONE concrete idea a 3D artist or photographer could make, that SHOWS the post's point at a glance - a specific object, what is visibly happening to it, and where. pictureStyle is "3d_render" (glossy, colourful 3D - the default, best for ideas, software, services and tips) or "photo" (a bright real photo - for real places, people's hands at work, food, products). Every post gets a DIFFERENT scene.
  Good: "Missing descriptions lose clicks" -> object "a glossy 3D search-result card", action "its description line is an empty grey bar while a cursor hovers over it", setting "floating above a bright desk".
  Good: "Slow pages lose visitors" -> object "a phone", action "shows a spinning loading ring as a stopwatch beside it ticks", setting "on a white table".
  Good: "Fix broken links" -> object "a 3D chain", action "one link snaps open, the two ends pulling apart", setting "on a clean studio floor".
  Good: "What does a page title do?" -> object "a large glossy 3D search-result card", action "its top title bar glows in the brand colour while a magnifying glass hovers over it", setting "floating in a bright studio".
  Bad (refused): "Clean single image, off-white background" (no picture), "a notebook and pen on a desk" (explains nothing), "a laptop on a desk" (an object alone, nothing happens), "people looking at a laptop" (stock cliché), "a calm modern workspace" (a mood, no action), "a sign that says ..." (words in the picture), a dashboard with charts or numbers, handshakes, lightbulbs, rockets, puzzle pieces, chess, targets, thumbs up, stock teams.
  Devices, screens, browser windows and cards ARE allowed when they show no readable text (plain bars and blocks where text would be). The scene must explain THIS post's headline, not the business in general.
  pictureStyle: "3d_render" (default), "photo", "photo_object" (one real object shot like a product photo) or "flat_illustration" (ONLY when the brand's visual style is illustrated).`;

const NEGATED = /\b(no|not|never|avoid|without|instead of|rather than)\b[^.;,]*/gi;
const PLAIN = /\b(off[- ]white|plain (background|backdrop|colou?r)|solid[- ]colou?r (background|backdrop)?|minimal(ist)? (layout|design|image|style)|clean (single )?(image|layout|design|graphic)|typograph(y|ic)|sans[- ]serif|serif|font|text[- ]only|negative space|empty space|headline|supporting (text|line)|layout)\b/i;
// an icon / shape / symbol is only generic when it IS the whole object ("an icon"), not "a glossy 3D map-pin icon over a city"
const GENERIC = /\b(notebooks?|notepads?|open book|journal|blank (page|sheet|paper|card|canvas|screen)|empty (page|sheet|desk|room|background)|abstract (shapes?|art|background|representation))\b|^\s*(an? |some |the )?(simple |generic |abstract )?(icons?|symbols?|shapes?|background)\s*$/i;
const CLICHE = /\b(hand ?shakes?|light ?bulbs?|rockets?|thumbs? up|puzzle pieces?|chess|targets? with (an )?arrow|high[- ]fiv\w*|dashboards?|(people|team|colleagues|group|coworkers)\b[^.]{0,40}\b(laptop|computer|screen|monitor|table|meeting)|meeting room|smiling (team|group))\b/i;
// only READABLE writing is a problem (the image model garbles it); "a page title bar glowing" or "the business's logo" are not sentences
const WRITING = /\b(signs? (saying|that says|reading)|sticky notes? (saying|reading|with the words)|(text|words|letters|message) (saying|reading|that says?|spelling)|spell(s|ing)? out|written (on|across)|labell?ed (with|as))\b/i;
// a device on its own (with no visible state) explains nothing: "a laptop", "a laptop on a desk"
const DEVICE_ALONE = /^\s*(an? |the )?(open |closed |modern |sleek )?(laptop|computer|desktop computer|monitor|tablet|phone|smartphone)( (on|at) (a|the) (desk|table))?\s*$/i;
// the words of a direction that only describe a style, never a picture
const STYLE_WORDS = /\b(clean|simple|minimal(ist)?|modern|plain|bright|calm|elegant|professional|sleek|soft|neutral|bold|vivid|colou?rful|premium|polished|glossy|subtle|light|dark|warm|cool|image|picture|design|style|look|feel|background|backdrop|single|one|with|and|a|an|the|of|in|on|for|to|colou?rs?|brand|white|off|navy|blue|tones?|palette|aesthetic|layout|typograph\w*|sans[- ]serif|serif|font|type|text|headline|space|negative|empty)\b/gi;
const MOOD_ONLY = /^(calm|clean|modern|minimal|simple|professional|bright|neutral|elegant|soft|warm|cozy|sleek|stylish|subtle)\b[\s,\w-]{0,30}$/i;

const clean = (s) => String(s || '').replace(NEGATED, ' ');

const STOP = new Set(['this', 'that', 'with', 'your', 'from', 'what', 'when', 'have', 'they', 'them', 'their', 'into', 'over', 'more', 'most', 'does', 'will', 'about', 'which', 'while', 'where', 'there', 'these', 'those', 'than', 'then', 'just', 'only', 'each', 'very', 'some', 'here', 'why', 'how']);
/** Content-word stems (first 5 letters of words of 4+ letters) - a cheap, language-light way to see whether two texts share a subject. */
export function stems(text) {
  return new Set((String(text || '').toLowerCase().match(/\p{L}{4,}/gu) || []).filter((w) => !STOP.has(w)).map((w) => w.slice(0, 5)));
}

/**
 * Whether a scene is about the post at all: it shares at least one content word with what the post says (topic, headline, slides,
 * brief, caption). A scene sharing none ("a mountain at sunrise" for "What does a page title do?") is advice, sent back once.
 */
export function sceneUnrelated(scene, about) {
  if (!about || !scene) return false;
  const post = stems(about);
  if (post.size < 3) return false; // too little text to judge
  const words = (t) => (String(t || '').toLowerCase().match(/\p{L}{4,}/gu) || []);
  const sceneWords = words(`${scene.object} ${scene.action} ${scene.setting}`);
  const postWords = words(about);
  // a shared stem, or one word inside another ("toothbrush" / "brushing", "headline" / "head")
  for (const w of sceneWords) {
    if (post.has(w.slice(0, 5))) return false;
    for (const pw of postWords) if (w.includes(pw.slice(0, 5)) || pw.includes(w.slice(0, 5))) return false;
  }
  return true;
}

/**
 * The safe, concrete scene used when the AI's scene is still unusable after its rewrite: never empty, never a notebook. Built from the
 * headline so it still points at the post's point; the brand colour gives it life. (The person can change it in the editor.)
 */
export function defaultScene({ headline = '', topic = '' } = {}) {
  const subject = String(headline || topic || 'this post').replace(/[?!.]+$/, '').trim().slice(0, 60);
  return {
    object: 'a large glossy 3D card with a bold brand-colour symbol of the idea',
    action: `rises out of a row of plain grey cards and glows, standing for "${subject}"`.slice(0, SCENE_LIMITS.action),
    setting: 'on a bright studio table with soft shadows',
  };
}

/** A free-text direction made only of style words ("clean, simple, minimal image") - no object, no picture. */
export function styleWordsOnly(text) {
  const rest = clean(text).replace(STYLE_WORDS, ' ').replace(/[^\p{L}]+/gu, ' ').trim();
  return Boolean(String(text || '').trim()) && rest.split(/\s+/).filter((w) => w.length > 2).length === 0;
}

/**
 * The check of a scene, in two kinds (2026-12-08, after a real run stopped at 8 of 13 posts on these checks):
 *   - required: the scene is missing its object or a real action - the AI can always fix that, so it stays a refusal;
 *   - advice:   a weaker picture idea (cliché, generic prop, type words, writing, a mood). It sends the post back ONCE with the reason;
 *               on a rewrite it is ACCEPTED and noted - a matter of taste must never stop a calendar.
 * `path` prefixes each message (e.g. "items[2].scene").
 */
export function sceneCheck(scene, path = 'scene', { about = '' } = {}) {
  const required = [];
  const advice = [];
  if (!scene || typeof scene !== 'object') return { required: [`${path}: must be an object { object, action, setting }: one concrete picture that shows the post's point`], advice };
  const object = String(scene.object || '').trim();
  const action = String(scene.action || '').trim();
  const setting = String(scene.setting || '').trim();
  const all = clean(`${object}. ${action}. ${setting}`);
  if (!object) required.push(`${path}.object: name the specific object (or hand / person) the picture shows`);
  if (!action || action.split(/\s+/).length < 3) required.push(`${path}.action: say what is VISIBLY happening to the object that shows the post's point (at least a few words)`);
  else if (MOOD_ONLY.test(action)) advice.push(`${path}.action: "${action}" is a mood, not something happening - show the object doing or changing something`);
  let m;
  if (DEVICE_ALONE.test(object) && !/\b(glow|show|display|flash|spin|light|open|snap|pop|rise|fall|click|tap|swipe|turn|change|fill|empty|break|grow|move|zoom)\w*\b/i.test(action)) advice.push(`${path}.object: "${object}" on its own explains nothing - show what is visibly happening on or to it`);
  if (object && action && sceneUnrelated(scene, about)) advice.push(`${path}: the scene does not show anything from this post's headline or topic - picture THIS post's point`);
  if ((m = clean(object).match(GENERIC))) advice.push(`${path}.object: "${m[0].trim()}" explains nothing - choose an object whose state or action shows this post's point`);
  if ((m = all.match(PLAIN))) advice.push(`${path}: "${m[0]}" is about type or layout, which Odito draws itself - describe only the picture (object, action, setting)`);
  if ((m = all.match(CLICHE))) advice.push(`${path}: "${m[0]}" is a stock cliché - choose a specific object that shows the point`);
  if ((m = all.match(WRITING))) advice.push(`${path}: "${m[0]}" needs writing inside the picture, which has none - show the point without words`);
  return { required, advice };
}

/** Every problem of a scene, both kinds ([] = a strong picture idea). */
export function sceneProblems(scene, path = 'scene') {
  const { required, advice } = sceneCheck(scene, path);
  return [...required, ...advice];
}

/**
 * Applies a scene check inside a validator. On a FIRST answer (`lenient` false) every problem fails, so the post is asked again with
 * the reasons. On the rewrite nothing fails any more (2026-12-09: "retry once, then use a safe concrete default"): advice is accepted
 * with a note, and a scene that is still missing its object or action - or is empty - is replaced by `defaultScene(fallback)`.
 * Returns the scene to use.
 */
export function applySceneCheck(scene, path, { lenient = false, fail, adjusted, about = '', fallback = {} }) {
  const { required, advice } = sceneCheck(scene, path, { about });
  const split = (problem) => [problem.split(':')[0], problem.slice(problem.indexOf(':') + 1).trim()];
  if (!lenient) {
    for (const problem of [...required, ...advice]) fail(...split(problem));
    return scene;
  }
  if (required.length) {
    adjusted.push(`${path}: still unusable after a rewrite, so a safe default scene was used`);
    return defaultScene(fallback);
  }
  for (const problem of advice) adjusted.push(`${problem} (accepted after a rewrite)`);
  return scene;
}

/**
 * A free-text direction (an old item, a test fixture) that is only about type / layout / a plain background - the kind that made empty
 * designs. Returns the reason, or null when it may be kept.
 */
export function weakDirection(text) {
  if (styleWordsOnly(text)) return 'it is only style words ("clean", "simple", "minimal") with no picture in it';
  const t = clean(text);
  const m = t.match(/\b(off[- ]white|plain (background|backdrop)|solid[- ]colou?r background|typograph(y|ic)|sans[- ]serif|text[- ]only|clean single image|minimal(ist)? (layout|design))\b/i);
  return m ? `"${m[0]}" describes type or an empty background, not a picture` : null;
}

/**
 * The direction the design step reads, written by code from the scene: "Scene: <object> - <action> - <setting>. Style: <style>, vivid
 * colour with the brand colours as accents." Fits the 360-character field (the scene is first, so a fit only shortens the end).
 */
export function directionFromScene(scene, pictureStyle) {
  if (!scene) return '';
  const parts = [scene.object, scene.action, scene.setting].map((x) => String(x || '').trim().replace(/[.\s]+$/, '')).filter(Boolean);
  const style = STYLE_LABELS[pictureStyle] || pictureStyle || '3D render';
  return fitText(`Scene: ${parts.join(' - ')}. Style: ${style}, vivid colour with the brand colours as accents.`, 360);
}

export default { CREATIVE_DIRECTION_RULE, sceneSchema, sceneCheck, sceneProblems, applySceneCheck, weakDirection, directionFromScene, defaultScene, sceneUnrelated, styleWordsOnly, pictureStyleFor, DIRECTION_STYLES, SCENE_LIMITS };
