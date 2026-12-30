import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { Err, isErr, Ok, type Result } from 'wellcrafted/result';
import {
	CompletionServiceErr,
	type CompletionServiceError,
} from '../completion/types';
import {
	buildThinkingPatch,
	clampTimeoutMs,
	findCardAndModel,
	isPlainObject,
	isSameModelRef,
	type ModelProfile,
	type ModelRef,
	type ProviderCard,
	type ProviderRegistryState,
	resolveEffectiveThinkingEffort,
	resolveEffectiveThinkingMode,
	sanitizeExtraBody,
	sanitizeExtraHeaders,
} from './types';
import { resolveCompletionEndpoint, resolveModelsEndpoint } from './url';

export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

const LEADING_THINK_BLOCK_RE = /^\s*<think>[\s\S]*?<\/think>\s*/i;

function hasHeaderCI(headers: Record<string, string>, name: string): boolean {
	const target = name.toLowerCase();
	return Object.keys(headers).some((k) => k.toLowerCase() === target);
}

function setHeaderCI(
	headers: Record<string, string>,
	name: string,
	value: string,
): void {
	const target = name.toLowerCase();
	for (const existing of Object.keys(headers)) {
		if (existing.toLowerCase() === target) {
			delete headers[existing];
		}
	}
	headers[name] = value;
}

function getDefaultFetch(): FetchLike {
	if (typeof window !== 'undefined' && window.__TAURI_INTERNALS__) {
		return tauriFetch as unknown as FetchLike;
	}
	return globalThis.fetch.bind(globalThis);
}

export type CompletionRequest = {
	systemPrompt: string;
	userPrompt: string;
};

export type CompletionCallOptions = {
	fetch?: FetchLike;
	timeoutMs?: number;
	signal?: AbortSignal;
};

export type ProviderCompletionMeta = {
	text: string;
	used: ModelRef;
	latencyMs: number;
	fellBack: boolean;
	primaryError?: {
		model: ModelRef;
		cardName: string;
		status?: number;
		message: string;
	};
};

export type DiscoveredModel = {
	id: string;
	label?: string;
};

export type ConnectionTestResult =
	| {
			ok: true;
			mode: 'completion' | 'models';
			latencyMs: number;
			modelId?: string;
			discoveredCount?: number;
			replyPreview?: string;
	  }
	| {
			ok: false;
			mode: 'completion' | 'models';
			latencyMs: number;
			modelId?: string;
			status?: number;
			error: string;
			rawError: string;
	  };

type ProviderHttpError = {
	status?: number;
	aborted?: boolean;
	message: string;
	rawError: string;
};

function mergeAbortSignals(
	timeoutMs: number,
	external?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; wasTimedOut: () => boolean } {
	const controller = new AbortController();
	let timedOut = false;

	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
	}, timeoutMs);

	const onExternalAbort = () => {
		controller.abort(external?.reason);
	};

	if (external) {
		if (external.aborted) {
			controller.abort(external.reason);
		} else {
			external.addEventListener('abort', onExternalAbort, { once: true });
		}
	}

	return {
		signal: controller.signal,
		wasTimedOut: () => timedOut,
		cleanup: () => {
			clearTimeout(timer);
			external?.removeEventListener('abort', onExternalAbort);
		},
	};
}

function extractApiErrorMessage(rawText: string, parsed: unknown): string {
	if (isPlainObject(parsed)) {
		const err = parsed.error;
		if (isPlainObject(err) && typeof err.message === 'string' && err.message.trim()) {
			return err.message.trim();
		}
		if (typeof err === 'string' && err.trim()) {
			return err.trim();
		}
		if (typeof parsed.message === 'string' && parsed.message.trim()) {
			return parsed.message.trim();
		}
		if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
			return parsed.detail.trim();
		}
	}
	const trimmed = rawText.trim();
	if (!trimmed) return '';
	return trimmed.length > 300 ? `${trimmed.slice(0, 300)}...` : trimmed;
}

