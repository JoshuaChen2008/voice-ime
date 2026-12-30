import { type } from 'arktype';

export const API_PROTOCOLS = [
	'openai-compatible',
	'anthropic',
	'google-gemini',
] as const;

export type ApiProtocol = (typeof API_PROTOCOLS)[number];

export const THINKING_OFF_STRATEGIES = [
	'enable_thinking_false',
	'thinking_type_disabled',
	'reasoning_effort_none',
	'reasoning_effort_low',
	'chat_template_kwargs_false',
] as const;

export type ThinkingOffStrategy = (typeof THINKING_OFF_STRATEGIES)[number];

export const CARD_THINKING_MODES = ['default', 'on', 'off'] as const;
export type CardThinkingMode = (typeof CARD_THINKING_MODES)[number];

export const MODEL_THINKING_MODES = ['inherit', 'default', 'on', 'off'] as const;
export type ModelThinkingMode = (typeof MODEL_THINKING_MODES)[number];

export const THINKING_EFFORT_LEVELS = [
	'low',
	'medium',
	'high',
	'xhigh',
] as const;
export type ThinkingEffortLevel = (typeof THINKING_EFFORT_LEVELS)[number];

export const CARD_THINKING_EFFORTS = [
	'default',
	...THINKING_EFFORT_LEVELS,
] as const;
export type CardThinkingEffort = (typeof CARD_THINKING_EFFORTS)[number];

export const MODEL_THINKING_EFFORTS = [
	'inherit',
	'default',
	...THINKING_EFFORT_LEVELS,
] as const;
export type ModelThinkingEffort = (typeof MODEL_THINKING_EFFORTS)[number];

export const DEFAULT_PROVIDER_TIMEOUT_MS = 12_000;
export const MIN_PROVIDER_TIMEOUT_MS = 3_000;
export const MAX_PROVIDER_TIMEOUT_MS = 60_000;
export const DICTIONARY_EXTRACTOR_TIMEOUT_MS = 45_000;

/**
 * Core protocol keys that user-provided extraBody must never override.
 * Blocking `stream` prevents upstream SSE responses from breaking JSON parsing.
 */
export const PROTECTED_BODY_KEYS = new Set([
	'model',
	'messages',
	'system',
	'contents',
	'systemInstruction',
	'system_instruction',
	'stream',
]);

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// Disallow CR, LF, NUL, and non-ASCII bytes that break Fetch Headers().
const HTTP_HEADER_VALUE_RE = /^[\t\x20-\x7e]*$/;

export const ModelProfileSchema = type({
	id: 'string > 0',
	'label?': 'string',
	'thinkingMode?': type.enumerated(...MODEL_THINKING_MODES),
	'thinkingEffort?': type.enumerated(...MODEL_THINKING_EFFORTS),
	'extraBody?': 'Record<string, unknown>',
});

export type ModelProfile = typeof ModelProfileSchema.infer;

export const ProviderCardSchema = type({
	id: 'string > 0',
	name: 'string > 0',
	'presetId?': 'string',
	protocol: type.enumerated(...API_PROTOCOLS),
	baseUrl: 'string',
	apiKey: 'string',
	enabled: 'boolean',
	models: ModelProfileSchema.array(),
	thinkingMode: type.enumerated(...CARD_THINKING_MODES),
	'thinkingEffort?': type.enumerated(...CARD_THINKING_EFFORTS),
	thinkingOffStrategy: type.enumerated(...THINKING_OFF_STRATEGIES),
	'extraHeaders?': 'Record<string, string>',
	'extraBody?': 'Record<string, unknown>',
	'timeoutMs?': 'number',
	'note?': 'string',
	createdAt: 'string',
	updatedAt: 'string',
});

export type ProviderCard = typeof ProviderCardSchema.infer;

export const ModelRefSchema = type({
	providerId: 'string > 0',
	modelId: 'string > 0',
});

export type ModelRef = typeof ModelRefSchema.infer;

export type ProviderRegistryState = {
	version: 1;
	cards: ProviderCard[];
	activePolishModel: ModelRef | null;
	fallbackPolishModel: ModelRef | null;
	activeExtractorModel: ModelRef | null;
	legacyMigrationCompleted: boolean;
	migratedLegacyGlobalKey: string | null;
	migratedLegacyCardMap: Record<string, string>;
};

