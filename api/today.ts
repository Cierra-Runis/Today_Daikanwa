import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

interface Entry {
  uuid: string;
  /** 大汉和原编号 */
  id: number;
  /** 加入数据集的日期（北京时间，YYYY-MM-DD），从次日起参与抽选 */
  added: string;
}

type Theme = 'auto' | 'light' | 'dark';
type Variant = 'preview' | 'detail';

const UTC_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86400 * 1000;

const SALT = 'Today_Daikanwa';

/** 排期起点：首批 606 个字于 2023-07-17 加入，次日开始抽选。 */
const EPOCH_DAY = Date.UTC(2023, 6, 18) / DAY_MS;

const COLORS = {
  light: '#1f2328',
  dark: '#e6edf3',
} as const;

const PADDING = 16;
const CAPTION_HEIGHT = 28;

const DATA_DIR = join(process.cwd(), 'data');

let entriesPromise: Promise<Entry[]> | undefined;

function loadEntries(): Promise<Entry[]> {
  entriesPromise ??= readFile(join(DATA_DIR, 'data.json'), 'utf8').then(
    (text) => JSON.parse(text) as Entry[],
  );
  return entriesPromise;
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 「抽签袋」式排期：从 EPOCH 起逐日模拟。
 * - 每天从袋中随机抽一个（不放回），袋空了再装入全部可用的字；
 * - 某字在 added 当天之后才可用，届时同时放进当前的袋里；
 * - 某天的结果只取决于在它之前加入的数据，所以新增数据不会改变今天及以前。
 */
function createSchedule(entries: Entry[]): (day: number) => number {
  const pending = entries
    .map((entry, index) => ({ index, id: entry.id, day: parseDay(entry.added) }))
    .sort((a, b) => a.day! - b.day! || a.id - b.id);
  if (pending.some((p) => p.day === undefined)) {
    throw new Error('data.json 中存在非法的 added 日期');
  }

  const random = mulberry32(fnv1a(SALT));
  const available: number[] = [];
  const bag: number[] = [];
  const picks: number[] = [];
  let next = 0;

  return (day) => {
    while (EPOCH_DAY + picks.length <= day) {
      const current = EPOCH_DAY + picks.length;
      if (bag.length === 0) bag.push(...available);
      while (next < pending.length && pending[next].day! < current) {
        const { index } = pending[next++];
        available.push(index);
        bag.push(index);
      }
      if (bag.length === 0) throw new Error(`${formatDay(current)} 没有可用的字`);

      const j = Math.floor(random() * bag.length);
      picks.push(bag[j]);
      bag[j] = bag[bag.length - 1];
      bag.pop();
    }
    return picks[day - EPOCH_DAY];
  };
}

let schedulePromise: Promise<(day: number) => number> | undefined;

function loadSchedule(): Promise<(day: number) => number> {
  schedulePromise ??= loadEntries().then(createSchedule);
  return schedulePromise;
}

function parseDay(text: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return undefined;
  const [y, m, d] = match.slice(1).map(Number);
  const time = Date.UTC(y, m - 1, d);
  const date = new Date(time);
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return undefined;
  return time / DAY_MS;
}

function formatDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function colorStyle(theme: Theme): string {
  if (theme !== 'auto') return `.fg{fill:${COLORS[theme]}}`;
  return [
    `.fg{fill:${COLORS.light}}`,
    `@media (prefers-color-scheme:dark){.fg{fill:${COLORS.dark}}}`,
  ].join('');
}

function renderSvg(png: Buffer, date: string, theme: Theme): string {
  const { width, height } = pngSize(png);
  const totalWidth = width + PADDING * 2;
  const totalHeight = height + PADDING * 2 + CAPTION_HEIGHT;
  const href = `data:image/png;base64,${png.toString('base64')}`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${totalHeight}" viewBox="0 0 ${totalWidth} ${totalHeight}" role="img" aria-label="今日の大漢和 ${date}">
<title>今日の大漢和 ${date}</title>
<style>${colorStyle(theme)}.caption{font:12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;opacity:.6}</style>
<mask id="glyph" maskUnits="userSpaceOnUse" x="0" y="0" width="${totalWidth}" height="${totalHeight}" style="mask-type:alpha">
<image href="${href}" x="${PADDING}" y="${PADDING}" width="${width}" height="${height}"/>
</mask>
<rect class="fg" x="0" y="0" width="${totalWidth}" height="${totalHeight}" mask="url(#glyph)"/>
<text class="fg caption" x="${totalWidth / 2}" y="${height + PADDING + CAPTION_HEIGHT - 4}" text-anchor="middle">${date}</text>
</svg>`;
}

function badRequest(message: string): Response {
  return new Response(message, {
    status: 400,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

/**
 * GET /api/today
 *
 * Parameters:
 * - theme   auto（default, follow prefers-color-scheme）| light | dark
 * - variant preview（default）| detail
 * - date    YYYY-MM-DD
 */
export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;

  const theme = (params.get('theme') ?? 'auto') as Theme;
  if (!['auto', 'light', 'dark'].includes(theme)) {
    return badRequest('theme must in ["auto", "light", "dark"]');
  }

  const variant = (params.get('variant') ?? 'preview') as Variant;
  if (!['preview', 'detail'].includes(variant)) {
    return badRequest('variant must in ["preview", "detail"]');
  }

  const now = Date.now() + UTC_OFFSET_MS;
  const todayDay = Math.floor(now / DAY_MS);
  const dateParam = params.get('date');
  let day: number;
  let maxAge: number;
  if (dateParam === null) {
    day = todayDay;
    // 缓存到北京时间下一个零点为止
    maxAge = Math.max(60, Math.ceil((DAY_MS - (now % DAY_MS)) / 1000));
  } else {
    const parsed = parseDay(dateParam);
    if (parsed === undefined) return badRequest('date should be YYYY-MM-DD');
    if (parsed < EPOCH_DAY || parsed > todayDay) {
      return badRequest(`date must be between ${formatDay(EPOCH_DAY)} and today`);
    }
    day = parsed;
    // 过去的日子永远不变；今天的同样只缓存到零点
    maxAge =
      day < todayDay
        ? 365 * 86400
        : Math.max(60, Math.ceil((DAY_MS - (now % DAY_MS)) / 1000));
  }

  const [entries, schedule] = await Promise.all([loadEntries(), loadSchedule()]);
  const entry = entries[schedule(day)];
  const png = await readFile(
    join(DATA_DIR, 'processed', `${entry.uuid}_${variant}.png`),
  );

  return new Response(renderSvg(png, formatDay(day), theme), {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': `public, max-age=${maxAge}, s-maxage=${maxAge}`,
    },
  });
}
