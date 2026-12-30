import { nanoid } from 'nanoid/non-secure';
import type {
	ApiProtocol,
	ModelProfile,
	ModelThinkingEffort,
	ModelThinkingMode,
	ProviderCard,
	ThinkingOffStrategy,
} from './types';

export type ProviderPresetKind = 'vendor' | 'relay' | 'local';

export type PresetRecommendedModel = {
	id: string;
	label?: string;
	thinkingMode?: ModelThinkingMode;
	thinkingEffort?: ModelThinkingEffort;
};

export type ProviderPreset = {
	id: string;
	name: string;
	shortName: string;
	monogram: string;
	kind: ProviderPresetKind;
	protocol: ApiProtocol;
	baseUrl: string;
	apiKeyOptional?: boolean;
	defaultThinkingOffStrategy: ThinkingOffStrategy;
	defaultHeaders?: Record<string, string>;
	recommendedModels: readonly PresetRecommendedModel[];
	keysUrl?: string;
	note: string;
};

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
	// --- Vendors ---
	{
		id: 'deepseek',
		name: 'DeepSeek',
		shortName: 'DeepSeek',
		monogram: 'DS',
		kind: 'vendor',
		protocol: 'openai-compatible',
		baseUrl: 'https://api.deepseek.com/v1',
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [
			{ id: 'deepseek-chat', label: 'DeepSeek Chat' },
			{ id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
		],
		keysUrl: 'https://platform.deepseek.com/api_keys',
		note: 'Fast Chinese & bilingual voice polishing',
	},
	{
		id: 'dashscope',
		name: 'Alibaba DashScope (Bailian)',
		shortName: 'DashScope',
		monogram: 'BL',
		kind: 'vendor',
		protocol: 'openai-compatible',
		baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [
			{ id: 'qwen3.7-max', label: 'Qwen3.7 Max', thinkingMode: 'off' },
			{ id: 'qwen3.8-flash', label: 'Qwen3.8 Flash', thinkingMode: 'on' },
			{ id: 'qwen4-35b-a3b', label: 'Qwen4 35B A3B', thinkingMode: 'on' },
			{ id: 'qwen-plus', label: 'Qwen Plus' },
			{ id: 'qwen-turbo', label: 'Qwen Turbo' },
		],
		keysUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
		note: 'Supports Qwen3 enable_thinking: false switch',
	},
	{
		id: 'openai',
		name: 'OpenAI',
		shortName: 'OpenAI',
		monogram: 'OA',
		kind: 'vendor',
		protocol: 'openai-compatible',
		baseUrl: 'https://api.openai.com/v1',
		defaultThinkingOffStrategy: 'reasoning_effort_none',
		recommendedModels: [
			{ id: 'gpt-4.1-mini', label: 'GPT-4.1 mini' },
			{ id: 'gpt-4o-mini', label: 'GPT-4o mini' },
			{ id: 'gpt-4o', label: 'GPT-4o' },
		],
		keysUrl: 'https://platform.openai.com/api-keys',
		note: 'Official OpenAI Chat Completions API',
	},
	{
		id: 'anthropic',
		name: 'Anthropic',
		shortName: 'Anthropic',
		monogram: 'CL',
		kind: 'vendor',
		protocol: 'anthropic',
		baseUrl: 'https://api.anthropic.com',
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [
			{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
			{ id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
		],
		keysUrl: 'https://console.anthropic.com/settings/keys',
		note: 'Native Anthropic Messages API',
	},
	{
		id: 'google-gemini',
		name: 'Google Gemini',
		shortName: 'Gemini',
		monogram: 'GM',
		kind: 'vendor',
		protocol: 'google-gemini',
		baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [
			{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
			{ id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite' },
		],
		keysUrl: 'https://aistudio.google.com/app/apikey',
		note: 'Native Gemini generateContent with x-goog-api-key',
	},
	{
		id: 'zhipu',
		name: 'Zhipu GLM',
		shortName: 'Zhipu GLM',
		monogram: 'ZP',
		kind: 'vendor',
		protocol: 'openai-compatible',
		baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
		defaultThinkingOffStrategy: 'thinking_type_disabled',
		recommendedModels: [
			{ id: 'glm-4.5-air', label: 'GLM-4.5 Air' },
			{ id: 'glm-4-flash', label: 'GLM-4 Flash' },
		],
		keysUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
		note: 'Zhipu Open Platform (uses /api/paas/v4)',
	},
	{
		id: 'moonshot',
		name: 'Moonshot / Kimi',
		shortName: 'Kimi',
		monogram: 'KM',
		kind: 'vendor',
		protocol: 'openai-compatible',
		baseUrl: 'https://api.moonshot.cn/v1',
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [
			{ id: 'kimi-k2-turbo-preview', label: 'Kimi K2 Turbo' },
			{ id: 'moonshot-v1-8k', label: 'Moonshot v1 8K' },
		],
		keysUrl: 'https://platform.moonshot.cn/console/api-keys',
		note: 'China endpoint (global keys use api.moonshot.ai/v1)',
	},
	{
		id: 'volcengine',
		name: 'Volcengine Ark',
		shortName: 'Volcengine',
		monogram: 'VK',
		kind: 'vendor',
		protocol: 'openai-compatible',
		baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
		defaultThinkingOffStrategy: 'thinking_type_disabled',
		recommendedModels: [
			{ id: 'doubao-seed-1-6-flash', label: 'Doubao Seed 1.6 Flash' },
			{ id: 'deepseek-v3-250324', label: 'DeepSeek V3 (Ark)' },
		],
		keysUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
		note: 'Volcengine Ark / Doubao (uses /api/v3)',
	},
	{
		id: 'minimax',
		name: 'MiniMax',
		shortName: 'MiniMax',
		monogram: 'MM',
		kind: 'vendor',
		protocol: 'openai-compatible',
		baseUrl: 'https://api.minimaxi.com/v1',
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [{ id: 'MiniMax-M1', label: 'MiniMax M1' }],
		keysUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
		note: 'China endpoint (global keys use api.minimax.io/v1)',
	},
	{
		id: 'xai',
		name: 'xAI',
		shortName: 'xAI',
		monogram: 'XA',
		kind: 'vendor',
		protocol: 'openai-compatible',
		baseUrl: 'https://api.x.ai/v1',
		defaultThinkingOffStrategy: 'reasoning_effort_low',
		recommendedModels: [
			{ id: 'grok-3-mini', label: 'Grok 3 Mini' },
			{ id: 'grok-3', label: 'Grok 3' },
		],
		keysUrl: 'https://console.x.ai/',
		note: 'Official xAI Grok API',
	},
	{
		id: 'groq',
		name: 'Groq',
		shortName: 'Groq',
		monogram: 'GQ',
		kind: 'vendor',
		protocol: 'openai-compatible',
		baseUrl: 'https://api.groq.com/openai/v1',
		defaultThinkingOffStrategy: 'reasoning_effort_none',
		recommendedModels: [
			{ id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B' },
			{ id: 'qwen/qwen3-32b', label: 'Qwen3 32B' },
		],
		keysUrl: 'https://console.groq.com/keys',
		note: 'Ultra-low-latency LPU inference (/openai/v1)',
	},

	// --- Relays & Aggregators ---
	{
		id: 'openrouter',
		name: 'OpenRouter',
		shortName: 'OpenRouter',
		monogram: 'OR',
		kind: 'relay',
		protocol: 'openai-compatible',
		baseUrl: 'https://openrouter.ai/api/v1',
		defaultThinkingOffStrategy: 'reasoning_effort_none',
		defaultHeaders: {
			'HTTP-Referer': 'https://whispering.epicenter.so',
			'X-Title': 'Whispering',
		},
		recommendedModels: [
			{ id: 'deepseek/deepseek-chat-v3-0324', label: 'DeepSeek V3' },
			{ id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
			{ id: 'openai/gpt-4o-mini', label: 'GPT-4o mini' },
		],
		keysUrl: 'https://openrouter.ai/keys',
		note: 'Multi-vendor aggregator with automatic routing',
	},
	{
		id: 'siliconflow',
		name: 'SiliconFlow',
		shortName: 'SiliconFlow',
		monogram: 'SF',
		kind: 'relay',
		protocol: 'openai-compatible',
		baseUrl: 'https://api.siliconflow.cn/v1',
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [
			{ id: 'deepseek-ai/DeepSeek-V3', label: 'DeepSeek V3' },
			{ id: 'Qwen/Qwen2.5-7B-Instruct', label: 'Qwen2.5 7B' },
		],
		keysUrl: 'https://cloud.siliconflow.cn/account/ak',
		note: 'Domestic high-speed open-model hosting',
	},
	{
		id: 'custom-openai',
		name: 'Custom OpenAI-Compatible Relay',
		shortName: 'OpenAI Relay',
		monogram: 'OA',
		kind: 'relay',
		protocol: 'openai-compatible',
		baseUrl: '',
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [],
		note: 'New-API, One-API, Sub2API, WorkBuddy or any OpenAI-compatible gateway',
	},
	{
		id: 'custom-anthropic',
		name: 'Custom Anthropic-Compatible Relay',
		shortName: 'Anthropic Relay',
		monogram: 'CL',
		kind: 'relay',
		protocol: 'anthropic',
		baseUrl: '',
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [
			{ id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5' },
		],
		note: 'Third-party Anthropic /v1/messages relay',
	},

	// --- Local Gateways ---
	{
		id: 'magpie',
		name: 'Magpie Local Gateway',
		shortName: 'Magpie',
		monogram: 'MP',
		kind: 'local',
		protocol: 'openai-compatible',
		baseUrl: 'http://127.0.0.1:3425/v1',
		apiKeyOptional: true,
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [],
		note: 'Connect to local yetone/magpie gateway (127.0.0.1:3425)',
	},
	{
		id: 'ollama',
		name: 'Ollama (Local)',
		shortName: 'Ollama',
		monogram: 'OL',
		kind: 'local',
		protocol: 'openai-compatible',
		baseUrl: 'http://127.0.0.1:11434/v1',
		apiKeyOptional: true,
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [
			{ id: 'qwen3:8b', label: 'Qwen3 8B' },
			{ id: 'qwen2.5:7b', label: 'Qwen2.5 7B' },
		],
		note: 'Local Ollama OpenAI-compatible server',
	},
	{
		id: 'lmstudio',
		name: 'LM Studio (Local)',
		shortName: 'LM Studio',
		monogram: 'LM',
		kind: 'local',
		protocol: 'openai-compatible',
		baseUrl: 'http://127.0.0.1:1234/v1',
		apiKeyOptional: true,
		defaultThinkingOffStrategy: 'enable_thinking_false',
		recommendedModels: [],
		note: 'Local LM Studio server on port 1234',
	},
] as const;

export function getProviderPreset(
	presetId: string | undefined,
): ProviderPreset | undefined {
	if (!presetId) return undefined;
	return PROVIDER_PRESETS.find((p) => p.id === presetId);
}

/**
 * Best-effort preset inference from an existing baseUrl (used during legacy migration).
 */
export function inferPresetFromBaseUrl(
	baseUrl: string,
	protocol: ApiProtocol = 'openai-compatible',
): ProviderPreset | undefined {
	const lower = baseUrl.toLowerCase();
	if (protocol === 'anthropic') {
		return lower.includes('api.anthropic.com') || !lower
			? getProviderPreset('anthropic')
			: getProviderPreset('custom-anthropic');
	}
	if (protocol === 'google-gemini') {
		return getProviderPreset('google-gemini');
	}
	if (lower.includes('deepseek.com')) return getProviderPreset('deepseek');
	if (
		lower.includes('dashscope.aliyuncs.com') ||
		lower.includes('dashscope-intl.aliyuncs.com') ||
		lower.includes('maas.aliyuncs.com')
	)
		return getProviderPreset('dashscope');
	if (lower.includes('api.openai.com')) return getProviderPreset('openai');
	if (lower.includes('bigmodel.cn')) return getProviderPreset('zhipu');
	if (lower.includes('moonshot.')) return getProviderPreset('moonshot');
	if (lower.includes('volces.com')) return getProviderPreset('volcengine');
	if (lower.includes('minimax')) return getProviderPreset('minimax');
	if (lower.includes('api.x.ai')) return getProviderPreset('xai');
	if (lower.includes('groq.com')) return getProviderPreset('groq');
	if (lower.includes('openrouter.ai')) return getProviderPreset('openrouter');
	if (lower.includes('siliconflow.')) return getProviderPreset('siliconflow');
	if (lower.includes(':3425')) return getProviderPreset('magpie');
	if (lower.includes(':11434')) return getProviderPreset('ollama');
	if (lower.includes(':1234')) return getProviderPreset('lmstudio');
	return getProviderPreset('custom-openai');
}

export function createCardFromPreset(
	preset: ProviderPreset,
	overrides: Partial<ProviderCard> = {},
): ProviderCard {
	const now = new Date().toISOString();
	const models: ModelProfile[] =
		overrides.models ??
		preset.recommendedModels.map((m) => ({
			id: m.id,
			...(m.label ? { label: m.label } : {}),
			...(m.thinkingMode && m.thinkingMode !== 'inherit'
				? { thinkingMode: m.thinkingMode }
				: {}),
			...(m.thinkingEffort && m.thinkingEffort !== 'inherit'
				? { thinkingEffort: m.thinkingEffort }
				: {}),
		}));

	return {
		id: overrides.id ?? nanoid(),
		name: overrides.name ?? preset.name,
		...(overrides.note?.trim() ? { note: overrides.note.trim() } : {}),
		presetId: overrides.presetId ?? preset.id,
		protocol: overrides.protocol ?? preset.protocol,
		baseUrl: overrides.baseUrl ?? preset.baseUrl,
		apiKey: overrides.apiKey ?? '',
		enabled: overrides.enabled ?? true,
		models,
		thinkingMode: overrides.thinkingMode ?? 'default',
		...(overrides.thinkingEffort && overrides.thinkingEffort !== 'default'
			? { thinkingEffort: overrides.thinkingEffort }
			: {}),
		thinkingOffStrategy:
			overrides.thinkingOffStrategy ?? preset.defaultThinkingOffStrategy,
		...(overrides.extraHeaders ?? preset.defaultHeaders
			? {
					extraHeaders: {
						...(preset.defaultHeaders ?? {}),
						...(overrides.extraHeaders ?? {}),
					},
				}
			: {}),
		...(overrides.extraBody ? { extraBody: overrides.extraBody } : {}),
		...(overrides.timeoutMs ? { timeoutMs: overrides.timeoutMs } : {}),
		createdAt: overrides.createdAt ?? now,
		updatedAt: overrides.updatedAt ?? now,
	};
}
