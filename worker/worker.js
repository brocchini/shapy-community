// Shapy gallery submissions: a Cloudflare Worker (free plan) that takes a
// board submitted from Shapy and opens a pull request adding it as
// <BOARDS_DIR>/<id>/ in GITHUB_REPO. Nothing is published until the pull
// request is merged, so every submission is reviewed by a person first.
//
// A submission is three kinds of request, so big photos and videos never
// have to be held in the Worker's memory or decoded (the free plan allows
// 10 ms of CPU per request):
//   POST /start   JSON { turnstile, entry, files: [{ name, size }] }
//                 checks the "are you human" token and the entry, and
//                 returns a signed ticket that lists the expected files.
//   POST /file?name=photo-1.webp   (header X-Ticket, body = file as base64)
//                 streams the file straight into a GitHub blob and returns
//                 its sha with a signed receipt.
//   POST /finish  JSON { ticket, files: [{ name, sha, receipt }] }
//                 writes entry.json, makes a branch and opens the pull request.
//
// Settings (Worker → Settings → Variables and Secrets):
//   GITHUB_TOKEN      secret: fine-grained token, Contents + Pull requests
//                     read and write on GITHUB_REPO only
//   TURNSTILE_SECRET  secret: the Turnstile widget's secret key
//   GITHUB_REPO       text: brocchini/shapy-community
//   BOARDS_DIR        text, optional, default gallery/boards
//   BASE_BRANCH       text, optional, default main
//   ALLOWED_ORIGINS   text, optional, default https://brocchini.github.io
//                     (comma separated; the sites allowed to submit)

const MAX_FILE_MB = 25; // per photo or video, before base64
const MAX_BOARD_MB = 5; // board.shapy
const MAX_FILES = 12;
const TICKET_MINUTES = 30;
const LICENCES = ['CC-BY-NC-4.0', 'CC-BY-4.0', 'CC0-1.0'];
const FILE_NAME = /^(board\.shapy|photo-([1-9]|1[0-2])\.(webp|jpg|jpeg|png)|video-[1-4]\.(mp4|webm))$/;

const enc = new TextEncoder();

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const path = new URL(request.url).pathname.replace(/\/+$/, '');
    // Opening the Worker's address in a browser: a health check that also
    // names any setting still missing (names only, never values).
    if (request.method === 'GET' && path === '') {
      const missing = ['GITHUB_TOKEN', 'TURNSTILE_SECRET', 'GITHUB_REPO'].filter((k) => !env[k]);
      return json({ ok: !missing.length, service: 'shapy-gallery', ...(missing.length ? { missing } : { repo: env.GITHUB_REPO }) }, 200, cors);
    }
    try {
      if (!cors['Access-Control-Allow-Origin']) throw new HttpError(403, 'This site may not submit to the gallery.');
      if (request.method !== 'POST') throw new HttpError(405, 'Use POST.');
      for (const k of ['GITHUB_TOKEN', 'TURNSTILE_SECRET', 'GITHUB_REPO']) {
        if (!env[k]) throw new HttpError(500, `The gallery service is missing its ${k} setting.`);
      }
      let out;
      if (path === '/start') out = await start(request, env);
      else if (path === '/file') out = await file(request, env);
      else if (path === '/finish') out = await finish(request, env);
      else throw new HttpError(404, 'Not found.');
      return json(out, 200, cors);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      return json({ error: err instanceof HttpError ? err.message : 'Something went wrong on the gallery service.' }, status, cors);
    }
  },
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json' } });
}

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || 'https://brocchini.github.io').split(',').map((s) => s.trim());
  const origin = request.headers.get('Origin') || '';
  if (!allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Ticket',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

// ---- step 1: check the person and the entry, hand out a ticket ----

async function start(request, env) {
  const body = await readJSON(request, 64 * 1024);
  await checkTurnstile(body.turnstile, request, env);
  const entry = cleanEntry(body.entry);
  const files = cleanFiles(body.files);
  const id = `${slug(entry.title)}-${randomHex(3)}`;
  const ticket = await sign(env, { id, entry, files, exp: Date.now() + TICKET_MINUTES * 60000 });
  return { id, ticket };
}

async function checkTurnstile(token, request, env) {
  if (typeof token !== 'string' || !token) throw new HttpError(400, 'Please complete the "are you human" check.');
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET);
  form.append('response', token);
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) form.append('remoteip', ip);
  const url = env.TURNSTILE_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
  const r = await fetch(url, { method: 'POST', body: form });
  const out = await r.json().catch(() => ({}));
  if (!out.success) throw new HttpError(403, 'The "are you human" check failed. Please try again.');
}

