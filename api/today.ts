import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

interface Entry {
  uuid: string;
  /** Original Daikanwa number on kanjibunka.com */
  id: number;
  /** Date added to the dataset (Asia/Shanghai, YYYY-MM-DD); eligible from the next day */
  added: string;
}

type Theme = 'auto' | 'light' | 'dark';
type Variant = 'preview' | 'detail';

const UTC_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86400 * 1000;

const SALT = 'Today_Daikanwa';

/** Schedule start: the first 606 entries were added on 2023-07-17. */
const EPOCH_DAY = Date.UTC(2023, 6, 18) / DAY_MS;

const COLORS = {
  light: '#1f2328',
  dark: '#e6edf3',
} as const;

const PADDING = 16;

/** Upper bound for browser and camo caching, in seconds. */
const BROWSER_MAX_AGE = 3600;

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
 * Shuffle-bag schedule, simulated day by day from EPOCH_DAY:
 * - Each day draws one entry from the bag without replacement; an empty bag
 *   is refilled with every available entry.
 * - An entry becomes available the day after `added` and joins the current bag.
 * - A day's pick depends only on entries added before it, so new data never
 *   changes today's or any past day's pick.
 */
function createSchedule(entries: Entry[]): (day: number) => number {
  const pending = entries
    .map((entry, index) => ({ index, id: entry.id, day: parseDay(entry.added) }))
    .sort((a, b) => a.day! - b.day! || a.id - b.id);
  if (pending.some((p) => p.day === undefined)) {
    throw new Error('data.json contains an invalid `added` date');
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
      if (bag.length === 0) throw new Error(`No entries available on ${formatDay(current)}`);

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

/**
 * The source PNG is a pure black glyph on a transparent background, so it is
 * used as an alpha mask over a `.fg` rect whose color comes from CSS.
 * - With `style`: a standalone SVG image carrying its own colors.
 * - Without `style`: inline SVG colored by the host page's CSS.
 */
function renderSvg(png: Buffer, date: string, style?: string): string {
  const { width, height } = pngSize(png);
  const totalWidth = width + PADDING * 2;
  const totalHeight = height + PADDING * 2;
  const href = `data:image/png;base64,${png.toString('base64')}`;
  const size = style === undefined ? '' : ` width="${totalWidth}" height="${totalHeight}"`;

  return `<svg xmlns="http://www.w3.org/2000/svg"${size} viewBox="0 0 ${totalWidth} ${totalHeight}" role="img" aria-label="今日の大漢和 ${date}">
<title>今日の大漢和 ${date}</title>${style === undefined ? '' : `\n<style>${style}</style>`}
<mask id="glyph" maskUnits="userSpaceOnUse" x="0" y="0" width="${totalWidth}" height="${totalHeight}" style="mask-type:alpha">
<image href="${href}" x="${PADDING}" y="${PADDING}" width="${width}" height="${height}"/>
</mask>
<rect class="fg" x="0" y="0" width="${totalWidth}" height="${totalHeight}" mask="url(#glyph)"/>
</svg>`;
}

/** Catppuccin: Latte for light, Mocha for dark. */
const CATPPUCCIN = {
  light: { base: '#eff1f5', text: '#4c4f69' },
  dark: { base: '#1e1e2e', text: '#cdd6f4' },
} as const;

function paletteCss(flavor: (typeof CATPPUCCIN)[keyof typeof CATPPUCCIN]): string {
  return `:root{--base:${flavor.base};--text:${flavor.text}}`;
}

/** Detail page: Catppuccin background, detail glyph centered and scaled to fit. */
function renderPage(png: Buffer, date: string, theme: Theme): string {
  const { height } = pngSize(png);
  const palette =
    theme === 'auto'
      ? `${paletteCss(CATPPUCCIN.light)}@media (prefers-color-scheme:dark){${paletteCss(CATPPUCCIN.dark)}}`
      : paletteCss(CATPPUCCIN[theme]);
  const colorScheme = theme === 'auto' ? 'light dark' : theme;

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="${colorScheme}">
<title>今日の大漢和 ${date}</title>
<style>
${palette}
html,body{height:100%;margin:0}
body{background:var(--base);display:grid;place-items:center}
svg{display:block;height:min(${height + PADDING * 2}px,calc(100dvh - 2rem));width:auto;max-width:calc(100vw - 2rem)}
.fg{fill:var(--text)}
</style>
</head>
<body>
${renderSvg(png, date)}
</body>
</html>
`;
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
 * - theme   auto (default, follows prefers-color-scheme) | light | dark
 * - variant preview (default) | detail
 * - date    YYYY-MM-DD
 * - view    image (default) | page (Catppuccin detail page; `/` rewrites here)
 */
export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;

  const view = params.get('view') ?? 'image';
  if (!['image', 'page'].includes(view)) {
    return badRequest('view must in ["image", "page"]');
  }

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
    // Cache until the next midnight in Asia/Shanghai
    maxAge = Math.max(60, Math.ceil((DAY_MS - (now % DAY_MS)) / 1000));
  } else {
    const parsed = parseDay(dateParam);
    if (parsed === undefined) return badRequest('date should be YYYY-MM-DD');
    if (parsed < EPOCH_DAY || parsed > todayDay) {
      return badRequest(`date must be between ${formatDay(EPOCH_DAY)} and today`);
    }
    day = parsed;
    maxAge =
      day < todayDay
        ? 365 * 86400
        : Math.max(60, Math.ceil((DAY_MS - (now % DAY_MS)) / 1000));
  }

  const [entries, schedule] = await Promise.all([loadEntries(), loadSchedule()]);
  const entry = entries[schedule(day)];
  // Vercel's CDN keeps it for the full period via s-maxage (and strips that
  // directive), while browsers and GitHub's camo only see max-age, capped so
  // design changes show up within BROWSER_MAX_AGE.
  const cacheControl = `public, max-age=${Math.min(maxAge, BROWSER_MAX_AGE)}, s-maxage=${maxAge}`;

  if (view === 'page') {
    const png = await readFile(
      join(DATA_DIR, 'processed', `${entry.uuid}_detail.png`),
    );
    return new Response(renderPage(png, formatDay(day), theme), {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': cacheControl,
      },
    });
  }

  const png = await readFile(
    join(DATA_DIR, 'processed', `${entry.uuid}_${variant}.png`),
  );
  return new Response(renderSvg(png, formatDay(day), colorStyle(theme)), {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': cacheControl,
    },
  });
}
