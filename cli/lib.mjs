// Shared logic for the artifact CLI: collecting files, the weight check,
// the HTTP client and the NAS archiver. No dependencies.
import { gzipSync } from 'node:zlib';
import { readFile, readdir, stat, mkdir, writeFile, rename, rm, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const IGNORED_DIRS = new Set(['node_modules', '.git']);

export const BUDGET = {
	totalBytes: 500 * 1024,
	htmlGzipBytes: 100 * 1024,
	rasterBytes: 200 * 1024,
	dataUriBytes: 30 * 1024,
};

// ------------------------------------------------------------ file intake

function skipped(name) {
	return name.startsWith('.') || name.endsWith('.map');
}

// Returns [{ path, bytes }] for an .html file or a directory with index.html.
export async function collectFiles(target) {
	const info = await stat(target);
	if (!info.isDirectory()) {
		return [{ path: 'index.html', bytes: await readFile(target) }];
	}
	const files = [];
	async function walk(dir, prefix) {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (skipped(entry.name)) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!IGNORED_DIRS.has(entry.name)) await walk(full, `${prefix}${entry.name}/`);
			} else if (entry.isFile()) {
				files.push({ path: prefix + entry.name, bytes: await readFile(full) });
			}
		}
	}
	await walk(target, '');
	if (!files.some((f) => f.path === 'index.html')) {
		throw new Error(`${target} has no index.html`);
	}
	return files.sort((a, b) => a.path.localeCompare(b.path));
}

// ------------------------------------------------------------ weight check

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

