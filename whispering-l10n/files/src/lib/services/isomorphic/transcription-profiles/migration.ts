import { nanoid } from 'nanoid/non-secure';
import type { Settings } from '../../../settings';
import {
	formatSpeachesModelLabel,
	getLocalSpeachesModelOptions,
	normalizeSpeachesModelAlias,
} from '../transcription/self-hosted/speaches';
import {
	isLoopbackTranscriptionUrl,
	isZhLocale,
	normalizeBaseUrlForService,
	normalizeSpeachesRootUrl,
	type TranscriptionProfile,
	type TranscriptionProfileRegistryState,
} from './types';

function localModelDisplayName(modelLabel: string, useZh: boolean): string {
	return useZh ? `本地 ${modelLabel}` : `Local ${modelLabel}`;
}

function buildProfileFromCurrentSettings(
	settings: Settings,
	now: string,
	useZh: boolean,
): TranscriptionProfile {
	const serviceId = settings['transcription.selectedTranscriptionService'];

	switch (serviceId) {
		case 'speaches': {
			const baseUrl = normalizeSpeachesRootUrl(
				settings['transcription.speaches.baseUrl'],
			);
			const modelId = settings['transcription.speaches.modelId'].trim();
			const alias = normalizeSpeachesModelAlias(modelId);
			const isLocal = isLoopbackTranscriptionUrl(baseUrl);
			const presetId = isLocal
				? alias.startsWith('cohere-transcribe-2.0')
					? 'local-cohere'
					: alias.startsWith('qwen3-asr-1.7b')
						? 'local-qwen3'
						: undefined
				: 'remote-speaches';
			const displayModel = formatSpeachesModelLabel(modelId || 'qwen3-asr-1.7b');
			const name = isLocal
				? localModelDisplayName(displayModel, useZh)
				: useZh
					? `远程 ${displayModel || '转写服务'}`
					: `Remote ${displayModel || 'ASR'}`;

			return {
				id: nanoid(),
				name,
				...(presetId ? { presetId } : {}),
				serviceId: 'speaches',
				baseUrl,
				modelId,
				modelPath: '',
				apiKey: settings['transcription.speaches.apiKey'].trim(),
				note: '',
				createdAt: now,
				updatedAt: now,
			};
		}
		case 'OpenAI':
			return {
				id: nanoid(),
				name: 'OpenAI Whisper',
				presetId: 'openai-whisper',
				serviceId: 'OpenAI',
				baseUrl: normalizeBaseUrlForService(
					'OpenAI',
					settings['apiEndpoints.openai'],
				),
				modelId: settings['transcription.openai.model'].trim(),
				modelPath: '',
				apiKey: settings['apiKeys.openai'].trim(),
				note: '',
				createdAt: now,
				updatedAt: now,
			};
		case 'Groq':
			return {
				id: nanoid(),
				name: 'Groq Whisper',
				presetId: 'groq-whisper',
				serviceId: 'Groq',
				baseUrl: normalizeBaseUrlForService(
					'Groq',
					settings['apiEndpoints.groq'],
				),
				modelId: settings['transcription.groq.model'].trim(),
				modelPath: '',
				apiKey: settings['apiKeys.groq'].trim(),
				note: '',
				createdAt: now,
				updatedAt: now,
			};
		case 'Deepgram':
			return {
				id: nanoid(),
				name: 'Deepgram',
				presetId: 'deepgram',
				serviceId: 'Deepgram',
				baseUrl: '',
				modelId: settings['transcription.deepgram.model'].trim(),
				modelPath: '',
				apiKey: settings['apiKeys.deepgram'].trim(),
				note: '',
				createdAt: now,
				updatedAt: now,
			};
		case 'Mistral':
			return {
				id: nanoid(),
				name: 'Mistral Voxtral',
				presetId: 'mistral',
				serviceId: 'Mistral',
				baseUrl: '',
				modelId: settings['transcription.mistral.model'].trim(),
				modelPath: '',
				apiKey: settings['apiKeys.mistral'].trim(),
				note: '',
				createdAt: now,
				updatedAt: now,
			};
		case 'ElevenLabs':
			return {
				id: nanoid(),
				name: 'ElevenLabs Scribe',
				presetId: 'elevenlabs',
				serviceId: 'ElevenLabs',
				baseUrl: '',
				modelId: settings['transcription.elevenlabs.model'].trim(),
				modelPath: '',
				apiKey: settings['apiKeys.elevenlabs'].trim(),
				note: '',
				createdAt: now,
				updatedAt: now,
			};
		case 'parakeet':
			return {
				id: nanoid(),
				name: useZh ? '本地 Parakeet' : 'Local Parakeet',
				presetId: 'local-parakeet',
				serviceId: 'parakeet',
				baseUrl: '',
				modelId: '',
				modelPath: settings['transcription.parakeet.modelPath'].trim(),
				apiKey: '',
				note: '',
				createdAt: now,
				updatedAt: now,
			};
		case 'whispercpp':
			return {
				id: nanoid(),
				name: useZh ? '本地 Whisper C++' : 'Local Whisper C++',
				presetId: 'local-whispercpp',
				serviceId: 'whispercpp',
				baseUrl: '',
				modelId: '',
				modelPath: settings['transcription.whispercpp.modelPath'].trim(),
				apiKey: '',
				note: '',
				createdAt: now,
				updatedAt: now,
			};
		case 'moonshine':
			return {
				id: nanoid(),
				name: useZh ? '本地 Moonshine' : 'Local Moonshine',
				presetId: 'local-moonshine',
				serviceId: 'moonshine',
				baseUrl: '',
				modelId: '',
				modelPath: settings['transcription.moonshine.modelPath'].trim(),
				apiKey: '',
				note: '',
				createdAt: now,
				updatedAt: now,
			};
	}
}