function formatStatusError(
	providerName: string,
	status: number,
	detail: string,
): string {
	const suffix = detail ? `: ${detail}` : '';
	if (status === 400) return `${providerName} rejected the request (HTTP 400)${suffix}`;
	if (status === 401)
		return `${providerName} authentication failed (HTTP 401)${suffix || '. Check your API key.'}`;
	if (status === 402)
		return `${providerName} reported insufficient credits (HTTP 402)${suffix}`;
	if (status === 403)
		return `${providerName} denied access to this model or endpoint (HTTP 403)${suffix}`;
	if (status === 404)
		return `${providerName} endpoint or model was not found (HTTP 404)${suffix}`;
	if (status === 422)
		return `${providerName} could not process the request parameters (HTTP 422)${suffix}`;
	if (status === 429)
		return `${providerName} rate limit or quota exceeded (HTTP 429)${suffix}`;
	if (status >= 500)
		return `${providerName} service error (HTTP ${status})${suffix}`;
	return `${providerName} returned HTTP ${status}${suffix}`;
}

/**
 * Reads response body via response.text() before JSON.parse to prevent
 * WebView2 ReadableStreamDefaultController crashes on empty/non-JSON errors.
 */
async function httpJsonRequest({
	url,
	method,
	headers,
	body,
	providerName,
	timeoutMs,
	signal: externalSignal,
	fetchImpl,
}: {
	url: string;
	method: 'GET' | 'POST';
	headers: Record<string, string>;
	body?: unknown;
	providerName: string;
	timeoutMs: number;
	signal?: AbortSignal;
	fetchImpl: FetchLike;
}): Promise<Result<unknown, ProviderHttpError>> {
	const { signal, cleanup, wasTimedOut } = mergeAbortSignals(
		timeoutMs,
		externalSignal,
	);

	try {
		const response = await fetchImpl(url, {
			method,
			headers,
			body: body !== undefined ? JSON.stringify(body) : undefined,
			signal,
		});

		const rawText = await response.text();
		let parsed: unknown = null;
		let parseFailed = false;
		if (rawText.trim()) {
			try {
				parsed = JSON.parse(rawText);
			} catch {
				parseFailed = true;
			}
		}

		if (!response.ok) {
			const detail = extractApiErrorMessage(rawText, parsed);
			const message = formatStatusError(providerName, response.status, detail);
			return Err({
				status: response.status,
				message,
				rawError: detail ? `HTTP ${response.status} · ${detail}` : `HTTP ${response.status}`,
			});
		}

		if (parseFailed || parsed === null) {
			const snippet = rawText.trim().slice(0, 160);
			const message = snippet
				? `${providerName} returned a non-JSON response: ${snippet}`
				: `${providerName} returned an empty response body.`;
			return Err({
				status: response.status,
				message,
				rawError: message,
			});
		}

		return Ok(parsed);
	} catch (error) {
		if (externalSignal?.aborted) {
			const message = 'Request was cancelled.';
			return Err({ aborted: true, message, rawError: message });
		}
		if (wasTimedOut()) {
			const message = `${providerName} timed out after ${Math.round(timeoutMs / 1000)}s.`;
			return Err({ message, rawError: message });
		}
		const rawMessage =
			error instanceof Error ? error.message : String(error ?? 'Network error');
		const message = `Unable to connect to ${providerName}: ${rawMessage}`;
		return Err({ message, rawError: rawMessage });
	} finally {
		cleanup();
	}
}

/**
 * Strips leading closed `<think>...</think>` blocks emitted by local reasoning
 * models (e.g. Ollama Qwen3 / DeepSeek-R1) when actual output follows them.
 */
export function stripLeadingThinkBlock(text: string): string {
	if (!LEADING_THINK_BLOCK_RE.test(text)) return text;
	const stripped = text.replace(LEADING_THINK_BLOCK_RE, '').trim();
	return stripped.length > 0 ? stripped : text;
}

function extractOpenAiContent(parsed: unknown): {
	text: string;
	onlyReasoning: boolean;
} {
	if (!isPlainObject(parsed) || !Array.isArray(parsed.choices)) {
		return { text: '', onlyReasoning: false };
	}
	const choice = parsed.choices[0];
	if (!isPlainObject(choice)) return { text: '', onlyReasoning: false };

	const message = isPlainObject(choice.message) ? choice.message : null;
	let text = '';
	if (message) {
		if (typeof message.content === 'string') {
			text = message.content;
		} else if (Array.isArray(message.content)) {
			text = message.content
				.map((part) => {
					if (typeof part === 'string') return part;
					if (
						isPlainObject(part) &&
						part.type === 'text' &&
						typeof part.text === 'string'
					) {
						return part.text;
					}
					return '';
				})
				.join('');
		}
	}

	const reasoning =
		message && typeof message.reasoning_content === 'string'
			? message.reasoning_content.trim()
			: message && typeof message.reasoning === 'string'
				? message.reasoning.trim()
				: '';

	return {
		text: stripLeadingThinkBlock(text).trim(),
		onlyReasoning: !text.trim() && reasoning.length > 0,
	};
}

