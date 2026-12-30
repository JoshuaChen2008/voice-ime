import { nanoid } from 'nanoid/non-secure';
import {
	formatSpeachesModelLabel,
	normalizeSpeachesModelAlias,
} from '$lib/services/isomorphic/transcription/self-hosted/speaches';
import {
	buildClearSettingsPatchForProfile,
	buildSettingsPatchForProfile,
	createEmptyTranscriptionProfileRegistry,
	isLoopbackTranscriptionUrl,
	isZhLocale,
	normalizeSpeachesRootUrl,
	parseTranscriptionProfileRegistry,
	planLocalModelSync,
	planTranscriptionProfileMigration,
	type TranscriptionProfile,
	type TranscriptionProfileRegistryState,
	transcriptionProfileMutations,
} from '$lib/services/isomorphic/transcription-profiles';
import { settings } from '$lib/stores/settings.svelte';

export const TRANSCRIPTION_PROFILES_STORAGE_KEY =
	'whispering-transcription-profiles';

function loadFromStorage(): TranscriptionProfileRegistryState {
	if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
		return createEmptyTranscriptionProfileRegistry();
	}
	try {
		const raw = localStorage.getItem(TRANSCRIPTION_PROFILES_STORAGE_KEY);
		if (!raw) return createEmptyTranscriptionProfileRegistry();
		return parseTranscriptionProfileRegistry(JSON.parse(raw));
	} catch (error) {
		console.error(
			'[transcription-profiles] Failed to parse localStorage registry, falling back to empty:',
			error,
		);
		return createEmptyTranscriptionProfileRegistry();
	}
}

function saveToStorage(state: TranscriptionProfileRegistryState): void {
	if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
		return;
	}
	try {
		localStorage.setItem(
			TRANSCRIPTION_PROFILES_STORAGE_KEY,
			JSON.stringify(state),
		);
	} catch (error) {
		console.error(
			'[transcription-profiles] Failed to save registry:',
			error,
		);
	}
}

function syncProfileToSettings(profile: TranscriptionProfile | undefined): void {
	if (!profile) return;
	settings.update(buildSettingsPatchForProfile(profile));
}

