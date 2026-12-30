import { type } from 'arktype';
import type { TranscriptionServiceId } from '../transcription/registry';
import { normalizeSpeachesModelAlias } from '../transcription/self-hosted/speaches';

export const TRANSCRIPTION_PROFILE_SERVICE_IDS = [
	'whispercpp',
	'parakeet',
	'moonshine',
	'Groq',
	'OpenAI',
	'ElevenLabs',
	'Deepgram',
	'Mistral',
	'speaches',
] as const satisfies readonly TranscriptionServiceId[];

export const TranscriptionProfileSchema = type({
	id: 'string > 0',
	name: 'string > 0',
	'presetId?': 'string',
	serviceId: type.enumerated(...TRANSCRIPTION_PROFILE_SERVICE_IDS),
	baseUrl: 'string',
	modelId: 'string',
	modelPath: 'string',
	apiKey: 'string',
	note: 'string',
	createdAt: 'string',
	updatedAt: 'string',
});

export type TranscriptionProfile = typeof TranscriptionProfileSchema.infer;

export type TranscriptionProfileRegistryState = {
	version: 1;
	profiles: TranscriptionProfile[];
	activeProfileId: string | null;
	legacyMigrationCompleted: boolean;
	seededLocalModelIds: string[];
};

export function createEmptyTranscriptionProfileRegistry(): TranscriptionProfileRegistryState {
	return {
		version: 1,
		profiles: [],
		activeProfileId: null,
		legacyMigrationCompleted: false,
		seededLocalModelIds: [],
	};
}

export function isZhLocale(): boolean {
	if (typeof window === 'undefined') return false;
	try {
		return window.localStorage.getItem('whispering-lang') !== 'en';
	} catch {
		return false;
	}
}

export function isCloudTranscriptionService(
	serviceId: TranscriptionServiceId,
): boolean {
	return (
		serviceId === 'OpenAI' ||
		serviceId === 'Groq' ||
		serviceId === 'Deepgram' ||
		serviceId === 'Mistral' ||
		serviceId === 'ElevenLabs'
	);
}

export function isLocalFileTranscriptionService(
	serviceId: TranscriptionServiceId,
): boolean {
	return (
		serviceId === 'parakeet' ||
		serviceId === 'whispercpp' ||
		serviceId === 'moonshine'
	);
}

export function supportsTranscriptionBaseUrl(
	serviceId: TranscriptionServiceId,
): boolean {
	return (
		serviceId === 'speaches' ||
		serviceId === 'OpenAI' ||
		serviceId === 'Groq'
	);
}

export function supportsTranscriptionApiKey(
	serviceId: TranscriptionServiceId,
): boolean {
	return serviceId === 'speaches' || isCloudTranscriptionService(serviceId);
}

/**
 * Matches `asr.svelte.ts` and `query/isomorphic/transcription.ts` loopback check
 * so Settings, Titlebar, and Live WS agree on what counts as the local managed server.
 */
export function isLoopbackTranscriptionUrl(url: string): boolean {
	const trimmed = url.trim();
	if (!trimmed) return false;
	return /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(trimmed);
}

export function isValidHttpUrl(rawUrl: string): boolean {
	const trimmed = rawUrl.trim();
	if (!trimmed) return false;
	try {
		const parsed = new URL(trimmed);
		return parsed.protocol === 'http:' || parsed.protocol === 'https:';
	} catch {
		return false;
	}
}

/**
 * Normalize a Speaches / self-hosted ASR server root URL.
 * Strips trailing slashes and accidental `/v1` or `/v1/audio/transcriptions` suffixes
 * because `speaches.ts` appends `/v1/audio/transcriptions`, `/v1/warmup`, and `/v1/live`.
 */
export function normalizeSpeachesRootUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim().replace(/\/+$/, '');
	if (!trimmed) return '';
	return trimmed
		.replace(/\/v1\/audio\/transcriptions$/i, '')
		.replace(/\/v1$/i, '')
		.replace(/\/+$/, '');
}

/**
 * Normalize a Groq custom base URL for `groq-sdk`.
 * `groq-sdk` defaults to `https://api.groq.com` and always appends `/openai/v1/audio/transcriptions`.
 * Stripping any trailing `/openai/v1` or `/openai/v1/audio/transcriptions` prevents double paths.
 */
export function normalizeGroqBaseUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim().replace(/\/+$/, '');
	if (!trimmed) return '';
	return trimmed
		.replace(/\/openai\/v1\/audio\/transcriptions$/i, '')
		.replace(/\/openai\/v1$/i, '')
		.replace(/\/+$/, '');
}

/**
 * Normalize an OpenAI custom base URL for `openai` SDK.
 * `openai` SDK appends `/audio/transcriptions` to `baseURL` (default `https://api.openai.com/v1`).
 * Strips accidental `/audio/transcriptions` and appends `/v1` when no version segment is present.
 */
export function normalizeOpenAiTranscriptionBaseUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim().replace(/\/+$/, '');
	if (!trimmed) return '';
	if (trimmed.endsWith('#')) {
		return trimmed.slice(0, -1).replace(/\/+$/, '');
	}
	const withoutEndpoint = trimmed
		.replace(/\/audio\/transcriptions$/i, '')
		.replace(/\/+$/, '');
	try {
		const parsed = new URL(withoutEndpoint);
		const path = parsed.pathname.replace(/\/+$/, '');
		if (!path || !/\/v\d+(?:\/|$)/i.test(path)) {
			return `${withoutEndpoint}/v1`;
		}
		return withoutEndpoint;
	} catch {
		return withoutEndpoint;
	}
}

