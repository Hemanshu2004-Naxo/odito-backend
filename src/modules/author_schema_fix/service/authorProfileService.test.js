import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { readProfile, saveProfile, uploadPhoto, setAuthorBox, validateProfileFields } from './authorProfileService.js';

const hashOf = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

/** A fake Bridge 1.10.0 holding one author (user 7) the connected account can edit, and one it cannot (user 9). */
function fakeBridge({ version = true } = {}) {
  const state = {
    values: { display_name: 'admin', bio: '', job_title: '', knows_about: [], same_as: [], works_for_site: false, avatar_id: 0 },
    box: false,
    calls: [],
  };
  const profileHash = () => hashOf(state.values);
  const bridge = {
    state,
    profileHash,
    async getBridgeStatus() { return { installed: true, authorProfileSupported: version }; },
    async readAuthorProfiles(connection, postId) {
      state.calls.push(['read', postId]);
      return {
        authors: [
          { user_id: 7, editable: true, values: { ...state.values }, profile_hash: profileHash(), photo: state.values.avatar_id ? { source: 'odito', url: `https://site.test/p${state.values.avatar_id}.jpg` } : { source: 'avatar', url: 'https://gravatar.test/x' }, author_box: state.box, archive_url: 'https://site.test/author/admin/' },
          { user_id: 9, editable: false, display_name: 'Guest Writer' },
        ],
        categories: ['Technical SEO', 'Site speed'],
        site_name: 'Site Test',
      };
    },
    async putAuthorProfile(connection, postId, userId, { fields, expectedHash }) {
      state.calls.push(['put', userId, fields, expectedHash]);
      if (expectedHash !== profileHash()) { const e = new Error('changed'); e.code = 'CONFLICT'; throw e; }
      const changed = Object.keys(fields).filter((k) => JSON.stringify(state.values[k]) !== JSON.stringify(fields[k]));
      Object.assign(state.values, fields);
      return { changed };
    },
    async putAuthorBox(connection, postId, userId, { enabled }) { state.calls.push(['box', userId, enabled]); state.box = enabled; return { author_box: enabled }; },
  };
  return bridge;
}

const fakeWp = () => {
  const uploads = [];
  return { uploads, async uploadMedia(connection, input) { uploads.push(input); return { id: 501, url: 'https://site.test/p501.jpg' }; } };
};

const png = (w, h) => sharp({ create: { width: w, height: h, channels: 3, background: '#556677' } }).png().toBuffer();

