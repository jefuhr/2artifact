// artifact.juliet.nyc — tiny artifact host on Cloudflare Workers + R2.
// Zero dependencies. One R2 read per page view.
//
// R2 layout
//   meta/<id>.json   artifact record (files, expiry, password hash)
//   f/<id>/<path>    artifact files; customMetadata carries exp/pv/multi so
//                    serving never needs the meta object

const DAY = 86400000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_FILES = 40;
const PURGE_GRACE_DAYS = 7; // keep expired, un-archived artifacts this long
const PURGE_BATCH = 15;
const PBKDF2_ITERATIONS = 100000;

const ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const PATH_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const RESERVED = new Set(['api', 'mcp', 'health', 'robots.txt', 'favicon.ico']);
const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

const TYPES = {
	html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript',
	mjs: 'text/javascript', json: 'application/json', map: 'application/json',
	svg: 'image/svg+xml', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
	xml: 'application/xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
	gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
	woff2: 'font/woff2', woff: 'font/woff', pdf: 'application/pdf',
	wasm: 'application/wasm', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg',
};

const enc = new TextEncoder();

class HttpError extends Error {
	constructor(status, message) {
		super(message);
		this.status = status;
	}
}

export default {
	async fetch(request, env) {
		try {
			return await route(request, env);
		} catch (e) {
			if (e instanceof HttpError) return json({ error: e.message }, e.status);
			console.error(e);
			return json({ error: 'internal error' }, 500);
		}
	},
	async scheduled(event, env, ctx) {
		ctx.waitUntil(purge(env));
	},
};

async function route(request, env) {
	const url = new URL(request.url);
	const path = url.pathname;
	if (path === '/') return text('artifact.juliet.nyc\n');
	if (path === '/health') return json({ ok: true });
	if (path === '/robots.txt') return text('User-agent: *\nDisallow: /\n');
	if (path === '/favicon.ico') {
		return new Response(null, { status: 204, headers: { 'cache-control': 'public, max-age=604800' } });
	}
	if (path === '/mcp') return mcp(request, env, url);
	if (path === '/api' || path.startsWith('/api/')) return api(request, env, url);

	const m = /^\/([a-z0-9][a-z0-9-]{2,63})(?:\/(.*))?$/.exec(path);
	if (!m) return notFound();
	const id = m[1];
	let rest = m[2] === undefined ? null : m[2];
	if (rest) {
		try {
			rest = decodeURIComponent(rest);
		} catch {
			return notFound();
		}
	}
	if (rest === '__auth' && request.method === 'POST') return login(request, env, id);
	if (request.method !== 'GET' && request.method !== 'HEAD') {
		return text('method not allowed\n', 405);
	}
	return serve(request, env, url, id, rest);
}

// ---------------------------------------------------------------- serving

