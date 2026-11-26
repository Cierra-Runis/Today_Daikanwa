/**
 * Incrementally fetch new "今日の大漢和" entries from kanjibunka.com.
 *
 * Usage: node scripts/update.ts [--limit N] [--stop-after N]
 *   --limit       Maximum number of entries to add (default: unlimited)
 *   --stop-after  Stop after this many consecutive missing numbers (default: 10)
 *
 * Starting from the largest `id` in data.json + 1, download {id}_a.jpg
 * (preview) and {id}_b.jpg (detail). Originals go to data/raw; PNGs with a
 * transparent background and pure black glyph (same rule as the old
 * process.py) go to data/processed; entries are appended to data/data.json.
 */
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';

interface Entry {
  uuid: string;
  id: number;
  added: string;
  raw_preview_img_url: string;
  processed_preview_img_url: string;
  preview_width: number;
  preview_height: number;
  raw_detail_img_url: string;
  processed_detail_img_url: string;
  detail_width: number;
  detail_height: number;
}

const SOURCE = 'https://kanjibunka.com/wp-content/uploads/2015/01';
const PUBLIC_BASE =
  'https://raw.githubusercontent.com/Cierra-Runis/Today_Daikanwa/main/data';

const DATA_DIR = join(import.meta.dirname, '..', 'data');
const DATA_JSON = join(DATA_DIR, 'data.json');

/** Same as process.py: a pixel is background if R, G and B all exceed this. */
const WHITE_THRESHOLD = 200;

/** Today in Asia/Shanghai, matching the day boundary in api/today.ts. */
function today(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** Download an image; undefined on 404, throws on any other error. */
async function download(url: string): Promise<Buffer | undefined> {
  const response = await fetch(url);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`${url} → HTTP ${response.status}`);
  const type = response.headers.get('content-type') ?? '';
  if (!type.startsWith('image/')) throw new Error(`${url} → ${type}`);
  return Buffer.from(await response.arrayBuffer());
}

/** White → transparent, everything else → opaque black. */
export async function binarize(jpg: Buffer): Promise<{
  png: Buffer;
  width: number;
  height: number;
}> {
  const { data, info } = await sharp(jpg)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;

  const out = Buffer.alloc(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const i = p * channels;
    const [r, g, b] =
      channels >= 3
        ? [data[i], data[i + 1], data[i + 2]]
        : [data[i], data[i], data[i]];
    const white =
      r > WHITE_THRESHOLD && g > WHITE_THRESHOLD && b > WHITE_THRESHOLD;
    out[p * 4 + 3] = white ? 0 : 255; // RGB stays 0 (black)
  }

  const png = await sharp(out, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toBuffer();
  return { png, width, height };
}

function newUuid(used: Set<string>): string {
  let uuid: string;
  do uuid = randomBytes(4).toString('hex');
  while (used.has(uuid));
  used.add(uuid);
  return uuid;
}

async function saveEntries(entries: Entry[]): Promise<void> {
  await writeFile(DATA_JSON, JSON.stringify(entries, null, 2) + '\n');
}

async function main(): Promise<void> {
  const { values: args } = parseArgs({
    options: {
      limit: { type: 'string' },
      'stop-after': { type: 'string', default: '10' },
    },
  });
  const limit = args.limit === undefined ? Infinity : Number(args.limit);
  const stopAfter = Number(args['stop-after']);

  const entries = JSON.parse(await readFile(DATA_JSON, 'utf8')) as Entry[];
  const usedUuids = new Set(entries.map((e) => e.uuid));
  const added = today();

  let id = Math.max(...entries.map((e) => e.id));
  let misses = 0;
  let count = 0;

  try {
    while (count < limit && misses < stopAfter) {
      id++;
      const [preview, detail] = await Promise.all([
        download(`${SOURCE}/${id}_a.jpg`),
        download(`${SOURCE}/${id}_b.jpg`),
      ]);

      if (!preview && !detail) {
        misses++;
        continue;
      }
      misses = 0;
      if (!preview || !detail) {
        console.warn(`Skip ${id}: missing ${preview ? 'detail' : 'preview'} image`);
        continue;
      }

      const uuid = newUuid(usedUuids);
      const [p, d] = await Promise.all([binarize(preview), binarize(detail)]);
      await Promise.all([
        writeFile(join(DATA_DIR, 'raw', `${uuid}_preview.jpg`), preview),
        writeFile(join(DATA_DIR, 'raw', `${uuid}_detail.jpg`), detail),
        writeFile(join(DATA_DIR, 'processed', `${uuid}_preview.png`), p.png),
        writeFile(join(DATA_DIR, 'processed', `${uuid}_detail.png`), d.png),
      ]);

      entries.push({
        uuid,
        id,
        added,
        raw_preview_img_url: `${PUBLIC_BASE}/raw/${uuid}_preview.jpg`,
        processed_preview_img_url: `${PUBLIC_BASE}/processed/${uuid}_preview.png`,
        preview_width: p.width,
        preview_height: p.height,
        raw_detail_img_url: `${PUBLIC_BASE}/raw/${uuid}_detail.jpg`,
        processed_detail_img_url: `${PUBLIC_BASE}/processed/${uuid}_detail.png`,
        detail_width: d.width,
        detail_height: d.height,
      });
      count++;
      console.log(`Added ${id} → ${uuid}`);
    }
  } finally {
    // Save progress even on failure so the next run resumes from here
    if (count > 0) await saveEntries(entries);
  }

  console.log(`Added ${count} entries, ${entries.length} in total`);
}

if (import.meta.main) await main();