function extractAnthropicContent(parsed: unknown): string {
	if (!isPlainObject(parsed) || !Array.isArray(parsed.content)) return '';
	const text = parsed.content
		.filter(
			(block): block is Record<string, unknown> =>
				isPlainObject(block) &&
				block.type === 'text' &&
				typeof block.text === 'string',
		)
		.map((block) => block.text as string)
		.join('');
	return stripLeadingThinkBlock(text).trim();
}

function extractGeminiContent(parsed: unknown): string {
	if (!isPlainObject(parsed) || !Array.isArray(parsed.candidates)) return '';
	const candidate = parsed.candidates[0];
	if (!isPlainObject(candidate) || !isPlainObject(candidate.content)) return '';
	const parts = candidate.content.parts;
	if (!Array.isArray(parts)) return '';

	const textParts = parts.filter(
		(part): part is Record<string, unknown> =>
			isPlainObject(part) && typeof part.text === 'string',
	);
	const nonThought = textParts.filter((part) => part.thought !== true);
	const chosen = nonThought.length > 0 ? nonThought : textParts;
	const text = chosen.map((part) => part.text as string).join('');
	return stripLeadingThinkBlock(text).trim();
}

export function buildCompletionRequestPayload(
	card: ProviderCard,
	modelId: string,
	request: CompletionRequest,
	modelProfile?: ModelProfile | null,
): {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
} {
	const url = resolveCompletionEndpoint(card.protocol, card.baseUrl, modelId);
	const headers: Record<string, string> = {
		...sanitizeExtraHeaders(card.extraHeaders),
	};
	setHeaderCI(headers, 'Content-Type', 'application/json');

	const apiKey = card.apiKey.trim();
	const effectiveThinkingMode = resolveEffectiveThinkingMode(
		card,
		modelProfile,
	);
	const effectiveThinkingEffort = resolveEffectiveThinkingEffort(
		card,
		modelProfile,
	);
	const thinkingPatch = buildThinkingPatch({
		protocol: card.protocol,
		strategy: card.thinkingOffStrategy,
		mode: effectiveThinkingMode,
		effort: effectiveThinkingEffort,
		modelId,
	});
	const cardExtra = sanitizeExtraBody(card.extraBody);
	const modelExtra = sanitizeExtraBody(modelProfile?.extraBody);
	const trimmedSystem = request.systemPrompt.trim();

	switch (card.protocol) {
		case 'openai-compatible': {
			if (apiKey) {
				setHeaderCI(headers, 'Authorization', `Bearer ${apiKey}`);
			}
			const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
			if (trimmedSystem) {
				messages.push({ role: 'system', content: request.systemPrompt });
			}
			messages.push({ role: 'user', content: request.userPrompt });

			const body: Record<string, unknown> = {
				...thinkingPatch,
				...cardExtra,
				...modelExtra,
				model: modelId,
				messages,
			};
			return { url, headers, body };
		}

		case 'anthropic': {
			if (apiKey) {
				setHeaderCI(headers, 'x-api-key', apiKey);
			}
			if (!hasHeaderCI(headers, 'anthropic-version')) {
				setHeaderCI(headers, 'anthropic-version', '2023-06-01');
			}
			const body: Record<string, unknown> = {
				max_tokens: 4096,
				...thinkingPatch,
				...cardExtra,
				...modelExtra,
				model: modelId,
				messages: [{ role: 'user', content: request.userPrompt }],
			};
			if (trimmedSystem) {
				body.system = request.systemPrompt;
			}
			return { url, headers, body };
		}

		case 'google-gemini': {
			if (apiKey) {
				setHeaderCI(headers, 'x-goog-api-key', apiKey);
			}
			const mergedBody: Record<string, unknown> = {
				...cardExtra,
				...modelExtra,
			};
			if (isPlainObject(thinkingPatch.generationConfig)) {
				const existingGen = isPlainObject(mergedBody.generationConfig)
					? mergedBody.generationConfig
					: {};
				const patchGen = thinkingPatch.generationConfig;
				const existingThinking = isPlainObject(existingGen.thinkingConfig)
					? existingGen.thinkingConfig
					: {};
				const patchThinking = isPlainObject(patchGen.thinkingConfig)
					? patchGen.thinkingConfig
					: {};
				mergedBody.generationConfig = {
					...existingGen,
					...patchGen,
					...(Object.keys(patchThinking).length > 0
						? { thinkingConfig: { ...existingThinking, ...patchThinking } }
						: {}),
				};
			}
			mergedBody.contents = [
				{
					role: 'user',
					parts: [{ text: request.userPrompt }],
				},
			];
			if (trimmedSystem) {
				mergedBody.systemInstruction = {
					parts: [{ text: request.systemPrompt }],
				};
			}
			return { url, headers, body: mergedBody };
		}
	}
}