export function createEmptyProviderRegistry(): ProviderRegistryState {
	return {
		version: 1,
		cards: [],
		activePolishModel: null,
		fallbackPolishModel: null,
		activeExtractorModel: null,
		legacyMigrationCompleted: false,
		migratedLegacyGlobalKey: null,
		migratedLegacyCardMap: {},
	};
}

export function isPlainObject(
	value: unknown,
): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clampTimeoutMs(value: number | undefined): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return DEFAULT_PROVIDER_TIMEOUT_MS;
	}
	return Math.min(
		MAX_PROVIDER_TIMEOUT_MS,
		Math.max(MIN_PROVIDER_TIMEOUT_MS, Math.round(value)),
	);
}

export function validateExtraHeader(key: string, value: string): string | null {
	const trimmedKey = key.trim();
	if (!trimmedKey) {
		return 'Header name cannot be empty.';
	}
	if (!HTTP_HEADER_NAME_RE.test(trimmedKey)) {
		return `Invalid header name "${trimmedKey}". Use ASCII letters, digits, or standard header punctuation.`;
	}
	if (!HTTP_HEADER_VALUE_RE.test(value)) {
		return `Header "${trimmedKey}" value must contain printable ASCII characters without line breaks.`;
	}
	return null;
}

export function sanitizeExtraHeaders(
	headers?: Record<string, string>,
): Record<string, string> {
	if (!headers || !isPlainObject(headers)) return {};
	const cleaned: Record<string, string> = {};
	for (const [rawKey, rawVal] of Object.entries(headers)) {
		if (typeof rawVal !== 'string') continue;
		const key = rawKey.trim();
		if (!key) continue;
		if (validateExtraHeader(key, rawVal) !== null) continue;
		cleaned[key] = rawVal.trim();
	}
	return cleaned;
}

export function sanitizeExtraBody(
	body?: Record<string, unknown>,
): Record<string, unknown> {
	if (!body || !isPlainObject(body)) return {};
	const cleaned: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(body)) {
		if (PROTECTED_BODY_KEYS.has(key)) continue;
		if (value === undefined) continue;
		cleaned[key] = value;
	}
	return cleaned;
}

export type ExtraBodyParseResult =
	| { ok: true; value: Record<string, unknown> | undefined }
	| { ok: false; error: string };

/**
 * Validates user-authored JSON for extraBody in the editor modal.
 * Rejects non-objects, syntax errors, and protected protocol keys.
 */
export function parseExtraBodyJson(raw: string): ExtraBodyParseResult {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: true, value: undefined };
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch (error) {
		return {
			ok: false,
			error:
				error instanceof Error
					? `Invalid JSON: ${error.message}`
					: 'Invalid JSON syntax.',
		};
	}
	if (!isPlainObject(parsed)) {
		return {
			ok: false,
			error: 'Extra body must be a JSON object (e.g. {"temperature": 0.2}).',
		};
	}
	const blocked = Object.keys(parsed).filter((k) =>
		PROTECTED_BODY_KEYS.has(k),
	);
	if (blocked.length > 0) {
		return {
			ok: false,
			error: `Protected protocol keys cannot be overridden: ${blocked.join(', ')}`,
		};
	}
	return Object.keys(parsed).length > 0
		? { ok: true, value: parsed }
		: { ok: true, value: undefined };
}

export function resolveEffectiveThinkingMode(
	card: Pick<ProviderCard, 'thinkingMode'>,
	model?: Pick<ModelProfile, 'thinkingMode'> | null,
): CardThinkingMode {
	const modelMode = model?.thinkingMode;
	if (
		modelMode === 'default' ||
		modelMode === 'on' ||
		modelMode === 'off'
	) {
		return modelMode;
	}
	return card.thinkingMode;
}

export function resolveEffectiveThinkingEffort(
	card: Pick<ProviderCard, 'thinkingMode' | 'thinkingEffort'>,
	model?: Pick<ModelProfile, 'thinkingMode' | 'thinkingEffort'> | null,
): CardThinkingEffort {
	const effectiveMode = resolveEffectiveThinkingMode(card, model);
	if (effectiveMode === 'off') {
		return 'default';
	}
	const modelEffort = model?.thinkingEffort;
	if (modelEffort && modelEffort !== 'inherit') {
		return modelEffort;
	}
	return card.thinkingEffort ?? 'default';
}