/**
 * Idempotently appends newly detected local ASR models (e.g. Cohere 2.0 when
 * `desktopRpc.asr.status.availableModels` arrives asynchronously after startup)
 * without resurrecting models the user previously deleted (tracked via `seededLocalModelIds`).
 */
export function planLocalModelSync(input: {
	existingRegistry: TranscriptionProfileRegistryState;
	availableLocalModels?: readonly string[];
	localBaseUrl?: string;
	now?: string;
	useZh?: boolean;
}): { changed: boolean; registry: TranscriptionProfileRegistryState } {
	const detected = getLocalSpeachesModelOptions(input.availableLocalModels);
	if (detected.length === 0) {
		return { changed: false, registry: input.existingRegistry };
	}

	const now = input.now ?? new Date().toISOString();
	const useZh = input.useZh ?? isZhLocale();
	const seeded = new Set(input.existingRegistry.seededLocalModelIds);
	const existingLoopback = input.existingRegistry.profiles.find(
		(p) => p.serviceId === 'speaches' && isLoopbackTranscriptionUrl(p.baseUrl),
	);
	const baseUrl = normalizeSpeachesRootUrl(
		input.localBaseUrl || existingLoopback?.baseUrl || 'http://127.0.0.1:8178',
	);
	const existingLocalAliases = new Set(
		input.existingRegistry.profiles
			.filter(
				(p) =>
					p.serviceId === 'speaches' && isLoopbackTranscriptionUrl(p.baseUrl),
			)
			.map((p) => normalizeSpeachesModelAlias(p.modelId))
			.filter(Boolean),
	);

	let changed = false;
	const profiles = [...input.existingRegistry.profiles];

	for (const model of detected) {
		if (seeded.has(model.id)) continue;
		seeded.add(model.id);
		changed = true;
		if (existingLocalAliases.has(model.id)) continue;

		existingLocalAliases.add(model.id);
		profiles.push({
			id: nanoid(),
			name: localModelDisplayName(model.label, useZh),
			presetId: model.id.startsWith('cohere-transcribe-2.0')
				? 'local-cohere'
				: model.id.startsWith('qwen3-asr-1.7b')
					? 'local-qwen3'
					: undefined,
			serviceId: 'speaches',
			baseUrl,
			modelId: model.id,
			modelPath: '',
			apiKey: existingLoopback?.apiKey ?? '',
			note: '',
			createdAt: now,
			updatedAt: now,
		});
	}

	if (!changed) {
		return { changed: false, registry: input.existingRegistry };
	}

	return {
		changed: true,
		registry: {
			...input.existingRegistry,
			profiles,
			activeProfileId:
				input.existingRegistry.activeProfileId ?? profiles[0]?.id ?? null,
			seededLocalModelIds: Array.from(seeded),
		},
	};
}