async function serve(request, env, url, id, rest) {
	if (rest && !validPath(rest)) return notFound();
	const filePath = rest || 'index.html';
	const inm = request.headers.get('if-none-match');
	const opts = inm
		? { onlyIf: { etagDoesNotMatch: inm.replace(/^W\//, '').replace(/"/g, '') } }
		: undefined;
	const obj = await env.BUCKET.get(`f/${id}/${filePath}`, opts);
	if (!obj) return notFound();
	const cm = obj.customMetadata || {};
	const drop = () => obj.body && obj.body.cancel().catch(() => {});

	if (Number(cm.exp) <= Date.now()) {
		drop();
		return text('this artifact has expired\n', 410);
	}
	if (cm.pv && !(await hasAccess(request, env, id, cm.pv))) {
		drop();
		if ((request.headers.get('accept') || '').includes('text/html')) {
			return loginPage(id, url.pathname + url.search, false);
		}
		return text('password required\n', 401);
	}
	if (rest === null && cm.multi) {
		drop();
		return new Response(null, { status: 308, headers: { location: `/${id}/${url.search}` } });
	}

	const headers = new Headers({
		'content-type': (obj.httpMetadata && obj.httpMetadata.contentType) || contentType(filePath),
		etag: obj.httpEtag,
		'cache-control': cm.pv ? 'private, no-cache' : 'public, max-age=120',
		'x-content-type-options': 'nosniff',
		'x-robots-tag': 'noindex, nofollow',
		'referrer-policy': 'no-referrer',
	});
	if (!obj.body) return new Response(null, { status: 304, headers });
	headers.set('content-length', String(obj.size));
	if (request.method === 'HEAD') {
		drop();
		return new Response(null, { headers });
	}
	return new Response(obj.body, { headers });
}

async function hasAccess(request, env, id, pv) {
	const cookie = readCookie(request, `ak_${id}`);
	if (cookie) {
		const [exp, v, sig] = cookie.split('.');
		if (v === pv && Number(exp) > Date.now() && safeEqual(sig || '', await sign(env, id, exp, v))) {
			return true;
		}
	}
	const auth = request.headers.get('authorization') || '';
	if (/^Basic /i.test(auth)) {
		let decoded = '';
		try {
			decoded = atob(auth.slice(6).trim());
		} catch {
			return false;
		}
		const password = decoded.slice(decoded.indexOf(':') + 1);
		const meta = await getMeta(env, id);
		return !!(meta && meta.pw && meta.pw.v === pv && (await verifyPassword(password, meta.pw)));
	}
	return false;
}

async function login(request, env, id) {
	const form = await request.formData().catch(() => null);
	const password = form ? String(form.get('password') || '') : '';
	let next = form ? String(form.get('next') || '') : '';
	if (next !== `/${id}` && !next.startsWith(`/${id}/`) && !next.startsWith(`/${id}?`)) next = `/${id}`;
	const meta = await getMeta(env, id);
	if (!meta || meta.exp <= Date.now()) return notFound();
	if (!meta.pw) return new Response(null, { status: 303, headers: { location: next } });
	if (!(await verifyPassword(password, meta.pw))) return loginPage(id, next, true);
	const exp = String(meta.exp);
	const value = `${exp}.${meta.pw.v}.${await sign(env, id, exp, meta.pw.v)}`;
	const maxAge = Math.max(1, Math.floor((meta.exp - Date.now()) / 1000));
	return new Response(null, {
		status: 303,
		headers: {
			location: next,
			'set-cookie': `ak_${id}=${value}; Path=/${id}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`,
		},
	});
}

function loginPage(id, next, failed) {
	const body = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content=noindex><title>Password required</title><style>:root{color-scheme:light dark}body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}form{display:grid;gap:12px;width:min(90vw,280px)}input,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #8886}button{cursor:pointer}p{margin:0;color:#c33}</style><form method=post action="/${id}/__auth"><label for=p>This artifact is password protected</label><input id=p type=password name=password autofocus required><input type=hidden name=next value="${escapeHtml(next)}">${failed ? '<p>Wrong password</p>' : ''}<button>Open</button></form>`;
	return new Response(body, {
		status: 401,
		headers: {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			'x-robots-tag': 'noindex, nofollow',
		},
	});
}

// ------------------------------------------------------------------- API

async function api(request, env, url) {
	if (!(await isAuthed(request, env))) throw new HttpError(401, 'missing or invalid bearer token');
	const origin = env.PUBLIC_URL || url.origin;
	const parts = url.pathname.split('/').filter(Boolean); // api, artifacts, id, sub, ...path
	const method = request.method;
	if (parts[1] !== 'artifacts') throw new HttpError(404, 'not found');

	if (parts.length === 2) {
		if (method === 'GET') return json({ artifacts: await listArtifacts(env, origin) });
		if (method === 'POST') return json(await publish(env, origin, await readPublishInput(request, url)), 201);
		throw new HttpError(405, 'method not allowed');
	}

	const id = parts[2];
	if (!ID_RE.test(id)) throw new HttpError(400, 'invalid id');

	if (parts.length === 3) {
		if (method === 'GET') return json(publicMeta(await requireMeta(env, id), origin));
		if (method === 'DELETE') {
			await requireMeta(env, id);
			await deleteArtifact(env, id);
			return json({ deleted: id });
		}
		throw new HttpError(405, 'method not allowed');
	}

	if (parts[3] === 'archived' && parts.length === 4 && method === 'POST') {
		const meta = await requireMeta(env, id);
		const body = await request.json().catch(() => ({}));
		if (body.updated !== undefined && body.updated !== meta.updated) {
			throw new HttpError(409, 'artifact changed since it was archived');
		}
		meta.archived = true;
		await putMeta(env, meta);
		return json({ id, archived: true });
	}

	if (parts[3] === 'files' && parts.length > 4) {
		let filePath;
		try {
			filePath = decodeURIComponent(parts.slice(4).join('/'));
		} catch {
			throw new HttpError(400, 'invalid file path');
		}
		if (!validPath(filePath)) throw new HttpError(400, 'invalid file path');
		if (method === 'GET') {
			const obj = await env.BUCKET.get(`f/${id}/${filePath}`);
			if (!obj) throw new HttpError(404, 'not found');
			return new Response(obj.body, {
				headers: {
					'content-type': (obj.httpMetadata && obj.httpMetadata.contentType) || contentType(filePath),
					'content-length': String(obj.size),
				},
			});
		}
		if (method === 'PUT') return json(await putFile(env, id, filePath, request));
		throw new HttpError(405, 'method not allowed');
	}
	throw new HttpError(404, 'not found');
}

async function readPublishInput(request, url) {
	const type = request.headers.get('content-type') || '';
	if (type.includes('application/json')) {
		const body = await request.json().catch(() => null);
		if (!body || typeof body !== 'object') throw new HttpError(400, 'invalid JSON body');
		return body;
	}
	// Raw body: the request body is index.html, options ride in the query
	// string (password may use the x-artifact-password header instead).
	const q = url.searchParams;
	const bytes = new Uint8Array(await request.arrayBuffer());
	return {
		slug: q.get('slug') || undefined,
		title: q.get('title') || undefined,
		password: request.headers.get('x-artifact-password') || q.get('password') || undefined,
		ttl_days: q.get('ttl_days') ? Number(q.get('ttl_days')) : undefined,
		files: [{ path: 'index.html', bytes }],
	};
}

function normalizeFiles(input) {
	let files = Array.isArray(input.files) ? input.files : [];
	if (typeof input.html === 'string') files = [{ path: 'index.html', content: input.html }, ...files];
	if (files.length > MAX_INLINE_FILES) {
		throw new HttpError(400, `too many inline files (max ${MAX_INLINE_FILES}); upload them one by one with PUT`);
	}
	const seen = new Set();
	return files.map((f) => {
		if (!f || typeof f.path !== 'string' || !validPath(f.path)) {
			throw new HttpError(400, `invalid file path: ${f && f.path}`);
		}
		if (seen.has(f.path)) throw new HttpError(400, `duplicate file path: ${f.path}`);
		seen.add(f.path);
		let bytes = f.bytes;
		if (!bytes) {
			if (typeof f.content !== 'string') throw new HttpError(400, `file ${f.path} has no content`);
			bytes = f.encoding === 'base64' ? fromBase64(f.content) : enc.encode(f.content);
		}
		if (bytes.byteLength > MAX_FILE_BYTES) throw new HttpError(413, `file too large: ${f.path}`);
		return { path: f.path, bytes };
	});
}

// Create or fully replace an artifact. `multi` may be passed with an empty
// file list by clients that upload files afterwards with PUT.
async function publish(env, origin, input) {
	const files = normalizeFiles(input);
	const slug = input.slug || input.id;
	let id;
	if (slug !== undefined && slug !== null && slug !== '') {
		id = String(slug);
		if (!ID_RE.test(id) || RESERVED.has(id)) {
			throw new HttpError(400, 'invalid slug: use 3-64 chars of a-z, 0-9 and "-"');
		}
	} else {
		id = randomId();
	}
	const now = Date.now();
	const prev = await getMeta(env, id);
	const meta = {
		id,
		title: typeof input.title === 'string' ? input.title.slice(0, 200) : titleOf(files),
		created: prev ? prev.created : now,
		updated: now,
		exp: now + ttlDays(env, input.ttl_days) * DAY,
		multi: input.multi === true || files.length > 1,
		pw: input.password ? await hashPassword(String(input.password)) : null,
		archived: false,
		files: [],
	};

	const keep = new Set(files.map((f) => `f/${id}/${f.path}`));
	const stale = (await listKeys(env, `f/${id}/`)).filter((k) => !keep.has(k));
	if (stale.length) await env.BUCKET.delete(stale);

	for (const f of files) {
		const type = contentType(f.path);
		await env.BUCKET.put(`f/${id}/${f.path}`, f.bytes, fileOptions(meta, type));
		meta.files.push({ path: f.path, size: f.bytes.byteLength, type });
	}
	await putMeta(env, meta);
	return publicMeta(meta, origin);
}

async function putFile(env, id, filePath, request) {
	const meta = await requireMeta(env, id);
	const length = Number(request.headers.get('content-length'));
	if (!Number.isFinite(length) || !request.headers.has('content-length')) {
		throw new HttpError(411, 'content-length required');
	}
	if (length > MAX_FILE_BYTES) throw new HttpError(413, 'file too large');
	const type = contentType(filePath);
	const obj = await env.BUCKET.put(`f/${id}/${filePath}`, request.body, fileOptions(meta, type));
	meta.files = meta.files.filter((f) => f.path !== filePath);
	meta.files.push({ path: filePath, size: obj.size, type });
	meta.updated = Date.now();
	meta.archived = false;
	await putMeta(env, meta);
	return { id, path: filePath, size: obj.size };
}

function fileOptions(meta, type) {
	const customMetadata = { exp: String(meta.exp) };
	if (meta.pw) customMetadata.pv = meta.pw.v;
	if (meta.multi) customMetadata.multi = '1';
	return { httpMetadata: { contentType: type }, customMetadata };
}

async function deleteArtifact(env, id) {
	const keys = await listKeys(env, `f/${id}/`);
	keys.push(`meta/${id}.json`);
	await env.BUCKET.delete(keys);
}

async function listArtifacts(env, origin) {
	const out = [];
	let cursor;
	do {
		const r = await env.BUCKET.list({ prefix: 'meta/', cursor, include: ['customMetadata'] });
		for (const o of r.objects) {
			const cm = o.customMetadata || {};
			const id = o.key.slice(5, -5);
			out.push({
				id,
				url: artifactUrl(origin, id, cm.multi === '1'),
				title: cm.title ? decodeURIComponent(cm.title) : '',
				created: Number(cm.created),
				updated: Number(cm.updated),
				expires_at: new Date(Number(cm.exp)).toISOString(),
				expired: Number(cm.exp) <= Date.now(),
				archived: cm.archived === '1',
				protected: cm.pw === '1',
				bytes: Number(cm.bytes),
			});
		}
		cursor = r.truncated ? r.cursor : undefined;
	} while (cursor);
	return out;
}

// Delete artifacts past expiry. Un-archived ones get a grace period so the
// NAS archiver can still pull them; they already return 410 to visitors.
export async function purge(env, now = Date.now()) {
	const deleted = [];
	let cursor;
	do {
		const r = await env.BUCKET.list({ prefix: 'meta/', cursor, include: ['customMetadata'] });
		for (const o of r.objects) {
			if (deleted.length >= PURGE_BATCH) return deleted;
			const cm = o.customMetadata || {};
			const exp = Number(cm.exp);
			if (!(exp <= now)) continue;
			if (cm.archived !== '1' && exp + PURGE_GRACE_DAYS * DAY > now) continue;
			const id = o.key.slice(5, -5);
			await deleteArtifact(env, id);
			deleted.push(id);
		}
		cursor = r.truncated ? r.cursor : undefined;
	} while (cursor);
	return deleted;
}

// ------------------------------------------------------------------- MCP
// Stateless Streamable HTTP: every POST is answered with plain JSON.

const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const MCP_INSTRUCTIONS =
	'Publishes HTML artifacts to artifact.juliet.nyc. Artifacts are deleted after 7 days (archived to the NAS). ' +
	'Keep artifacts small and fast: one self-contained index.html, inline CSS/JS, system fonts, inline SVG instead of raster images, ' +
	'no frameworks, CDNs or web fonts unless essential. Aim for under 100 KB.';

const MCP_TOOLS = [
	{
		name: 'publish_artifact',
		description:
			'Publish an HTML artifact and get its URL. Pass `html` for a single page, or `files` for several. ' +
			'Reusing a `slug` replaces that artifact. Expires after 7 days.',
		inputSchema: {
			type: 'object',
			properties: {
				html: { type: 'string', description: 'Complete HTML document, served as index.html.' },
				files: {
					type: 'array',
					description: 'Extra files, with paths relative to the artifact root.',
					items: {
						type: 'object',
						properties: {
							path: { type: 'string' },
							content: { type: 'string' },
							encoding: { type: 'string', enum: ['utf8', 'base64'] },
						},
						required: ['path', 'content'],
					},
				},
				slug: { type: 'string', description: 'Optional URL slug: 3-64 chars of a-z, 0-9 and "-". Random if omitted.' },
				title: { type: 'string' },
				password: { type: 'string', description: 'Optional password visitors must enter.' },
				ttl_days: { type: 'number', description: 'Days until deletion (max and default 7).' },
			},
		},
	},
	{
		name: 'list_artifacts',
		description: 'List published artifacts with their URLs and expiry.',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'delete_artifact',
		description: 'Delete an artifact now.',
		inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
	},
];

async function mcp(request, env, url) {
	if (request.method !== 'POST') return text('method not allowed\n', 405, { allow: 'POST' });
	if (!(await isAuthed(request, env))) throw new HttpError(401, 'missing or invalid bearer token');
	const body = await request.json().catch(() => null);
	if (!body) return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400);
	const origin = env.PUBLIC_URL || url.origin;
	const messages = Array.isArray(body) ? body : [body];
	const replies = [];
	for (const msg of messages) {
		const reply = await mcpMessage(env, origin, msg);
		if (reply) replies.push(reply);
	}
	if (!replies.length) return new Response(null, { status: 202 });
	return json(Array.isArray(body) ? replies : replies[0]);
}

async function mcpMessage(env, origin, msg) {
	if (!msg || msg.id === undefined || msg.id === null) return null; // notification
	const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
	const params = msg.params || {};
	switch (msg.method) {
		case 'initialize':
			return ok({
				protocolVersion: MCP_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : MCP_VERSIONS[0],
				capabilities: { tools: {} },
				serverInfo: { name: 'artifact', version: '1.0.0' },
				instructions: MCP_INSTRUCTIONS,
			});
		case 'ping':
			return ok({});
		case 'tools/list':
			return ok({ tools: MCP_TOOLS });
		case 'tools/call': {
			try {
				return ok(toolResult(await callTool(env, origin, params.name, params.arguments || {})));
			} catch (e) {
				if (!(e instanceof HttpError)) console.error(e);
				return ok({
					content: [{ type: 'text', text: e instanceof HttpError ? e.message : 'internal error' }],
					isError: true,
				});
			}
		}
		default:
			return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } };
	}
}

