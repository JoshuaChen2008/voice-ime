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

function moveModelToFront(
	models: readonly ModelProfile[],
	modelId: string,
): ModelProfile[] {
	const index = models.findIndex((m) => m.id === modelId);
	if (index <= 0) return [...models];
	const target = models[index]!;
	return [target, ...models.slice(0, index), ...models.slice(index + 1)];
}

function partitionByEnabled(cards: readonly ProviderCard[]): {
	enabled: ProviderCard[];
	disabled: ProviderCard[];
} {
	const enabled: ProviderCard[] = [];
	const disabled: ProviderCard[] = [];
	for (const card of cards) {
		if (card.enabled) enabled.push(card);
		else disabled.push(card);
	}
	return { enabled, disabled };
}

function firstEnabledCardWithModels(
	cards: readonly ProviderCard[],
): ProviderCard | null {
	return cards.find((c) => c.enabled && c.models.length > 0) ?? null;
}

function isValidEnabledModelRef(
	cards: readonly ProviderCard[],
	ref: ModelRef | null | undefined,
): boolean {
	if (!ref) return false;
	const card = cards.find((c) => c.id === ref.providerId);
	if (!card || !card.enabled) return false;
	return card.models.some((m) => m.id === ref.modelId);
}

/**
 * Pure state transitions for ProviderRegistryState (100% testable without Svelte runtime).
 *
 * Priority invariant:
 * - Enabled cards are grouped ahead of disabled cards; the card holding `activePolishModel`
 *   always sits at index 0 (#1) with its active model at `card.models[0]`.
 * - At most one enabled model at ANY card rank may be designated as `fallbackPolishModel`
 *   (strictly distinct from `activePolishModel`).
 */
