// CLI library against the real worker code (in-memory R2), end to end.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import worker, { purge } from '../worker/src/index.js';
import { R2Mock } from './r2mock.mjs';
import { collectFiles, checkFiles, Client, archive } from '../cli/lib.mjs';

const ORIGIN = 'https://artifact.example.com';
let env, client, dir;

beforeEach(async () => {
	env = { BUCKET: new R2Mock(), PUBLISH_TOKEN: 't', PUBLIC_URL: ORIGIN };
	client = new Client({
		url: ORIGIN,
		token: 't',
		// In-process stand-in for the network: real HTTP adds Content-Length
		// for buffer bodies, a bare Request object does not.
		fetch: (url, init) => {
			const headers = { ...init.headers };
			if (init.body && typeof init.body !== 'string') headers['content-length'] = String(init.body.length);
			return worker.fetch(new Request(url, { ...init, headers }), env);
		},
	});
	dir = await mkdtemp(path.join(tmpdir(), 'artifact-test-'));
});

const get = (p, headers = {}) => worker.fetch(new Request(ORIGIN + p, { headers }), env);

async function site() {
	const root = path.join(dir, 'site');
	await mkdir(path.join(root, 'img'), { recursive: true });
	await mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
	await writeFile(path.join(root, 'index.html'), '<!doctype html><title>Site</title><img src="img/a.webp">');
	await writeFile(path.join(root, 'img', 'a.webp'), Buffer.from([0, 255, 7]));
	await writeFile(path.join(root, '.env'), 'SECRET=1');
	await writeFile(path.join(root, 'app.js.map'), '{}');
	await writeFile(path.join(root, 'node_modules', 'x', 'index.js'), 'x');
	return root;
}

test('collectFiles skips dotfiles, source maps and node_modules', async () => {
	const files = await collectFiles(await site());
	assert.deepEqual(files.map((f) => f.path), ['img/a.webp', 'index.html']);
	await assert.rejects(collectFiles(path.join(dir, 'site', 'img')), /no index.html/);
});

test('publish a single html file', async () => {
	const file = path.join(dir, 'page.html');
	await writeFile(file, '<!doctype html><title>One</title>hi');
	const out = await client.publish(await collectFiles(file), { slug: 'one', password: 'pw' });
	assert.equal(out.url, `${ORIGIN}/one`);
	assert.equal(out.title, 'One');
	assert.equal(out.protected, true);
	assert.equal((await get('/one')).status, 401);
});

test('publish a directory byte-for-byte', async () => {
	const out = await client.publish(await collectFiles(await site()), { slug: 'site' });
	assert.equal(out.url, `${ORIGIN}/site/`);
	assert.equal(out.title, 'Site');
	assert.equal(out.files.length, 2);
	const img = await get('/site/img/a.webp');
	assert.equal(img.headers.get('content-type'), 'image/webp');
	assert.deepEqual([...new Uint8Array(await img.arrayBuffer())], [0, 255, 7]);
	assert.equal((await get('/site/.env')).status, 404);
});

test('archive copies artifacts to the folder, marks them, and is idempotent', async () => {
	await client.publish(await collectFiles(await site()), { slug: 'site', password: 'pw' });
	const nas = path.join(dir, 'nas', 'artifacts');
	await assert.rejects(archive(client, nas), /NAS mounted/);
	await mkdir(path.join(dir, 'nas'));

	assert.deepEqual(await archive(client, nas), ['site']);
	const [version] = await readdir(path.join(nas, 'site'));
	const root = path.join(nas, 'site', version);
	assert.match(await readFile(path.join(root, 'index.html'), 'utf8'), /<title>Site<\/title>/);
	assert.deepEqual([...(await readFile(path.join(root, 'img', 'a.webp')))], [0, 255, 7]);
	const meta = JSON.parse(await readFile(path.join(root, 'artifact.json'), 'utf8'));
	assert.equal(meta.id, 'site');
	assert.equal(meta.pw, undefined);

	assert.equal((await client.list())[0].archived, true);
	assert.deepEqual(await archive(client, nas), []);

	// archived + expired => the server may delete it; the NAS copy stays
	assert.deepEqual(await purge(env, Date.now() + 8 * 86400000), ['site']);
	assert.match(await readFile(path.join(root, 'index.html'), 'utf8'), /Site/);

	// a republish is a new version and gets archived again
	await client.publish([{ path: 'index.html', bytes: Buffer.from('<title>v2</title>') }], { slug: 'site' });
	assert.deepEqual(await archive(client, nas), ['site']);
	assert.equal((await readdir(path.join(nas, 'site'))).length, 2);
});

test('checkFiles flags heavy and slow pages, passes lean ones', () => {
	const lean = checkFiles([
		{ path: 'index.html', bytes: Buffer.from('<!doctype html><meta name=viewport content="width=device-width"><title>ok</title><svg></svg>') },
	]);
	assert.deepEqual(lean.warnings, []);

	const heavy = checkFiles([
		{
			path: 'index.html',
			bytes: Buffer.from(
				'<html><script src="https://cdn.example.com/react.js"></script>' +
					'<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">' +
					`<img src="data:image/png;base64,${'A'.repeat(60000)}"></html>`,
			),
		},
		{ path: 'hero.png', bytes: Buffer.alloc(600 * 1024) },
	]);
	const all = heavy.warnings.join('\n');
	for (const expected of [/total size/, /2 external request/, /web fonts/, /base64 data URI/, /hero\.png/, /viewport/, /no <title>/]) {
		assert.match(all, expected);
	}
});