async function callTool(env, origin, name, args) {
	if (name === 'publish_artifact') {
		if (typeof args.html !== 'string' && !(Array.isArray(args.files) && args.files.length)) {
			throw new HttpError(400, 'pass html or files');
		}
		return publish(env, origin, {
			html: args.html,
			files: args.files,
			slug: args.slug,
			title: args.title,
			password: args.password,
			ttl_days: args.ttl_days,
		});
	}
	if (name === 'list_artifacts') return { artifacts: await listArtifacts(env, origin) };
	if (name === 'delete_artifact') {
		const id = String(args.id || '');
		if (!ID_RE.test(id)) throw new HttpError(400, 'invalid id');
		await requireMeta(env, id);
		await deleteArtifact(env, id);
		return { deleted: id };
	}
	throw new HttpError(400, `unknown tool: ${name}`);
}

function toolResult(value) {
	return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

// --------------------------------------------------------------- storage

async function getMeta(env, id) {
	const obj = await env.BUCKET.get(`meta/${id}.json`);
	return obj ? obj.json() : null;
}

async function requireMeta(env, id) {
	const meta = await getMeta(env, id);
	if (!meta) throw new HttpError(404, 'artifact not found');
	return meta;
}

function putMeta(env, meta) {
	return env.BUCKET.put(`meta/${meta.id}.json`, JSON.stringify(meta), {
		httpMetadata: { contentType: 'application/json' },
		customMetadata: {
			exp: String(meta.exp),
			created: String(meta.created),
			updated: String(meta.updated),
			archived: meta.archived ? '1' : '0',
			multi: meta.multi ? '1' : '0',
			pw: meta.pw ? '1' : '0',
			bytes: String(meta.files.reduce((n, f) => n + f.size, 0)),
			title: encodeURIComponent(meta.title || '').slice(0, 600),
		},
	});
}

async function listKeys(env, prefix) {
	const keys = [];
	let cursor;
	do {
		const r = await env.BUCKET.list({ prefix, cursor });
		for (const o of r.objects) keys.push(o.key);
		cursor = r.truncated ? r.cursor : undefined;
	} while (cursor);
	return keys;
}

function publicMeta(meta, origin) {
	return {
		id: meta.id,
		url: artifactUrl(origin, meta.id, meta.multi),
		title: meta.title,
		created: meta.created,
		updated: meta.updated,
		expires_at: new Date(meta.exp).toISOString(),
		protected: !!meta.pw,
		archived: !!meta.archived,
		bytes: meta.files.reduce((n, f) => n + f.size, 0),
		files: meta.files,
	};
}

function artifactUrl(origin, id, multi) {
	return `${origin.replace(/\/$/, '')}/${id}${multi ? '/' : ''}`;
}

// --------------------------------------------------------------- helpers

function ttlDays(env, requested) {
	const max = Number(env.TTL_DAYS) > 0 ? Number(env.TTL_DAYS) : 7;
	const n = Number(requested);
	if (!Number.isFinite(n) || n <= 0) return max;
	return Math.min(n, max);
}

function titleOf(files) {
	const index = files.find((f) => f.path === 'index.html');
	if (!index) return '';
	const head = new TextDecoder().decode(index.bytes.subarray(0, 4096));
	const m = /<title[^>]*>([^<]*)<\/title>/i.exec(head);
	return m ? m[1].trim().slice(0, 200) : '';
}

function validPath(p) {
	return (
		p.length <= 256 &&
		PATH_RE.test(p) &&
		!p.split('/').some((s) => s === '.' || s === '..' || s.startsWith('__'))
	);
}

function contentType(p) {
	const ext = p.slice(p.lastIndexOf('.') + 1).toLowerCase();
	const type = TYPES[ext] || 'application/octet-stream';
	return /^text\/|json$|xml$|javascript$/.test(type) ? `${type}; charset=utf-8` : type;
}

function randomId() {
	const bytes = crypto.getRandomValues(new Uint8Array(10));
	let s = '';
	for (const b of bytes) s += ID_ALPHABET[b % ID_ALPHABET.length];
	return s;
}

async function isAuthed(request, env) {
	const m = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') || '');
	if (!m || !env.PUBLISH_TOKEN) return false;
	return safeEqual(await sha256Hex(m[1].trim()), await sha256Hex(env.PUBLISH_TOKEN));
}

async function hashPassword(password, salt = toHex(crypto.getRandomValues(new Uint8Array(16)))) {
	const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
	const bits = await crypto.subtle.deriveBits(
		{ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: PBKDF2_ITERATIONS },
		key,
		256,
	);
	return { salt, hash: toHex(new Uint8Array(bits)), v: salt.slice(0, 8) };
}

async function verifyPassword(password, pw) {
	return safeEqual((await hashPassword(password, pw.salt)).hash, pw.hash);
}

async function sign(env, id, exp, v) {
	const key = await crypto.subtle.importKey(
		'raw',
		enc.encode(`session:${env.PUBLISH_TOKEN}`),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${id}.${exp}.${v}`))));
}

async function sha256Hex(s) {
	return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
}

function safeEqual(a, b) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

function toHex(bytes) {
	let s = '';
	for (const b of bytes) s += b.toString(16).padStart(2, '0');
	return s;
}

function fromBase64(s) {
	let bin;
	try {
		bin = atob(s);
	} catch {
		throw new HttpError(400, 'invalid base64 content');
	}
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return bytes;
}

function readCookie(request, name) {
	for (const part of (request.headers.get('cookie') || '').split(';')) {
		const i = part.indexOf('=');
		if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
	}
	return null;
}

function escapeHtml(s) {
	return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function json(value, status = 200) {
	return new Response(JSON.stringify(value), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
	});
}

function text(body, status = 200, headers = {}) {
	return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
}

function notFound() {
	return text('not found\n', 404);
}