export const providerRegistryMutations = {
	/**
	 * Normalizes card/model order and heals stale primary/fallback references so that:
	 * 1. Enabled cards always precede disabled cards.
	 * 2. If `activePolishModel` is missing, disabled, or points to a removed model,
	 *    it heals to the first enabled card's first model (or `null` if none exist).
	 * 3. The card holding `activePolishModel` always sits at index 0 (#1) ahead of
	 *    0-model enabled cards, with its active model at `models[0]`.
	 * 4. If `fallbackPolishModel` is disabled, points to a removed model, or collides
	 *    with `activePolishModel`, it heals to `null`.
	 */
	alignPriorityOrder(state: ProviderRegistryState): ProviderRegistryState {
		const { enabled, disabled } = partitionByEnabled(state.cards);
		let cards = [...enabled, ...disabled];

		let activePolishModel = state.activePolishModel;
		if (!isValidEnabledModelRef(cards, activePolishModel)) {
			const fallbackActive = findFirstAvailableModelRef(cards);
			activePolishModel = fallbackActive;
		}

		if (activePolishModel) {
			const targetCard = cards.find(
				(c) =>
					c.id === activePolishModel!.providerId &&
					c.enabled &&
					c.models.length > 0,
			);
			if (targetCard) {
				const modelIdx = targetCard.models.findIndex(
					(m) => m.id === activePolishModel!.modelId,
				);
				const updatedTarget: ProviderCard =
					modelIdx > 0
						? {
								...targetCard,
								models: moveModelToFront(
									targetCard.models,
									activePolishModel.modelId,
								),
							}
						: targetCard;

				const rest = cards.filter((c) => c.id !== targetCard.id);
				const { enabled: restEnabled, disabled: restDisabled } =
					partitionByEnabled(rest);
				cards = [updatedTarget, ...restEnabled, ...restDisabled];
			}
		}

		let fallbackPolishModel = state.fallbackPolishModel;
		if (
			!isValidEnabledModelRef(cards, fallbackPolishModel) ||
			isSameModelRef(activePolishModel, fallbackPolishModel)
		) {
			fallbackPolishModel = null;
		}

		const sameOrder =
			cards.length === state.cards.length &&
			cards.every(
				(c, i) =>
					c.id === state.cards[i]?.id &&
					c.models[0]?.id === state.cards[i]?.models[0]?.id,
			);
		const sameRef = (a: ModelRef | null, b: ModelRef | null) =>
			(!a && !b) || isSameModelRef(a, b);
		if (
			sameOrder &&
			sameRef(activePolishModel, state.activePolishModel) &&
			sameRef(fallbackPolishModel, state.fallbackPolishModel)
		) {
			return state;
		}

		return {
			...state,
			cards,
			activePolishModel,
			fallbackPolishModel,
		};
	},

	upsertCard(
		state: ProviderRegistryState,
		card: ProviderCard,
	): ProviderRegistryState {
		const now = new Date().toISOString();
		const sanitizedCard: ProviderCard = {
			...card,
			name:
				card.name.trim() ||
				(isZhUiLocale() ? '未命名配置' : 'Unnamed Provider'),
			baseUrl: card.baseUrl.trim(),
			updatedAt: now,
			createdAt: card.createdAt || now,
		};

		const existingIndex = state.cards.findIndex(
			(c) => c.id === sanitizedCard.id,
		);
		const previousCard = existingIndex >= 0 ? state.cards[existingIndex] : null;
		let cards: ProviderCard[];
		if (existingIndex >= 0) {
			cards = state.cards.map((c, i) =>
				i === existingIndex ? sanitizedCard : c,
			);
		} else {
			// Insert newly added enabled cards at the end of enabled cards (before disabled cards)
			const { enabled, disabled } = partitionByEnabled(state.cards);
			cards = sanitizedCard.enabled
				? [...enabled, sanitizedCard, ...disabled]
				: [...enabled, ...disabled, sanitizedCard];
		}

		const modelIds = new Set(sanitizedCard.models.map((m) => m.id));
		let activePolishModel = state.activePolishModel;
		let fallbackPolishModel = state.fallbackPolishModel;
		let activeExtractorModel = state.activeExtractorModel;

		if (activePolishModel?.providerId === sanitizedCard.id) {
			if (!sanitizedCard.enabled || !modelIds.has(activePolishModel.modelId)) {
				activePolishModel =
					sanitizedCard.enabled && sanitizedCard.models[0]
						? {
								providerId: sanitizedCard.id,
								modelId: sanitizedCard.models[0].id,
							}
						: findFirstAvailableModelRef(cards);
			} else if (
				previousCard &&
				sanitizedCard.models[0] &&
				sanitizedCard.models[0].id !== previousCard.models[0]?.id
			) {
				// User explicitly reordered models inside ProviderCardDialog on the #1 primary card:
				// honor the new top model instead of reverting it in alignPriorityOrder.
				activePolishModel = {
					providerId: sanitizedCard.id,
					modelId: sanitizedCard.models[0].id,
				};
			}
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

		return providerRegistryMutations.alignPriorityOrder({
			...state,
			cards,
			activePolishModel,
			fallbackPolishModel,
			activeExtractorModel,
		});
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

		return providerRegistryMutations.alignPriorityOrder({
			...state,
			cards,
			activePolishModel,
			fallbackPolishModel,
			activeExtractorModel,
		});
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
		const target = state.cards.find((c) => c.id === cardId);
		if (!target || target.enabled === enabled) return state;

		const now = new Date().toISOString();
		const updated: ProviderCard = { ...target, enabled, updatedAt: now };
		const rest = state.cards.filter((c) => c.id !== cardId);
		const { enabled: otherEnabled, disabled: otherDisabled } =
			partitionByEnabled(rest);

		// Keep enabled cards grouped ahead of disabled cards; re-enabling appends at
		// the tail of enabled cards so an old disabled provider never silently hijacks #1.
		const cards = [...otherEnabled, updated, ...otherDisabled];

		let activePolishModel = state.activePolishModel;
		if (!enabled && activePolishModel?.providerId === cardId) {
			activePolishModel = findFirstAvailableModelRef(cards);
		} else if (!activePolishModel && enabled && updated.models[0]) {
			activePolishModel = {
				providerId: updated.id,
				modelId: updated.models[0].id,
			};
		}

		let fallbackPolishModel = state.fallbackPolishModel;
		if (
			(!enabled && fallbackPolishModel?.providerId === cardId) ||
			isSameModelRef(activePolishModel, fallbackPolishModel)
		) {
			fallbackPolishModel = null;
		}

		return providerRegistryMutations.alignPriorityOrder({
			...state,
			cards,
			activePolishModel,
			fallbackPolishModel,
		});
	},

	/**
	 * Reorders provider cards by priority (top enabled card with models immediately
	 * becomes the global primary model at #1). Clears fallback only if it becomes
	 * identical to the newly promoted primary.
	 */
	reorderCards(
		state: ProviderRegistryState,
		orderedCardIds: readonly string[],
	): ProviderRegistryState {
		const byId = new Map(state.cards.map((c) => [c.id, c]));
		const seen = new Set<string>();
		const ordered: ProviderCard[] = [];

		for (const id of orderedCardIds) {
			if (seen.has(id)) continue;
			const card = byId.get(id);
			if (!card) continue;
			seen.add(id);
			ordered.push(card);
		}
		for (const card of state.cards) {
			if (!seen.has(card.id)) {
				ordered.push(card);
			}
		}

		const { enabled, disabled } = partitionByEnabled(ordered);
		const cards = [...enabled, ...disabled];
		const topCard = firstEnabledCardWithModels(cards);

		let activePolishModel = state.activePolishModel;
		if (topCard) {
			const keepCurrentOnTopCard =
				activePolishModel?.providerId === topCard.id &&
				topCard.models.some((m) => m.id === activePolishModel!.modelId);
			activePolishModel = keepCurrentOnTopCard
				? activePolishModel
				: { providerId: topCard.id, modelId: topCard.models[0]!.id };
		} else {
			activePolishModel = null;
		}

		const fallbackPolishModel = isSameModelRef(
			activePolishModel,
			state.fallbackPolishModel,
		)
			? null
			: state.fallbackPolishModel;

		return providerRegistryMutations.alignPriorityOrder({
			...state,
			cards,
			activePolishModel,
			fallbackPolishModel,
		});
	},

	/**
	 * Moves an enabled card up (-1) or down (+1) among enabled cards and updates #1 priority.
	 */
	moveCardByOffset(
		state: ProviderRegistryState,
		cardId: string,
		delta: -1 | 1,
	): ProviderRegistryState {
		const { enabled, disabled } = partitionByEnabled(state.cards);
		const index = enabled.findIndex((c) => c.id === cardId);
		const targetIndex = index + delta;
		if (index < 0 || targetIndex < 0 || targetIndex >= enabled.length) {
			return state;
		}
		const nextEnabled = [...enabled];
		const [moved] = nextEnabled.splice(index, 1);
		if (!moved) return state;
		nextEnabled.splice(targetIndex, 0, moved);
		return providerRegistryMutations.reorderCards(state, [
			...nextEnabled.map((c) => c.id),
			...disabled.map((c) => c.id),
		]);
	},

	/**
	 * Selects which model on a card is its representative active model (`models[0]`).
	 * Does not alter card priority rank or `updatedAt` (preserves live latency badges);
	 * if this card is currently #1, updates `activePolishModel`.
	 */
	setCardPrimaryModel(
		state: ProviderRegistryState,
		cardId: string,
		modelId: string,
	): ProviderRegistryState {
		const card = state.cards.find((c) => c.id === cardId);
		if (!card || !card.models.some((m) => m.id === modelId)) {
			return state;
		}
		const updatedCard: ProviderCard = {
			...card,
			models: moveModelToFront(card.models, modelId),
		};
		const cards = state.cards.map((c) => (c.id === cardId ? updatedCard : c));
		const topCard = firstEnabledCardWithModels(cards);
		const isTopCard =
			topCard?.id === cardId || state.activePolishModel?.providerId === cardId;

		const activePolishModel =
			isTopCard && updatedCard.enabled
				? { providerId: cardId, modelId }
				: state.activePolishModel;
		const fallbackPolishModel = isSameModelRef(
			activePolishModel,
			state.fallbackPolishModel,
		)
			? null
			: state.fallbackPolishModel;

		return {
			...state,
			cards,
			activePolishModel,
			fallbackPolishModel,
		};
	},

	/**
	 * Promotes a specific enabled `(providerId, modelId)` directly to #1 global primary,
	 * moving its card to index 0 and its model to `models[0]`.
	 */
	promoteModelToPrimary(
		state: ProviderRegistryState,
		ref: ModelRef,
	): ProviderRegistryState {
		if (!isValidEnabledModelRef(state.cards, ref)) {
			return state;
		}
		const card = state.cards.find((c) => c.id === ref.providerId)!;
		const updatedCard: ProviderCard = {
			...card,
			models: moveModelToFront(card.models, ref.modelId),
		};
		const rest = state.cards.filter((c) => c.id !== card.id);
		const { enabled, disabled } = partitionByEnabled(rest);
		const cards = [updatedCard, ...enabled, ...disabled];
		const fallbackPolishModel = isSameModelRef(ref, state.fallbackPolishModel)
			? null
			: state.fallbackPolishModel;

		return {
			...state,
			cards,
			activePolishModel: ref,
			fallbackPolishModel,
		};
	},

	setActivePolishModel(
		state: ProviderRegistryState,
		ref: ModelRef | null,
	): ProviderRegistryState {
		if (!ref) {
			return {
				...state,
				activePolishModel: null,
			};
		}
		return providerRegistryMutations.promoteModelToPrimary(state, ref);
	},

	setFallbackPolishModel(
		state: ProviderRegistryState,
		ref: ModelRef | null,
	): ProviderRegistryState {
		if (!ref) {
			return {
				...state,
				fallbackPolishModel: null,
			};
		}
		if (!isValidEnabledModelRef(state.cards, ref)) {
			return state;
		}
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