export function buildThinkingOffPatch(
	protocol: ApiProtocol,
	strategy: ThinkingOffStrategy,
): Record<string, unknown> {
	if (protocol === 'anthropic') {
		return {};
	}
	if (protocol === 'google-gemini') {
		return {
			generationConfig: {
				thinkingConfig: {
					thinkingBudget: 0,
				},
			},
		};
	}
	switch (strategy) {
		case 'enable_thinking_false':
			return { enable_thinking: false };
		case 'thinking_type_disabled':
			return { thinking: { type: 'disabled' } };
		case 'reasoning_effort_none':
			return { reasoning_effort: 'none' };
		case 'reasoning_effort_low':
			return { reasoning_effort: 'low' };
		case 'chat_template_kwargs_false':
			return { chat_template_kwargs: { enable_thinking: false } };
	}
}

const EFFORT_BUDGET_TOKENS: Record<ThinkingEffortLevel, number> = {
	low: 1024,
	medium: 4096,
	high: 8192,
	xhigh: 16384,
};

function isLegacyExtendedThinkingClaude(modelId?: string): boolean {
	const lower = (modelId ?? '').trim().toLowerCase();
	if (!lower) return true;
	// Claude 3.7 and Claude 4.0 / 4.1 / 4.5 require thinking.type = "enabled" + budget_tokens.
	// Newer Claude 4.6+ / Claude 5+ use adaptive thinking + output_config.effort.
	if (/claude-(?:3|.*-4(?:-[015])?(?:-|$|\b))/.test(lower) && !lower.includes('4-6')) {
		return true;
	}
	return false;
}

export function buildThinkingPatch({
	protocol,
	strategy,
	mode,
	effort = 'default',
	modelId,
}: {
	protocol: ApiProtocol;
	strategy: ThinkingOffStrategy;
	mode: CardThinkingMode;
	effort?: CardThinkingEffort;
	modelId?: string;
}): Record<string, unknown> {
	if (mode === 'off') {
		return buildThinkingOffPatch(protocol, strategy);
	}

	const activeEffort = effort !== 'default' ? effort : null;
	if (mode === 'default' && !activeEffort) {
		return {};
	}

	if (protocol === 'openai-compatible') {
		const patch: Record<string, unknown> = {};
		if (mode === 'on') {
			switch (strategy) {
				case 'enable_thinking_false':
					patch.enable_thinking = true;
					break;
				case 'thinking_type_disabled':
					patch.thinking = { type: 'enabled' };
					break;
				case 'chat_template_kwargs_false':
					patch.chat_template_kwargs = { enable_thinking: true };
					break;
				case 'reasoning_effort_none':
				case 'reasoning_effort_low':
					break;
			}
		}
		if (activeEffort) {
			patch.reasoning_effort = activeEffort;
		}
		return patch;
	}

	if (protocol === 'google-gemini') {
		if (!activeEffort) {
			return {};
		}
		const lowerModel = (modelId ?? '').trim().toLowerCase();
		if (/^gemini-(?:1\.|2\.)/.test(lowerModel)) {
			return {
				generationConfig: {
					thinkingConfig: {
						thinkingBudget: EFFORT_BUDGET_TOKENS[activeEffort],
					},
				},
			};
		}
		return {
			generationConfig: {
				thinkingConfig: {
					thinkingLevel: activeEffort.toUpperCase(),
				},
			},
		};
	}

	// protocol === 'anthropic'
	if (isLegacyExtendedThinkingClaude(modelId)) {
		const budgetTokens = activeEffort
			? EFFORT_BUDGET_TOKENS[activeEffort]
			: 2048;
		return {
			...(budgetTokens >= 4096 ? { max_tokens: budgetTokens + 4096 } : {}),
			thinking: {
				type: 'enabled',
				budget_tokens: budgetTokens,
			},
		};
	}

	return {
		thinking: { type: 'adaptive' },
		...(activeEffort
			? { output_config: { effort: activeEffort } }
			: {}),
	};
}

export function formatThinkingPatchPreview(params: {
	protocol: ApiProtocol;
	strategy: ThinkingOffStrategy;
	mode: CardThinkingMode;
	effort?: CardThinkingEffort;
	modelId?: string;
}): string {
	const patch = buildThinkingPatch(params);
	return Object.keys(patch).length > 0 ? JSON.stringify(patch) : '';
}

