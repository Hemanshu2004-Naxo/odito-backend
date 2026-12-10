import '../../../../testing/testDbGuard.js'; // refuses odito_dev / remote MongoDB in tests (must stay first)
/**
 * referenceCarryOver (2026-12-09 bug: a text change after a reference design went back to the template design). Real MongoDB.
 * Run with an ISOLATED database, never odito_dev:
 *   MONGO_URI=mongodb://localhost:27017/odito_test_reference node --test src/modules/social_meta/service/aiDesign/referenceCarryOver.test.js
 */
import 'dotenv/config';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import SocialDesignGeneration from '../../model/SocialDesignGeneration.js';
import { referenceCarryOver } from './socialDesignGenerationService.js';

const uri = process.env.MONGO_URI || '';
const safe = /odito_test/.test(uri);
let up = false;

before(async () => {
  if (!safe) return;
  try { await mongoose.connect(uri, { serverSelectionTimeoutMS: 1500 }); up = true; } catch { up = false; }
});
after(async () => { if (up) { await mongoose.connection.db.dropDatabase(); await mongoose.disconnect(); } });

const P = new mongoose.Types.ObjectId();
const PUB_ID = new mongoose.Types.ObjectId();
const media = (name) => `http://localhost:5000/storage/social_media/${P}/${name}.jpg`;
const gen = (over) => SocialDesignGeneration.create({
  project_id: P, publication_id: PUB_ID, status: 'ready', active: false, platform: 'instagram', contentVersion: 1, baseDesignVersion: 1, baseApprovalState: 'design_review', ...over,
});

describe('referenceCarryOver', () => {
  test('C1: current design built from a reference -> the same reference + the current design file; replaced or plain designs -> null', async (t) => {
    if (!up) { t.skip(safe ? 'MongoDB not reachable' : 'MONGO_URI is not an odito_test database'); return; }
    await gen({ userReference: { url: media('ref'), storageKey: `${P}/ref.jpg` }, result: { designVersion: 14, mediaUrl: media('v14') } });
    await gen({ result: { designVersion: 15, mediaUrl: media('v15') } });

    const onV14 = { _id: PUB_ID, project_id: P, designVersion: 14, media: [{ url: media('v14') }] };
    const c = await referenceCarryOver(onV14);
    assert.deepEqual(c.userReference, { url: media('ref'), storageKey: `${P}/ref.jpg` });
    assert.deepEqual(c.referenceBase, { url: media('v14'), storageKey: `${P}/v14.jpg` });

    // the template design (no reference) is current: nothing to carry
    assert.equal(await referenceCarryOver({ _id: PUB_ID, project_id: P, designVersion: 15, media: [{ url: media('v15') }] }), null);
    // same version number but the person uploaded their own image since: nothing to carry
    assert.equal(await referenceCarryOver({ ...onV14, media: [{ url: media('uploaded') }] }), null);
  });
});