const text = (v, max) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');

function cleanEntry(e) {
  if (!e || typeof e !== 'object') throw new HttpError(400, 'The submission has no board details.');
  const title = text(e.title, 80).replace(/\s+/g, ' ');
  if (!title) throw new HttpError(400, 'Give the board a name.');
  if (!LICENCES.includes(e.licence)) throw new HttpError(400, 'Pick a licence.');
  const name = e.designer && text(e.designer.name, 60).replace(/\s+/g, ' ');
  const link = e.designer && text(e.designer.link, 200);
  const out = {
    title,
    notes: text(e.notes, 500).replace(/\s+/g, ' '),
    comments: text(e.comments, 4000).replace(/\n{3,}/g, '\n\n'),
    designer: name ? { name, link: /^https:\/\/[^\s<>"]+$/.test(link) ? link : null } : null,
    licence: e.licence,
  };
  // Size, volume and weight as Shapy worked them out (the gallery shows them).
  const n = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 100) / 100 : null);
  if (/^[a-z][a-z0-9-]{0,23}$/.test(e.boardType || '')) out.boardType = e.boardType;
  const d = e.dims || {};
  const dims = { length: n(d.length, 300, 6000), width: n(d.width, 100, 1500), thickness: n(d.thickness, 10, 500) };
  if (dims.length && dims.width && dims.thickness) out.dims = dims;
  if (n(e.volume, 1, 1000) != null) out.volume = n(e.volume, 1, 1000);
  if (e.weight && n(e.weight.kg, 0.1, 60) != null) out.weight = { kg: n(e.weight.kg, 0.1, 60), defaultLayup: !!e.weight.defaultLayup };
  if (!out.notes) delete out.notes;
  if (!out.comments) delete out.comments;
  return out;
}

function cleanFiles(list) {
  if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'Add at least one photo or video of the built board.');
  if (list.length > MAX_FILES) throw new HttpError(400, `Send at most ${MAX_FILES} files.`);
  const seen = new Set();
  const files = list.map((f) => {
    const name = String(f && f.name || '').toLowerCase();
    const size = Number(f && f.size);
    if (!FILE_NAME.test(name)) throw new HttpError(400, `"${name}" isn't a file the gallery takes.`);
    if (seen.has(name)) throw new HttpError(400, `"${name}" is listed twice.`);
    seen.add(name);
    const max = (name === 'board.shapy' ? MAX_BOARD_MB : MAX_FILE_MB) * 1024 * 1024;
    if (!(size > 0 && size <= max)) throw new HttpError(413, `"${name}" is over ${max / 1048576} MB.`);
    return { name, size };
  });
  if (!files.some((f) => f.name !== 'board.shapy')) throw new HttpError(400, 'Add at least one photo or video of the built board.');
  return files;
}

function slug(s) {
  const out = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return out || 'board';
}

function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- step 2: stream one file into a GitHub blob ----

