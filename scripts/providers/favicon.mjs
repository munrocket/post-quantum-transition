import { deflate as zlibDeflateCb, constants as zlibConstants } from "node:zlib";
import { promisify } from "node:util";
import { stat, writeFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const zlibDeflate = promisify(zlibDeflateCb);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "../..");

export const FAVICON_PATHS = {
  svg: path.join(root, "assets", "favicon.svg"),
  ico: path.join(root, "favicon.ico"),
  indexHtml: path.join(root, "index.html"),
};

/** Same slice order/colors as assets/app.js renderCapDistribution. */
const SLICES = [
  { key: "green", color: [0x22, 0xc5, 0x5e], pctKey: "greenPct" },
  { key: "blue", color: [0x3b, 0x82, 0xf6], pctKey: "bluePct" },
  { key: "yellow", color: [0xea, 0xb3, 0x08], pctKey: "yellowPct" },
  { key: "red", color: [0xef, 0x44, 0x44], pctKey: "redPct" },
];
const OTHER_COLOR = [0x33, 0x41, 0x55];
const BG = [0, 0, 0, 0];

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

export async function faviconNeedsMonthlyRefresh(filePath = FAVICON_PATHS.svg) {
  try {
    const st = await stat(filePath);
    return Date.now() - st.mtimeMs > MONTH_MS;
  } catch {
    return true;
  }
}

function activeSlices(stats) {
  const out = [];
  for (const s of SLICES) {
    const pct = Number(stats?.[s.pctKey]) || 0;
    if (pct > 0) out.push({ ...s, pct });
  }
  const otherPct = Number(stats?.otherPct) || 0;
  // Match UI: fill remainder under 99.9% with slate (covers other + float dust).
  const used = out.reduce((sum, s) => sum + s.pct, 0);
  if (otherPct > 0 || used < 99.9) {
    out.push({ key: "other", color: OTHER_COLOR, pct: Math.max(0, 100 - used) });
  }
  return out.filter((s) => s.pct > 0);
}

function hex([r, g, b]) {
  return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

/** SVG pie — visual twin of the site conic-gradient cap pie. */
export function buildFaviconSvg(stats) {
  const size = 64;
  const cx = size / 2;
  const cy = size / 2;
  const r = size / 2;
  const slices = activeSlices(stats);
  if (!slices.length) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">
  <circle cx="${cx}" cy="${cy}" r="${r}" fill="${hex(OTHER_COLOR)}"/>
</svg>
`;
  }

  // Full single slice → circle (arc with identical endpoints is invalid).
  if (slices.length === 1 || slices[0].pct >= 99.999) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">
  <circle cx="${cx}" cy="${cy}" r="${r}" fill="${hex(slices[0].color)}"/>
</svg>
`;
  }

  let cursor = -90; // CSS conic-gradient starts at 12 o'clock
  const paths = [];
  for (const slice of slices) {
    const sweep = (slice.pct / 100) * 360;
    if (sweep <= 0) continue;
    const start = cursor;
    const end = cursor + sweep;
    cursor = end;
    paths.push(arcPath(cx, cy, r, start, end, hex(slice.color)));
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">
${paths.join("\n")}
</svg>
`;
}

function polar(cx, cy, r, deg) {
  const rad = (deg * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function arcPath(cx, cy, r, startDeg, endDeg, fill) {
  const [x1, y1] = polar(cx, cy, r, startDeg);
  const [x2, y2] = polar(cx, cy, r, endDeg);
  const large = endDeg - startDeg > 180 ? 1 : 0;
  // Sweep flag 1 = clockwise to match CSS conic-gradient.
  return `  <path fill="${fill}" d="M ${cx} ${cy} L ${x1.toFixed(3)} ${y1.toFixed(3)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(3)} ${y2.toFixed(3)} Z"/>`;
}

function colorAtAngle(slices, degFromTopClockwise) {
  // degFromTopClockwise in [0, 360)
  let cursor = 0;
  for (const slice of slices) {
    const next = cursor + (slice.pct / 100) * 360;
    if (degFromTopClockwise < next || next >= 360 - 1e-9) return slice.color;
    cursor = next;
  }
  return OTHER_COLOR;
}

function renderPieRgba(size, stats) {
  const slices = activeSlices(stats);
  const rgba = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const r = size / 2;
  const r2 = r * r;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      const i = (y * size + x) * 4;
      if (dx * dx + dy * dy > r2) {
        rgba[i] = BG[0];
        rgba[i + 1] = BG[1];
        rgba[i + 2] = BG[2];
        rgba[i + 3] = BG[3];
        continue;
      }
      // atan2(x, -y): 0 at top, clockwise positive — matches CSS conic-gradient.
      let deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
      if (deg < 0) deg += 360;
      const [cr, cg, cb] = slices.length
        ? colorAtAngle(slices, deg)
        : OTHER_COLOR;
      rgba[i] = cr;
      rgba[i + 1] = cg;
      rgba[i + 2] = cb;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

function crcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = crcTable();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  const crcInput = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

async function deflate(raw) {
  // PNG IDAT needs zlib-wrapped deflate (RFC 1950), not raw DEFLATE.
  return zlibDeflate(raw, { level: zlibConstants.Z_BEST_COMPRESSION });
}

export async function encodePngRgba(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter none
    rgba.copy(raw, rowStart + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const compressed = await deflate(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", compressed),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function packIco(entries) {
  const n = entries.length;
  let offset = 6 + 16 * n;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(n, 4);
  const dirs = [];
  const blobs = [];
  for (const { size, png } of entries) {
    const dir = Buffer.alloc(16);
    dir[0] = size < 256 ? size : 0;
    dir[1] = size < 256 ? size : 0;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4);
    dir.writeUInt16LE(32, 6);
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirs.push(dir);
    blobs.push(png);
    offset += png.length;
  }
  return Buffer.concat([header, ...dirs, ...blobs]);
}

/** Browsers cache favicons aggressively — bump ?v= in index.html on each write. */
async function stampFaviconCacheBust(version) {
  const htmlPath = FAVICON_PATHS.indexHtml;
  let html = await readFile(htmlPath, "utf8");
  const next = html.replace(
    /(favicon\.(?:svg|ico)\?v=)(?:FAVICON_V|[A-Za-z0-9_-]+)/g,
    `$1${version}`
  );
  if (next === html) {
    console.warn(
      "[favicon] index.html missing favicon ?v= placeholders — cache bust skipped"
    );
    return;
  }
  await writeFile(htmlPath, next, "utf8");
}

export async function writeFaviconAssets(stats) {
  const svg = buildFaviconSvg(stats);
  await mkdir(path.dirname(FAVICON_PATHS.svg), { recursive: true });
  await writeFile(FAVICON_PATHS.svg, svg, "utf8");

  // Single 32px PNG embedded in .ico for legacy browsers; SVG is the primary icon.
  const png32 = await encodePngRgba(32, renderPieRgba(32, stats));
  await writeFile(FAVICON_PATHS.ico, packIco([{ size: 32, png: png32 }]));

  // YYYYMMDDHHmm — enough to bust cache when regenerating monthly / --update-favicon
  const version = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 12);
  await stampFaviconCacheBust(version);

  return {
    svg: FAVICON_PATHS.svg,
    ico: FAVICON_PATHS.ico,
    version,
  };
}