export function formatThinkingOffPatchPreview(
	protocol: ApiProtocol,
	strategy: ThinkingOffStrategy,
): string {
	return formatThinkingPatchPreview({
		protocol,
		strategy,
		mode: 'off',
	});
}

function normalizeModelProfile(raw: unknown): ModelProfile | null {
	if (!isPlainObject(raw)) return null;
	const id = typeof raw.id === 'string' ? raw.id.trim() : '';
	if (!id) return null;

	const profile: ModelProfile = { id };
	if (typeof raw.label === 'string' && raw.label.trim()) {
		profile.label = raw.label.trim();
	}
	if (
		typeof raw.thinkingMode === 'string' &&
		(MODEL_THINKING_MODES as readonly string[]).includes(raw.thinkingMode)
	) {
		profile.thinkingMode = raw.thinkingMode as ModelThinkingMode;
	}
	if (
		typeof raw.thinkingEffort === 'string' &&
		(MODEL_THINKING_EFFORTS as readonly string[]).includes(raw.thinkingEffort)
	) {
		profile.thinkingEffort = raw.thinkingEffort as ModelThinkingEffort;
	}
	if (isPlainObject(raw.extraBody)) {
		const cleaned = sanitizeExtraBody(raw.extraBody);
		if (Object.keys(cleaned).length > 0) {
			profile.extraBody = cleaned;
		}
	}
	return profile;
}

function normalizeProviderCard(raw: unknown): ProviderCard | null {
	if (!isPlainObject(raw)) return null;
	const id = typeof raw.id === 'string' ? raw.id.trim() : '';
	const name = typeof raw.name === 'string' ? raw.name.trim() : '';
	const protocol = raw.protocol;
	if (
		!id ||
		!name ||
		typeof protocol !== 'string' ||
		!(API_PROTOCOLS as readonly string[]).includes(protocol)
	) {
		return null;
	}

	const now = new Date().toISOString();
	const rawModels = Array.isArray(raw.models) ? raw.models : [];
	const seenModelIds = new Set<string>();
	const models: ModelProfile[] = [];
	for (const item of rawModels) {
		const normalized = normalizeModelProfile(item);
		if (!normalized || seenModelIds.has(normalized.id)) continue;
		seenModelIds.add(normalized.id);
		models.push(normalized);
	}

	const thinkingMode: CardThinkingMode =
		raw.thinkingMode === 'off'
			? 'off'
			: raw.thinkingMode === 'on'
				? 'on'
				: 'default';
	const thinkingEffort: CardThinkingEffort | undefined =
		typeof raw.thinkingEffort === 'string' &&
		(CARD_THINKING_EFFORTS as readonly string[]).includes(
			raw.thinkingEffort,
		) &&
		raw.thinkingEffort !== 'default'
			? (raw.thinkingEffort as CardThinkingEffort)
			: undefined;
	const thinkingOffStrategy: ThinkingOffStrategy =
		typeof raw.thinkingOffStrategy === 'string' &&
		(THINKING_OFF_STRATEGIES as readonly string[]).includes(
			raw.thinkingOffStrategy,
		)
			? (raw.thinkingOffStrategy as ThinkingOffStrategy)
			: 'enable_thinking_false';

	const card: ProviderCard = {
		id,
		name,
		protocol: protocol as ApiProtocol,
		baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '',
		apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
		enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
		models,
		thinkingMode,
		...(thinkingEffort ? { thinkingEffort } : {}),
		thinkingOffStrategy,
		createdAt:
			typeof raw.createdAt === 'string' && raw.createdAt
				? raw.createdAt
				: now,
		updatedAt:
			typeof raw.updatedAt === 'string' && raw.updatedAt
				? raw.updatedAt
				: now,
	};

	if (typeof raw.presetId === 'string' && raw.presetId.trim()) {
		card.presetId = raw.presetId.trim();
	}
	if (isPlainObject(raw.extraHeaders)) {
		const headers = sanitizeExtraHeaders(
			raw.extraHeaders as Record<string, string>,
		);
		if (Object.keys(headers).length > 0) {
			card.extraHeaders = headers;
		}
	}
	if (isPlainObject(raw.extraBody)) {
		const body = sanitizeExtraBody(raw.extraBody);
		if (Object.keys(body).length > 0) {
			card.extraBody = body;
		}
	}
	if (typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)) {
		card.timeoutMs = clampTimeoutMs(raw.timeoutMs);
	}
	if (typeof raw.note === 'string' && raw.note.trim()) {
		card.note = raw.note.trim();
	}

	return card;
}