export const transcriptionProfiles = (() => {
	let state = $state<TranscriptionProfileRegistryState>(loadFromStorage());

	function commit(next: TranscriptionProfileRegistryState) {
		state = next;
		saveToStorage(next);
	}

	if (typeof window !== 'undefined') {
		window.addEventListener('storage', (event) => {
			if (event.key === TRANSCRIPTION_PROFILES_STORAGE_KEY) {
				state = loadFromStorage();
			}
		});
	}

	return {
		get value(): TranscriptionProfileRegistryState {
			return state;
		},

		get activeProfile(): TranscriptionProfile | undefined {
			return state.profiles.find((p) => p.id === state.activeProfileId);
		},

		replace(next: TranscriptionProfileRegistryState) {
			commit(next);
		},

		resyncActiveToSettings() {
			const active = state.profiles.find((p) => p.id === state.activeProfileId);
			syncProfileToSettings(active);
		},

		upsertProfile(
			profile: TranscriptionProfile,
			options?: { activate?: boolean },
		) {
			let next = transcriptionProfileMutations.upsertProfile(state, profile);
			if (options?.activate) {
				next = transcriptionProfileMutations.setActiveProfile(next, profile.id);
			}
			commit(next);
			if (next.activeProfileId === profile.id) {
				const active = next.profiles.find((p) => p.id === next.activeProfileId);
				syncProfileToSettings(active);
			}
		},

		activateProfile(profileId: string) {
			const next = transcriptionProfileMutations.setActiveProfile(
				state,
				profileId,
			);
			commit(next);
			const active = next.profiles.find((p) => p.id === next.activeProfileId);
			syncProfileToSettings(active);
		},

		/**
		 * Keeps Titlebar / quick local-model switchers in lockstep with the profile registry.
		 * Activates an existing matching local profile if present, else creates one cleanly.
		 */
		activateLocalSpeachesModel(modelId: string) {
			const targetAlias = normalizeSpeachesModelAlias(modelId);
			if (!targetAlias) return;

			const existing = state.profiles.find(
				(p) =>
					p.serviceId === 'speaches' &&
					isLoopbackTranscriptionUrl(p.baseUrl) &&
					normalizeSpeachesModelAlias(p.modelId) === targetAlias,
			);
			if (existing) {
				this.activateProfile(existing.id);
				return;
			}

			const currentLoopback = state.profiles.find(
				(p) =>
					p.serviceId === 'speaches' && isLoopbackTranscriptionUrl(p.baseUrl),
			);
			const baseUrl = normalizeSpeachesRootUrl(
				currentLoopback?.baseUrl ||
					(isLoopbackTranscriptionUrl(
						settings.value['transcription.speaches.baseUrl'],
					)
						? settings.value['transcription.speaches.baseUrl']
						: 'http://127.0.0.1:8178'),
			);
			const now = new Date().toISOString();
			const label = formatSpeachesModelLabel(targetAlias);
			const created: TranscriptionProfile = {
				id: nanoid(),
				name: isZhLocale() ? `本地 ${label}` : `Local ${label}`,
				presetId: targetAlias.startsWith('cohere-transcribe-2.0')
					? 'local-cohere'
					: targetAlias.startsWith('qwen3-asr-1.7b')
						? 'local-qwen3'
						: undefined,
				serviceId: 'speaches',
				baseUrl,
				modelId: targetAlias,
				modelPath: '',
				apiKey: currentLoopback?.apiKey ?? '',
				note: '',
				createdAt: now,
				updatedAt: now,
			};
			const seeded = Array.from(
				new Set([...state.seededLocalModelIds, targetAlias]),
			);
			const withCreated = transcriptionProfileMutations.setActiveProfile(
				transcriptionProfileMutations.upsertProfile(
					{ ...state, seededLocalModelIds: seeded },
					created,
					now,
				),
				created.id,
			);
			commit(withCreated);
			syncProfileToSettings(created);
		},

		syncDetectedLocalModels(availableLocalModels?: readonly string[]) {
			if (!availableLocalModels?.length) return;
			const plan = planLocalModelSync({
				existingRegistry: state,
				availableLocalModels,
				localBaseUrl: isLoopbackTranscriptionUrl(
					settings.value['transcription.speaches.baseUrl'],
				)
					? settings.value['transcription.speaches.baseUrl']
					: undefined,
			});
			if (plan.changed) {
				commit(plan.registry);
			}
		},

		duplicateProfile(profileId: string): TranscriptionProfile | null {
			const { state: next, duplicated } =
				transcriptionProfileMutations.duplicateProfile(state, profileId);
			if (duplicated) {
				commit(next);
			}
			return duplicated;
		},

		deleteProfile(profileId: string) {
			const deleted = state.profiles.find((p) => p.id === profileId);
			const wasActive = state.activeProfileId === profileId;
			const next = transcriptionProfileMutations.deleteProfile(state, profileId);
			commit(next);
			if (wasActive) {
				if (next.activeProfileId) {
					const active = next.profiles.find(
						(p) => p.id === next.activeProfileId,
					);
					syncProfileToSettings(active);
				} else if (deleted) {
					settings.update(buildClearSettingsPatchForProfile(deleted));
				}
			}
		},
	};
})();

/**
 * Idempotent migration that seeds extensible transcription profiles from
 * legacy flat settings (and any detected local ASR models) on first run,
 * and incrementally syncs late-arriving local models without resurrecting deleted ones.
 */
export function ensureTranscriptionProfilesMigrated(
	availableLocalModels?: readonly string[],
): void {
	const plan = planTranscriptionProfileMigration({
		settings: settings.value,
		existingRegistry: transcriptionProfiles.value,
		availableLocalModels,
	});
	if (plan.changed) {
		transcriptionProfiles.replace(plan.registry);
	}
}
