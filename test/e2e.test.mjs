// End to end over real HTTP: the actual CLI binary against the worker code,
// served from a local node:http server backed by in-memory R2.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import worker from '../worker/src/index.js';
import { R2Mock } from './r2mock.mjs';

const run = promisify(execFile);
const CLI = path.resolve(import.meta.dirname, '../cli/artifact.mjs');
let server, base, dir;
const env = { BUCKET: new R2Mock(), PUBLISH_TOKEN: 'e2e-token' };

before(async () => {
	server = createServer(async (req, res) => {
		const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
		const response = await worker.fetch(
			new Request(`http://${req.headers.host}${req.url}`, {
				method: req.method,
				headers: req.headers,
				body: hasBody ? Readable.toWeb(req) : undefined,
				duplex: 'half',
			}),
			env,
		);
		res.writeHead(response.status, Object.fromEntries(response.headers));
		res.end(Buffer.from(await response.arrayBuffer()));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	base = `http://127.0.0.1:${server.address().port}`;
	dir = await mkdtemp(path.join(tmpdir(), 'artifact-e2e-'));
});

after(() => server.close());

function cli(...args) {
	return run('node', [CLI, ...args], {
		env: { ...process.env, ARTIFACT_URL: base, ARTIFACT_TOKEN: 'e2e-token', HOME: dir },
	});
}

test('cli: publish file, publish dir, password, list, archive, rm', async () => {
	const page = path.join(dir, 'page.html');
	await writeFile(page, '<!doctype html><meta name=viewport content="width=device-width"><title>E2E</title><h1>hello</h1>');

	const single = await cli('publish', page);
	const url = single.stdout.trim();
	assert.match(url, new RegExp(`^${base}/[a-z0-9]{10}$`));
	assert.match(await (await fetch(url)).text(), /<h1>hello<\/h1>/);

	const site = path.join(dir, 'site');
	await mkdir(path.join(site, 'img'), { recursive: true });
	await writeFile(path.join(site, 'index.html'), '<!doctype html><title>Site</title><img src="img/a.bin">');
	const binary = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 256));
	await writeFile(path.join(site, 'img', 'a.bin'), binary);
	const multi = await cli('publish', site, '--slug', 'e2e-site', '--password', 'pw', '--json');
	const out = JSON.parse(multi.stdout);
	assert.equal(out.url, `${base}/e2e-site/`);
	assert.equal(out.protected, true);

	assert.equal((await fetch(out.url)).status, 401);
	const basic = { authorization: `Basic ${btoa(':pw')}` };
	const img = await fetch(`${out.url}img/a.bin`, { headers: basic });
	assert.equal(img.status, 200);
	assert.ok(Buffer.from(await img.arrayBuffer()).equals(binary));

	// browser flow: form post -> cookie -> page
	const login = await fetch(`${base}/e2e-site/__auth`, {
		method: 'POST',
		redirect: 'manual',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: 'password=pw&next=/e2e-site/',
	});
	assert.equal(login.status, 303);
	const cookie = login.headers.get('set-cookie').split(';')[0];
	assert.match(await (await fetch(out.url, { headers: { cookie } })).text(), /<title>Site<\/title>/);

	const listed = JSON.parse((await cli('list', '--json')).stdout);
	assert.deepEqual(listed.map((a) => a.id).sort(), [out.id, url.split('/').pop()].sort());

	const nas = path.join(dir, 'nas');
	const archived = await cli('archive', '--dir', nas);
	assert.match(archived.stderr, /archived 2 artifact\(s\)/);
	const [version] = await readdir(path.join(nas, 'e2e-site'));
	assert.ok((await readFile(path.join(nas, 'e2e-site', version, 'img', 'a.bin'))).equals(binary));

	await cli('rm', 'e2e-site');
	assert.equal((await fetch(out.url)).status, 404);
});

test('cli: check warns without publishing, and a missing token is a clear error', async () => {
	const page = path.join(dir, 'heavy.html');
	await writeFile(page, '<html><script src="https://cdn.example.com/x.js"></script></html>');
	const checked = await cli('check', page);
	assert.match(checked.stderr, /1 external request/);

	await assert.rejects(
		run('node', [CLI, 'list'], { env: { PATH: process.env.PATH, HOME: dir, ARTIFACT_URL: base } }),
		(e) => /no token/.test(e.stderr),
	);
});
