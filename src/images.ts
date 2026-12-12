import { createHash } from 'node:crypto';
import type { ImageBlock } from './types.ts';
import { isMime, type Store } from './store.ts';

/** Kept images fit 2048 px on the long side and ~1.5 MB (2 MB as base64), re-encoded as JPEG 85 only when they don't already. */
export const IMAGE_LIMITS = { maxWidth: 2048, maxHeight: 2048, maxBytes: 2 * 1024 * 1024, jpegQuality: 85 };
/** How the harness shrinks an image before it is kept: base64 in, base64 out, null when it cannot decode it.
 * The pi layer passes Pi's own resizer (src/index.ts); core would otherwise import the harness to resize an image. */
export type Shrink = (data: string, mimeType: string, limits: typeof IMAGE_LIMITS) => Promise<{ data: string; mimeType: string } | null>;

const hash = (image: ImageBlock) => createHash('sha256').update(image.data).digest('hex').slice(0, 16);
/** How a message's image reads in memory: named by the image as the message holds it, before any shrinking, so it always gets the same name. */
export const imageRef = (image: ImageBlock) => `[image ${hash(image)}]`;
const REF = /\[image ([0-9a-f]{16})\]/g;

export const isImage = (part: unknown): part is ImageBlock => typeof part === 'object' && part !== null
  && 'type' in part && part.type === 'image' && 'data' in part && typeof part.data === 'string' && 'mimeType' in part && typeof part.mimeType === 'string';

/** Keeps each image of a message's content in the store, once per distinct image, shrunk to IMAGE_LIMITS. */
export async function saveImages(store: Store, content: unknown, shrink: Shrink) {
  if (!Array.isArray(content)) return;
  for (const image of content.filter(isImage)) {
    const name = hash(image);
    if (await store.image(name)) continue;
    // The harness's resizer returns small images untouched, and null if it can't decode one.
    const kept = await shrink(image.data, image.mimeType, IMAGE_LIMITS) ?? image;
    if (isMime(kept.mimeType)) await store.putImage(name, kept.mimeType, Buffer.from(kept.data, 'base64'));
  }
}

/** The kept images a text refers to, in order, each once; ones never kept are skipped. */
export async function loadImages(store: Store, text: string): Promise<ImageBlock[]> {
  const names = [...new Set(Array.from(text.matchAll(REF), match => match[1]))];
  return (await Promise.all(names.map(name => store.image(name))))
    .flatMap(kept => kept ? [{ type: 'image' as const, data: Buffer.from(kept.data).toString('base64'), mimeType: kept.mimeType }] : []);
}
