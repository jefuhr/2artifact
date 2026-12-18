import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { purge } from '../worker/src/index.js';
import { R2Mock } from './r2mock.mjs';

const ORIGIN = 'https://artifact.example.com';
const TOKEN = 'test-token';
const DAY = 86400000;
let env;

beforeEach(() => {
	env = { BUCKET: new R2Mock(), PUBLISH_TOKEN: TOKEN, PUBLIC_URL: ORIGIN };
});

function call(path, init = {}) {
	return worker.fetch(new Request(ORIGIN + path, { redirect: 'manual', ...init }), env);
}

function authed(path, init = {}) {
	return call(path, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers || {}) } });
}

async function publish(body) {
	const res = await authed('/api/artifacts', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	assert.equal(res.status, 201);
	return res.json();
}

const PAGE = '<!doctype html><title>Hello there</title><h1>hi</h1>';

test('publishing requires the bearer token', async () => {
	for (const headers of [{}, { authorization: 'Bearer nope' }]) {
		const res = await call('/api/artifacts', { method: 'POST', headers, body: PAGE });
		assert.equal(res.status, 401);
	}
	assert.equal(env.BUCKET.store.size, 0);
});

test('raw html publish is served at /<id> with one R2 read', async () => {
	const res = await authed('/api/artifacts', { method: 'POST', headers: { 'content-type': 'text/html' }, body: PAGE });
	assert.equal(res.status, 201);
	const out = await res.json();
	assert.match(out.id, /^[a-z0-9]{10}$/);
	assert.equal(out.url, `${ORIGIN}/${out.id}`);
	assert.equal(out.title, 'Hello there');
	assert.equal(out.protected, false);
	const ttl = Date.parse(out.expires_at) - Date.now();
	assert.ok(ttl > 6.99 * DAY && ttl <= 7 * DAY);

	env.BUCKET.ops.get = 0;
	const page = await call(`/${out.id}`);
	assert.equal(page.status, 200);
	assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
	assert.equal(page.headers.get('cache-control'), 'public, max-age=120');
	assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
	assert.equal(await page.text(), PAGE);
	assert.equal(env.BUCKET.ops.get, 1);
});

test('etag revalidation returns 304', async () => {
	const { id } = await publish({ html: PAGE });
	const first = await call(`/${id}`);
	const etag = first.headers.get('etag');
	assert.ok(etag);
	for (const value of [etag, `W/${etag}`]) {
		const again = await call(`/${id}`, { headers: { 'if-none-match': value } });
		assert.equal(again.status, 304);
		assert.equal(await again.text(), '');
	}
});

test('multi-file artifacts redirect to a trailing slash and serve assets', async () => {
	const out = await publish({
		slug: 'my-report',
		html: PAGE,
		files: [
			{ path: 'css/site.css', content: 'body{margin:0}' },
			{ path: 'img/dot.png', content: Buffer.from([1, 2, 3]).toString('base64'), encoding: 'base64' },
		],
	});
	assert.equal(out.url, `${ORIGIN}/my-report/`);
	const redirect = await call('/my-report');
	assert.equal(redirect.status, 308);
	assert.equal(redirect.headers.get('location'), '/my-report/');
	assert.equal(await (await call('/my-report/')).text(), PAGE);
	const css = await call('/my-report/css/site.css');
	assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
	assert.equal(await css.text(), 'body{margin:0}');
	const png = await call('/my-report/img/dot.png');
	assert.equal(png.headers.get('content-type'), 'image/png');
	assert.deepEqual([...new Uint8Array(await png.arrayBuffer())], [1, 2, 3]);
	assert.equal((await call('/my-report/nope.js')).status, 404);
});

test('republishing a slug replaces its files and drops stale ones', async () => {
	await publish({ slug: 'thing', html: 'v1', files: [{ path: 'old.js', content: '1' }] });
	const out = await publish({ slug: 'thing', html: 'v2' });
	assert.equal(out.url, `${ORIGIN}/thing`);
	assert.equal(await (await call('/thing')).text(), 'v2');
	assert.equal((await call('/thing/old.js')).status, 404);
});

test('bad slugs and paths are rejected', async () => {
	for (const body of [
		{ slug: 'api', html: 'x' },
		{ slug: 'No', html: 'x' },
		{ files: [{ path: '../evil', content: 'x' }] },
		{ files: [{ path: '__auth', content: 'x' }] },
		{ files: [{ path: '/abs.html', content: 'x' }] },
	]) {
		const res = await authed('/api/artifacts', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
		assert.equal(res.status, 400, JSON.stringify(body));
	}
});

test('password protected artifact: form, wrong password, cookie, basic auth', async () => {
	const out = await publish({ slug: 'secret', html: PAGE, password: 'hunter2' });
	assert.equal(out.protected, true);
	assert.ok(![...env.BUCKET.store.values()].some((r) => Buffer.from(r.bytes).includes('hunter2')));

	const gate = await call('/secret', { headers: { accept: 'text/html' } });
	assert.equal(gate.status, 401);
	const form = await gate.text();
	assert.match(form, /type=password/);
	assert.ok(!form.includes('<h1>hi</h1>'));
	assert.equal((await call('/secret')).status, 401);

	const post = (password) =>
		call('/secret/__auth', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ password, next: '/secret' }).toString(),
		});
	const wrong = await post('nope');
	assert.equal(wrong.status, 401);
	assert.equal(wrong.headers.get('set-cookie'), null);
	assert.match(await wrong.text(), /Wrong password/);

	const good = await post('hunter2');
	assert.equal(good.status, 303);
	assert.equal(good.headers.get('location'), '/secret');
	const setCookie = good.headers.get('set-cookie');
	assert.match(setCookie, /^ak_secret=[^;]+; Path=\/secret; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/);
	const cookie = setCookie.split(';')[0];

	const page = await call('/secret', { headers: { cookie } });
	assert.equal(page.status, 200);
	assert.equal(page.headers.get('cache-control'), 'private, no-cache');
	assert.equal(await page.text(), PAGE);

	const tampered = cookie.slice(0, -1) + (cookie.endsWith('0') ? '1' : '0');
	assert.equal((await call('/secret', { headers: { cookie: tampered } })).status, 401);

	const basic = (pw) => call('/secret', { headers: { authorization: `Basic ${btoa(`:${pw}`)}` } });
	assert.equal((await basic('hunter2')).status, 200);
	assert.equal((await basic('nope')).status, 401);
});