async function completeWithCardInternal(
	card: ProviderCard,
	modelId: string,
	request: CompletionRequest,
	options: CompletionCallOptions = {},
): Promise<Result<{ text: string; latencyMs: number }, ProviderHttpError>> {
	const trimmedModel = modelId.trim();
	if (!card.baseUrl.trim()) {
		const message = `${card.name} is missing a Base URL.`;
		return Err({ message, rawError: message });
	}
	if (!trimmedModel) {
		const message = `${card.name} is missing a model ID.`;
		return Err({ message, rawError: message });
	}

	const modelProfile = card.models.find((m) => m.id === trimmedModel) ?? null;
	const { url, headers, body } = buildCompletionRequestPayload(
		card,
		trimmedModel,
		request,
		modelProfile,
	);
	const fetchImpl = options.fetch ?? getDefaultFetch();
	const timeoutMs = clampTimeoutMs(options.timeoutMs ?? card.timeoutMs);

	const startedAt = performance.now();
	const httpResult = await httpJsonRequest({
		url,
		method: 'POST',
		headers,
		body,
		providerName: card.name,
		timeoutMs,
		signal: options.signal,
		fetchImpl,
	});
	const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));

	if (isErr(httpResult)) {
		return httpResult;
	}

	const parsed = httpResult.data;
	let text = '';
	if (card.protocol === 'openai-compatible') {
		const extracted = extractOpenAiContent(parsed);
		if (extracted.onlyReasoning) {
			const message = `${card.name} (${trimmedModel}) exhausted tokens on reasoning without producing output. Try enabling "Disable thinking" on this card or model.`;
			return Err({ message, rawError: message });
		}
		text = extracted.text;
	} else if (card.protocol === 'anthropic') {
		text = extractAnthropicContent(parsed);
	} else {
		text = extractGeminiContent(parsed);
	}

	if (!text) {
		const message = `${card.name} (${trimmedModel}) returned an empty response.`;
		return Err({ message, rawError: message });
	}

	return Ok({ text, latencyMs });
}

export async function completeWithProvider(
	card: ProviderCard,
	modelId: string,
	request: CompletionRequest,
	options: CompletionCallOptions = {},
): Promise<Result<{ text: string; latencyMs: number }, CompletionServiceError>> {
	const result = await completeWithCardInternal(card, modelId, request, options);
	if (isErr(result)) {
		return CompletionServiceErr({ message: result.error.message });
	}
	return Ok(result.data);
}

export type CompletionTarget =
	| { mode: 'global' }
	| { mode: 'override'; providerId: string; modelId: string };

/**
 * Resolves the target card + model, calls the primary endpoint, and automatically
 * falls back to `registry.fallbackPolishModel` on any non-abort error when allowed.
 */
