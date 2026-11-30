/**
 * Agent writer for an image's alt text in the WordPress media library, through the Odito SEO Bridge (1.5.0+):
 * GET/PUT /odito/v1/media/{attachmentId}/alt. Attachment-level only (the alt stored on the media item); alt text
 * inside page-builder modules (Divi) is not an agent tool in v1.
 *
 * Target: { attachmentId, url } where url is the image's address. The attachment's file path is read when the change is
 * proposed and stored on the target; every write and undo is a database-level compare-and-set on BOTH the alt text
 * (`expected`) and that file (`expectedFile`), so a replaced image or an edited alt is never overwritten.
 * Value: the alt text as stored ('' when the image has none). Rules: mediaFix/altText.js validateProposedAlt (the same
 * rules as the Task flow) and the value must already be in its normalized form.
 */
import oditoSeoBridgeService from '../../../external_integration/service/oditoSeoBridgeService.js';
import { validateProposedAlt } from '../../../external_integration/mediaFix/altText.js';
import { WriterError } from '../writerContract.js';
import { siteCall } from './common.js';

export function createImageAltWriter({ bridge = oditoSeoBridgeService } = {}) {
  async function swap(site, target, value, { expected }) {
    if (!target.file) throw new WriterError('refused', 'INVALID_TARGET', 'The image file is unknown; propose the change again.');
    await siteCall(() => bridge.swapMediaAlt(site.connection, target.id, { value: value ?? '', expected: expected ?? '', expectedFile: target.file }));
    return { conditional: true };
  }

  return Object.freeze({
    tool: 'image_alt',
    async resolveTarget(site, raw) {
      const id = Number(raw?.attachmentId);
      if (!Number.isInteger(id) || id <= 0) throw new WriterError('refused', 'INVALID_TARGET', 'A WordPress attachment id is required.');
      if (typeof raw?.url !== 'string' || !/^https?:\/\//i.test(raw.url)) throw new WriterError('refused', 'INVALID_TARGET', 'The image URL is required.');
      const media = await siteCall(() => bridge.readMediaAlt(site.connection, id));
      if (!media?.file) throw new WriterError('refused', 'INVALID_TARGET', 'This attachment has no file on the site.');
      return { type: 'attachment', id, url: raw.url, field: 'alt', file: media.file };
    },
    validate(after) {
      const result = validateProposedAlt(after);
      if (!result.ok) throw new WriterError('refused', 'VALUE_OUT_OF_BOUNDS', result.errors[0], { errors: result.errors });
      if (result.value !== after) throw new WriterError('refused', 'VALUE_NOT_STORABLE_AS_IS', 'Alt text must not have leading/trailing or repeated spaces.');
    },
    minBridgeVersion: () => '1.5.0',
    conditionalWrites: () => true,
    async readLive(site, target) {
      const media = await siteCall(() => bridge.readMediaAlt(site.connection, target.id));
      return typeof media?.alt === 'string' ? media.alt : '';
    },
    write: swap,
    restore: swap,
  });
}

export default createImageAltWriter;
