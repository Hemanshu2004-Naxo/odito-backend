/**
 * "Complete your author profile" (Author & Schema Auto-Fix, Step 6): reads and saves the facts Odito never invents
 * (real name, bio, job title, topics, profile links, works-for-this-site, photo) as odito_* user meta through the
 * Bridge (1.10.0), and turns the opt-in Odito author box on/off. After a save the caller re-runs the preview, so the
 * plan is built from what the owner entered.
 *
 * Validation here mirrors the Bridge's (class-author-profile.php) so the form gets a message per field before anything
 * is sent; the Bridge validates again and is the authority. Only the fields sent change. The form's profile_hash is
 * sent with every save: a profile edited in WordPress after the form was opened is never overwritten (CONFLICT).
 */
import sharp from 'sharp';
import oditoSeoBridgeService from '../../external_integration/service/oditoSeoBridgeService.js';
import wordPressService from '../../external_integration/service/wordPressService.js';

export class AuthorProfileError extends Error {
  constructor(code, message, status = 422, extra = {}) {
    super(message);
    this.name = 'AuthorProfileError';
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

export const PROFILE_FIELDS = Object.freeze(['display_name', 'bio', 'job_title', 'knows_about', 'same_as', 'works_for_site']);
export const PHOTO_MAX_BYTES = 8 * 1024 * 1024;
export const PHOTO_MIN_SIDE = 96;
const PHOTO_FORMATS = { jpeg: { mime: 'image/jpeg', ext: 'jpg' }, png: { mime: 'image/png', ext: 'png' }, webp: { mime: 'image/webp', ext: 'webp' } };

const len = (s) => [...String(s)].length;
const clean = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();

/** Placeholder names Odito never publishes (same list idea as the rules' classifyAuthorName). */
const PLACEHOLDER_NAMES = new Set(['admin', 'administrator', 'editor', 'author', 'user', 'webmaster', 'root', 'test', 'guest', 'staff', 'team']);

/**
 * Cleans the form's fields. Returns { fields, errors } where errors maps a field to a message the form shows next to
 * it. Unknown fields are an error (the client names only these fields).
 */
export function validateProfileFields(input) {
  const fields = {};
  const errors = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { fields, errors: { form: 'Send the fields to save.' } };
  for (const [key, raw] of Object.entries(input)) {
    if (!PROFILE_FIELDS.includes(key)) { errors[key] = 'This is not an author profile field.'; continue; }
    switch (key) {
      case 'display_name': {
        const v = clean(raw).replace(/\s+/g, ' ');
        if (len(v) < 2 || len(v) > 100) errors[key] = 'Enter the author\'s real name (2 to 100 characters).';
        else if (PLACEHOLDER_NAMES.has(v.toLowerCase()) || /@/.test(v)) errors[key] = `"${v}" is not a person's name. Enter the author's real name.`;
        else fields[key] = v;
        break;
      }
      case 'bio': {
        const v = clean(raw);
        if (len(v) > 1000) errors[key] = 'Keep the bio under 1000 characters.';
        else if (v && v.split(/\s+/).length < 6) errors[key] = 'Write at least 6 words: who the author is and what they know.';
        else fields[key] = v;
        break;
      }
      case 'job_title': {
        const v = clean(raw).replace(/\s+/g, ' ');
        if (len(v) > 100) errors[key] = 'Keep the job title under 100 characters.';
        else fields[key] = v;
        break;
      }
      case 'knows_about': {
        if (!Array.isArray(raw)) { errors[key] = 'Send the topics as a list.'; break; }
        const seen = new Map();
        for (const t of raw) {
          const v = clean(t).replace(/\s+/g, ' ');
          if (!v) continue;
          if (len(v) > 60) { errors[key] = 'Keep each topic under 60 characters.'; break; }
          if (!seen.has(v.toLowerCase())) seen.set(v.toLowerCase(), v);
        }
        if (!errors[key] && seen.size > 10) errors[key] = 'Add at most 10 topics.';
        if (!errors[key]) fields[key] = [...seen.values()];
        break;
      }
      case 'same_as': {
        if (!Array.isArray(raw)) { errors[key] = 'Send the profile links as a list.'; break; }
        const seen = new Set();
        for (const u of raw) {
          const v = clean(u);
          if (!v) continue;
          let url;
          try { url = new URL(v); } catch { url = null; }
          if (!url || !['https:', 'http:'].includes(url.protocol) || !url.hostname.includes('.')) {
            errors[key] = `"${v.slice(0, 80)}" is not a full web address. Start it with https://`;
            break;
          }
          seen.add(url.toString());
        }
        if (!errors[key] && seen.size > 10) errors[key] = 'Add at most 10 profile links.';
        if (!errors[key]) fields[key] = [...seen];
        break;
      }
      case 'works_for_site':
        if (typeof raw !== 'boolean') errors[key] = 'Choose yes or no.';
        else fields[key] = raw;
        break;
      default:
        break;
    }
  }
  if (!Object.keys(fields).length && !Object.keys(errors).length) errors.form = 'Change at least one field to save.';
  return { fields, errors };
}

function shapeAuthor(a) {
  if (!a?.editable) return { userId: a?.user_id, editable: false, displayName: a?.display_name || '' };
  const v = a.values || {};
  return {
    userId: a.user_id,
    editable: true,
    displayName: v.display_name || '',
    values: {
      display_name: v.display_name || '',
      bio: v.bio || '',
      job_title: v.job_title || '',
      knows_about: Array.isArray(v.knows_about) ? v.knows_about : [],
      same_as: Array.isArray(v.same_as) ? v.same_as : [],
      works_for_site: Boolean(v.works_for_site),
    },
    profileHash: a.profile_hash,
    photo: a.photo?.url ? { url: a.photo.url, source: a.photo.source, uploaded: a.photo.source === 'odito' } : null,
    authorBox: Boolean(a.author_box),
    archiveUrl: a.archive_url || null,
  };
}

function withDeps(deps = {}) {
  return {
    bridge: deps.bridge || oditoSeoBridgeService,
    wp: deps.wp || wordPressService,
    now: deps.now || (() => Date.now()),
  };
}

async function requireBridge(connection, d) {
  const status = await d.bridge.getBridgeStatus(connection);
  if (!status.installed) throw new AuthorProfileError('BRIDGE_REQUIRED', 'Install the Odito SEO Bridge plugin on your site to save the author profile from Odito.', 409, { action: 'install_bridge' });
  if (!status.authorProfileSupported) throw new AuthorProfileError('BRIDGE_UPDATE_REQUIRED', 'Update the Odito SEO Bridge plugin to version 1.10.0 or newer to save the author profile from Odito.', 409, { action: 'update_bridge' });
}

/** { authors: [...], topicSuggestions: [category names], siteName } for the post's authors. */
export async function readProfile({ connection, postId }, deps = {}) {
  const d = withDeps(deps);
  await requireBridge(connection, d);
  const data = await d.bridge.readAuthorProfiles(connection, postId);
  return {
    authors: (data?.authors || []).map(shapeAuthor),
    topicSuggestions: (data?.categories || []).filter((c) => typeof c === 'string').slice(0, 10),
    siteName: typeof data?.site_name === 'string' ? data.site_name : '',
  };
}

async function authorOf(connection, postId, userId, d) {
  const profile = await readProfile({ connection, postId }, d);
  const author = profile.authors.find((a) => String(a.userId) === String(userId));
  if (!author) throw new AuthorProfileError('AUTHOR_NOT_FOUND', 'This person is not an author of this page.', 404);
  if (!author.editable) throw new AuthorProfileError('PERMISSION_DENIED', 'The WordPress account connected to Odito cannot edit this author\'s profile. Ask an administrator to connect, or edit the profile in WordPress.', 403);
  return { profile, author };
}

function profileConflict(error) {
  if (error?.code === 'CONFLICT') {
    return new AuthorProfileError('PROFILE_CHANGED', 'This author profile was changed in WordPress after you opened the form, so nothing was saved. Reload the form to see the current profile.', 409);
  }
  if (error?.code === 'INVALID_VALUE') {
    return new AuthorProfileError('INVALID_VALUE', error.message, 422, { fields: { [error.field || 'form']: error.message } });
  }
  return error;
}

/** Saves the fields the owner changed; returns the author's profile as WordPress now holds it. */
export async function saveProfile({ connection, postId, userId, fields: input, expectedHash }, deps = {}) {
  const d = withDeps(deps);
  const { fields, errors } = validateProfileFields(input);
  if (Object.keys(errors).length) throw new AuthorProfileError('INVALID_VALUE', 'Some fields need a change before the profile can be saved.', 422, { fields: errors });
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new AuthorProfileError('INVALID_VALUE', 'Reload the form and try again.', 400);
  await authorOf(connection, postId, userId, d);
  let res;
  try {
    res = await d.bridge.putAuthorProfile(connection, postId, userId, { fields, expectedHash });
  } catch (error) {
    throw profileConflict(error);
  }
  const { author } = await authorOf(connection, postId, userId, d);
  return { author, changed: Array.isArray(res?.changed) ? res.changed : [] };
}

/**
 * Uploads the author's photo to the media library and sets it as their Odito photo. The image is checked by decoding
 * it (not by its name or declared type): JPEG, PNG or WEBP, at least 96x96, at most 8MB.
 */
export async function uploadPhoto({ connection, postId, userId, file, expectedHash }, deps = {}) {
  const d = withDeps(deps);
  if (!file?.buffer?.length) throw new AuthorProfileError('INVALID_VALUE', 'Choose a photo to upload.', 400, { fields: { photo: 'Choose a photo to upload.' } });
  if (file.buffer.length > PHOTO_MAX_BYTES) throw new AuthorProfileError('INVALID_VALUE', 'The photo must be 8MB or smaller.', 413, { fields: { photo: 'The photo must be 8MB or smaller.' } });
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new AuthorProfileError('INVALID_VALUE', 'Reload the form and try again.', 400);
  let meta;
  try {
    meta = await sharp(file.buffer, { failOn: 'error' }).metadata();
  } catch {
    meta = null;
  }
  const format = meta && PHOTO_FORMATS[meta.format];
  if (!format) throw new AuthorProfileError('INVALID_VALUE', 'The file is not a JPEG, PNG or WEBP image.', 422, { fields: { photo: 'Use a JPEG, PNG or WEBP image.' } });
  if ((meta.width || 0) < PHOTO_MIN_SIDE || (meta.height || 0) < PHOTO_MIN_SIDE) {
    throw new AuthorProfileError('INVALID_VALUE', `The photo is too small (${meta.width}x${meta.height}). Use one at least ${PHOTO_MIN_SIDE}x${PHOTO_MIN_SIDE} pixels.`, 422, { fields: { photo: `Use a photo at least ${PHOTO_MIN_SIDE}x${PHOTO_MIN_SIDE} pixels.` } });
  }
  const { author } = await authorOf(connection, postId, userId, d);
  if (author.profileHash !== expectedHash) throw profileConflict({ code: 'CONFLICT' });
  const uploaded = await d.wp.uploadMedia(connection, {
    buffer: file.buffer, mimeType: format.mime, filename: `odito-author-${Number(userId)}-${d.now()}.${format.ext}`, altText: author.displayName,
  });
  try {
    await d.bridge.putAuthorProfile(connection, postId, userId, { fields: { avatar_id: uploaded.id }, expectedHash });
  } catch (error) {
    throw profileConflict(error);
  }
  const after = await authorOf(connection, postId, userId, d);
  return { author: after.author, mediaId: uploaded.id };
}

/** Turns the opt-in author box on or off for one author. Needs a name and a bio (the box shows them). */
export async function setAuthorBox({ connection, postId, userId, enabled }, deps = {}) {
  const d = withDeps(deps);
  if (typeof enabled !== 'boolean') throw new AuthorProfileError('INVALID_VALUE', 'enabled must be true or false.', 400);
  const { author } = await authorOf(connection, postId, userId, d);
  if (enabled && !(author.values.bio || '').trim()) {
    throw new AuthorProfileError('INVALID_VALUE', 'Add a short bio first: the author box shows it.', 422, { fields: { bio: 'Add a short bio: the author box shows it.' } });
  }
  try {
    await d.bridge.putAuthorBox(connection, postId, userId, { enabled });
  } catch (error) {
    throw profileConflict(error);
  }
  const after = await authorOf(connection, postId, userId, d);
  return { author: after.author };
}

export default { readProfile, saveProfile, uploadPhoto, setAuthorBox, validateProfileFields, AuthorProfileError };