export async function resolveAndComplete(
	registry: ProviderRegistryState,
	target: CompletionTarget,
	request: CompletionRequest,
	options: CompletionCallOptions & { allowFallback?: boolean } = {},
): Promise<Result<ProviderCompletionMeta, CompletionServiceError>> {
	let primaryRef: ModelRef | null = null;
	if (target.mode === 'global') {
		primaryRef = registry.activePolishModel;
		if (!primaryRef) {
			return CompletionServiceErr({
				message:
					'No default AI model is configured. Open Settings -> API & Models to add a provider card and select a default model.',
			});
		}
	} else {
		if (!target.providerId.trim() || !target.modelId.trim()) {
			return CompletionServiceErr({
				message:
					'This transformation step specifies a custom model override, but the provider or model is empty.',
			});
		}
		primaryRef = {
			providerId: target.providerId.trim(),
			modelId: target.modelId.trim(),
		};
	}

	const primaryResolved = findCardAndModel(registry.cards, primaryRef);
	if (!primaryResolved) {
		return CompletionServiceErr({
			message:
				target.mode === 'override'
					? 'The provider card assigned to this transformation step was deleted. Edit the step or switch it to follow the global default model.'
					: 'The active default provider card no longer exists. Select another default model in Settings -> API & Models.',
		});
	}

	if (!primaryResolved.card.enabled) {
		return CompletionServiceErr({
			message:
				target.mode === 'override'
					? `Provider "${primaryResolved.card.name}" is disabled. Re-enable it in Settings -> API & Models or switch this step to another model.`
					: `Default provider "${primaryResolved.card.name}" is disabled. Enable it or choose another default model in Settings -> API & Models.`,
		});
	}

	const primaryAttempt = await completeWithCardInternal(
		primaryResolved.card,
		primaryRef.modelId,
		request,
		options,
	);
	if (!isErr(primaryAttempt)) {
		return Ok({
			text: primaryAttempt.data.text,
			used: primaryRef,
			latencyMs: primaryAttempt.data.latencyMs,
			fellBack: false,
		});
	}

	const allowFallback = options.allowFallback ?? true;
	const fallbackRef = registry.fallbackPolishModel;
	if (
		!allowFallback ||
		primaryAttempt.error.aborted ||
		!fallbackRef ||
		isSameModelRef(primaryRef, fallbackRef)
	) {
		return CompletionServiceErr({ message: primaryAttempt.error.message });
	}

	const fallbackResolved = findCardAndModel(registry.cards, fallbackRef);
	if (!fallbackResolved || !fallbackResolved.card.enabled) {
		return CompletionServiceErr({ message: primaryAttempt.error.message });
	}

	const fallbackAttempt = await completeWithCardInternal(
		fallbackResolved.card,
		fallbackRef.modelId,
		request,
		options,
	);
	if (!isErr(fallbackAttempt)) {
		return Ok({
			text: fallbackAttempt.data.text,
			used: fallbackRef,
			latencyMs: fallbackAttempt.data.latencyMs,
			fellBack: true,
			primaryError: {
				model: primaryRef,
				cardName: primaryResolved.card.name,
				status: primaryAttempt.error.status,
				message: primaryAttempt.error.message,
			},
		});
	}

	return CompletionServiceErr({
		message: `Primary (${primaryResolved.card.name} / ${primaryRef.modelId}) failed: ${primaryAttempt.error.message} | Fallback (${fallbackResolved.card.name} / ${fallbackRef.modelId}) also failed: ${fallbackAttempt.error.message}`,
	});
}

