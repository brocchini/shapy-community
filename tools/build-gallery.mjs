// Builds gallery/index.json, the one file Shapy's community gallery loads,
// from the board folders under gallery/boards/<id>/:
//
//   entry.json    id, title, designer ({ name, link } or null = anonymous),
//                 notes (one line), comments (the shaper's own words: how it
//                 rides, what they learned, what they're proud of; a blank
//                 line starts a paragraph), licence, submitted (YYYY-MM-DD),
//                 source, and the board's boardType, dims (mm), volume (L)
//                 and weight ({ kg, defaultLayup }) as Shapy worked them out
//                 when it was submitted
//   board.shapy   the board (left out for a "photos only" entry)
//   photo-1.webp… photos of the built board (.webp, .jpg or .png)
//   video-1.mp4…  videos of the built board (.mp4 or .webm)
//
// Every board needs at least one photo or video: the gallery shows boards as
// built, not drawings. No Shapy code is needed. The gallery workflow runs this
// on every pull request (to check it) and on main (to publish the gallery).
//
//   node tools/build-gallery.mjs           writes _site/gallery/ (index + boards)
//   node tools/build-gallery.mjs --check   only checks the boards

import { readFileSync, writeFileSync, readdirSync, existsSync, statSync, mkdirSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, 'gallery', 'boards');
const SITE = join(ROOT, '_site', 'gallery');
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LICENCES = ['CC-BY-NC-4.0', 'CC-BY-4.0', 'CC0-1.0'];
const TYPE = /^[a-z][a-z0-9-]{0,23}$/;
const MAX_MB = 50; // per photo or video (GitHub refuses files over 100 MB)
const FILES = /^(entry\.json|board\.shapy|photo-\d+\.(webp|jpe?g|png)|video-\d+\.(mp4|webm))$/i;
const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 100) / 100 : null);

const fail = (id, msg) => {
  console.error(`gallery/boards/${id}: ${msg}`);
  process.exitCode = 1;
};

function entryFor(id) {
  const dir = join(DIR, id);
  if (!ID.test(id)) return fail(id, 'folder names use lower-case letters, digits and dashes only');
  let e;
  try {
    e = JSON.parse(readFileSync(join(dir, 'entry.json'), 'utf8'));
  } catch (err) {
    return fail(id, `entry.json is missing or not valid JSON (${err.message})`);
  }
  if (e.id !== id) return fail(id, `entry.json id "${e.id}" must match the folder name`);
  if (!e.title || typeof e.title !== 'string') return fail(id, 'entry.json needs a title');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.submitted || '')) return fail(id, 'entry.json submitted must be YYYY-MM-DD');
  if (!LICENCES.includes(e.licence)) return fail(id, `licence must be one of ${LICENCES.join(', ')}`);
  const files = readdirSync(dir);
  const stray = files.find((f) => !FILES.test(f));
  if (stray) return fail(id, `"${stray}" isn't a file the gallery takes`);
  const n = (f) => Number(f.match(/\d+/)[0]);
  const pick = (re, kind) => files.filter((f) => re.test(f)).sort((a, b) => n(a) - n(b)).map((file) => ({ file, kind }));
  const media = [...pick(/^photo-\d+\.(webp|jpe?g|png)$/i, 'photo'), ...pick(/^video-\d+\.(mp4|webm)$/i, 'video')];
  if (!media.length) return fail(id, 'needs at least one photo (photo-1.webp/.jpg/.png) or video (video-1.mp4/.webm) of the built board');
  const big = files.find((f) => statSync(join(dir, f)).size > MAX_MB * 1024 * 1024);
  if (big) return fail(id, `${big} is over ${MAX_MB} MB: shrink it first`);
  const hasFile = existsSync(join(dir, 'board.shapy'));
  if (hasFile) {
    let d;
    try {
      d = JSON.parse(readFileSync(join(dir, 'board.shapy'), 'utf8'));
    } catch (err) {
      return fail(id, `board.shapy is not valid JSON (${err.message})`);
    }
    const ok = d && typeof d === 'object' && d.dims && ['length', 'width', 'thickness'].every((k) => Number.isFinite(d.dims[k]) && d.dims[k] > 0) && Array.isArray(d.points) && d.points.length >= 3;
    if (!ok) return fail(id, 'board.shapy is not a Shapy board (it needs a size and an outline)');
  }
  const dims = e.dims && typeof e.dims === 'object' ? { length: num(e.dims.length, 300, 6000), width: num(e.dims.width, 100, 1500), thickness: num(e.dims.thickness, 10, 500) } : null;
  const kg = e.weight && num(e.weight.kg, 0.1, 60);
  return {
    id,
    title: e.title.slice(0, 80),
    designer: e.designer && e.designer.name ? { name: String(e.designer.name).slice(0, 60), link: /^https:\/\/[^\s<>"]+$/.test(e.designer.link || '') ? e.designer.link : null } : null,
    notes: typeof e.notes === 'string' ? e.notes.slice(0, 500) : '',
    comments: typeof e.comments === 'string' ? e.comments.trim().slice(0, 4000) : '',
    licence: e.licence,
    submitted: e.submitted,
    source: e.source === 'example' ? 'example' : 'community',
    media,
    mediaNote: typeof e.mediaNote === 'string' ? e.mediaNote.slice(0, 120) : '',
    file: hasFile,
    boardType: TYPE.test(e.boardType || '') ? e.boardType : null,
    dims: dims && dims.length && dims.width && dims.thickness ? dims : null,
    ...(num(e.volume, 1, 1000) != null ? { volume: num(e.volume, 1, 1000) } : {}),
    ...(kg != null ? { weight: { kg, defaultLayup: !!e.weight.defaultLayup } } : {}),
  };
}

const ids = existsSync(DIR) ? readdirSync(DIR, { withFileTypes: true }).filter((f) => f.isDirectory()).map((f) => f.name) : [];
const boards = ids.map(entryFor).filter(Boolean)
  .sort((a, b) => b.submitted.localeCompare(a.submitted) || a.id.localeCompare(b.id));

if (process.exitCode) {
  console.error('The gallery has problems (above).');
} else if (process.argv.includes('--check')) {
  console.log(`All ${boards.length} gallery boards look right.`);
} else {
  mkdirSync(SITE, { recursive: true });
  cpSync(DIR, join(SITE, 'boards'), { recursive: true });
  writeFileSync(join(SITE, 'index.json'), JSON.stringify({ version: 1, boards }) + '\n');
  writeFileSync(join(ROOT, '_site', 'index.html'), '<!doctype html><meta charset="utf-8"><title>Shapy community</title><meta http-equiv="refresh" content="0; url=https://brocchini.github.io/shapy/?gallery=1"><a href="https://brocchini.github.io/shapy/?gallery=1">Open the gallery in Shapy</a>\n');
  console.log(`Wrote _site/gallery/index.json: ${boards.length} boards.`);
}
