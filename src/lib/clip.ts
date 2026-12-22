import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { createClip, findClipByRect, getClip, getPageById } from "@/lib/db/queries";
import { storage } from "@/lib/storage";

/** Short, URL-safe, unguessable id for a shared clip. */
export function clipId(): string {
  return randomBytes(6).toString("base64url");
}

export interface ClipRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export class ClipError extends Error {}
export class ClipLimitError extends ClipError {}

/**
 * New clip images per hour across all readers. Each one is a file and a row
 * that stay forever, so this bounds how fast anyone can fill the disk however
 * many addresses they use. Repeat selections reuse an existing clip and do not
 * count.
 */
const NEW_CLIPS_PER_HOUR = 500;
const HOUR_MS = 60 * 60_000;
let newClips = { n: 0, resetAt: 0 };

/** Clip edges snap outwards to a grid of 1% of the page, so selections that
 *  differ by a few pixels share one stored clip instead of each making one. */
const GRID = 100;

/** Four decimals is sub-pixel on a 1700px page, and makes the dedup lookup an
 *  exact match rather than a range scan. */
const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

/**
 * Crop a region of a page and store it as a shareable image.
 *
 * The rectangle arrives as fractions of the page, not pixels. A reader selects
 * on whatever size their screen loaded, and storing pixels would make the clip
 * wrong the moment a page is re-rendered at a different resolution. Fractions
 * survive that.
 */
export async function createPageClip(
  pageId: number,
  rect: ClipRect,
): Promise<{ id: string; url: string }> {
  const page = getPageById(pageId);
  if (!page) throw new ClipError("No such page");

  // Round first, then validate. Rounding can only move an edge outwards by
  // 0.00005, and validating the raw rectangle would let a selection at the far
  // right round past the bound the clips table enforces.
  const r = {
    x: round4(rect.x),
    y: round4(rect.y),
    w: round4(rect.w),
    h: round4(rect.h),
  };

  const within =
    r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 &&
    r.x + r.w <= 1.0001 && r.y + r.h <= 1.0001;
  if (!within) throw new ClipError("Selection is outside the page");

  // A sliver is almost always a mis-drag rather than a real selection.
  if (r.w < 0.02 || r.h < 0.01) {
    throw new ClipError("Selection is too small to share");
  }

  // Snap outwards so the snapped box still covers everything selected. The
  // epsilon stops float noise (0.29 * 100 = 28.999...) pushing an edge a cell.
  const left0 = Math.max(0, Math.floor(r.x * GRID + 1e-6));
  const top0 = Math.max(0, Math.floor(r.y * GRID + 1e-6));
  const right0 = Math.min(GRID, Math.ceil((r.x + r.w) * GRID - 1e-6));
  const bottom0 = Math.min(GRID, Math.ceil((r.y + r.h) * GRID - 1e-6));
  r.x = round4(left0 / GRID);
  r.y = round4(top0 / GRID);
  r.w = round4((right0 - left0) / GRID);
  r.h = round4((bottom0 - top0) / GRID);

  const store = storage();

  const existing = findClipByRect(pageId, r);
  if (existing?.storage_key) {
    return { id: existing.id, url: store.url(existing.storage_key) };
  }

  const now = Date.now();
  if (newClips.resetAt <= now) newClips = { n: 0, resetAt: now + HOUR_MS };
  if (newClips.n >= NEW_CLIPS_PER_HOUR) {
    throw new ClipLimitError("Too many clips right now. Try again later.");
  }
  newClips.n += 1;

  const source = await store.get(`${page.storage_prefix}/full.webp`);
  const meta = await sharp(source).metadata();
  const sw = meta.width ?? page.width;
  const sh = meta.height ?? page.height;

  // Round inwards so rounding can never ask for a pixel past the edge, which
  // sharp rejects outright.
  const left = Math.max(0, Math.round(r.x * sw));
  const top = Math.max(0, Math.round(r.y * sh));
  const width = Math.max(1, Math.min(Math.round(r.w * sw), sw - left));
  const height = Math.max(1, Math.min(Math.round(r.h * sh), sh - top));

  const id = clipId();
  const key = `clips/${id}.webp`;

  // JPEG-quality WebP on a white background: clips are shared into WhatsApp,
  // which re-compresses anything it receives, so starting clean matters.
  const body = await sharp(source)
    .extract({ left, top, width, height })
    .flatten({ background: "#ffffff" })
    .webp({ quality: 88 })
    .toBuffer();

  await store.put(key, body, "image/webp");
  createClip({ id, page_id: pageId, ...r, storage_key: key });

  return { id, url: store.url(key) };
}

export function clipUrl(id: string): string | null {
  const clip = getClip(id);
  if (!clip?.storage_key) return null;
  return storage().url(clip.storage_key);
}