function parseDiscoveredModels(
	protocol: ProviderCard['protocol'],
	parsed: unknown,
): DiscoveredModel[] {
	const found = new Map<string, DiscoveredModel>();

	const addModel = (id: string, label?: string) => {
		const trimmed = id.trim();
		if (!trimmed || found.has(trimmed)) return;
		const cleanLabel = label?.trim();
		found.set(
			trimmed,
			cleanLabel && cleanLabel !== trimmed
				? { id: trimmed, label: cleanLabel }
				: { id: trimmed },
		);
	};

	if (protocol === 'google-gemini') {
		const list = isPlainObject(parsed) && Array.isArray(parsed.models)
			? parsed.models
			: [];
		for (const item of list) {
			if (!isPlainObject(item) || typeof item.name !== 'string') continue;
			const methods = Array.isArray(item.supportedGenerationMethods)
				? item.supportedGenerationMethods
				: null;
			if (methods && !methods.includes('generateContent')) continue;
			const id = item.name.replace(/^models\//, '').trim();
			const displayName =
				typeof item.displayName === 'string' ? item.displayName : undefined;
			addModel(id, displayName);
		}
	} else {
		const list = Array.isArray(parsed)
			? parsed
			: isPlainObject(parsed) && Array.isArray(parsed.data)
				? parsed.data
				: isPlainObject(parsed) && Array.isArray(parsed.models)
					? parsed.models
					: [];

		for (const item of list) {
			if (typeof item === 'string') {
				addModel(item);
				continue;
			}
			if (!isPlainObject(item)) continue;
			const id =
				typeof item.id === 'string'
					? item.id
					: typeof item.name === 'string'
						? item.name
						: '';
			const label =
				typeof item.display_name === 'string'
					? item.display_name
					: typeof item.displayName === 'string'
						? item.displayName
						: undefined;
			addModel(id, label);
		}
	}

	return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export async function fetchProviderModels(
	card: Pick<
		ProviderCard,
		'name' | 'protocol' | 'baseUrl' | 'apiKey' | 'extraHeaders' | 'timeoutMs'
	>,
	options: CompletionCallOptions = {},
): Promise<Result<DiscoveredModel[], CompletionServiceError>> {
	if (!card.baseUrl.trim()) {
		return CompletionServiceErr({
			message: 'Enter a Base URL before fetching models.',
		});
	}

	const url = resolveModelsEndpoint(card.protocol, card.baseUrl);
	const headers: Record<string, string> = {
		...sanitizeExtraHeaders(card.extraHeaders),
	};
	const apiKey = card.apiKey.trim();

	if (card.protocol === 'openai-compatible') {
		if (apiKey) setHeaderCI(headers, 'Authorization', `Bearer ${apiKey}`);
	} else if (card.protocol === 'anthropic') {
		if (apiKey) setHeaderCI(headers, 'x-api-key', apiKey);
		if (!hasHeaderCI(headers, 'anthropic-version')) {
			setHeaderCI(headers, 'anthropic-version', '2023-06-01');
		}
	} else if (card.protocol === 'google-gemini') {
		if (apiKey) setHeaderCI(headers, 'x-goog-api-key', apiKey);
	}

	const fetchImpl = options.fetch ?? getDefaultFetch();
	const timeoutMs = clampTimeoutMs(options.timeoutMs ?? card.timeoutMs);

	const result = await httpJsonRequest({
		url,
		method: 'GET',
		headers,
		providerName: card.name || 'Provider',
		timeoutMs,
		signal: options.signal,
		fetchImpl,
	});

	if (isErr(result)) {
		return CompletionServiceErr({ message: result.error.message });
	}

	return Ok(parseDiscoveredModels(card.protocol, result.data));
}

/**
 * Tests end-to-end provider connectivity.
 * - When `modelId` (or the card's first saved model) is available, sends a real minimal
 *   completion request using the exact runtime wire format.
 * - When the card has no models yet, falls back to probing `GET /models`.
 */
export async function testProviderConnection(
	card: ProviderCard,
	modelId?: string,
	options: CompletionCallOptions = {},
): Promise<ConnectionTestResult> {
	const targetModelId = modelId?.trim() || card.models[0]?.id?.trim() || '';

	if (targetModelId) {
		const startedAt = performance.now();
		const result = await completeWithCardInternal(
			card,
			targetModelId,
			{
				systemPrompt: 'Reply with OK.',
				userPrompt: 'ping',
			},
			options,
		);
		const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
		if (isErr(result)) {
			return {
				ok: false,
				mode: 'completion',
				latencyMs,
				modelId: targetModelId,
				status: result.error.status,
				error: result.error.message,
				rawError: result.error.rawError,
			};
		}
		return {
			ok: true,
			mode: 'completion',
			latencyMs: result.data.latencyMs,
			modelId: targetModelId,
			replyPreview: result.data.text.slice(0, 60),
		};
	}

	const startedAt = performance.now();
	const modelsResult = await fetchProviderModels(card, options);
	const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
	if (isErr(modelsResult)) {
		return {
			ok: false,
			mode: 'models',
			latencyMs,
			error: modelsResult.error.message,
			rawError: modelsResult.error.message,
		};
	}
	return {
		ok: true,
		mode: 'models',
		latencyMs,
		discoveredCount: modelsResult.data.length,
	};
}