// Flags the things that make an artifact slow to load or heavy to store.
export function checkFiles(files) {
	const warnings = [];
	const total = files.reduce((n, f) => n + f.bytes.length, 0);
	const index = files.find((f) => f.path === 'index.html');
	const html = index ? index.bytes.toString('utf8') : '';
	const htmlGzip = index ? gzipSync(index.bytes).length : 0;

	if (total > BUDGET.totalBytes) {
		warnings.push(`total size ${kb(total)} is over the ${kb(BUDGET.totalBytes)} budget`);
	}
	if (htmlGzip > BUDGET.htmlGzipBytes) {
		warnings.push(`index.html is ${kb(htmlGzip)} gzipped (budget ${kb(BUDGET.htmlGzipBytes)})`);
	}

	const external = new Set();
	for (const m of html.matchAll(/<(?:script|link|img|iframe|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) {
		external.add(m[1]);
	}
	for (const m of html.matchAll(/@import\s+(?:url\()?["']?((?:https?:)?\/\/[^"')\s]+)/gi)) external.add(m[1]);
	if (external.size) {
		warnings.push(
			`${external.size} external request(s) (${[...external].slice(0, 3).join(', ')}${external.size > 3 ? ', …' : ''}): inline what you need instead`,
		);
	}
	if (/fonts\.googleapis\.com|@font-face/i.test(html)) {
		warnings.push('web fonts found: use a system font stack');
	}

	let bigDataUris = 0;
	for (const m of html.matchAll(/data:[a-z]+\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)/gi)) {
		if (m[1].length * 0.75 > BUDGET.dataUriBytes) bigDataUris++;
	}
	if (bigDataUris) {
		warnings.push(`${bigDataUris} base64 data URI(s) over ${kb(BUDGET.dataUriBytes)}: base64 adds 33%, use SVG or a separate compressed file`);
	}

	for (const f of files) {
		if (/\.(png|jpe?g|gif|bmp)$/i.test(f.path) && f.bytes.length > BUDGET.rasterBytes) {
			warnings.push(`${f.path} is ${kb(f.bytes.length)}: resize it and convert to WebP/AVIF`);
		}
	}
	if (index && !/<meta[^>]+name=["']?viewport/i.test(html)) {
		warnings.push('no viewport meta tag: the page will render zoomed out on phones');
	}
	if (index && !/<title[^>]*>[^<]+<\/title>/i.test(html)) {
		warnings.push('no <title>');
	}
	return { files: files.length, totalBytes: total, htmlGzipBytes: htmlGzip, warnings };
}

// ------------------------------------------------------------------ client

export async function loadConfig(env = process.env) {
	let file = {};
	try {
		file = JSON.parse(await readFile(path.join(homedir(), '.config', 'artifact', 'config.json'), 'utf8'));
	} catch {}
	const url = (env.ARTIFACT_URL || file.url || '').replace(/\/$/, '');
	const token = env.ARTIFACT_TOKEN || file.token;
	if (!token) {
		throw new Error('no token: set ARTIFACT_TOKEN or put {"token":"…"} in ~/.config/artifact/config.json');
	}
	if (!url) {
		throw new Error('no URL: set ARTIFACT_URL or put {"url":"https://…"} in ~/.config/artifact/config.json');
	}
	return { url, token };
}

export class Client {
	constructor({ url, token, fetch: fetchImpl = fetch }) {
		this.url = url;
		this.token = token;
		this.fetch = fetchImpl;
	}

	async request(method, route, { body, headers = {}, raw = false } = {}) {
		const res = await this.fetch(this.url + route, {
			method,
			headers: { authorization: `Bearer ${this.token}`, ...headers },
			body,
		});
		if (!res.ok) {
			const detail = await res.text();
			let message = detail;
			try {
				message = JSON.parse(detail).error || detail;
			} catch {}
			throw new Error(`${method} ${route} failed (${res.status}): ${message.trim()}`);
		}
		return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
	}

	json(method, route, value) {
		return this.request(method, route, {
			body: JSON.stringify(value),
			headers: { 'content-type': 'application/json' },
		});
	}

	// One request for a single page; create + one PUT per file otherwise, so
	// binary files are never base64-inflated.
	async publish(files, { slug, title, password, ttlDays } = {}) {
		const options = { slug, title, password, ttl_days: ttlDays };
		if (files.length === 1 && files[0].path === 'index.html') {
			return this.json('POST', '/api/artifacts', { ...options, html: files[0].bytes.toString('utf8') });
		}
		const created = await this.json('POST', '/api/artifacts', {
			...options,
			title: title ?? titleOf(files),
			multi: true,
			files: [],
		});
		for (const f of files) {
			await this.request('PUT', `/api/artifacts/${created.id}/files/${encodePath(f.path)}`, { body: f.bytes });
		}
		return this.request('GET', `/api/artifacts/${created.id}`);
	}

	list() {
		return this.request('GET', '/api/artifacts').then((r) => r.artifacts);
	}

	info(id) {
		return this.request('GET', `/api/artifacts/${id}`);
	}

	remove(id) {
		return this.request('DELETE', `/api/artifacts/${id}`);
	}
}

function titleOf(files) {
	const index = files.find((f) => f.path === 'index.html');
	const m = index && /<title[^>]*>([^<]*)<\/title>/i.exec(index.bytes.subarray(0, 4096).toString('utf8'));
	return m ? m[1].trim() : '';
}

function encodePath(p) {
	return p.split('/').map(encodeURIComponent).join('/');
}

// ---------------------------------------------------------------- archiver

// Copies every not-yet-archived artifact into <dir>/<id>/<updated>/ and tells
// the server, which then lets the artifact be deleted once it expires.
// Refuses to run when <dir>'s parent is missing (NAS not mounted).
export async function archive(client, dir, log = () => {}) {
	await access(path.dirname(dir)).catch(() => {
		throw new Error(`${path.dirname(dir)} is not available (is the NAS mounted?)`);
	});
	await mkdir(dir, { recursive: true });
	const pending = (await client.list()).filter((a) => !a.archived);
	const done = [];
	for (const item of pending) {
		const meta = await client.info(item.id);
		const stamp = new Date(meta.updated).toISOString().replace(/[:.]/g, '-');
		const dest = path.join(dir, meta.id, stamp);
		const tmp = `${dest}.partial`;
		await rm(tmp, { recursive: true, force: true });
		await mkdir(tmp, { recursive: true });
		for (const f of meta.files) {
			const target = path.join(tmp, f.path);
			await mkdir(path.dirname(target), { recursive: true });
			await writeFile(target, await client.request('GET', `/api/artifacts/${meta.id}/files/${encodePath(f.path)}`, { raw: true }));
		}
		await writeFile(path.join(tmp, 'artifact.json'), JSON.stringify(meta, null, '\t') + '\n');
		await rm(dest, { recursive: true, force: true });
		await rename(tmp, dest);
		try {
			await client.json('POST', `/api/artifacts/${meta.id}/archived`, { updated: meta.updated });
		} catch (e) {
			// Republished while we were copying: the next run picks up the new version.
			if (!/\(409\)/.test(e.message)) throw e;
			log(`${meta.id}: changed during archive, will retry next run`);
			continue;
		}
		log(`${meta.id} -> ${dest}`);
		done.push(meta.id);
	}
	return done;
}
