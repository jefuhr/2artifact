#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { collectFiles, checkFiles, loadConfig, Client, archive } from './lib.mjs';

const USAGE = `artifact — publish HTML pages to your artifact host

  artifact publish <file.html|dir> [--slug s] [--title t] [--password p] [--ttl days] [--json]
  artifact check <file.html|dir>        size and load-speed check, publishes nothing
  artifact list [--json]
  artifact info <id>
  artifact rm <id>
  artifact archive --dir <path>         copy un-archived artifacts to a folder (NAS)

Config: ARTIFACT_TOKEN (required), ARTIFACT_URL, or ~/.config/artifact/config.json
Artifacts are deleted 7 days after their last publish.`;

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

function printCheck(report) {
	console.error(`${report.files} file(s), ${kb(report.totalBytes)} total, index.html ${kb(report.htmlGzipBytes)} gzipped`);
	for (const w of report.warnings) console.error(`  warning: ${w}`);
}

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			slug: { type: 'string' },
			title: { type: 'string' },
			password: { type: 'string' },
			ttl: { type: 'string' },
			dir: { type: 'string' },
			json: { type: 'boolean' },
			help: { type: 'boolean', short: 'h' },
		},
	});
	const [command, target] = positionals;
	if (values.help || !command) {
		console.log(USAGE);
		return;
	}
	const need = (what) => {
		if (!target) throw new Error(`usage: artifact ${command} <${what}>`);
		return target;
	};

	if (command === 'check') {
		const report = checkFiles(await collectFiles(need('file.html|dir')));
		if (values.json) console.log(JSON.stringify(report));
		else printCheck(report);
		return;
	}

	const client = new Client(await loadConfig());
	if (command === 'publish') {
		const files = await collectFiles(need('file.html|dir'));
		if (!values.json) printCheck(checkFiles(files));
		const out = await client.publish(files, {
			slug: values.slug,
			title: values.title,
			password: values.password,
			ttlDays: values.ttl ? Number(values.ttl) : undefined,
		});
		if (values.json) console.log(JSON.stringify(out));
		else {
			console.log(out.url);
			console.error(`expires ${out.expires_at}${out.protected ? ', password protected' : ''}`);
		}
	} else if (command === 'list') {
		const items = await client.list();
		if (values.json) console.log(JSON.stringify(items));
		else {
			for (const a of items) {
				const flags = [a.protected && 'password', a.archived && 'archived', a.expired && 'expired'].filter(Boolean);
				console.log(`${a.url}\t${a.expires_at.slice(0, 10)}\t${kb(a.bytes)}\t${a.title}${flags.length ? `\t[${flags.join(', ')}]` : ''}`);
			}
		}
	} else if (command === 'info') {
		console.log(JSON.stringify(await client.info(need('id')), null, '\t'));
	} else if (command === 'rm') {
		await client.remove(need('id'));
		console.error(`deleted ${target}`);
	} else if (command === 'archive') {
		const dir = values.dir || process.env.ARTIFACT_ARCHIVE_DIR;
		if (!dir) throw new Error('usage: artifact archive --dir <path>');
		const done = await archive(client, dir, (line) => console.error(line));
		console.error(`archived ${done.length} artifact(s)`);
	} else {
		throw new Error(`unknown command: ${command}\n\n${USAGE}`);
	}
}

main().catch((e) => {
	console.error(`artifact: ${e.message}`);
	process.exit(1);
});