describe('validateProfileFields: one message per field, nothing invented', () => {
  test('clean values pass; placeholders, short bios, bad links and unknown fields are refused with a message', () => {
    const ok = validateProfileFields({
      display_name: '  Priya   Sharma ', bio: 'Priya leads technical SEO audits for agency clients.', job_title: 'SEO Lead',
      knows_about: ['Technical SEO', 'technical seo', ' Core Web Vitals '], same_as: ['https://www.linkedin.com/in/priya'], works_for_site: true,
    });
    assert.deepEqual(ok.errors, {});
    assert.equal(ok.fields.display_name, 'Priya Sharma');
    assert.deepEqual(ok.fields.knows_about, ['Technical SEO', 'Core Web Vitals'], 'first spelling kept, duplicates dropped');
    const bad = validateProfileFields({ display_name: 'admin', bio: 'Too short.', same_as: ['linkedin'], works_for_site: 'yes', twitter: 'x' });
    assert.match(bad.errors.display_name, /not a person's name/);
    assert.match(bad.errors.bio, /at least 6 words/);
    assert.match(bad.errors.same_as, /full web address/);
    assert.equal(bad.errors.works_for_site, 'Choose yes or no.');
    assert.match(bad.errors.twitter, /not an author profile field/);
    assert.deepEqual(bad.fields, {});
    assert.deepEqual(validateProfileFields({}).errors, { form: 'Change at least one field to save.' });
    assert.deepEqual(validateProfileFields({ bio: '' }).fields, { bio: '' }, 'clearing a field is allowed');
  });
});

describe('author profile through the Bridge', () => {
  test('read: editable author with values + hash; a non-editable author shows only its name; categories are topic examples', async () => {
    const bridge = fakeBridge();
    const p = await readProfile({ connection: {}, postId: 12 }, { bridge });
    assert.equal(p.authors.length, 2);
    assert.deepEqual(p.authors[1], { userId: 9, editable: false, displayName: 'Guest Writer' });
    assert.equal(p.authors[0].profileHash, bridge.profileHash());
    assert.deepEqual(p.topicSuggestions, ['Technical SEO', 'Site speed']);
  });

  test('an old Bridge: update required, nothing read', async () => {
    const bridge = fakeBridge({ version: false });
    await assert.rejects(() => readProfile({ connection: {}, postId: 12 }, { bridge }), (e) => e.code === 'BRIDGE_UPDATE_REQUIRED' && e.status === 409);
    assert.equal(bridge.state.calls.length, 0);
  });

  test('save: only the cleaned fields are sent, with the form\'s hash; the answer is what WordPress now holds', async () => {
    const bridge = fakeBridge();
    const hash = bridge.profileHash();
    const r = await saveProfile({ connection: {}, postId: 12, userId: 7, fields: { display_name: 'Priya Sharma', bio: 'Priya leads technical SEO audits for agency clients.' }, expectedHash: hash }, { bridge });
    assert.deepEqual(r.changed, ['display_name', 'bio']);
    assert.equal(r.author.values.display_name, 'Priya Sharma');
    const put = bridge.state.calls.find((c) => c[0] === 'put');
    assert.deepEqual(put, ['put', 7, { display_name: 'Priya Sharma', bio: 'Priya leads technical SEO audits for agency clients.' }, hash]);
  });

  test('save: invalid fields are refused before anything is sent', async () => {
    const bridge = fakeBridge();
    await assert.rejects(
      () => saveProfile({ connection: {}, postId: 12, userId: 7, fields: { display_name: 'admin' }, expectedHash: bridge.profileHash() }, { bridge }),
      (e) => e.code === 'INVALID_VALUE' && /not a person's name/.test(e.fields.display_name),
    );
    assert.ok(!bridge.state.calls.some((c) => c[0] === 'put'));
  });

  test('save: the profile changed in WordPress after the form opened -> PROFILE_CHANGED, nothing overwritten', async () => {
    const bridge = fakeBridge();
    const stale = bridge.profileHash();
    bridge.state.values.bio = 'Edited in WordPress by the owner meanwhile, six words.';
    await assert.rejects(
      () => saveProfile({ connection: {}, postId: 12, userId: 7, fields: { job_title: 'SEO Lead' }, expectedHash: stale }, { bridge }),
      (e) => e.code === 'PROFILE_CHANGED' && e.status === 409,
    );
    assert.equal(bridge.state.values.job_title, '');
  });

  test('save: an author the connected account cannot edit, or a user who is not an author of the page, is refused', async () => {
    const bridge = fakeBridge();
    await assert.rejects(() => saveProfile({ connection: {}, postId: 12, userId: 9, fields: { job_title: 'x' }, expectedHash: bridge.profileHash() }, { bridge }), (e) => e.code === 'PERMISSION_DENIED');
    await assert.rejects(() => saveProfile({ connection: {}, postId: 12, userId: 3, fields: { job_title: 'x' }, expectedHash: bridge.profileHash() }, { bridge }), (e) => e.code === 'AUTHOR_NOT_FOUND');
  });

  test('photo: decoded, at least 96x96, uploaded with a server-chosen name and the author name as alt, then set as the Odito photo', async () => {
    const bridge = fakeBridge();
    bridge.state.values.display_name = 'Priya Sharma';
    const wp = fakeWp();
    const r = await uploadPhoto({ connection: {}, postId: 12, userId: 7, file: { buffer: await png(200, 200), originalname: '../../evil.php.png' }, expectedHash: bridge.profileHash() }, { bridge, wp, now: () => 1700000000000 });
    assert.equal(r.mediaId, 501);
    assert.deepEqual([wp.uploads[0].filename, wp.uploads[0].mimeType, wp.uploads[0].altText], ['odito-author-7-1700000000000.png', 'image/png', 'Priya Sharma']);
    assert.equal(bridge.state.values.avatar_id, 501);
    assert.equal(r.author.photo.uploaded, true);
  });

  test('photo: not an image, too small, or a stale form -> refused, nothing uploaded', async () => {
    const bridge = fakeBridge();
    const wp = fakeWp();
    const hash = bridge.profileHash();
    const tiny = await png(40, 40);
    const fine = await png(200, 200);
    await assert.rejects(() => uploadPhoto({ connection: {}, postId: 12, userId: 7, file: { buffer: Buffer.from('<?php echo 1; ?>') }, expectedHash: hash }, { bridge, wp }), (e) => e.code === 'INVALID_VALUE' && /JPEG, PNG or WEBP/.test(e.fields.photo));
    await assert.rejects(() => uploadPhoto({ connection: {}, postId: 12, userId: 7, file: { buffer: tiny }, expectedHash: hash }, { bridge, wp }), (e) => /at least 96x96/.test(e.fields.photo));
    await assert.rejects(() => uploadPhoto({ connection: {}, postId: 12, userId: 7, file: { buffer: fine }, expectedHash: 'a'.repeat(64) }, { bridge, wp }), (e) => e.code === 'PROFILE_CHANGED');
    assert.equal(wp.uploads.length, 0);
  });

  test('author box: needs a bio first; then turns on and off', async () => {
    const bridge = fakeBridge();
    await assert.rejects(() => setAuthorBox({ connection: {}, postId: 12, userId: 7, enabled: true }, { bridge }), (e) => e.code === 'INVALID_VALUE' && Boolean(e.fields.bio));
    bridge.state.values.bio = 'Priya leads technical SEO audits for agency clients.';
    assert.equal((await setAuthorBox({ connection: {}, postId: 12, userId: 7, enabled: true }, { bridge })).author.authorBox, true);
    assert.equal((await setAuthorBox({ connection: {}, postId: 12, userId: 7, enabled: false }, { bridge })).author.authorBox, false);
  });
});