test('a cookie stops working when the password changes', async () => {
	await publish({ slug: 'secret', html: PAGE, password: 'one' });
	const good = await call('/secret/__auth', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: 'password=one&next=/secret',
	});
	const cookie = good.headers.get('set-cookie').split(';')[0];
	await publish({ slug: 'secret', html: PAGE, password: 'two' });
	assert.equal((await call('/secret', { headers: { cookie } })).status, 401);
});

test('login never redirects off the artifact', async () => {
	await publish({ slug: 'secret', html: PAGE, password: 'pw' });
	const res = await call('/secret/__auth', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ password: 'pw', next: 'https://evil.example/' }).toString(),
	});
	assert.equal(res.headers.get('location'), '/secret');
});

test('ttl is capped at 7 days and expired artifacts return 410', async (t) => {
	const long = await publish({ html: PAGE, ttl_days: 30 });
	assert.ok(Date.parse(long.expires_at) - Date.now() <= 7 * DAY);
	const short = await publish({ slug: 'short', html: PAGE, ttl_days: 1 });
	assert.ok(Date.parse(short.expires_at) - Date.now() <= DAY);

	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	t.mock.timers.tick(2 * DAY);
	assert.equal((await call('/short')).status, 410);
	assert.equal((await call(`/${long.id}`)).status, 200);
});

test('purge waits for the archiver, then deletes', async () => {
	await publish({ slug: 'old-archived', html: PAGE, files: [{ path: 'a.js', content: '1' }] });
	await publish({ slug: 'old-pending', html: PAGE });
	await publish({ slug: 'fresh', html: PAGE });
	const meta = await (await authed('/api/artifacts/old-archived')).json();
	const marked = await authed('/api/artifacts/old-archived/archived', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ updated: meta.updated }),
	});
	assert.equal(marked.status, 200);

	const now = Date.now();
	assert.deepEqual(await purge(env, now + 6 * DAY), []);
	assert.deepEqual(await purge(env, now + 8 * DAY), ['old-archived']);
	assert.ok(![...env.BUCKET.store.keys()].some((k) => k.includes('old-archived')));
	assert.ok(env.BUCKET.store.has('meta/old-pending.json'));
	// grace period over: gone even though the archiver never came
	assert.deepEqual((await purge(env, now + 15 * DAY)).sort(), ['fresh', 'old-pending']);
	assert.equal(env.BUCKET.store.size, 0);
});

