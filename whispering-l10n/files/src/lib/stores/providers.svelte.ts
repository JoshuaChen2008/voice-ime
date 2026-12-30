import { services } from '$lib/services';
import {
	createEmptyProviderRegistry,
	type ModelProfile,
	type ModelRef,
	parseProviderRegistry,
	planLegacyMigration,
	type ProviderCard,
	type ProviderRegistryState,
	providerRegistryMutations,
} from '$lib/services/isomorphic/providers';
import { settings } from '$lib/stores/settings.svelte';

export const API_PROVIDERS_STORAGE_KEY = 'whispering-api-providers';

export { providerRegistryMutations };

function loadRegistryFromStorage(): ProviderRegistryState {
	if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
		return createEmptyProviderRegistry();
	}
	try {
		const raw = localStorage.getItem(API_PROVIDERS_STORAGE_KEY);
		if (!raw) return createEmptyProviderRegistry();
		const parsed: unknown = JSON.parse(raw);
		return providerRegistryMutations.alignPriorityOrder(
			parseProviderRegistry(parsed),
		);
	} catch (error) {
		console.error(
			'[providers] Failed to parse localStorage registry, falling back to empty:',
			error,
		);
		return createEmptyProviderRegistry();
	}
}

function saveRegistryToStorage(state: ProviderRegistryState): void {
	if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
		return;
	}
	try {
		localStorage.setItem(API_PROVIDERS_STORAGE_KEY, JSON.stringify(state));
	} catch (error) {
		console.error('[providers] Failed to save provider registry:', error);
	}
}

export const providers = (() => {
	let state = $state<ProviderRegistryState>(loadRegistryFromStorage());

	function commit(next: ProviderRegistryState) {
		state = next;
		saveRegistryToStorage(next);
	}

	if (typeof window !== 'undefined') {
		window.addEventListener('storage', (event) => {
			if (event.key === API_PROVIDERS_STORAGE_KEY) {
				state = loadRegistryFromStorage();
			}
		});
	}

	return {
		get value(): ProviderRegistryState {
			return state;
		},

		replace(next: ProviderRegistryState) {
			commit(next);
		},

		upsertCard(card: ProviderCard) {
			commit(providerRegistryMutations.upsertCard(state, card));
		},

		deleteCard(cardId: string) {
			commit(providerRegistryMutations.deleteCard(state, cardId));
		},

		duplicateCard(cardId: string): ProviderCard | null {
			const { state: next, duplicated } =
				providerRegistryMutations.duplicateCard(state, cardId);
			if (duplicated) commit(next);
			return duplicated;
		},

		toggleCardEnabled(cardId: string, enabled: boolean) {
			commit(providerRegistryMutations.toggleCardEnabled(state, cardId, enabled));
		},

		reorderCards(orderedCardIds: readonly string[]) {
			commit(providerRegistryMutations.reorderCards(state, orderedCardIds));
		},

		moveCardByOffset(cardId: string, delta: -1 | 1) {
			commit(providerRegistryMutations.moveCardByOffset(state, cardId, delta));
		},

		setCardPrimaryModel(cardId: string, modelId: string) {
			commit(
				providerRegistryMutations.setCardPrimaryModel(state, cardId, modelId),
			);
		},

		promoteModelToPrimary(ref: ModelRef) {
			commit(providerRegistryMutations.promoteModelToPrimary(state, ref));
		},

		setActivePolishModel(ref: ModelRef | null) {
			commit(providerRegistryMutations.setActivePolishModel(state, ref));
		},

		setFallbackPolishModel(ref: ModelRef | null) {
			commit(providerRegistryMutations.setFallbackPolishModel(state, ref));
		},

		setActiveExtractorModel(ref: ModelRef | null) {
			commit(providerRegistryMutations.setActiveExtractorModel(state, ref));
		},

		upsertModelOnCard(cardId: string, model: ModelProfile) {
			commit(providerRegistryMutations.upsertModelOnCard(state, cardId, model));
		},

		removeModelFromCard(cardId: string, modelId: string) {
			commit(
				providerRegistryMutations.removeModelFromCard(state, cardId, modelId),
			);
		},
	};
})();

let migrationPromise: Promise<void> | null = null;

/**
 * Singleton idempotent startup migration coordinator.
 * Safe to await from AppLayout, transformer.ts, dictionary.ts, and db.ts
 * so cold-start hotkeys never race against legacy config migration.
 */
export function ensureProvidersMigrated(): Promise<void> {
	if (providers.value.legacyMigrationCompleted) {
		return Promise.resolve();
	}
	if (!migrationPromise) {
		migrationPromise = (async () => {
			try {
				const [transformationsRes, dictionaryRes] = await Promise.all([
					services.db.transformations.getAll(),
					services.dictionary.load(),
				]);
				const transformations = transformationsRes.error
					? []
					: transformationsRes.data;
				const dictionarySettings = dictionaryRes.error
					? null
					: dictionaryRes.data.settings;

				const plan = planLegacyMigration({
					settings: settings.value,
					transformations,
					dictionarySettings,
					existingRegistry: providers.value,
				});
				if (plan.changed) {
					providers.replace(
						providerRegistryMutations.alignPriorityOrder(plan.registry),
					);
				}
			} catch (error) {
				console.warn('[providers] Legacy migration skipped due to error:', error);
				migrationPromise = null;
			}
		})();
	}
	return migrationPromise;
}