export function planTranscriptionProfileMigration(input: {
	settings: Settings;
	existingRegistry: TranscriptionProfileRegistryState;
	availableLocalModels?: readonly string[];
	now?: string;
	useZh?: boolean;
}): { changed: boolean; registry: TranscriptionProfileRegistryState } {
	const { settings, existingRegistry, availableLocalModels } = input;
	const now = input.now ?? new Date().toISOString();
	const useZh = input.useZh ?? isZhLocale();

	if (existingRegistry.legacyMigrationCompleted) {
		return planLocalModelSync({
			existingRegistry,
			availableLocalModels,
			localBaseUrl: isLoopbackTranscriptionUrl(
				settings['transcription.speaches.baseUrl'],
			)
				? settings['transcription.speaches.baseUrl']
				: undefined,
			now,
			useZh,
		});
	}

	let profiles: TranscriptionProfile[] = [...existingRegistry.profiles];
	let activeProfileId = existingRegistry.activeProfileId;
	const seededLocalModelIds = new Set(existingRegistry.seededLocalModelIds);

	if (profiles.length === 0) {
		const active = buildProfileFromCurrentSettings(settings, now, useZh);
		profiles.push(active);
		activeProfileId = active.id;

		if (
			active.serviceId === 'speaches' &&
			isLoopbackTranscriptionUrl(active.baseUrl)
		) {
			const activeAlias = normalizeSpeachesModelAlias(active.modelId);
			if (activeAlias) seededLocalModelIds.add(activeAlias);
		}

		// Sync detected local sibling models first so local profiles stay grouped together.
		const localSynced = planLocalModelSync({
			existingRegistry: {
				version: 1,
				profiles: [...profiles],
				activeProfileId: activeProfileId ?? profiles[0]?.id ?? null,
				legacyMigrationCompleted: true,
				seededLocalModelIds: Array.from(seededLocalModelIds),
			},
			availableLocalModels,
			localBaseUrl: isLoopbackTranscriptionUrl(
				settings['transcription.speaches.baseUrl'],
			)
				? settings['transcription.speaches.baseUrl']
				: undefined,
			now,
			useZh,
		});
		profiles = [...localSynced.registry.profiles];
		for (const id of localSynced.registry.seededLocalModelIds) {
			seededLocalModelIds.add(id);
		}

		// Preserve any cloud STT keys that were previously entered in legacy settings.
		const cloudCandidates: Array<{
			serviceId: TranscriptionProfile['serviceId'];
			name: string;
			presetId: string;
			apiKey: string;
			baseUrl: string;
			modelId: string;
		}> = [
			{
				serviceId: 'OpenAI',
				name: 'OpenAI Whisper',
				presetId: 'openai-whisper',
				apiKey: settings['apiKeys.openai'].trim(),
				baseUrl: normalizeBaseUrlForService(
					'OpenAI',
					settings['apiEndpoints.openai'],
				),
				modelId: settings['transcription.openai.model'].trim(),
			},
			{
				serviceId: 'Groq',
				name: 'Groq Whisper',
				presetId: 'groq-whisper',
				apiKey: settings['apiKeys.groq'].trim(),
				baseUrl: normalizeBaseUrlForService(
					'Groq',
					settings['apiEndpoints.groq'],
				),
				modelId: settings['transcription.groq.model'].trim(),
			},
			{
				serviceId: 'Deepgram',
				name: 'Deepgram',
				presetId: 'deepgram',
				apiKey: settings['apiKeys.deepgram'].trim(),
				baseUrl: '',
				modelId: settings['transcription.deepgram.model'].trim(),
			},
			{
				serviceId: 'Mistral',
				name: 'Mistral Voxtral',
				presetId: 'mistral',
				apiKey: settings['apiKeys.mistral'].trim(),
				baseUrl: '',
				modelId: settings['transcription.mistral.model'].trim(),
			},
			{
				serviceId: 'ElevenLabs',
				name: 'ElevenLabs Scribe',
				presetId: 'elevenlabs',
				apiKey: settings['apiKeys.elevenlabs'].trim(),
				baseUrl: '',
				modelId: settings['transcription.elevenlabs.model'].trim(),
			},
		];

		for (const candidate of cloudCandidates) {
			if (!candidate.apiKey) continue;
			if (profiles.some((p) => p.serviceId === candidate.serviceId)) continue;
			profiles.push({
				id: nanoid(),
				name: candidate.name,
				presetId: candidate.presetId,
				serviceId: candidate.serviceId,
				baseUrl: candidate.baseUrl,
				modelId: candidate.modelId,
				modelPath: '',
				apiKey: candidate.apiKey,
				note: '',
				createdAt: now,
				updatedAt: now,
			});
		}
	}

	return {
		changed: true,
		registry: {
			version: 1,
			profiles,
			activeProfileId: activeProfileId ?? profiles[0]?.id ?? null,
			legacyMigrationCompleted: true,
			seededLocalModelIds: Array.from(seededLocalModelIds),
		},
	};
}
