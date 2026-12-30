import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import {
	isLocalFileTranscriptionService,
	normalizeGroqBaseUrl,
	normalizeOpenAiTranscriptionBaseUrl,
	normalizeSpeachesRootUrl,
	type TranscriptionProfile,
} from './types';

export type TranscriptionFetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export type TranscriptionConnectionTestResult = {
	ok: boolean;
	latencyMs: number;
	message: string;
	httpStatus?: number;
};

const CONNECTION_TEST_TIMEOUT_MS = 8_000;

function getDefaultFetch(): TranscriptionFetchLike {
	if (typeof window !== 'undefined' && window.__TAURI_INTERNALS__) {
		return tauriFetch as unknown as TranscriptionFetchLike;
	}
	return globalThis.fetch.bind(globalThis);
}

function normalizeHttpUrl(raw: string): string | null {
	const trimmed = raw.trim().replace(/\/+$/, '');
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return null;
		}
		return trimmed;
	} catch {
		return null;
	}
}

function isAbortOrTimeoutError(error: unknown): boolean {
	if (typeof error === 'object' && error !== null && 'name' in error) {
		const name = (error as { name?: unknown }).name;
		if (name === 'AbortError' || name === 'TimeoutError') return true;
	}
	if (typeof error === 'string') {
		return /\b(abort|timed?\s*out)\b/i.test(error);
	}
	return false;
}

function formatThrownError(error: unknown): string {
	if (typeof error === 'string' && error.trim()) {
		return error.trim().slice(0, 160);
	}
	if (error instanceof Error && error.message.trim()) {
		return error.message.trim().slice(0, 160);
	}
	if (
		typeof error === 'object' &&
		error !== null &&
		'message' in error &&
		typeof (error as { message?: unknown }).message === 'string'
	) {
		const msg = (error as { message: string }).message.trim();
		if (msg) return msg.slice(0, 160);
	}
	return 'Connection failed';
}

async function fetchTextWithDeadline(
	fetchFn: TranscriptionFetchLike,
	url: string,
	init: RequestInit,
	deadlineMs: number,
	externalSignal?: AbortSignal,
): Promise<{ response: Response; bodyText: string }> {
	const remaining = Math.max(250, deadlineMs - Date.now());
	const controller = new AbortController();
	const onExternalAbort = () => controller.abort();
	if (externalSignal) {
		if (externalSignal.aborted) {
			controller.abort();
		} else {
			externalSignal.addEventListener('abort', onExternalAbort, { once: true });
		}
	}
	const timer = setTimeout(() => controller.abort(), remaining);
	try {
		const response = await fetchFn(url, {
			...init,
			signal: controller.signal,
		});
		let bodyText = '';
		try {
			bodyText = (await response.text()).trim();
		} catch (readErr) {
			if (controller.signal.aborted) throw readErr;
			bodyText = '';
		}
		return { response, bodyText };
	} finally {
		clearTimeout(timer);
		externalSignal?.removeEventListener('abort', onExternalAbort);
	}
}

function extractShortErrorDetail(bodyText: string, status: number): string {
	if (!bodyText) return `HTTP ${status}`;
	try {
		const parsed = JSON.parse(bodyText) as {
			error?: { message?: unknown } | string;
			message?: unknown;
			detail?: unknown;
		};
		if (typeof parsed.error === 'string' && parsed.error.trim()) {
			return `HTTP ${status}: ${parsed.error.trim().slice(0, 120)}`;
		}
		if (
			parsed.error &&
			typeof parsed.error === 'object' &&
			typeof parsed.error.message === 'string' &&
			parsed.error.message.trim()
		) {
			return `HTTP ${status}: ${parsed.error.message.trim().slice(0, 120)}`;
		}
		if (typeof parsed.message === 'string' && parsed.message.trim()) {
			return `HTTP ${status}: ${parsed.message.trim().slice(0, 120)}`;
		}
		if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
			return `HTTP ${status}: ${parsed.detail.trim().slice(0, 120)}`;
		}
	} catch {
		// Fall through to plain text slice
	}
	return `HTTP ${status}: ${bodyText.replace(/\s+/g, ' ').slice(0, 120)}`;
}

