import type { ApiProtocol } from './types';

const VERSION_SEGMENT_RE = /\/v\d+(?:alpha|beta\d*)?$/i;

/**
 * Trims whitespace and trailing slashes while preserving an explicit `#`
 * suffix (Cherry Studio convention: forces exact base URL without `/v1`).
 */
export function normalizeBaseUrl(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return '';
	if (trimmed.endsWith('#')) {
		const withoutHash = trimmed.slice(0, -1).replace(/\/+$/, '');
		return `${withoutHash}#`;
	}
	return trimmed.replace(/\/+$/, '');
}

/**
 * Resolves the exact POST completion URL for any protocol and user-entered Base URL.
 *
 * Rules:
 * - Trailing `#`: strips `#` and appends protocol leaf path directly (no `/v1`).
 * - Full endpoint already present (`/chat/completions`, `/messages`, `:generateContent`): kept as-is.
 * - Ends with a version segment (`/v1`, `/v3`, `/v4`, `/v1beta`): appends leaf path directly.
 * - Otherwise appends default version prefix (`/v1` for OpenAI/Anthropic, `/v1beta` for Gemini).
 */
export function resolveCompletionEndpoint(
	protocol: ApiProtocol,
	rawBaseUrl: string,
	modelId = '<model>',
): string {
	const normalized = normalizeBaseUrl(rawBaseUrl);
	if (!normalized) return '';

	const forceExact = normalized.endsWith('#');
	const base = forceExact ? normalized.slice(0, -1) : normalized;
	if (!base) return '';

	switch (protocol) {
		case 'openai-compatible': {
			if (forceExact) {
				return base.endsWith('/chat/completions')
					? base
					: `${base}/chat/completions`;
			}
			if (base.endsWith('/chat/completions')) return base;
			if (VERSION_SEGMENT_RE.test(base)) return `${base}/chat/completions`;
			return `${base}/v1/chat/completions`;
		}

		case 'anthropic': {
			if (forceExact) {
				return base.endsWith('/messages') ? base : `${base}/messages`;
			}
			if (base.endsWith('/messages')) return base;
			if (VERSION_SEGMENT_RE.test(base)) return `${base}/messages`;
			return `${base}/v1/messages`;
		}

		case 'google-gemini': {
			const safeModel = encodeURIComponent(
				modelId.trim().replace(/^models\//, '') || '<model>',
			);
			if (base.includes(':generateContent')) return base;
			if (forceExact || VERSION_SEGMENT_RE.test(base)) {
				return `${base}/models/${safeModel}:generateContent`;
			}
			return `${base}/v1beta/models/${safeModel}:generateContent`;
		}
	}
}

/**
 * Resolves the exact GET models discovery URL for any protocol and Base URL.
 */
export function resolveModelsEndpoint(
	protocol: ApiProtocol,
	rawBaseUrl: string,
): string {
	const normalized = normalizeBaseUrl(rawBaseUrl);
	if (!normalized) return '';

	const forceExact = normalized.endsWith('#');
	let base = forceExact ? normalized.slice(0, -1) : normalized;
	if (!base) return '';

	// Strip full completion leaf if user pasted a full completion URL
	if (base.endsWith('/chat/completions')) {
		base = base.slice(0, -'/chat/completions'.length);
	} else if (base.endsWith('/messages')) {
		base = base.slice(0, -'/messages'.length);
	} else {
		const geminiMatch = base.match(/^(.*)\/models\/[^/]+:generateContent$/);
		if (geminiMatch?.[1]) {
			base = geminiMatch[1];
		}
	}

	if (base.endsWith('/models')) return base;

	switch (protocol) {
		case 'openai-compatible':
		case 'anthropic': {
			if (forceExact || VERSION_SEGMENT_RE.test(base)) {
				return `${base}/models`;
			}
			return `${base}/v1/models`;
		}

		case 'google-gemini': {
			if (forceExact || VERSION_SEGMENT_RE.test(base)) {
				return `${base}/models`;
			}
			return `${base}/v1beta/models`;
		}
	}
}

/**
 * Compact host + path summary for card faces (never reveals credentials or query strings).
 */
export function extractDisplayHost(rawBaseUrl: string): string {
	const cleaned = normalizeBaseUrl(rawBaseUrl).replace(/#$/, '');
	if (!cleaned) return '';
	try {
		const parsed = new URL(cleaned);
		const path = parsed.pathname.replace(/\/+$/, '');
		return path && path !== '/' ? `${parsed.host}${path}` : parsed.host;
	} catch {
		return cleaned;
	}
}

/**
 * Canonical signature key for deduplicating provider endpoints during legacy migration.
 */
export function normalizeUrlForSignature(rawBaseUrl: string): string {
	const cleaned = normalizeBaseUrl(rawBaseUrl).replace(/#$/, '');
	if (!cleaned) return '';
	try {
		const parsed = new URL(cleaned);
		const path = parsed.pathname.replace(/\/+$/, '');
		return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}`;
	} catch {
		return cleaned.toLowerCase();
	}
}

export function isLoopbackUrl(rawBaseUrl: string): boolean {
	const cleaned = normalizeBaseUrl(rawBaseUrl).replace(/#$/, '');
	if (!cleaned) return false;
	try {
		const host = new URL(cleaned).hostname.toLowerCase();
		return (
			host === '127.0.0.1' ||
			host === 'localhost' ||
			host === '::1' ||
			host === '[::1]'
		);
	} catch {
		return false;
	}
}
