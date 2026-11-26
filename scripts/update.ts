/**
 * 增量抓取漢字文化資料館「今日の大漢和」的新字。
 *
 * 用法：node scripts/update.ts [--limit N] [--stop-after N]
 *   --limit       本次最多新增多少个字（默认不限）
 *   --stop-after  连续多少个编号不存在就停止（默认 10）
 *
 * 流程：从 data.json 里最大的 id + 1 开始，逐个下载
 *   {id}_a.jpg（预览）与 {id}_b.jpg（详情），
 * 原图存入 data/raw，按 process.py 的规则转成「透明背景 + 纯黑字形」
 * 的 PNG 存入 data/processed，再追加到 data/data.json。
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

/** 与 process.py 相同：RGB 三个通道都大于该值视为白色背景。 */
const WHITE_THRESHOLD = 200;

/** 北京时间的今天，与 api/today.ts 的换字时区一致。 */
function today(): string {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 下载图片；不存在返回 undefined，其他错误直接抛出。 */
async function download(url: string): Promise<Buffer | undefined> {
  const response = await fetch(url);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`${url} → HTTP ${response.status}`);
  const type = response.headers.get('content-type') ?? '';
  if (!type.startsWith('image/')) throw new Error(`${url} → ${type}`);
  return Buffer.from(await response.arrayBuffer());
}

/** 白色 → 透明，其余 → 不透明纯黑。 */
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
    out[p * 4 + 3] = white ? 0 : 255; // RGB 保持 0（黑色）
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
        console.warn(`跳过 ${id}：缺少${preview ? '详情' : '预览'}图`);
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
      console.log(`新增 ${id} → ${uuid}`);
    }
  } finally {
    // 中途出错也保存已完成的部分，下次从断点继续
    if (count > 0) await saveEntries(entries);
  }

  console.log(`本次新增 ${count} 个字，共 ${entries.length} 个`);
}

if (import.meta.main) await main();