async function file(request, env) {
  const t = await verify(env, request.headers.get('X-Ticket'));
  const name = new URL(request.url).searchParams.get('name');
  const want = t.files.find((f) => f.name === name);
  if (!want) throw new HttpError(400, `"${name}" wasn't listed when the submission started.`);
  const length = Number(request.headers.get('Content-Length'));
  const maxB64 = Math.ceil(want.size / 3) * 4;
  if (!(length > 0 && length <= maxB64)) throw new HttpError(413, `"${name}" doesn't match the size given at the start.`);
  if (!request.body) throw new HttpError(400, `"${name}" arrived empty.`);
  const prefix = '{"encoding":"base64","content":"';
  const suffix = '"}';
  const body = joinStream(prefix, request.body, suffix, prefix.length + length + suffix.length);
  const blob = await github(env, 'POST', '/git/blobs', body, true);
  return { name, sha: blob.sha, receipt: await mac(env, `${t.id}|${name}|${blob.sha}`) };
}

// prefix + request body + suffix, without reading the body into memory
function joinStream(prefix, body, suffix, length) {
  const { readable, writable } = typeof FixedLengthStream === 'function' ? new FixedLengthStream(length) : new TransformStream();
  const w = writable.getWriter();
  (async () => {
    await w.write(enc.encode(prefix));
    const r = body.getReader();
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      await w.write(value);
    }
    await w.write(enc.encode(suffix));
    await w.close();
  })().catch((err) => w.abort(err).catch(() => {}));
  return readable;
}

// ---- step 3: entry.json, branch and pull request ----

async function finish(request, env) {
  const body = await readJSON(request, 64 * 1024);
  const t = await verify(env, body.ticket);
  const got = new Map();
  for (const f of Array.isArray(body.files) ? body.files : []) {
    if (!t.files.some((w) => w.name === f.name)) continue;
    if (!/^[0-9a-f]{40}$/.test(f.sha || '')) throw new HttpError(400, `"${f.name}" has no upload receipt.`);
    if (!(await macOk(env, `${t.id}|${f.name}|${f.sha}`, f.receipt))) throw new HttpError(400, `"${f.name}" has a bad upload receipt.`);
    got.set(f.name, f.sha);
  }
  const missing = t.files.filter((f) => !got.has(f.name)).map((f) => f.name);
  if (missing.length) throw new HttpError(400, `Not uploaded yet: ${missing.join(', ')}.`);

  const dir = (env.BOARDS_DIR || 'gallery/boards').replace(/^\/+|\/+$/g, '');
  const base = env.BASE_BRANCH || 'main';
  const entry = { id: t.id, ...t.entry, submitted: new Date().toISOString().slice(0, 10), source: 'community' };
  const tree = [...got].map(([name, sha]) => ({ path: `${dir}/${t.id}/${name}`, mode: '100644', type: 'blob', sha }));
  tree.push({ path: `${dir}/${t.id}/entry.json`, mode: '100644', type: 'blob', content: JSON.stringify(entry, null, 2) + '\n' });

  const ref = await github(env, 'GET', `/git/ref/heads/${encodeURIComponent(base)}`);
  const head = await github(env, 'GET', `/git/commits/${ref.object.sha}`);
  const newTree = await github(env, 'POST', '/git/trees', { base_tree: head.tree.sha, tree });
  const who = entry.designer ? entry.designer.name : 'Anonymous';
  const commit = await github(env, 'POST', '/git/commits', {
    message: `Gallery: add "${entry.title}" by ${who}`.replace(/@/g, '@\u200b'),
    tree: newTree.sha,
    parents: [ref.object.sha],
  });
  const branch = `gallery/${t.id}`;
  await github(env, 'POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });
  const pr = await github(env, 'POST', '/pulls', {
    title: `Gallery: ${entry.title} (${who})`.replace(/@/g, '@\u200b'),
    head: branch,
    base,
    body: prBody(entry, [...got.keys()], `${dir}/${t.id}`),
  });
  return { id: t.id, pr: pr.number };
}

// Submitted words go into the pull request as plain text: no @mentions
// (they would notify people) and no Markdown or HTML of their own.
const plain = (s) => s.replace(/[\\`*_[\]<>#|~]/g, '\\$&').replace(/@/g, '@\u200b');

function prBody(e, files, path) {
  const quote = (s) => s.split('\n').map((l) => `> ${plain(l)}`).join('\n');
  return [
    'Submitted from Shapy\'s **Submit to gallery** form.',
    '',
    `- **Board:** ${plain(e.title)}`,
    `- **Designer:** ${e.designer ? plain(e.designer.name) + (e.designer.link ? ` (${plain(e.designer.link)})` : '') : 'Anonymous'}`,
    `- **Licence:** ${e.licence}`,
    e.notes ? `- **Notes:** ${plain(e.notes)}` : '',
    '',
    e.comments ? `**From the shaper:**\n\n${quote(e.comments)}\n` : '',
    `**Files** in \`${path}/\`: ${files.join(', ')}, entry.json`,
    '',
    'Look at the photos and videos, then **merge** to publish the board in the gallery or **close** to turn it down.',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
}

// ---- GitHub ----

async function github(env, method, path, body, stream = false) {
  const api = env.GITHUB_API || 'https://api.github.com';
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'shapy-gallery-worker',
    },
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = stream ? body : JSON.stringify(body);
    if (stream) init.duplex = 'half';
  }
  // GitHub now and then answers 500/502 for a moment (seen on opening the pull
  // request right after its branch): try again up to twice, a second or two
  // apart. A streamed file can't be sent twice, so blobs aren't retried.
  let r;
  for (let attempt = 0; ; attempt++) {
    r = await fetch(`${api}/repos/${env.GITHUB_REPO}${path}`, init);
    if (r.status < 500 || stream || attempt >= 2) break;
    await new Promise((res) => setTimeout(res, 1000 * (attempt + 1)));
  }
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error('GitHub', method, path, r.status, out.message);
    if (r.status === 401 || r.status === 403) throw new HttpError(502, 'The gallery service can\'t reach GitHub right now (token refused).');
    if (r.status === 422 && path === '/git/blobs') throw new HttpError(400, 'A file wasn\'t valid base64.');
    if (r.status >= 500) throw new HttpError(502, 'GitHub had a hiccup. Please press Submit again in a minute.');
    throw new HttpError(502, `GitHub said: ${out.message || r.status}`);
  }
  return out;
}

