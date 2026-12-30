import type { InferenceProviderId } from '../../../constants/inference';
import type { Settings } from '../../../settings/settings';
import type { DictionarySettings } from '../dictionary/schema';
import type {
	LegacyInferenceSnapshot,
	Transformation,
	TransformationStep,
} from '../db/models';
import {
	createCardFromPreset,
	getProviderPreset,
	inferPresetFromBaseUrl,
} from './presets';
import {
	type ApiProtocol,
	cloneProviderCard,
	findFirstAvailableModelRef,
	type ModelProfile,
	type ModelRef,
	type ProviderCard,
	type ProviderRegistryState,
} from './types';
import { normalizeBaseUrl, normalizeUrlForSignature } from './url';

export const LEGACY_DEFAULT_BASE_URL_SENTINEL = '@default';

export function makeLegacyProviderEndpointKey(
	provider: InferenceProviderId,
	stepBaseUrl: string,
): string {
	const trimmed = stepBaseUrl.trim();
	const urlPart = trimmed
		? normalizeUrlForSignature(trimmed)
		: LEGACY_DEFAULT_BASE_URL_SENTINEL;
	return `${provider}|${urlPart}`;
}

export function makeLegacyInferenceKey(
	provider: InferenceProviderId,
	stepBaseUrl: string,
	model: string,
): string {
	return `${makeLegacyProviderEndpointKey(provider, stepBaseUrl)}|${model.trim()}`;
}

export type EffectiveStepBinding = {
	modelSource: 'global' | 'override';
	providerId: string;
	modelId: string;
	fromLegacy: boolean;
};

/**
 * Self-contained pure resolver for a TransformationStep's effective model binding.
 * - Native V3 steps (no `_legacyInference`): use their explicit V3 fields.
 * - Lazy-loaded V1/V2 steps (with `_legacyInference`):
 *   - If matching `migratedLegacyGlobalKey`, follow the global default model seamlessly.
 *   - Otherwise map to the migrated card + original model as an explicit override.
 */
export function resolveEffectiveStepBinding(
	step: Pick<
		TransformationStep,
		| 'prompt_transform.modelSource'
		| 'prompt_transform.providerId'
		| 'prompt_transform.modelId'
		| '_legacyInference'
	>,
	registry: Pick<
		ProviderRegistryState,
		'migratedLegacyGlobalKey' | 'migratedLegacyCardMap' | 'cards'
	>,
): EffectiveStepBinding {
	const legacy = step._legacyInference;
	if (!legacy) {
		return {
			modelSource: step['prompt_transform.modelSource'],
			providerId: step['prompt_transform.providerId'],
			modelId: step['prompt_transform.modelId'],
			fromLegacy: false,
		};
	}

	const inferenceKey = makeLegacyInferenceKey(
		legacy.provider,
		legacy.stepBaseUrl,
		legacy.model,
	);
	if (
		registry.migratedLegacyGlobalKey &&
		inferenceKey === registry.migratedLegacyGlobalKey
	) {
		return {
			modelSource: 'global',
			providerId: '',
			modelId: '',
			fromLegacy: true,
		};
	}

	const endpointKey = makeLegacyProviderEndpointKey(
		legacy.provider,
		legacy.stepBaseUrl,
	);
	const mappedCardId = registry.migratedLegacyCardMap[endpointKey];
	if (mappedCardId) {
		return {
			modelSource: 'override',
			providerId: mappedCardId,
			modelId: legacy.model,
			fromLegacy: true,
		};
	}

	// Best-effort match if user imported an older V2 .md later on
	if (legacy.stepBaseUrl.trim()) {
		const targetSig = normalizeUrlForSignature(legacy.stepBaseUrl);
		const matchedByUrl = registry.cards.find(
			(card) => normalizeUrlForSignature(card.baseUrl) === targetSig,
		);
		if (matchedByUrl) {
			return {
				modelSource: 'override',
				providerId: matchedByUrl.id,
				modelId: legacy.model,
				fromLegacy: true,
			};
		}
	}

	const defaultEndpointKey = makeLegacyProviderEndpointKey(
		legacy.provider,
		'',
	);
	const fallbackMappedId = registry.migratedLegacyCardMap[defaultEndpointKey];
	if (fallbackMappedId) {
		return {
			modelSource: 'override',
			providerId: fallbackMappedId,
			modelId: legacy.model,
			fromLegacy: true,
		};
	}

	return {
		modelSource: 'global',
		providerId: '',
		modelId: '',
		fromLegacy: true,
	};
}

/**
 * Materializes any lazy-loaded `_legacyInference` fields into concrete V3 step
 * bindings and removes `_legacyInference` so saving a transformation never loses
 * an untouched legacy override and never writes legacy fields to YAML.
 */