export async function testTranscriptionProfileConnection(
	profile: TranscriptionProfile,
	options: {
		fetch?: TranscriptionFetchLike;
		timeoutMs?: number;
		signal?: AbortSignal;
	} = {},
): Promise<TranscriptionConnectionTestResult> {
	const start = Date.now();
	const fetchFn = options.fetch ?? getDefaultFetch();
	const timeoutMs = options.timeoutMs ?? CONNECTION_TEST_TIMEOUT_MS;
	const deadlineMs = start + timeoutMs;

	if (isLocalFileTranscriptionService(profile.serviceId)) {
		if (!profile.modelPath.trim()) {
			return {
				ok: false,
				latencyMs: 0,
				message: 'Select a local model path first',
			};
		}
		return {
			ok: true,
			latencyMs: 0,
			message: 'Local model path configured',
		};
	}

	const apiKey = profile.apiKey.trim();

	try {
		if (profile.serviceId === 'speaches') {
			const root = normalizeHttpUrl(normalizeSpeachesRootUrl(profile.baseUrl));
			if (!root) {
				return {
					ok: false,
					latencyMs: 0,
					message: 'Enter a valid HTTP/HTTPS server URL',
				};
			}
			const headers: Record<string, string> = apiKey
				? { Authorization: `Bearer ${apiKey}` }
				: {};

			let { response, bodyText } = await fetchTextWithDeadline(
				fetchFn,
				`${root}/health`,
				{ method: 'GET', headers },
				deadlineMs,
				options.signal,
			);

			if (response.status === 404 || response.status === 405) {
				({ response, bodyText } = await fetchTextWithDeadline(
					fetchFn,
					`${root}/v1/models`,
					{ method: 'GET', headers },
					deadlineMs,
					options.signal,
				));
			}

			const latencyMs = Date.now() - start;
			if (!response.ok) {
				return {
					ok: false,
					latencyMs,
					httpStatus: response.status,
					message:
						response.status === 401
							? 'Authentication failed (HTTP 401)'
							: extractShortErrorDetail(bodyText, response.status),
				};
			}
			return {
				ok: true,
				latencyMs,
				httpStatus: response.status,
				message: 'Connection OK',
			};
		}

		// Cloud STT services
		let url = '';
		const headers: Record<string, string> = {};

		if (profile.serviceId === 'OpenAI') {
			const hasCustomUrl = profile.baseUrl.trim().length > 0;
			const resolved = hasCustomUrl
				? normalizeHttpUrl(normalizeOpenAiTranscriptionBaseUrl(profile.baseUrl))
				: 'https://api.openai.com/v1';
			if (!resolved) {
				return {
					ok: false,
					latencyMs: 0,
					message: 'Enter a valid HTTP/HTTPS server URL',
				};
			}
			if (!apiKey && !hasCustomUrl) {
				return { ok: false, latencyMs: 0, message: 'API key required' };
			}
			url = `${resolved}/models`;
			if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		} else if (profile.serviceId === 'Groq') {
			const hasCustomUrl = profile.baseUrl.trim().length > 0;
			const root = hasCustomUrl
				? normalizeHttpUrl(normalizeGroqBaseUrl(profile.baseUrl))
				: 'https://api.groq.com';
			if (!root) {
				return {
					ok: false,
					latencyMs: 0,
					message: 'Enter a valid HTTP/HTTPS server URL',
				};
			}
			if (!apiKey && !hasCustomUrl) {
				return { ok: false, latencyMs: 0, message: 'API key required' };
			}
			// Matches groq-sdk which always prefixes `/openai/v1` onto `baseURL`
			url = `${root}/openai/v1/models`;
			if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		} else if (profile.serviceId === 'Mistral') {
			if (!apiKey) {
				return { ok: false, latencyMs: 0, message: 'API key required' };
			}
			url = 'https://api.mistral.ai/v1/models';
			headers.Authorization = `Bearer ${apiKey}`;
		} else if (profile.serviceId === 'Deepgram') {
			if (!apiKey) {
				return { ok: false, latencyMs: 0, message: 'API key required' };
			}
			url = 'https://api.deepgram.com/v1/projects';
			headers.Authorization = `Token ${apiKey}`;
		} else if (profile.serviceId === 'ElevenLabs') {
			if (!apiKey) {
				return { ok: false, latencyMs: 0, message: 'API key required' };
			}
			url = 'https://api.elevenlabs.io/v1/user';
			headers['xi-api-key'] = apiKey;
		}

		const { response, bodyText } = await fetchTextWithDeadline(
			fetchFn,
			url,
			{ method: 'GET', headers },
			deadlineMs,
			options.signal,
		);
		const latencyMs = Date.now() - start;

		if (!response.ok) {
			return {
				ok: false,
				latencyMs,
				httpStatus: response.status,
				message:
					response.status === 401
						? 'Authentication failed (HTTP 401)'
						: extractShortErrorDetail(bodyText, response.status),
			};
		}

		return {
			ok: true,
			latencyMs,
			httpStatus: response.status,
			message: 'Connection OK',
		};
	} catch (error) {
		const latencyMs = Date.now() - start;
		if (options.signal?.aborted) {
			return { ok: false, latencyMs, message: 'Cancelled' };
		}
		return {
			ok: false,
			latencyMs,
			message: isAbortOrTimeoutError(error)
				? 'Request timed out'
				: formatThrownError(error),
		};
	}
}
