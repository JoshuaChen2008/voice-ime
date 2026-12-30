import { describe, expect, test } from 'bun:test';
import matter from 'gray-matter';
import {
	toPersistedTransformation,
	Transformation,
	TransformationStep,
} from '../db/models';
import {
	buildCompletionRequestPayload,
	createCardFromPreset,
	createEmptyProviderRegistry,
	extractDisplayHost,
	fetchProviderModels,
	getProviderPreset,
	inferPresetFromBaseUrl,
	isLoopbackUrl,
	materializeTransformationSteps,
	parseExtraBodyJson,
	parseProviderRegistry,
	planLegacyMigration,
	type ProviderCard,
	type ProviderRegistryState,
	providerRegistryMutations,
	resolveAndComplete,
	resolveCompletionEndpoint,
	resolveEffectiveStepBinding,
	resolveModelsEndpoint,
	stripLeadingThinkBlock,
	testProviderConnection,
	validateExtraHeader,
} from './index';

function makeLegacySettings(
	overrides: Partial<Parameters<typeof planLegacyMigration>[0]['settings']> = {},
): Parameters<typeof planLegacyMigration>[0]['settings'] {
	return {
		'apiKeys.openai': '',
		'apiKeys.anthropic': '',
		'apiKeys.groq': '',
		'apiKeys.google': '',
		'apiKeys.openrouter': '',
		'apiKeys.custom': '',
		'apiEndpoints.openai': '',
		'apiEndpoints.groq': '',
		'completion.custom.baseUrl': 'http://localhost:11434/v1',
		'completion.openrouter.model': 'mistralai/mixtral-8x7b',
		'transformations.selectedTransformationId': null,
		'context.routing.coding_terminal': null,
		'context.routing.agent_chat': null,
		'context.routing.chat_social': null,
		'context.routing.note_writing': null,
		'context.routing.browser_general': null,
		...overrides,
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

function makeCard(overrides: Partial<ProviderCard> = {}): ProviderCard {
	const preset = getProviderPreset('deepseek')!;
	return createCardFromPreset(preset, {
		id: 'card-deepseek',
		name: 'DeepSeek',
		apiKey: 'sk-test',
		models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }],
		...overrides,
	});
}