export function normalizeBaseUrlForService(
	serviceId: TranscriptionServiceId,
	rawUrl: string,
): string {
	if (serviceId === 'speaches') return normalizeSpeachesRootUrl(rawUrl);
	if (serviceId === 'Groq') return normalizeGroqBaseUrl(rawUrl);
	if (serviceId === 'OpenAI') return normalizeOpenAiTranscriptionBaseUrl(rawUrl);
	return '';
}

export function defaultModelForTranscriptionService(
	serviceId: TranscriptionServiceId,
): string {
	switch (serviceId) {
		case 'speaches':
			return 'qwen3-asr-1.7b';
		case 'OpenAI':
			return 'gpt-4o-mini-transcribe';
		case 'Groq':
			return 'whisper-large-v3-turbo';
		case 'Deepgram':
			return 'nova-3';
		case 'Mistral':
			return 'voxtral-mini-latest';
		case 'ElevenLabs':
			return 'scribe_v1';
		default:
			return '';
	}
}

export function cloneTranscriptionProfile(
	profile: TranscriptionProfile,
): TranscriptionProfile {
	return { ...profile };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeProfile(raw: unknown): TranscriptionProfile | null {
	if (!isPlainObject(raw)) return null;
	const id = typeof raw.id === 'string' ? raw.id.trim() : '';
	const name = typeof raw.name === 'string' ? raw.name.trim() : '';
	if (!id || !name) return null;

	const rawServiceId =
		typeof raw.serviceId === 'string' ? raw.serviceId : 'speaches';
	const serviceId = (
		TRANSCRIPTION_PROFILE_SERVICE_IDS as readonly string[]
	).includes(rawServiceId)
		? (rawServiceId as TranscriptionServiceId)
		: 'speaches';

	const now = new Date().toISOString();
	const rawBaseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '';
	const baseUrl = normalizeBaseUrlForService(serviceId, rawBaseUrl);

	const profile: TranscriptionProfile = {
		id,
		name,
		...(typeof raw.presetId === 'string' && raw.presetId.trim()
			? { presetId: raw.presetId.trim() }
			: {}),
		serviceId,
		baseUrl,
		modelId: typeof raw.modelId === 'string' ? raw.modelId.trim() : '',
		modelPath: typeof raw.modelPath === 'string' ? raw.modelPath.trim() : '',
		apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
		note: typeof raw.note === 'string' ? raw.note.trim() : '',
		createdAt:
			typeof raw.createdAt === 'string' && raw.createdAt
				? raw.createdAt
				: now,
		updatedAt:
			typeof raw.updatedAt === 'string' && raw.updatedAt
				? raw.updatedAt
				: now,
	};

	const validated = TranscriptionProfileSchema(profile);
	if (validated instanceof type.errors) {
		return null;
	}
	return validated;
}

/**
 * Two-layer resilient salvage parser: a single corrupted profile never wipes the rest.
 */
export function parseTranscriptionProfileRegistry(
	raw: unknown,
): TranscriptionProfileRegistryState {
	if (!isPlainObject(raw)) {
		return createEmptyTranscriptionProfileRegistry();
	}

	const seen = new Set<string>();
	const profiles: TranscriptionProfile[] = [];
	if (Array.isArray(raw.profiles)) {
		for (const item of raw.profiles) {
			const clean = sanitizeProfile(item);
			if (!clean || seen.has(clean.id)) continue;
			seen.add(clean.id);
			profiles.push(clean);
		}
	}

	const rawActiveId =
		typeof raw.activeProfileId === 'string' ? raw.activeProfileId.trim() : null;
	const activeProfileId =
		rawActiveId && seen.has(rawActiveId)
			? rawActiveId
			: (profiles[0]?.id ?? null);

	const seededLocalModelIds = Array.isArray(raw.seededLocalModelIds)
		? Array.from(
				new Set(
					raw.seededLocalModelIds
						.filter((x): x is string => typeof x === 'string')
						.map((x) => x.trim())
						.filter(Boolean),
				),
			)
		: [];

	return {
		version: 1,
		profiles,
		activeProfileId,
		legacyMigrationCompleted: raw.legacyMigrationCompleted === true,
		seededLocalModelIds,
	};
}

export type ModelLedStatus = 'ready' | 'missing';

export type ModelLedInput = {
	isDesktop: boolean;
	isLocalSpeaches: boolean;
	isConfigured: boolean;
	selectedModelId?: string;
	asrStatus?: {
		state: string;
		loadedModel?: string | null;
		availableModels?: readonly string[];
	} | null;
};

/**
 * Resolves the simple 2-state hardware LED status shown on the B1 app logo:
 * - 'ready' (green): active model is running/available and configured
 * - 'missing' (red): local ASR stopped/error, model file missing, or credentials/path unconfigured
 */
export function resolveModelLedHealth(input: ModelLedInput): ModelLedStatus {
	if (!input.isConfigured) return 'missing';

	if (input.isDesktop && input.isLocalSpeaches) {
		const status = input.asrStatus;
		if (!status || status.state !== 'running') {
			return 'missing';
		}
		const available = status.availableModels ?? [];
		const selectedAlias = normalizeSpeachesModelAlias(
			input.selectedModelId ?? '',
		);
		const loadedAlias = normalizeSpeachesModelAlias(status.loadedModel ?? '');

		if (available.length > 0) {
			if (
				selectedAlias &&
				loadedAlias !== selectedAlias &&
				!available.some(
					(raw) => normalizeSpeachesModelAlias(raw) === selectedAlias,
				)
			) {
				return 'missing';
			}
			return 'ready';
		}
		return status.loadedModel ? 'ready' : 'missing';
	}

	return 'ready';
}