export function materializeTransformationSteps(
	transformation: Transformation,
	registry: Pick<
		ProviderRegistryState,
		'migratedLegacyGlobalKey' | 'migratedLegacyCardMap' | 'cards'
	>,
): Transformation {
	let changed = false;
	const steps: TransformationStep[] = transformation.steps.map((step) => {
		if (!step._legacyInference) return step;
		changed = true;
		const binding = resolveEffectiveStepBinding(step, registry);
		const { _legacyInference: _dropped, ...rest } = step;
		return {
			...rest,
			version: 3,
			'prompt_transform.modelSource': binding.modelSource,
			'prompt_transform.providerId': binding.providerId,
			'prompt_transform.modelId': binding.modelId,
		};
	});
	return changed ? { ...transformation, steps } : transformation;
}

type LegacySettingsSlice = Pick<
	Settings,
	| 'apiKeys.openai'
	| 'apiKeys.anthropic'
	| 'apiKeys.groq'
	| 'apiKeys.google'
	| 'apiKeys.openrouter'
	| 'apiKeys.custom'
	| 'apiEndpoints.openai'
	| 'apiEndpoints.groq'
	| 'completion.custom.baseUrl'
	| 'completion.openrouter.model'
	| 'transformations.selectedTransformationId'
	| 'context.routing.coding_terminal'
	| 'context.routing.agent_chat'
	| 'context.routing.chat_social'
	| 'context.routing.note_writing'
	| 'context.routing.browser_general'
>;

function resolveLegacyDefaultEndpoint(
	provider: InferenceProviderId,
	settings: LegacySettingsSlice,
): {
	protocol: ApiProtocol;
	baseUrl: string;
	apiKey: string;
	defaultPresetId: string;
} {
	switch (provider) {
		case 'OpenAI':
			return {
				protocol: 'openai-compatible',
				baseUrl:
					normalizeBaseUrl(settings['apiEndpoints.openai']) ||
					'https://api.openai.com/v1',
				apiKey: settings['apiKeys.openai'],
				defaultPresetId: 'openai',
			};
		case 'Groq':
			return {
				protocol: 'openai-compatible',
				baseUrl:
					normalizeBaseUrl(settings['apiEndpoints.groq']) ||
					'https://api.groq.com/openai/v1',
				apiKey: settings['apiKeys.groq'],
				defaultPresetId: 'groq',
			};
		case 'Anthropic':
			return {
				protocol: 'anthropic',
				baseUrl: 'https://api.anthropic.com',
				apiKey: settings['apiKeys.anthropic'],
				defaultPresetId: 'anthropic',
			};
		case 'Google':
			return {
				protocol: 'google-gemini',
				baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
				apiKey: settings['apiKeys.google'],
				defaultPresetId: 'google-gemini',
			};
		case 'OpenRouter':
			return {
				protocol: 'openai-compatible',
				baseUrl: 'https://openrouter.ai/api/v1',
				apiKey: settings['apiKeys.openrouter'],
				defaultPresetId: 'openrouter',
			};
		case 'Custom':
			return {
				protocol: 'openai-compatible',
				baseUrl:
					normalizeBaseUrl(settings['completion.custom.baseUrl']) ||
					'http://127.0.0.1:11434/v1',
				apiKey: settings['apiKeys.custom'],
				defaultPresetId: 'custom-openai',
			};
	}
}