test('marking archived is refused when the artifact changed', async () => {
	await publish({ slug: 'thing', html: 'v1' });
	const res = await authed('/api/artifacts/thing/archived', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ updated: 1 }),
	});
	assert.equal(res.status, 409);
});

test('file-by-file upload, list, download and delete', async () => {
	const created = await publish({ slug: 'site', title: 'Site', multi: true, password: 'pw' });
	assert.equal(created.url, `${ORIGIN}/site/`);
	for (const [path, body] of [['index.html', PAGE], ['data/x.json', '{"a":1}']]) {
		const res = await authed(`/api/artifacts/site/files/${path}`, {
			method: 'PUT',
			headers: { 'content-length': String(body.length) },
			body,
		});
		assert.equal(res.status, 200);
	}
	assert.equal((await call('/site/data/x.json')).status, 401);
	const basic = { authorization: `Basic ${btoa(':pw')}` };
	assert.equal(await (await call('/site/data/x.json', { headers: basic })).text(), '{"a":1}');

	const list = (await (await authed('/api/artifacts')).json()).artifacts;
	assert.equal(list.length, 1);
	assert.deepEqual(
		{ id: list[0].id, url: list[0].url, title: list[0].title, protected: list[0].protected, archived: list[0].archived },
		{ id: 'site', url: `${ORIGIN}/site/`, title: 'Site', protected: true, archived: false },
	);
	assert.equal(list[0].bytes, PAGE.length + 7);

	const meta = await (await authed('/api/artifacts/site')).json();
	assert.deepEqual(meta.files.map((f) => f.path).sort(), ['data/x.json', 'index.html']);
	assert.equal(meta.pw, undefined);
	assert.equal(await (await authed('/api/artifacts/site/files/data/x.json')).text(), '{"a":1}');

	assert.equal((await authed('/api/artifacts/site', { method: 'DELETE' })).status, 200);
	assert.equal(env.BUCKET.store.size, 0);
	assert.equal((await call('/site/')).status, 404);
});

test('mcp: initialize, tools/list, publish, list, delete', async () => {
	const rpc = async (method, params, id = 1) => {
		const res = await authed('/mcp', {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
			body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
		});
		assert.equal(res.status, 200);
		return (await res.json()).result;
	};
	assert.equal((await call('/mcp', { method: 'POST', body: '{}' })).status, 401);

	const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
	assert.equal(init.protocolVersion, '2025-06-18');
	assert.ok(init.capabilities.tools);
	const notified = await authed('/mcp', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
	});
	assert.equal(notified.status, 202);

	const { tools } = await rpc('tools/list');
	assert.deepEqual(tools.map((t) => t.name), ['publish_artifact', 'list_artifacts', 'delete_artifact']);

	const published = await rpc('tools/call', { name: 'publish_artifact', arguments: { html: PAGE, slug: 'from-mcp' } });
	const out = JSON.parse(published.content[0].text);
	assert.equal(out.url, `${ORIGIN}/from-mcp`);
	assert.equal(await (await call('/from-mcp')).text(), PAGE);

	const listed = JSON.parse((await rpc('tools/call', { name: 'list_artifacts', arguments: {} })).content[0].text);
	assert.equal(listed.artifacts[0].id, 'from-mcp');

	const bad = await rpc('tools/call', { name: 'publish_artifact', arguments: {} });
	assert.equal(bad.isError, true);

	await rpc('tools/call', { name: 'delete_artifact', arguments: { id: 'from-mcp' } });
	assert.equal((await call('/from-mcp')).status, 404);
});

test('misc routes', async () => {
	assert.equal((await call('/robots.txt')).status, 200);
	assert.equal((await call('/health')).status, 200);
	assert.equal((await call('/nope-nothing')).status, 404);
	assert.equal((await call('/UPPER')).status, 404);
	const { id } = await publish({ html: PAGE });
	assert.equal((await call(`/${id}`, { method: 'DELETE' })).status, 405);
	const head = await call(`/${id}`, { method: 'HEAD' });
	assert.equal(head.status, 200);
	assert.equal(head.headers.get('content-length'), String(PAGE.length));
});
