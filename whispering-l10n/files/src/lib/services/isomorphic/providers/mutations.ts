import { nanoid } from 'nanoid/non-secure';
import {
	cloneProviderCard,
	findFirstAvailableModelRef,
	isSameModelRef,
	type ModelProfile,
	type ModelRef,
	type ProviderCard,
	type ProviderRegistryState,
} from './types';

function isZhUiLocale(): boolean {
	if (typeof window === 'undefined') return false;
	try {
		return window.localStorage.getItem('whispering-lang') !== 'en';
	} catch {
		return false;
	}
}

/**
 * Pure state transitions for ProviderRegistryState (100% testable without Svelte runtime).
 */
export const providerRegistryMutations = {
	upsertCard(
		state: ProviderRegistryState,
		card: ProviderCard,
	): ProviderRegistryState {
		const now = new Date().toISOString();
		const sanitizedCard: ProviderCard = {
			...card,
			name: card.name.trim() || 'Unnamed Provider',
			baseUrl: card.baseUrl.trim(),
			updatedAt: now,
			createdAt: card.createdAt || now,
		};

		const existingIndex = state.cards.findIndex(
			(c) => c.id === sanitizedCard.id,
		);
		const cards =
			existingIndex >= 0
				? state.cards.map((c, i) => (i === existingIndex ? sanitizedCard : c))
				: [...state.cards, sanitizedCard];

		const modelIds = new Set(sanitizedCard.models.map((m) => m.id));
		let activePolishModel = state.activePolishModel;
		let fallbackPolishModel = state.fallbackPolishModel;
		let activeExtractorModel = state.activeExtractorModel;

		if (
			activePolishModel?.providerId === sanitizedCard.id &&
			!modelIds.has(activePolishModel.modelId)
		) {
			activePolishModel =
				sanitizedCard.enabled && sanitizedCard.models[0]
					? {
							providerId: sanitizedCard.id,
							modelId: sanitizedCard.models[0].id,
						}
					: findFirstAvailableModelRef(cards);
		}
		if (
			fallbackPolishModel?.providerId === sanitizedCard.id &&
			(!sanitizedCard.enabled || !modelIds.has(fallbackPolishModel.modelId))
		) {
			fallbackPolishModel = null;
		}
		if (
			activeExtractorModel?.providerId === sanitizedCard.id &&
			!modelIds.has(activeExtractorModel.modelId)
		) {
			activeExtractorModel = null;
		}

		// Auto-bind global default on first configured enabled card with models.
		if (
			!activePolishModel &&
			sanitizedCard.enabled &&
			sanitizedCard.models[0]
		) {
			activePolishModel = {
				providerId: sanitizedCard.id,
				modelId: sanitizedCard.models[0].id,
			};
		}

		if (isSameModelRef(activePolishModel, fallbackPolishModel)) {
			fallbackPolishModel = null;
		}

		return {
			...state,
			cards,
			activePolishModel,
			fallbackPolishModel,
			activeExtractorModel,
		};
	},

	deleteCard(
		state: ProviderRegistryState,
		cardId: string,
	): ProviderRegistryState {
		const cards = state.cards.filter((c) => c.id !== cardId);
		const activePolishModel =
			state.activePolishModel?.providerId === cardId
				? findFirstAvailableModelRef(cards)
				: state.activePolishModel;
		const fallbackPolishModel =
			state.fallbackPolishModel?.providerId === cardId ||
			isSameModelRef(activePolishModel, state.fallbackPolishModel)
				? null
				: state.fallbackPolishModel;
		const activeExtractorModel =
			state.activeExtractorModel?.providerId === cardId
				? null
				: state.activeExtractorModel;

		return {
			...state,
			cards,
			activePolishModel,
			fallbackPolishModel,
			activeExtractorModel,
		};
	},

	duplicateCard(
		state: ProviderRegistryState,
		cardId: string,
	): { state: ProviderRegistryState; duplicated: ProviderCard | null } {
		const source = state.cards.find((c) => c.id === cardId);
		if (!source) return { state, duplicated: null };
		const now = new Date().toISOString();
		const copy: ProviderCard = {
			...cloneProviderCard(source),
			id: nanoid(),
			name: isZhUiLocale() ? `${source.name}（副本）` : `${source.name} (Copy)`,
			createdAt: now,
			updatedAt: now,
		};
		const index = state.cards.findIndex((c) => c.id === cardId);
		const cards = [
			...state.cards.slice(0, index + 1),
			copy,
			...state.cards.slice(index + 1),
		];
		return {
			state: { ...state, cards },
			duplicated: copy,
		};
	},

	toggleCardEnabled(
		state: ProviderRegistryState,
		cardId: string,
		enabled: boolean,
	): ProviderRegistryState {
		const now = new Date().toISOString();
		const cards = state.cards.map((c) =>
			c.id === cardId ? { ...c, enabled, updatedAt: now } : c,
		);
		let fallbackPolishModel = state.fallbackPolishModel;
		if (!enabled && fallbackPolishModel?.providerId === cardId) {
			fallbackPolishModel = null;
		}
		let activePolishModel = state.activePolishModel;
		if (!activePolishModel && enabled) {
			const enabledCard = cards.find((c) => c.id === cardId);
			if (enabledCard?.models[0]) {
				activePolishModel = {
					providerId: enabledCard.id,
					modelId: enabledCard.models[0].id,
				};
			}
		}
		return {
			...state,
			cards,
			activePolishModel,
			fallbackPolishModel,
		};
	},

	setActivePolishModel(
		state: ProviderRegistryState,
		ref: ModelRef | null,
	): ProviderRegistryState {
		const fallbackPolishModel = isSameModelRef(ref, state.fallbackPolishModel)
			? null
			: state.fallbackPolishModel;
		return {
			...state,
			activePolishModel: ref,
			fallbackPolishModel,
		};
	},

	setFallbackPolishModel(
		state: ProviderRegistryState,
		ref: ModelRef | null,
	): ProviderRegistryState {
		const nextFallback = isSameModelRef(ref, state.activePolishModel)
			? null
			: ref;
		return {
			...state,
			fallbackPolishModel: nextFallback,
		};
	},

	setActiveExtractorModel(
		state: ProviderRegistryState,
		ref: ModelRef | null,
	): ProviderRegistryState {
		return {
			...state,
			activeExtractorModel: ref,
		};
	},

	removeModelFromCard(
		state: ProviderRegistryState,
		cardId: string,
		modelId: string,
	): ProviderRegistryState {
		const card = state.cards.find((c) => c.id === cardId);
		if (!card) return state;
		return providerRegistryMutations.upsertCard(state, {
			...card,
			models: card.models.filter((m) => m.id !== modelId),
		});
	},

	upsertModelOnCard(
		state: ProviderRegistryState,
		cardId: string,
		model: ModelProfile,
	): ProviderRegistryState {
		const card = state.cards.find((c) => c.id === cardId);
		if (!card) return state;
		const trimmedId = model.id.trim();
		if (!trimmedId) return state;
		const normalized: ModelProfile = {
			...model,
			id: trimmedId,
			...(model.label?.trim()
				? { label: model.label.trim() }
				: { label: undefined }),
		};
		if (normalized.label === undefined) {
			delete normalized.label;
		}
		const exists = card.models.some((m) => m.id === trimmedId);
		const models = exists
			? card.models.map((m) => (m.id === trimmedId ? normalized : m))
			: [...card.models, normalized];
		return providerRegistryMutations.upsertCard(state, { ...card, models });
	},
};
