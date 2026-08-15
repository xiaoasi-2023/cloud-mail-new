const HEADER_SEPARATOR = /\r?\n\r?\n/;
const FOLDED_HEADER = /\r?\n[ \t]+/g;
const MAX_HEADER_BYTES = 256 * 1024;

function findHeaderEnd(bytes) {
	const limit = Math.min(bytes.byteLength, MAX_HEADER_BYTES);
	for (let index = 0; index < limit; index++) {
		if (
			bytes[index] === 13 &&
			bytes[index + 1] === 10 &&
			bytes[index + 2] === 13 &&
			bytes[index + 3] === 10
		) return index;
		if (bytes[index] === 10 && bytes[index + 1] === 10) return index;
	}
	return limit;
}

function parseMimeHeaders(rawBytes) {
	const rawText = new TextDecoder('utf-8', { fatal: false }).decode(
		rawBytes.subarray(0, findHeaderEnd(rawBytes))
	);
	const headerBlock = rawText.split(HEADER_SEPARATOR, 1)[0].replace(FOLDED_HEADER, ' ');
	const headers = new Headers();

	for (const line of headerBlock.split(/\r?\n/)) {
		const separatorIndex = line.indexOf(':');
		if (separatorIndex <= 0) continue;
		headers.append(line.slice(0, separatorIndex).trim(), line.slice(separatorIndex + 1).trim());
	}

	return headers;
}

function serializeHeaders(headers) {
	if (!headers) return undefined;
	const result = {};
	for (const [key, value] of new Headers(headers).entries()) result[key] = value;
	return result;
}

export function createHttpEmailMessage({ rawBytes, from, to }) {
	const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
	let rejection = null;
	const forwards = [];

	return {
		from,
		to,
		headers: parseMimeHeaders(bytes),
		rawSize: bytes.byteLength,
		raw: new Blob([bytes], { type: 'message/rfc822' }).stream(),

		setReject(reason = 'Message rejected') {
			rejection = String(reason);
		},

		async forward(recipient, headers) {
			const address = String(recipient || '').trim();
			if (!address) throw new TypeError('Forward recipient is required');
			forwards.push({ to: address, headers: serializeHeaders(headers) });
		},

		getRelayAction() {
			if (rejection) return { action: 'reject', reason: rejection };
			if (forwards.length) return { action: 'forward', recipients: forwards };
			return { action: 'accept' };
		}
	};
}