function makeDeterministicLegacyCardId(
	provider: InferenceProviderId,
	normalizedBaseUrl: string,
	isDefaultEndpoint: boolean,
): string {
	const slugProvider = provider.toLowerCase();
	if (isDefaultEndpoint) {
		return `legacy-${slugProvider}`;
	}
	const slugHost = normalizedBaseUrl
		.replace(/^https?:\/\//, '')
		.replace(/[^a-z0-9]+/gi, '-')
		.replace(/^-+|-+$/g, '')
		.toLowerCase()
		.slice(0, 32);
	return `legacy-${slugProvider}-${slugHost || 'custom'}`;
}

function addModelIfMissing(card: ProviderCard, modelId: string): void {
	const trimmed = modelId.trim();
	if (!trimmed) return;
	if (card.models.some((m) => m.id === trimmed)) return;
	const profile: ModelProfile = { id: trimmed };
	card.models.push(profile);
}

export type LegacyMigrationPlanInput = {
	settings: LegacySettingsSlice;
	transformations: readonly Transformation[];
	dictionarySettings?: Pick<
		DictionarySettings,
		'extractorModel' | 'extractorBaseUrl'
	> | null;
	existingRegistry: ProviderRegistryState;
};

export type LegacyMigrationPlanResult = {
	changed: boolean;
	registry: ProviderRegistryState;
};

/**
 * Pure, idempotent one-shot legacy migration planner.
 * - Never resurrects deleted cards once `legacyMigrationCompleted` is true.
 * - Extracts ONLY actively selected V1/V2 transformation providers + non-empty legacy API keys.
 * - Deduplicates by `(legacyProvider, normalizedEffectiveBaseUrl)`.
 */
export function planLegacyMigration({
	settings,
	transformations,
	dictionarySettings,
	existingRegistry,
}: LegacyMigrationPlanInput): LegacyMigrationPlanResult {
	if (existingRegistry.legacyMigrationCompleted) {
		return { changed: false, registry: existingRegistry };
	}

	const cardsById = new Map<string, ProviderCard>(
		existingRegistry.cards.map((c) => [c.id, cloneProviderCard(c)]),
	);
	const cardsByDedupeKey = new Map<string, ProviderCard>();
	for (const card of cardsById.values()) {
		cardsByDedupeKey.set(
			`${card.protocol}|${normalizeUrlForSignature(card.baseUrl)}`,
			card,
		);
	}
	const legacyCardMap: Record<string, string> = {
		...existingRegistry.migratedLegacyCardMap,
	};

	const ensureCardForLegacy = (
		provider: InferenceProviderId,
		stepBaseUrl: string,
	): ProviderCard => {
		const defaults = resolveLegacyDefaultEndpoint(provider, settings);
		const trimmedStepUrl = stepBaseUrl.trim();
		const effectiveBaseUrl = trimmedStepUrl
			? normalizeBaseUrl(trimmedStepUrl)
			: defaults.baseUrl;
		const urlSig = normalizeUrlForSignature(effectiveBaseUrl);
		const isDefaultEndpoint =
			!trimmedStepUrl || urlSig === normalizeUrlForSignature(defaults.baseUrl);

		const endpointKey = makeLegacyProviderEndpointKey(provider, stepBaseUrl);
		const existingMappedId = legacyCardMap[endpointKey];
		if (existingMappedId && cardsById.has(existingMappedId)) {
			return cardsById.get(existingMappedId)!;
		}

		const dedupeKey = `${defaults.protocol}|${urlSig}`;
		const existingByUrl = cardsByDedupeKey.get(dedupeKey);
		if (existingByUrl) {
			legacyCardMap[endpointKey] = existingByUrl.id;
			return existingByUrl;
		}

		const inferredPreset =
			inferPresetFromBaseUrl(effectiveBaseUrl, defaults.protocol) ??
			getProviderPreset(defaults.defaultPresetId)!;
		const cardId = makeDeterministicLegacyCardId(
			provider,
			urlSig,
			isDefaultEndpoint,
		);
		const uniqueId = cardsById.has(cardId)
			? `${cardId}-${cardsById.size + 1}`
			: cardId;

		const displayName =
			provider === 'Custom'
				? inferredPreset.id === 'custom-openai'
					? 'Custom OpenAI-Compatible'
					: inferredPreset.name
				: inferredPreset.name;

		const card = createCardFromPreset(inferredPreset, {
			id: uniqueId,
			name: displayName,
			protocol: defaults.protocol,
			baseUrl: effectiveBaseUrl,
			apiKey: defaults.apiKey,
			enabled: true,
			models: [],
		});

		cardsById.set(card.id, card);
		cardsByDedupeKey.set(dedupeKey, card);
		legacyCardMap[endpointKey] = card.id;
		return card;
	};

	// 1. Collect all real legacy prompt_transform steps (only their active provider, never unused placeholders).
	const legacyStepsByTransformationId = new Map<
		string,
		LegacyInferenceSnapshot[]
	>();
	for (const transformation of transformations) {
		const legacySnapshots: LegacyInferenceSnapshot[] = [];
		for (const step of transformation.steps) {
			if (step.type !== 'prompt_transform' || !step._legacyInference) continue;
			const legacy = step._legacyInference;
			const hasRealConfig =
				legacy.provider === 'Custom'
					? Boolean(
							legacy.model.trim() ||
								legacy.stepBaseUrl.trim() ||
								settings['apiKeys.custom'].trim(),
						)
					: Boolean(
							legacy.model.trim() &&
								(resolveLegacyDefaultEndpoint(legacy.provider, settings).apiKey.trim() ||
									(legacy.provider === 'OpenAI' &&
										settings['apiEndpoints.openai'].trim()) ||
									(legacy.provider === 'Groq' &&
										settings['apiEndpoints.groq'].trim())),
						);
			if (!hasRealConfig) continue;

			const card = ensureCardForLegacy(legacy.provider, legacy.stepBaseUrl);
			addModelIfMissing(card, legacy.model);
			legacySnapshots.push(legacy);
		}
		if (legacySnapshots.length > 0) {
			legacyStepsByTransformationId.set(transformation.id, legacySnapshots);
		}
	}

	// 2. Also migrate any legacy inference API key that is non-empty even if not referenced by a transformation yet.
	const legacyKeyProviders: InferenceProviderId[] = [
		'Custom',
		'OpenAI',
		'Anthropic',
		'Google',
		'Groq',
		'OpenRouter',
	];
	for (const provider of legacyKeyProviders) {
		const defaults = resolveLegacyDefaultEndpoint(provider, settings);
		if (!defaults.apiKey.trim()) continue;
		const card = ensureCardForLegacy(provider, '');
		if (card.models.length === 0) {
			if (
				provider === 'OpenRouter' &&
				settings['completion.openrouter.model'].trim()
			) {
				addModelIfMissing(card, settings['completion.openrouter.model']);
			} else {
				const preset = getProviderPreset(card.presetId);
				for (const recommended of preset?.recommendedModels ?? []) {
					addModelIfMissing(card, recommended.id);
				}
			}
		}
	}

	// 3. Determine promoted global activePolishModel + migratedLegacyGlobalKey.
	const priorityTransformationIds = [
		settings['transformations.selectedTransformationId'],
		settings['context.routing.coding_terminal'],
		settings['context.routing.agent_chat'],
		settings['context.routing.chat_social'],
		settings['context.routing.note_writing'],
		settings['context.routing.browser_general'],
		...transformations.map((t) => t.id),
	].filter((id): id is string => Boolean(id));

	let promotedLegacy: LegacyInferenceSnapshot | null = null;
	for (const id of priorityTransformationIds) {
		const snapshots = legacyStepsByTransformationId.get(id);
		const first = snapshots?.find((s) => s.model.trim());
		if (first) {
			promotedLegacy = first;
			break;
		}
	}

	let activePolishModel: ModelRef | null = existingRegistry.activePolishModel;
	let migratedLegacyGlobalKey: string | null =
		existingRegistry.migratedLegacyGlobalKey;

	if (promotedLegacy) {
		const endpointKey = makeLegacyProviderEndpointKey(
			promotedLegacy.provider,
			promotedLegacy.stepBaseUrl,
		);
		const cardId = legacyCardMap[endpointKey];
		if (cardId && promotedLegacy.model.trim()) {
			migratedLegacyGlobalKey = makeLegacyInferenceKey(
				promotedLegacy.provider,
				promotedLegacy.stepBaseUrl,
				promotedLegacy.model,
			);
			if (!activePolishModel) {
				activePolishModel = {
					providerId: cardId,
					modelId: promotedLegacy.model.trim(),
				};
			}
		}
	}

	const cards = [...cardsById.values()];
	if (!activePolishModel) {
		activePolishModel = findFirstAvailableModelRef(cards);
	}

	// 4. Migrate explicit dictionary extractor override if it differs from activePolishModel.
	let activeExtractorModel: ModelRef | null =
		existingRegistry.activeExtractorModel;
	const extModel = dictionarySettings?.extractorModel?.trim() ?? '';
	const extUrl = dictionarySettings?.extractorBaseUrl?.trim() ?? '';
	if (!activeExtractorModel && (extModel || extUrl)) {
		const hasCustomContext = Boolean(
			extUrl ||
				settings['apiKeys.custom'].trim() ||
				settings['completion.custom.baseUrl'].trim(),
		);
		if (hasCustomContext) {
			const extCard = ensureCardForLegacy('Custom', extUrl);
			const resolvedExtModel =
				extModel ||
				(activePolishModel?.providerId === extCard.id
					? activePolishModel.modelId
					: '') ||
				'deepseek-chat';
			addModelIfMissing(extCard, resolvedExtModel);
			const candidateRef: ModelRef = {
				providerId: extCard.id,
				modelId: resolvedExtModel,
			};
			if (
				!activePolishModel ||
				candidateRef.providerId !== activePolishModel.providerId ||
				candidateRef.modelId !== activePolishModel.modelId
			) {
				activeExtractorModel = candidateRef;
			}
		}
	}

	const finalCards = [...cardsById.values()];

	return {
		changed: true,
		registry: {
			...existingRegistry,
			version: 1,
			cards: finalCards,
			activePolishModel,
			activeExtractorModel,
			legacyMigrationCompleted: true,
			migratedLegacyGlobalKey,
			migratedLegacyCardMap: legacyCardMap,
		},
	};
}