function normalizeModelRef(
	raw: unknown,
	validCardIds: Set<string>,
): ModelRef | null {
	if (!isPlainObject(raw)) return null;
	const providerId =
		typeof raw.providerId === 'string' ? raw.providerId.trim() : '';
	const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
	if (!providerId || !modelId) return null;
	if (!validCardIds.has(providerId)) return null;
	return { providerId, modelId };
}

/**
 * Two-layer per-card salvage parser for localStorage persistence.
 * If one card is malformed, every other valid card (and its API key) is preserved.
 */
export function parseProviderRegistry(raw: unknown): ProviderRegistryState {
	const fallback = createEmptyProviderRegistry();
	if (!isPlainObject(raw)) return fallback;

	const rawCards = Array.isArray(raw.cards) ? raw.cards : [];
	const cards: ProviderCard[] = [];
	const seenCardIds = new Set<string>();
	for (const candidate of rawCards) {
		const card = normalizeProviderCard(candidate);
		if (!card || seenCardIds.has(card.id)) continue;
		seenCardIds.add(card.id);
		cards.push(card);
	}

	const legacyCardMap: Record<string, string> = {};
	if (isPlainObject(raw.migratedLegacyCardMap)) {
		for (const [k, v] of Object.entries(raw.migratedLegacyCardMap)) {
			if (typeof v === 'string' && v.trim()) {
				legacyCardMap[k] = v.trim();
			}
		}
	}

	return {
		version: 1,
		cards,
		activePolishModel: normalizeModelRef(raw.activePolishModel, seenCardIds),
		fallbackPolishModel: normalizeModelRef(
			raw.fallbackPolishModel,
			seenCardIds,
		),
		activeExtractorModel: normalizeModelRef(
			raw.activeExtractorModel,
			seenCardIds,
		),
		legacyMigrationCompleted:
			typeof raw.legacyMigrationCompleted === 'boolean'
				? raw.legacyMigrationCompleted
				: false,
		migratedLegacyGlobalKey:
			typeof raw.migratedLegacyGlobalKey === 'string' &&
			raw.migratedLegacyGlobalKey.trim()
				? raw.migratedLegacyGlobalKey.trim()
				: null,
		migratedLegacyCardMap: legacyCardMap,
	};
}

export function isSameModelRef(
	a: ModelRef | null | undefined,
	b: ModelRef | null | undefined,
): boolean {
	if (!a || !b) return false;
	return a.providerId === b.providerId && a.modelId === b.modelId;
}

export function findCardAndModel(
	cards: readonly ProviderCard[],
	ref: ModelRef | null | undefined,
): { card: ProviderCard; model: ModelProfile | null } | null {
	if (!ref) return null;
	const card = cards.find((c) => c.id === ref.providerId);
	if (!card) return null;
	const model = card.models.find((m) => m.id === ref.modelId) ?? null;
	return { card, model };
}

export function findFirstAvailableModelRef(
	cards: readonly ProviderCard[],
	excludeProviderId?: string,
): ModelRef | null {
	for (const card of cards) {
		if (!card.enabled) continue;
		if (excludeProviderId && card.id === excludeProviderId) continue;
		const firstModel = card.models[0];
		if (firstModel) {
			return { providerId: card.id, modelId: firstModel.id };
		}
	}
	return null;
}

export function formatModelDisplayLabel(model: ModelProfile): string {
	return model.label?.trim() ? model.label.trim() : model.id;
}

/**
 * Proxy-safe deep clone for ProviderCard (Svelte 5 `$state` proxies throw
 * DataCloneError when passed to native `structuredClone`).
 */
export function cloneProviderCard(card: ProviderCard): ProviderCard {
	return {
		...card,
		models: card.models.map((m) => ({
			...m,
			...(m.extraBody
				? { extraBody: JSON.parse(JSON.stringify(m.extraBody)) }
				: {}),
		})),
		...(card.extraHeaders ? { extraHeaders: { ...card.extraHeaders } } : {}),
		...(card.extraBody
			? { extraBody: JSON.parse(JSON.stringify(card.extraBody)) }
			: {}),
	};
}
