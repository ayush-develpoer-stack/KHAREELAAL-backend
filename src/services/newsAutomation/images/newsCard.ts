import path from 'node:path';
import fs from 'node:fs';
import sharp from 'sharp';

/**
 * Branded "news card" (fallback featured image), drawn in code: no AI, no network, no cost.
 *
 * 1200×630 PNG (the og:image size used by WhatsApp / Facebook): KHAREELAAL red background, the logo on a white
 * badge, the category label and the Hindi headline in Mukta (SIL Open Font License, bundled in assets/fonts).
 * Text is shaped by Pango/HarfBuzz inside sharp, so Devanagari conjuncts and matras render correctly.
 */

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;
export const CARD_CREDIT = 'Khabreelaal news card / खबरीलाल';

const ASSETS = path.resolve(__dirname, '../../../../assets');
const FONT_BOLD = path.join(ASSETS, 'fonts', 'Mukta-Bold.ttf');
const FONT_SEMI = path.join(ASSETS, 'fonts', 'Mukta-SemiBold.ttf');
const LOGO = path.join(ASSETS, 'brand', 'logo.png');

const RED = '#c40d0d';
const DEEP = '#5c0606';
const DARK = '#8e0a0a';

/** Escapes text for Pango markup. */
export function pangoEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Headline tidied for the card: one line of text, no placeholders, at most 160 characters (cut at a word). */
export function cardHeadline(title: string): string {
  const t = (title || '').replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
  if (t.length <= 160) return t;
  const cut = t.slice(0, 157);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 120))}…`;
}

async function textImage(markup: string, fontfile: string, font: string, width: number) {
  const buf = await sharp({ text: { text: markup, font, fontfile, width, rgba: true, wrap: 'word', align: 'left', dpi: 72 } })
    .png()
    .toBuffer();
  const meta = await sharp(buf).metadata();
  return { buf, width: meta.width || 0, height: meta.height || 0 };
}

/** The biggest headline size (64 → 40 px) that fits in 4 lines within the text box. */
async function fittedHeadline(headline: string, maxWidth: number, maxHeight: number) {
  const markup = `<span foreground="#ffffff">${pangoEscape(headline)}</span>`;
  let last = await textImage(markup, FONT_BOLD, 'Mukta Bold 40', maxWidth);
  for (const size of [64, 58, 52, 46, 40]) {
    const img = await textImage(markup, FONT_BOLD, `Mukta Bold ${size}`, maxWidth);
    last = img;
    if (img.height <= maxHeight) return img;
  }
  return last;
}

export async function renderNewsCard(input: { headline: string; category?: string; siteLabel?: string }): Promise<Buffer> {
  if (!fs.existsSync(FONT_BOLD) || !fs.existsSync(LOGO)) throw new Error('News card assets are missing (assets/fonts, assets/brand).');
  const headline = cardHeadline(input.headline) || 'खबरीलाल';
  const background = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${DARK}"/><stop offset="1" stop-color="${DEEP}"/></linearGradient></defs>
      <rect width="100%" height="100%" fill="url(#g)"/>
      <rect x="0" y="0" width="14" height="${CARD_HEIGHT}" fill="${RED}"/>
      <rect x="60" y="40" width="300" height="118" rx="16" fill="#ffffff"/>
      <rect x="0" y="${CARD_HEIGHT - 70}" width="${CARD_WIDTH}" height="70" fill="#000000" fill-opacity="0.25"/>
    </svg>`,
  );
  const logo = await sharp(LOGO).resize({ height: 100, width: 280, fit: 'inside' }).png().toBuffer();
  const logoMeta = await sharp(logo).metadata();
  const layers: sharp.OverlayOptions[] = [{ input: logo, left: 60 + Math.round((300 - (logoMeta.width || 0)) / 2), top: 40 + Math.round((118 - (logoMeta.height || 0)) / 2) }];

  let headlineTop = 200;
  if (input.category) {
    const label = await textImage(`<span foreground="${RED}">${pangoEscape(input.category.slice(0, 40))}</span>`, FONT_SEMI, 'Mukta SemiBold 30', 600);
    const pill = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${label.width + 36}" height="${label.height + 12}"><rect width="100%" height="100%" rx="${(label.height + 12) / 2}" fill="#ffffff"/></svg>`);
    layers.push({ input: pill, left: 60, top: 188 }, { input: label.buf, left: 78, top: 194 });
    headlineTop = 188 + label.height + 12 + 28;
  }
  const maxHeadlineHeight = CARD_HEIGHT - 70 - 24 - headlineTop;
  const title = await fittedHeadline(headline, 1080, maxHeadlineHeight);
  layers.push({ input: title.height > maxHeadlineHeight ? await sharp(title.buf).extract({ left: 0, top: 0, width: title.width, height: maxHeadlineHeight }).png().toBuffer() : title.buf, left: 60, top: headlineTop });
  const site = await textImage(`<span foreground="#ffffff">${pangoEscape(input.siteLabel || 'www.khabreelaal.com')}</span>`, FONT_SEMI, 'Mukta SemiBold 28', 800);
  layers.push({ input: site.buf, left: 60, top: CARD_HEIGHT - 70 + Math.round((70 - site.height) / 2) });

  return sharp(background).composite(layers).png({ compressionLevel: 9 }).toBuffer();
}