// ---- small helpers ----

async function readJSON(request, max) {
  const t = await request.text();
  if (t.length > max) throw new HttpError(413, 'The submission details are too long.');
  try {
    return JSON.parse(t);
  } catch {
    throw new HttpError(400, 'The submission wasn\'t valid JSON.');
  }
}

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

let keyCache;
function hmacKey(env) {
  // The signing key comes from both secrets, so there's no third one to set up.
  const raw = `${env.TURNSTILE_SECRET}|${env.GITHUB_TOKEN}|shapy-gallery`;
  if (!keyCache || keyCache.raw !== raw) {
    keyCache = { raw, key: crypto.subtle.importKey('raw', enc.encode(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']) };
  }
  return keyCache.key;
}

async function mac(env, s) {
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(s))));
}

async function macOk(env, s, sig) {
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sig)) return false;
  return crypto.subtle.verify('HMAC', await hmacKey(env), unb64url(sig), enc.encode(s));
}

async function sign(env, payload) {
  const p = b64url(enc.encode(JSON.stringify(payload)));
  return `${p}.${await mac(env, p)}`;
}

async function verify(env, ticket) {
  const [p, sig] = String(ticket || '').split('.');
  if (!p || !(await macOk(env, p, sig))) throw new HttpError(403, 'This submission ticket isn\'t valid. Please start again.');
  const t = JSON.parse(new TextDecoder().decode(unb64url(p)));
  if (!(t.exp > Date.now())) throw new HttpError(403, 'This submission took too long. Please start again.');
  return t;
}
