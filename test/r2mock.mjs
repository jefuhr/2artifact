// In-memory stand-in for the subset of the R2 binding the worker uses.
import { createHash } from 'node:crypto';

async function toBytes(value) {
	if (value === null || value === undefined) return new Uint8Array();
	if (typeof value === 'string') return new TextEncoder().encode(value);
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	return new Uint8Array(await new Response(value).arrayBuffer());
}

export class R2Mock {
	constructor() {
		this.store = new Map();
		this.ops = { get: 0, put: 0, delete: 0, list: 0 };
	}

	#view(key, rec, withBody) {
		const obj = {
			key,
			size: rec.bytes.byteLength,
			etag: rec.etag,
			httpEtag: `"${rec.etag}"`,
			httpMetadata: rec.httpMetadata,
			customMetadata: rec.customMetadata,
		};
		if (withBody) {
			obj.body = new Response(rec.bytes).body;
			obj.text = async () => new TextDecoder().decode(rec.bytes);
			obj.json = async () => JSON.parse(new TextDecoder().decode(rec.bytes));
			obj.arrayBuffer = async () => rec.bytes.buffer.slice(rec.bytes.byteOffset, rec.bytes.byteOffset + rec.bytes.byteLength);
		}
		return obj;
	}

	async put(key, value, options = {}) {
		this.ops.put++;
		const bytes = await toBytes(value);
		const rec = {
			bytes,
			etag: createHash('md5').update(bytes).digest('hex'),
			httpMetadata: options.httpMetadata || {},
			customMetadata: options.customMetadata || {},
		};
		this.store.set(key, rec);
		return this.#view(key, rec, false);
	}

	async get(key, options = {}) {
		this.ops.get++;
		const rec = this.store.get(key);
		if (!rec) return null;
		const cond = options.onlyIf;
		if (cond && cond.etagDoesNotMatch && cond.etagDoesNotMatch === rec.etag) {
			return this.#view(key, rec, false);
		}
		return this.#view(key, rec, true);
	}

	async delete(keys) {
		this.ops.delete++;
		for (const k of Array.isArray(keys) ? keys : [keys]) this.store.delete(k);
	}

	async list({ prefix = '', include = [] } = {}) {
		this.ops.list++;
		const objects = [...this.store.keys()]
			.filter((k) => k.startsWith(prefix))
			.sort()
			.map((k) => {
				const o = this.#view(k, this.store.get(k), false);
				if (!include.includes('customMetadata')) delete o.customMetadata;
				return o;
			});
		return { objects, truncated: false };
	}
}
