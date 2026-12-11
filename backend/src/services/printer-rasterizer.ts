import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';

const FONT_FAMILY = 'Noto Sans Ethiopic';
const FONT_FILE = 'NotoSansEthiopic.ttf';
const FONT_PATH = join(__dirname, '../../assets/fonts', FONT_FILE);
const FONT_SIZE = 22;
const RASTER_HEIGHT = 28;
const MAX_TEXT_LENGTH = 64 * 1024;
type RasterTextAlign = 'left' | 'center' | 'right';

if (!existsSync(FONT_PATH)) {
  throw new Error(`The bundled Noto Sans Ethiopic font is missing: ${FONT_PATH}`);
}
if (!GlobalFonts.registerFromPath(FONT_PATH, FONT_FAMILY)) {
  throw new Error(`Could not register the bundled Noto Sans Ethiopic font: ${FONT_PATH}`);
}

const measureContext = createCanvas(1, 1).getContext('2d');
measureContext.font = `${FONT_SIZE}px "${FONT_FAMILY}"`;

/** Replace control and format code points before they can reach printer bytes. */
export function sanitizePrintText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, '?');
}

export function containsNonAscii(value: string): boolean {
  return /[^\x20-\x7e]/.test(value);
}

export function wrapRasterText(
  value: string,
  maxWidthDots: number,
  maxLines = 199,
): { lines: string[]; truncated: boolean } {
  const bounded = value.length > MAX_TEXT_LENGTH ? value.slice(0, MAX_TEXT_LENGTH) : value;
  let truncated = bounded.length < value.length;
  const words = sanitizePrintText(bounded).trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';

  const pushLine = (line: string): boolean => {
    if (lines.length >= maxLines) {
      truncated = true;
      return false;
    }
    lines.push(line);
    return true;
  };

  outer: for (const word of words) {
    let remaining = word;
    while (measureContext.measureText(remaining).width > maxWidthDots) {
      const glyphs = Array.from(remaining);
      let chunk = '';
      for (const glyph of glyphs) {
        const candidate = chunk + glyph;
        if (chunk && measureContext.measureText(candidate).width > maxWidthDots) break;
        chunk = candidate;
      }
      if (!chunk) break;
      if (current) {
        if (!pushLine(current)) break outer;
        current = '';
      }
      if (!pushLine(chunk)) break outer;
      remaining = remaining.slice(chunk.length);
    }

    const candidate = current ? `${current} ${remaining}` : remaining;
    if (measureContext.measureText(candidate).width <= maxWidthDots) {
      current = candidate;
    } else {
      if (current && !pushLine(current)) break outer;
      current = remaining;
    }
  }

  if (current && !pushLine(current)) truncated = true;
  return { lines, truncated };
}

/** Render one sanitized text line as a monochrome GS v 0 raster command. */
export function renderEscPosRasterLine(
  value: string,
  widthDots: 384 | 576,
  alignment: RasterTextAlign = 'left',
): Buffer {
  const text = sanitizePrintText(value);
  const canvas = createCanvas(widthDots, RASTER_HEIGHT);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, widthDots, RASTER_HEIGHT);
  context.fillStyle = '#000000';
  context.font = `${FONT_SIZE}px "${FONT_FAMILY}"`;
  context.textAlign = alignment;
  context.textBaseline = 'middle';
  const x = alignment === 'center' ? widthDots / 2 : alignment === 'right' ? widthDots - 2 : 2;
  context.fillText(text, x, RASTER_HEIGHT / 2, widthDots - 4);

  const pixels = context.getImageData(0, 0, widthDots, RASTER_HEIGHT).data;
  const rowBytes = Math.ceil(widthDots / 8);
  const raster = Buffer.alloc(rowBytes * RASTER_HEIGHT);
  for (let y = 0; y < RASTER_HEIGHT; y += 1) {
    for (let xDot = 0; xDot < widthDots; xDot += 1) {
      const pixel = (y * widthDots + xDot) * 4;
      const luminance = 0.299 * pixels[pixel] + 0.587 * pixels[pixel + 1] + 0.114 * pixels[pixel + 2];
      if (luminance < 200) {
        const index = y * rowBytes + Math.floor(xDot / 8);
        raster[index] |= 0x80 >> (xDot % 8);
      }
    }
  }

  const widthInBytes = rowBytes;
  return Buffer.concat([
    Buffer.from([
      0x1d, 0x76, 0x30, 0x00,
      widthInBytes & 0xff, (widthInBytes >> 8) & 0xff,
      RASTER_HEIGHT & 0xff, (RASTER_HEIGHT >> 8) & 0xff,
    ]),
    raster,
  ]);
}