describe('URL normalization & endpoint resolution', () => {
	test('resolves OpenAI-compatible URLs across /v1, /v3, /v4, full paths, and # forced suffix', () => {
		expect(
			resolveCompletionEndpoint('openai-compatible', 'https://api.deepseek.com'),
		).toBe('https://api.deepseek.com/v1/chat/completions');
		expect(
			resolveCompletionEndpoint(
				'openai-compatible',
				'https://api.deepseek.com/v1/',
			),
		).toBe('https://api.deepseek.com/v1/chat/completions');
		expect(
			resolveCompletionEndpoint(
				'openai-compatible',
				'https://ark.cn-beijing.volces.com/api/v3',
			),
		).toBe('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
		expect(
			resolveCompletionEndpoint(
				'openai-compatible',
				'https://open.bigmodel.cn/api/paas/v4',
			),
		).toBe('https://open.bigmodel.cn/api/paas/v4/chat/completions');
		expect(
			resolveCompletionEndpoint(
				'openai-compatible',
				'https://relay.example.com/custom-prefix#',
			),
		).toBe('https://relay.example.com/custom-prefix/chat/completions');
		expect(
			resolveCompletionEndpoint(
				'openai-compatible',
				'https://relay.example.com/v1/chat/completions',
			),
		).toBe('https://relay.example.com/v1/chat/completions');
	});

	test('resolves Anthropic & Google Gemini endpoints cleanly', () => {
		expect(
			resolveCompletionEndpoint('anthropic', 'https://api.anthropic.com'),
		).toBe('https://api.anthropic.com/v1/messages');
		expect(
			resolveCompletionEndpoint('anthropic', 'https://relay.example.com/api#'),
		).toBe('https://relay.example.com/api/messages');
		expect(
			resolveCompletionEndpoint(
				'google-gemini',
				'https://generativelanguage.googleapis.com/v1beta',
				'models/gemini-2.5-flash',
			),
		).toBe(
			'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
		);
		expect(
			resolveCompletionEndpoint(
				'google-gemini',
				'https://generativelanguage.googleapis.com',
				'gemini-2.5-flash',
			),
		).toBe(
			'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
		);
	});

	test('resolves /models endpoints and display hosts', () => {
		expect(
			resolveModelsEndpoint(
				'openai-compatible',
				'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
			),
		).toBe('https://ark.cn-beijing.volces.com/api/v3/models');
		expect(
			resolveModelsEndpoint(
				'google-gemini',
				'https://generativelanguage.googleapis.com/v1beta',
			),
		).toBe('https://generativelanguage.googleapis.com/v1beta/models');
		expect(
			extractDisplayHost('https://dashscope.aliyuncs.com/compatible-mode/v1/'),
		).toBe('dashscope.aliyuncs.com/compatible-mode/v1');
		expect(isLoopbackUrl('http://127.0.0.1:3425/v1')).toBe(true);
		expect(isLoopbackUrl('https://api.deepseek.com/v1')).toBe(false);
	});
});

describe('Request payload purity, thinking dialects, extraBody & header guards', () => {
	test('OpenAI-compatible default sends exact { model, messages } with zero extra keys', () => {
		const card = makeCard({ thinkingMode: 'default' });
		const built = buildCompletionRequestPayload(card, 'deepseek-chat', {
			systemPrompt: '你是润色助手',
			userPrompt: '原始口语文本',
		});
		expect(built.body).toEqual({
			model: 'deepseek-chat',
			messages: [
				{ role: 'system', content: '你是润色助手' },
				{ role: 'user', content: '原始口语文本' },
			],
		});
		expect(built.headers.Authorization).toBe('Bearer sk-test');
	});

	test('omits empty systemPrompt and omits Authorization when apiKey is empty across all protocols', () => {
		const openaiCard = makeCard({ apiKey: '   ' });
		const openaiBuilt = buildCompletionRequestPayload(
			openaiCard,
			'qwen3:8b',
			{ systemPrompt: '   ', userPrompt: 'hello' },
		);
		expect(openaiBuilt.headers).not.toHaveProperty('Authorization');
		expect(openaiBuilt.body.messages).toEqual([
			{ role: 'user', content: 'hello' },
		]);

		const anthropicCard = makeCard({
			protocol: 'anthropic',
			baseUrl: 'https://api.anthropic.com',
			apiKey: '',
		});
		const anthropicBuilt = buildCompletionRequestPayload(
			anthropicCard,
			'claude-haiku-4-5',
			{ systemPrompt: '', userPrompt: 'hello' },
		);
		expect(anthropicBuilt.headers).not.toHaveProperty('x-api-key');
		expect(anthropicBuilt.headers['anthropic-version']).toBe('2023-06-01');
		expect(anthropicBuilt.body).not.toHaveProperty('system');
		expect(anthropicBuilt.body.max_tokens).toBe(4096);

		const geminiCard = makeCard({
			protocol: 'google-gemini',
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: 'g-secret',
		});
		const geminiBuilt = buildCompletionRequestPayload(
			geminiCard,
			'gemini-2.5-flash',
			{ systemPrompt: '', userPrompt: 'hello' },
		);
		expect(geminiBuilt.url).not.toContain('key=');
		expect(geminiBuilt.headers['x-goog-api-key']).toBe('g-secret');
		expect(geminiBuilt.body).not.toHaveProperty('systemInstruction');
	});

	test('applies thinking-off dialects per strategy and honors per-model override', () => {
		const bailianCard = makeCard({
			thinkingMode: 'off',
			thinkingOffStrategy: 'enable_thinking_false',
			models: [
				{ id: 'qwen3-32b', thinkingMode: 'inherit' },
				{ id: 'qwen-plus', thinkingMode: 'default' },
			],
		});
		const offPayload = buildCompletionRequestPayload(
			bailianCard,
			'qwen3-32b',
			{ systemPrompt: 'sys', userPrompt: 'u' },
			bailianCard.models[0],
		);
		expect(offPayload.body.enable_thinking).toBe(false);

		const defaultOverride = buildCompletionRequestPayload(
			bailianCard,
			'qwen-plus',
			{ systemPrompt: 'sys', userPrompt: 'u' },
			bailianCard.models[1],
		);
		expect(defaultOverride.body).not.toHaveProperty('enable_thinking');

		const arkCard = makeCard({
			thinkingMode: 'off',
			thinkingOffStrategy: 'thinking_type_disabled',
		});
		const arkPayload = buildCompletionRequestPayload(arkCard, 'doubao', {
			systemPrompt: 'sys',
			userPrompt: 'u',
		});
		expect(arkPayload.body.thinking).toEqual({ type: 'disabled' });

		const geminiCard = makeCard({
			protocol: 'google-gemini',
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			thinkingMode: 'off',
		});
		const geminiPayload = buildCompletionRequestPayload(
			geminiCard,
			'gemini-2.5-flash',
			{ systemPrompt: 'sys', userPrompt: 'u' },
		);
		expect(geminiPayload.body.generationConfig).toEqual({
			thinkingConfig: { thinkingBudget: 0 },
		});
	});

	test('supports explicit thinking-on and thinkingEffort levels across Qwen/Bailian, OpenAI, Ark, Gemini, and Anthropic without manual JSON', () => {
		// 1. Qwen / Bailian mixed per-model thinking (qwen3.7-max off, qwen3.8-flash on, qwen4-35b-a3b on + medium)
		const qwenCard = makeCard({
			baseUrl:
				'https://llm-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
			thinkingMode: 'default',
			thinkingOffStrategy: 'enable_thinking_false',
			models: [
				{ id: 'qwen3.7-max', thinkingMode: 'off', thinkingEffort: 'high' },
				{ id: 'qwen3.8-flash', thinkingMode: 'on' },
				{
					id: 'qwen4-35b-a3b',
					thinkingMode: 'on',
					thinkingEffort: 'medium',
				},
			],
		});

		expect(inferPresetFromBaseUrl(qwenCard.baseUrl)?.id).toBe('dashscope');

		// Off ignores stale thinkingEffort so conflicting params are never sent
		const q37 = buildCompletionRequestPayload(
			qwenCard,
			'qwen3.7-max',
			{ systemPrompt: 'sys', userPrompt: 'u' },
			qwenCard.models[0],
		);
		expect(q37.body.enable_thinking).toBe(false);
		expect(q37.body).not.toHaveProperty('reasoning_effort');

		// On without specific effort sends { enable_thinking: true }
		const q38 = buildCompletionRequestPayload(
			qwenCard,
			'qwen3.8-flash',
			{ systemPrompt: 'sys', userPrompt: 'u' },
			qwenCard.models[1],
		);
		expect(q38.body.enable_thinking).toBe(true);
		expect(q38.body).not.toHaveProperty('reasoning_effort');

		// On + medium effort sends { enable_thinking: true, reasoning_effort: 'medium' }
		const q4 = buildCompletionRequestPayload(
			qwenCard,
			'qwen4-35b-a3b',
			{ systemPrompt: 'sys', userPrompt: 'u' },
			qwenCard.models[2],
		);
		expect(q4.body.enable_thinking).toBe(true);
		expect(q4.body.reasoning_effort).toBe('medium');

		// 2. OpenAI dialect (reasoning_effort_none) with mode='on' + effort='low' never leaks non-OpenAI enable_thinking
		const openaiCard = makeCard({
			baseUrl: 'https://api.openai.com/v1',
			thinkingMode: 'on',
			thinkingEffort: 'low',
			thinkingOffStrategy: 'reasoning_effort_none',
			models: [{ id: 'gpt-5-mini' }],
		});
		const oaBuilt = buildCompletionRequestPayload(
			openaiCard,
			'gpt-5-mini',
			{ systemPrompt: 'sys', userPrompt: 'u' },
			openaiCard.models[0],
		);
		expect(oaBuilt.body).not.toHaveProperty('enable_thinking');
		expect(oaBuilt.body.reasoning_effort).toBe('low');

		// 3. Volcengine Ark / GLM dialect (thinking_type_disabled) with mode='on' + effort='high'
		const arkOnCard = makeCard({
			thinkingMode: 'on',
			thinkingEffort: 'high',
			thinkingOffStrategy: 'thinking_type_disabled',
		});
		const arkOn = buildCompletionRequestPayload(arkOnCard, 'doubao-seed', {
			systemPrompt: 'sys',
			userPrompt: 'u',
		});
		expect(arkOn.body.thinking).toEqual({ type: 'enabled' });
		expect(arkOn.body.reasoning_effort).toBe('high');

		// 4. Google Gemini 2.5 (thinkingBudget) vs Gemini 4 (thinkingLevel)
		const geminiEffortCard = makeCard({
			protocol: 'google-gemini',
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			thinkingMode: 'on',
			thinkingEffort: 'low',
		});
		const gem25 = buildCompletionRequestPayload(
			geminiEffortCard,
			'gemini-2.5-flash',
			{ systemPrompt: 'sys', userPrompt: 'u' },
		);
		expect(gem25.body.generationConfig).toEqual({
			thinkingConfig: { thinkingBudget: 1024 },
		});

		const gem4 = buildCompletionRequestPayload(
			{ ...geminiEffortCard, thinkingEffort: 'medium' },
			'gemini-4-flash',
			{ systemPrompt: 'sys', userPrompt: 'u' },
		);
		expect(gem4.body.generationConfig).toEqual({
			thinkingConfig: { thinkingLevel: 'MEDIUM' },
		});

		// 5. Anthropic Claude 4.5 (budget_tokens + max_tokens >= budget+4096) vs Claude 5 (adaptive + output_config.effort)
		const claudeCard = makeCard({
			protocol: 'anthropic',
			baseUrl: 'https://api.anthropic.com',
			thinkingMode: 'on',
			thinkingEffort: 'high',
		});
		const claude45 = buildCompletionRequestPayload(
			claudeCard,
			'claude-sonnet-4-5',
			{ systemPrompt: 'sys', userPrompt: 'u' },
		);
		expect(claude45.body.thinking).toEqual({
			type: 'enabled',
			budget_tokens: 8192,
		});
		expect(claude45.body.max_tokens).toBe(12288);

		const claude5 = buildCompletionRequestPayload(
			claudeCard,
			'claude-sonnet-5',
			{ systemPrompt: 'sys', userPrompt: 'u' },
		);
		expect(claude5.body.thinking).toEqual({ type: 'adaptive' });
		expect(claude5.body.output_config).toEqual({ effort: 'high' });

		// 6. Persistence roundtrip preserves card & per-model thinkingMode + thinkingEffort
		const parsed = parseProviderRegistry({
			version: 1,
			cards: [
				{
					...qwenCard,
					thinkingMode: 'on',
					thinkingEffort: 'low',
				},
			],
			activePolishModel: { providerId: qwenCard.id, modelId: 'qwen3.8-flash' },
			fallbackPolishModel: null,
			activeExtractorModel: null,
			legacyMigrationCompleted: true,
			migratedLegacyCardMap: {},
			migratedLegacyGlobalKey: null,
		});
		expect(parsed.cards[0]?.thinkingMode).toBe('on');
		expect(parsed.cards[0]?.thinkingEffort).toBe('low');
		expect(parsed.cards[0]?.models[0]?.thinkingMode).toBe('off');
		expect(parsed.cards[0]?.models[2]?.thinkingMode).toBe('on');
		expect(parsed.cards[0]?.models[2]?.thinkingEffort).toBe('medium');
	});

	test('blocks protected protocol keys in extraBody validation and runtime assembly', () => {
		const badStream = parseExtraBodyJson('{"stream": true}');
		expect(badStream.ok).toBe(false);

		const badModel = parseExtraBodyJson('{"model": "hijack"}');
		expect(badModel.ok).toBe(false);

		const good = parseExtraBodyJson('{"temperature": 0.2}');
		expect(good).toEqual({ ok: true, value: { temperature: 0.2 } });

		const card = makeCard({
			extraBody: {
				stream: true,
				model: 'wrong',
				temperature: 0.3,
			},
		});
		const built = buildCompletionRequestPayload(card, 'deepseek-chat', {
			systemPrompt: 'sys',
			userPrompt: 'u',
		});
		expect(built.body.model).toBe('deepseek-chat');
		expect(built.body.temperature).toBe(0.3);
		expect(built.body).not.toHaveProperty('stream');

		expect(validateExtraHeader('X-Title', 'Whispering')).toBeNull();
		expect(validateExtraHeader('Bad Header', 'val')).not.toBeNull();
		expect(validateExtraHeader('X-Bad', 'line1\r\nline2')).not.toBeNull();

		// Case-insensitive header merging prevents duplicate Authorization / Anthropic-Version headers
		const anthropicWithMixedCase = makeCard({
			protocol: 'anthropic',
			baseUrl: 'https://api.anthropic.com',
			apiKey: 'sk-ant-real',
			extraHeaders: {
				'Anthropic-Version': '2024-01-01',
				'X-Api-Key': 'stale-key',
				'content-type': 'text/plain',
			},
		});
		const antBuilt = buildCompletionRequestPayload(
			anthropicWithMixedCase,
			'claude-haiku-4-5',
			{ systemPrompt: 'sys', userPrompt: 'u' },
		);
		expect(
			Object.keys(antBuilt.headers).filter(
				(k) => k.toLowerCase() === 'anthropic-version',
			),
		).toEqual(['Anthropic-Version']);
		expect(antBuilt.headers['Anthropic-Version']).toBe('2024-01-01');
		expect(
			Object.keys(antBuilt.headers).filter(
				(k) => k.toLowerCase() === 'x-api-key',
			),
		).toEqual(['x-api-key']);
		expect(antBuilt.headers['x-api-key']).toBe('sk-ant-real');
		expect(antBuilt.headers['Content-Type']).toBe('application/json');

		// Gemini blocks snake_case system_instruction and preserves nested thinkingConfig fields
		expect(parseExtraBodyJson('{"system_instruction": "hijack"}').ok).toBe(
			false,
		);
		const geminiNested = makeCard({
			protocol: 'google-gemini',
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			thinkingMode: 'off',
			extraBody: {
				generationConfig: {
					temperature: 0.2,
					thinkingConfig: { includeThoughts: false },
				},
			},
		});
		const gemBuilt = buildCompletionRequestPayload(
			geminiNested,
			'gemini-2.5-flash',
			{ systemPrompt: 'sys', userPrompt: 'u' },
		);
		expect(gemBuilt.body.generationConfig).toEqual({
			temperature: 0.2,
			thinkingConfig: { includeThoughts: false, thinkingBudget: 0 },
		});
	});
});

describe('Completion execution, <think> stripping, discovery & fallback', () => {
	test('strips leading closed <think> block when output follows, and detects reasoning-only exhaustion', async () => {
		expect(stripLeadingThinkBlock('<think>internal</think>\n整理后的文本')).toBe(
			'整理后的文本',
		);
		expect(stripLeadingThinkBlock('<think>only thought</think>')).toBe(
			'<think>only thought</think>',
		);

		const card = makeCard();
		const registry: ProviderRegistryState = {
			...createEmptyProviderRegistry(),
			cards: [card],
			activePolishModel: { providerId: card.id, modelId: 'deepseek-chat' },
		};

		const exhausted = await resolveAndComplete(
			registry,
			{ mode: 'global' },
			{ systemPrompt: 'sys', userPrompt: 'u' },
			{
				fetch: async () =>
					jsonResponse({
						choices: [
							{
								message: {
									role: 'assistant',
									content: '',
									reasoning_content: 'long chain of thought...',
								},
								finish_reason: 'length',
							},
						],
					}),
			},
		);
		expect(exhausted.error?.message).toContain('Disable thinking');
	});

	test('falls back to fallbackPolishModel on primary HTTP 402/500, and merges errors if both fail', async () => {
		const primaryCard = makeCard({
			id: 'primary',
			name: 'Primary Relay',
			baseUrl: 'https://primary.example.com/v1',
			models: [{ id: 'm-primary' }],
		});
		const fallbackCard = makeCard({
			id: 'fallback',
			name: 'Backup Anthropic',
			protocol: 'anthropic',
			baseUrl: 'https://api.anthropic.com',
			models: [{ id: 'claude-haiku-4-5' }],
		});
		const registry: ProviderRegistryState = {
			...createEmptyProviderRegistry(),
			cards: [primaryCard, fallbackCard],
			activePolishModel: { providerId: 'primary', modelId: 'm-primary' },
			fallbackPolishModel: {
				providerId: 'fallback',
				modelId: 'claude-haiku-4-5',
			},
		};

		const calledUrls: string[] = [];
		const okFallback = await resolveAndComplete(
			registry,
			{ mode: 'global' },
			{ systemPrompt: 'sys', userPrompt: 'u' },
			{
				fetch: async (input) => {
					const url = String(input);
					calledUrls.push(url);
					if (url.includes('primary.example.com')) {
						return jsonResponse({ error: { message: 'Out of credit' } }, 402);
					}
					return jsonResponse({
						content: [{ type: 'text', text: '备选结果' }],
					});
				},
			},
		);
		expect(okFallback.error).toBeNull();
		expect(okFallback.data?.text).toBe('备选结果');
		expect(okFallback.data?.fellBack).toBe(true);
		expect(okFallback.data?.primaryError?.status).toBe(402);
		expect(calledUrls).toHaveLength(2);

		const bothFail = await resolveAndComplete(
			registry,
			{ mode: 'global' },
			{ systemPrompt: 'sys', userPrompt: 'u' },
			{
				fetch: async (input) => {
					const url = String(input);
					if (url.includes('primary.example.com')) {
						return jsonResponse({ error: { message: 'Primary down' } }, 503);
					}
					return jsonResponse({ error: { message: 'Backup bad key' } }, 401);
				},
			},
		);
		expect(bothFail.error?.message).toContain('Primary (Primary Relay');
		expect(bothFail.error?.message).toContain('Fallback (Backup Anthropic');
	});

	test('fetches & filters Gemini models and tests connection cleanly', async () => {
		const geminiCard = makeCard({
			protocol: 'google-gemini',
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			apiKey: 'g-key',
			models: [],
		});
		const fetched = await fetchProviderModels(geminiCard, {
			fetch: async (input, init) => {
				expect(String(input)).toBe(
					'https://generativelanguage.googleapis.com/v1beta/models',
				);
				expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('g-key');
				return jsonResponse({
					models: [
						{
							name: 'models/gemini-2.5-flash',
							displayName: 'Gemini 2.5 Flash',
							supportedGenerationMethods: ['generateContent'],
						},
						{
							name: 'models/text-embedding-004',
							supportedGenerationMethods: ['embedContent'],
						},
					],
				});
			},
		});
		expect(fetched.error).toBeNull();
		expect(fetched.data).toEqual([
			{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
		]);

		// Card with 0 models falls back to /models probe during testProviderConnection
		const testRes = await testProviderConnection(geminiCard, undefined, {
			fetch: async () =>
				jsonResponse({
					models: [
						{
							name: 'models/gemini-2.5-flash',
							supportedGenerationMethods: ['generateContent'],
						},
					],
				}),
		});
		expect(testRes.ok).toBe(true);
		if (testRes.ok) {
			expect(testRes.mode).toBe('models');
			expect(testRes.discoveredCount).toBe(1);
		}
	});
});

describe('Per-card salvage persistence & V1/V2 -> V3 lazy migration', () => {
	test('salvages valid cards when one stored card is corrupted', () => {
		const validCard = makeCard({ id: 'good-1', name: 'Good Card' });
		const parsed = parseProviderRegistry({
			version: 1,
			cards: [
				{ id: '', name: '', protocol: 'broken' },
				validCard,
				'not-an-object',
			],
			activePolishModel: { providerId: 'good-1', modelId: 'deepseek-chat' },
			fallbackPolishModel: { providerId: 'missing', modelId: 'x' },
		});
		expect(parsed.cards).toHaveLength(1);
		expect(parsed.cards[0]?.id).toBe('good-1');
		expect(parsed.activePolishModel).toEqual({
			providerId: 'good-1',
			modelId: 'deepseek-chat',
		});
		expect(parsed.fallbackPolishModel).toBeNull();
	});

	test('migrates homogeneous V2 .md files to global default, preserves distinct overrides on save, and never resurrects deleted cards', () => {
		const v2ChatRaw = {
			id: 'ds-default-chat',
			title: 'Default Chat',
			description: 'desc',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
			steps: [
				{
					version: 2,
					id: 's1',
					type: 'prompt_transform',
					'prompt_transform.inference.provider': 'Custom',
					'prompt_transform.inference.provider.OpenAI.model': 'gpt-4o',
					'prompt_transform.inference.provider.Groq.model':
						'llama-3.3-70b-versatile',
					'prompt_transform.inference.provider.Anthropic.model':
						'claude-sonnet-4-0',
					'prompt_transform.inference.provider.Google.model':
						'gemini-2.5-flash',
					'prompt_transform.inference.provider.OpenRouter.model':
						'mistralai/mixtral-8x7b',
					'prompt_transform.inference.provider.Custom.model':
						'deepseek-2/deepseek-flash',
					'prompt_transform.inference.provider.Custom.baseUrl': '',
					'prompt_transform.systemPromptTemplate': 'sys',
					'prompt_transform.userPromptTemplate': '{{input}}',
					'find_replace.findText': '',
					'find_replace.replaceText': '',
					'find_replace.useRegex': false,
				},
			],
		};

		const v2AnthropicRaw = {
			...v2ChatRaw,
			id: 'claude-writing',
			title: 'Claude Writing',
			steps: [
				{
					...v2ChatRaw.steps[0],
					id: 's2',
					'prompt_transform.inference.provider': 'Anthropic',
					'prompt_transform.inference.provider.Anthropic.model':
						'claude-sonnet-4-0',
				},
			],
		};

		const tChat = Transformation(v2ChatRaw);
		const tClaude = Transformation(v2AnthropicRaw);
		if ('summary' in tChat || 'summary' in tClaude) {
			throw new Error('Expected V2 transformations to parse cleanly into V3');
		}

		expect(tChat.steps[0]?._legacyInference).toEqual({
			provider: 'Custom',
			model: 'deepseek-2/deepseek-flash',
			stepBaseUrl: '',
		});

		const settings = makeLegacySettings({
			'apiKeys.custom': 'sk-relay',
			'apiKeys.anthropic': 'sk-ant',
			'completion.custom.baseUrl': 'https://relay.example.com/v1',
			'transformations.selectedTransformationId': 'ds-default-chat',
		});

		const plan = planLegacyMigration({
			settings,
			transformations: [tChat, tClaude],
			existingRegistry: createEmptyProviderRegistry(),
		});

		expect(plan.changed).toBe(true);
		expect(plan.registry.legacyMigrationCompleted).toBe(true);
		// Should create ONLY Custom + Anthropic (never zombie OpenAI/Groq/Google/OpenRouter!)
		expect(plan.registry.cards).toHaveLength(2);
		expect(plan.registry.activePolishModel).toEqual({
			providerId: 'legacy-custom',
			modelId: 'deepseek-2/deepseek-flash',
		});

		// Main DeepSeek V2 step automatically resolves as 'global' without disk rewrite
		expect(
			resolveEffectiveStepBinding(tChat.steps[0]!, plan.registry),
		).toMatchObject({
			modelSource: 'global',
			providerId: '',
			modelId: '',
		});

		// Distinct Anthropic V2 step resolves as explicit 'override'
		expect(
			resolveEffectiveStepBinding(tClaude.steps[0]!, plan.registry),
		).toMatchObject({
			modelSource: 'override',
			providerId: 'legacy-anthropic',
			modelId: 'claude-sonnet-4-0',
		});

		// Editing ONLY systemPrompt on tClaude and materializing before save preserves the Anthropic override!
		const editedClaude = {
			...tClaude,
			steps: tClaude.steps.map((s) => ({
				...s,
				'prompt_transform.systemPromptTemplate': 'updated prompt',
			})),
		};
		const materialized = materializeTransformationSteps(
			editedClaude,
			plan.registry,
		);
		expect(materialized.steps[0]?._legacyInference).toBeUndefined();
		expect(materialized.steps[0]?.['prompt_transform.modelSource']).toBe(
			'override',
		);
		expect(materialized.steps[0]?.['prompt_transform.providerId']).toBe(
			'legacy-anthropic',
		);
		expect(materialized.steps[0]?.['prompt_transform.modelId']).toBe(
			'claude-sonnet-4-0',
		);

		// Clean V3 YAML serialization contains zero placeholder fields and never crashes js-yaml
		const persisted = toPersistedTransformation(materialized);
		const yamlOut = matter.stringify('', persisted);
		expect(yamlOut).not.toContain('OpenAI.model');
		expect(yamlOut).not.toContain('Groq.model');
		expect(yamlOut).not.toContain('_legacyInference');
		expect(yamlOut).toContain('version: 3');

		// Re-running migration after user deletes migrated card must NOT resurrect it (tombstone)
		const afterDelete: ProviderRegistryState = {
			...plan.registry,
			cards: plan.registry.cards.filter((c) => c.id !== 'legacy-custom'),
			activePolishModel: {
				providerId: 'legacy-anthropic',
				modelId: 'claude-sonnet-4-0',
			},
		};
		const secondRun = planLegacyMigration({
			settings,
			transformations: [tChat, tClaude],
			existingRegistry: afterDelete,
		});
		expect(secondRun.changed).toBe(false);
		expect(secondRun.registry.cards.map((c) => c.id)).toEqual([
			'legacy-anthropic',
		]);

		// Even after deleting legacy-custom, unsaved tChat still resolves to 'global' (following new default!)
		expect(
			resolveEffectiveStepBinding(tChat.steps[0]!, secondRun.registry),
		).toMatchObject({
			modelSource: 'global',
		});
	});

	test('V1 step parses cleanly into V3 without crashing', () => {
		const v1 = TransformationStep({
			id: 'step-v1',
			type: 'prompt_transform',
			'prompt_transform.inference.provider': 'OpenAI',
			'prompt_transform.inference.provider.OpenAI.model': 'gpt-4o',
			'prompt_transform.inference.provider.Groq.model':
				'llama-3.3-70b-versatile',
			'prompt_transform.inference.provider.Anthropic.model':
				'claude-sonnet-4-0',
			'prompt_transform.inference.provider.Google.model': 'gemini-2.5-flash',
			'prompt_transform.inference.provider.OpenRouter.model':
				'mistralai/mixtral-8x7b',
			'prompt_transform.systemPromptTemplate': 'sys',
			'prompt_transform.userPromptTemplate': '{{input}}',
			'find_replace.findText': '',
			'find_replace.replaceText': '',
			'find_replace.useRegex': false,
		});
		if ('summary' in v1) {
			throw new Error(`Expected V1 step to parse: ${v1.summary}`);
		}
		expect(v1.version).toBe(3);
		expect(v1._legacyInference).toEqual({
			provider: 'OpenAI',
			model: 'gpt-4o',
			stepBaseUrl: '',
		});
	});

	test('splits legacy Custom steps with distinct per-step baseUrls into separate cards without collision', () => {
		const stepBase = {
			version: 2 as const,
			type: 'prompt_transform' as const,
			'prompt_transform.inference.provider': 'Custom' as const,
			'prompt_transform.inference.provider.OpenAI.model': 'gpt-4o' as const,
			'prompt_transform.inference.provider.Groq.model':
				'llama-3.3-70b-versatile' as const,
			'prompt_transform.inference.provider.Anthropic.model':
				'claude-sonnet-4-0' as const,
			'prompt_transform.inference.provider.Google.model':
				'gemini-2.5-flash' as const,
			'prompt_transform.inference.provider.OpenRouter.model':
				'mistralai/mixtral-8x7b',
			'prompt_transform.systemPromptTemplate': 'sys',
			'prompt_transform.userPromptTemplate': '{{input}}',
			'find_replace.findText': '',
			'find_replace.replaceText': '',
			'find_replace.useRegex': false,
		};
		const tMagpie = Transformation({
			id: 't-magpie',
			title: 'Magpie',
			description: '',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
			steps: [
				{
					...stepBase,
					id: 'sm',
					'prompt_transform.inference.provider.Custom.model': 'deepseek-chat',
					'prompt_transform.inference.provider.Custom.baseUrl':
						'http://127.0.0.1:3425/v1',
				},
			],
		});
		const tOllama = Transformation({
			id: 't-ollama',
			title: 'Ollama',
			description: '',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
			steps: [
				{
					...stepBase,
					id: 'so',
					'prompt_transform.inference.provider.Custom.model': 'qwen3:8b',
					'prompt_transform.inference.provider.Custom.baseUrl':
						'http://127.0.0.1:11434/v1',
				},
			],
		});
		if ('summary' in tMagpie || 'summary' in tOllama) {
			throw new Error('Expected transformations to parse');
		}

		const plan = planLegacyMigration({
			settings: makeLegacySettings({
				'transformations.selectedTransformationId': 't-magpie',
			}),
			transformations: [tMagpie, tOllama],
			existingRegistry: createEmptyProviderRegistry(),
		});

		expect(plan.registry.cards).toHaveLength(2);
		expect(
			resolveEffectiveStepBinding(tMagpie.steps[0]!, plan.registry).modelSource,
		).toBe('global');
		const ollamaBinding = resolveEffectiveStepBinding(
			tOllama.steps[0]!,
			plan.registry,
		);
		expect(ollamaBinding.modelSource).toBe('override');
		expect(ollamaBinding.modelId).toBe('qwen3:8b');
		expect(ollamaBinding.providerId).not.toBe(
			plan.registry.activePolishModel?.providerId,
		);
	});

	test('providerRegistryMutations auto-binds first default, cascades delete, and clears disabled fallback', () => {
		let state = createEmptyProviderRegistry();
		const cardA = makeCard({
			id: 'a',
			name: 'Card A',
			models: [{ id: 'm-a1' }, { id: 'm-a2' }],
		});
		const cardB = makeCard({
			id: 'b',
			name: 'Card B',
			models: [{ id: 'm-b1' }],
		});

		state = providerRegistryMutations.upsertCard(state, cardA);
		expect(state.activePolishModel).toEqual({
			providerId: 'a',
			modelId: 'm-a1',
		});

		state = providerRegistryMutations.upsertCard(state, cardB);
		state = providerRegistryMutations.setFallbackPolishModel(state, {
			providerId: 'b',
			modelId: 'm-b1',
		});
		state = providerRegistryMutations.setActiveExtractorModel(state, {
			providerId: 'a',
			modelId: 'm-a2',
		});

		// Disabling fallback card clears fallbackPolishModel
		state = providerRegistryMutations.toggleCardEnabled(state, 'b', false);
		expect(state.fallbackPolishModel).toBeNull();
		state = providerRegistryMutations.toggleCardEnabled(state, 'b', true);
		state = providerRegistryMutations.setFallbackPolishModel(state, {
			providerId: 'b',
			modelId: 'm-b1',
		});

		// Deleting active card A cascades activePolishModel to B and clears identical fallback & extractor
		state = providerRegistryMutations.deleteCard(state, 'a');
		expect(state.activePolishModel).toEqual({
			providerId: 'b',
			modelId: 'm-b1',
		});
		expect(state.fallbackPolishModel).toBeNull();
		expect(state.activeExtractorModel).toBeNull();
	});

	test('ProviderCard.note persists through parseProviderRegistry and trims cleanly', () => {
		const cardWithNote = makeCard({
			id: 'note-card',
			name: 'DeepSeek Work',
			note: '  Work account  ',
		});
		const parsed = parseProviderRegistry({
			version: 1,
			cards: [cardWithNote],
			activePolishModel: { providerId: 'note-card', modelId: 'deepseek-chat' },
			fallbackPolishModel: null,
			activeExtractorModel: null,
			legacyMigrationCompleted: true,
			migratedLegacyCardMap: {},
			migratedLegacyGlobalKey: null,
		});
		expect(parsed.cards).toHaveLength(1);
		expect(parsed.cards[0]?.note).toBe('Work account');

		const parsedBlank = parseProviderRegistry({
			version: 1,
			cards: [makeCard({ id: 'blank-note', note: '   ' })],
			activePolishModel: null,
			fallbackPolishModel: null,
			activeExtractorModel: null,
			legacyMigrationCompleted: true,
			migratedLegacyCardMap: {},
			migratedLegacyGlobalKey: null,
		});
		expect(parsedBlank.cards[0]?.note).toBeUndefined();
	});

	test('drag priority reordering promotes #1 card immediately and preserves independent single fallback', () => {
		let state = createEmptyProviderRegistry();
		const qwen = makeCard({
			id: 'qwen',
			name: '阿里云百炼',
			models: [{ id: 'qwen3.7-max' }, { id: 'qwen-plus' }],
		});
		const claude = makeCard({
			id: 'claude',
			name: 'OpenRouter',
			models: [{ id: 'claude-sonnet-4' }, { id: 'gpt-4.1-mini' }],
		});
		const deepseek = makeCard({
			id: 'deepseek',
			name: 'WorkBuddy',
			models: [{ id: 'deepseek-v4.1-flash' }],
		});

		state = providerRegistryMutations.upsertCard(state, qwen);
		state = providerRegistryMutations.upsertCard(state, claude);
		state = providerRegistryMutations.upsertCard(state, deepseek);

		// #1 is qwen3.7-max; designate #3 DeepSeek as sole fallback independent of rank
		expect(state.activePolishModel).toEqual({
			providerId: 'qwen',
			modelId: 'qwen3.7-max',
		});
		state = providerRegistryMutations.setFallbackPolishModel(state, {
			providerId: 'deepseek',
			modelId: 'deepseek-v4.1-flash',
		});
		expect(state.fallbackPolishModel).toEqual({
			providerId: 'deepseek',
			modelId: 'deepseek-v4.1-flash',
		});

		// Select gpt-4.1-mini as Claude card's representative model without hijacking #1
		state = providerRegistryMutations.setCardPrimaryModel(
			state,
			'claude',
			'gpt-4.1-mini',
		);
		expect(state.activePolishModel).toEqual({
			providerId: 'qwen',
			modelId: 'qwen3.7-max',
		});
		expect(state.cards.find((c) => c.id === 'claude')?.models[0]?.id).toBe(
			'gpt-4.1-mini',
		);

		// Drag Claude card to #1 -> activePolishModel immediately switches to gpt-4.1-mini;
		// DeepSeek at #3 remains the sole fallback untouched!
		state = providerRegistryMutations.reorderCards(state, [
			'claude',
			'qwen',
			'deepseek',
		]);
		expect(state.cards.map((c) => c.id)).toEqual([
			'claude',
			'qwen',
			'deepseek',
		]);
		expect(state.activePolishModel).toEqual({
			providerId: 'claude',
			modelId: 'gpt-4.1-mini',
		});
		expect(state.fallbackPolishModel).toEqual({
			providerId: 'deepseek',
			modelId: 'deepseek-v4.1-flash',
		});

		// Drag DeepSeek (current fallback) to #1 -> DeepSeek becomes primary and fallback clears so primary != fallback
		state = providerRegistryMutations.reorderCards(state, [
			'deepseek',
			'claude',
			'qwen',
		]);
		expect(state.activePolishModel).toEqual({
			providerId: 'deepseek',
			modelId: 'deepseek-v4.1-flash',
		});
		expect(state.fallbackPolishModel).toBeNull();

		// Direct promotion from Home middle pill promotes qwen-plus to #1 and moves its model to front
		state = providerRegistryMutations.promoteModelToPrimary(state, {
			providerId: 'qwen',
			modelId: 'qwen-plus',
		});
		expect(state.cards[0]?.id).toBe('qwen');
		expect(state.cards[0]?.models[0]?.id).toBe('qwen-plus');
		expect(state.activePolishModel).toEqual({
			providerId: 'qwen',
			modelId: 'qwen-plus',
		});

		// Disabling #1 card cascades activePolishModel to next enabled card; re-enabling appends at tail without hijacking #1
		state = providerRegistryMutations.toggleCardEnabled(state, 'qwen', false);
		expect(state.activePolishModel).toEqual({
			providerId: 'deepseek',
			modelId: 'deepseek-v4.1-flash',
		});
		state = providerRegistryMutations.toggleCardEnabled(state, 'qwen', true);
		expect(state.activePolishModel).toEqual({
			providerId: 'deepseek',
			modelId: 'deepseek-v4.1-flash',
		});
		expect(state.cards[0]?.id).toBe('deepseek');
		expect(state.cards[state.cards.length - 1]?.id).toBe('qwen');

		// alignPriorityOrder aligns legacy storage where activePolishModel sat on card #2
		const misaligned = {
			...state,
			cards: [deepseek, claude, qwen],
			activePolishModel: { providerId: 'qwen', modelId: 'qwen-plus' },
		};
		const aligned = providerRegistryMutations.alignPriorityOrder(misaligned);
		expect(aligned.cards[0]?.id).toBe('qwen');
		expect(aligned.cards[0]?.models[0]?.id).toBe('qwen-plus');
	});

	test('upsertCard honors model reorder on #1 card, alignPriorityOrder heals 0-model/#1/stale refs, and setters reject invalid refs', () => {
		const emptyCard = makeCard({
			id: 'empty',
			name: 'Empty Card',
			models: [],
		});
		const primaryCard = makeCard({
			id: 'primary',
			name: 'Primary',
			models: [{ id: 'm1' }, { id: 'm2' }],
		});
		const disabledCard = makeCard({
			id: 'disabled',
			name: 'Disabled',
			enabled: false,
			models: [{ id: 'm-off' }],
		});

		// 0-model card added first, then model-bearing card added -> model-bearing card moves to #1
		let state = createEmptyProviderRegistry();
		state = providerRegistryMutations.upsertCard(state, emptyCard);
		state = providerRegistryMutations.upsertCard(state, primaryCard);
		expect(state.cards[0]?.id).toBe('primary');
		expect(state.activePolishModel).toEqual({
			providerId: 'primary',
			modelId: 'm1',
		});

		// Dragging 0-model card to index 0 still keeps active model card at #1
		state = providerRegistryMutations.reorderCards(state, ['empty', 'primary']);
		expect(state.cards[0]?.id).toBe('primary');
		expect(state.activePolishModel).toEqual({
			providerId: 'primary',
			modelId: 'm1',
		});

		// Reordering models inside ProviderCardDialog on #1 card promotes the new models[0] instead of reverting
		const reorderedPrimary: ProviderCard = {
			...state.cards[0]!,
			models: [{ id: 'm2' }, { id: 'm1' }],
		};
		state = providerRegistryMutations.upsertCard(state, reorderedPrimary);
		expect(state.cards[0]?.models.map((m) => m.id)).toEqual(['m2', 'm1']);
		expect(state.activePolishModel).toEqual({
			providerId: 'primary',
			modelId: 'm2',
		});

		// Setters ignore disabled or nonexistent models
		state = providerRegistryMutations.upsertCard(state, disabledCard);
		const beforeInvalid = state;
		expect(
			providerRegistryMutations.promoteModelToPrimary(state, {
				providerId: 'primary',
				modelId: 'nonexistent',
			}),
		).toBe(beforeInvalid);
		expect(
			providerRegistryMutations.setFallbackPolishModel(state, {
				providerId: 'disabled',
				modelId: 'm-off',
			}),
		).toBe(beforeInvalid);

		// alignPriorityOrder heals corrupted storage (disabled primary + removed fallback + disabled card ahead of enabled)
		const corrupted = {
			...state,
			cards: [disabledCard, emptyCard, primaryCard],
			activePolishModel: { providerId: 'primary', modelId: 'deleted-model' },
			fallbackPolishModel: { providerId: 'disabled', modelId: 'm-off' },
		};
		const healed = providerRegistryMutations.alignPriorityOrder(corrupted);
		expect(healed.cards[0]?.id).toBe('primary');
		expect(healed.cards[healed.cards.length - 1]?.id).toBe('disabled');
		expect(healed.activePolishModel).toEqual({
			providerId: 'primary',
			modelId: 'm1',
		});
		expect(healed.fallbackPolishModel).toBeNull();
	});
});
