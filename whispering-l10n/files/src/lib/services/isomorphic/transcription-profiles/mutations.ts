import { nanoid } from 'nanoid/non-secure';
import type { Settings } from '../../../settings';
import {
	cloneTranscriptionProfile,
	defaultModelForTranscriptionService,
	isZhLocale,
	normalizeBaseUrlForService,
	type TranscriptionProfile,
	type TranscriptionProfileRegistryState,
} from './types';

export function normalizeProfileFields(
	profile: TranscriptionProfile,
	now = new Date().toISOString(),
): TranscriptionProfile {
	const fallbackName = isZhLocale() ? '自定义转写' : 'Custom Transcription';
	return {
		...cloneTranscriptionProfile(profile),
		name: profile.name.trim() || fallbackName,
		baseUrl: normalizeBaseUrlForService(profile.serviceId, profile.baseUrl),
		modelId: profile.modelId.trim(),
		modelPath: profile.modelPath.trim(),
		apiKey: profile.apiKey.trim(),
		note: profile.note.trim(),
		updatedAt: now,
	};
}

export function buildSettingsPatchForProfile(
	profile: TranscriptionProfile,
): Partial<Settings> {
	const patch: Partial<Settings> = {
		'transcription.selectedTranscriptionService': profile.serviceId,
	};

	const resolvedModel =
		profile.modelId.trim() ||
		defaultModelForTranscriptionService(profile.serviceId);

	switch (profile.serviceId) {
		case 'speaches':
			patch['transcription.speaches.baseUrl'] = normalizeBaseUrlForService(
				'speaches',
				profile.baseUrl,
			);
			patch['transcription.speaches.modelId'] = profile.modelId.trim();
			patch['transcription.speaches.apiKey'] = profile.apiKey.trim();
			break;
		case 'OpenAI':
			patch['transcription.openai.model'] = resolvedModel;
			patch['apiKeys.openai'] = profile.apiKey.trim();
			patch['apiEndpoints.openai'] = normalizeBaseUrlForService(
				'OpenAI',
				profile.baseUrl,
			);
			break;
		case 'Groq':
			patch['transcription.groq.model'] = resolvedModel;
			patch['apiKeys.groq'] = profile.apiKey.trim();
			patch['apiEndpoints.groq'] = normalizeBaseUrlForService(
				'Groq',
				profile.baseUrl,
			);
			break;
		case 'Deepgram':
			patch['transcription.deepgram.model'] = resolvedModel;
			patch['apiKeys.deepgram'] = profile.apiKey.trim();
			break;
		case 'Mistral':
			patch['transcription.mistral.model'] = resolvedModel;
			patch['apiKeys.mistral'] = profile.apiKey.trim();
			break;
		case 'ElevenLabs':
			patch['transcription.elevenlabs.model'] = resolvedModel;
			patch['apiKeys.elevenlabs'] = profile.apiKey.trim();
			break;
		case 'parakeet':
			patch['transcription.parakeet.modelPath'] = profile.modelPath.trim();
			break;
		case 'whispercpp':
			patch['transcription.whispercpp.modelPath'] = profile.modelPath.trim();
			break;
		case 'moonshine':
			patch['transcription.moonshine.modelPath'] = profile.modelPath.trim();
			break;
	}

	return patch;
}

/**
 * Clears credentials and endpoint fields in flat `settings` when the last
 * transcription profile is deleted so removed keys/URLs never stay active.
 */
export function buildClearSettingsPatchForProfile(
	profile: TranscriptionProfile,
): Partial<Settings> {
	switch (profile.serviceId) {
		case 'speaches':
			return {
				'transcription.speaches.baseUrl': '',
				'transcription.speaches.modelId': '',
				'transcription.speaches.apiKey': '',
			};
		case 'OpenAI':
			return {
				'apiKeys.openai': '',
				'apiEndpoints.openai': '',
			};
		case 'Groq':
			return {
				'apiKeys.groq': '',
				'apiEndpoints.groq': '',
			};
		case 'Deepgram':
			return { 'apiKeys.deepgram': '' };
		case 'Mistral':
			return { 'apiKeys.mistral': '' };
		case 'ElevenLabs':
			return { 'apiKeys.elevenlabs': '' };
		case 'parakeet':
			return { 'transcription.parakeet.modelPath': '' };
		case 'whispercpp':
			return { 'transcription.whispercpp.modelPath': '' };
		case 'moonshine':
			return { 'transcription.moonshine.modelPath': '' };
	}
}

export const transcriptionProfileMutations = {
	upsertProfile(
		state: TranscriptionProfileRegistryState,
		incoming: TranscriptionProfile,
		now = new Date().toISOString(),
	): TranscriptionProfileRegistryState {
		const normalized = normalizeProfileFields(incoming, now);
		const index = state.profiles.findIndex((p) => p.id === normalized.id);
		const profiles =
			index === -1
				? [...state.profiles, normalized]
				: state.profiles.map((p, i) => (i === index ? normalized : p));

		const activeProfileId =
			state.activeProfileId &&
			profiles.some((p) => p.id === state.activeProfileId)
				? state.activeProfileId
				: normalized.id;

		return {
			...state,
			profiles,
			activeProfileId,
		};
	},

	deleteProfile(
		state: TranscriptionProfileRegistryState,
		profileId: string,
	): TranscriptionProfileRegistryState {
		const profiles = state.profiles.filter((p) => p.id !== profileId);
		const activeProfileId =
			state.activeProfileId === profileId
				? (profiles[0]?.id ?? null)
				: state.activeProfileId;
		return {
			...state,
			profiles,
			activeProfileId,
		};
	},

	duplicateProfile(
		state: TranscriptionProfileRegistryState,
		profileId: string,
		now = new Date().toISOString(),
		useZh = isZhLocale(),
	): {
		state: TranscriptionProfileRegistryState;
		duplicated: TranscriptionProfile | null;
	} {
		const index = state.profiles.findIndex((p) => p.id === profileId);
		if (index === -1) return { state, duplicated: null };
		const source = state.profiles[index];
		if (!source) return { state, duplicated: null };

		const existingNames = new Set(
			state.profiles.map((p) => p.name.trim().toLowerCase()),
		);
		let candidate = useZh
			? `${source.name}（副本）`
			: `${source.name} (Copy)`;
		let suffix = 2;
		while (existingNames.has(candidate.toLowerCase())) {
			candidate = useZh
				? `${source.name}（副本 ${suffix}）`
				: `${source.name} (Copy ${suffix})`;
			suffix += 1;
		}

		const duplicated: TranscriptionProfile = {
			...cloneTranscriptionProfile(source),
			id: nanoid(),
			name: candidate,
			createdAt: now,
			updatedAt: now,
		};

		const profiles = [
			...state.profiles.slice(0, index + 1),
			duplicated,
			...state.profiles.slice(index + 1),
		];

		return {
			state: {
				...state,
				profiles,
			},
			duplicated,
		};
	},

	setActiveProfile(
		state: TranscriptionProfileRegistryState,
		profileId: string,
	): TranscriptionProfileRegistryState {
		if (!state.profiles.some((p) => p.id === profileId)) {
			return state;
		}
		return {
			...state,
			activeProfileId: profileId,
		};
	},
};
