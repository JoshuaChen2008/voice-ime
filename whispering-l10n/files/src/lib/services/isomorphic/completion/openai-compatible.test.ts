import { expect, test } from 'bun:test';
import OpenAI, { type ClientOptions } from 'openai';
import { createOpenAiCompatibleCompletionService } from './openai-compatible';

type RecordedRequest = {
	url: string;
	authHeader: string | null;
	body: Record<string, unknown>;
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

function completionResponse(content: string): Response {
	return jsonResponse({
		id: 'chatcmpl-test',
		object: 'chat.completion',
		created: 1_700_000_000,
		model: 'test-model',
		choices: [
			{
				index: 0,
				message: { role: 'assistant', content },
				finish_reason: 'stop',
			},
		],
	});
}

function createHarness(
	responder: (req: RecordedRequest, index: number) => Response | Promise<Response>,
) {
	const requests: RecordedRequest[] = [];
	const createdClients: ClientOptions[] = [];

	const mockFetch: NonNullable<ClientOptions['fetch']> = async (input, init) => {
		const url =
			typeof input === 'string'
				? input
				: input instanceof URL
					? input.toString()
					: input.url;
		const headers = new Headers(init?.headers);
		const rawBody = typeof init?.body === 'string' ? init.body : '{}';
		const req: RecordedRequest = {
			url,
			authHeader: headers.get('authorization'),
			body: JSON.parse(rawBody) as Record<string, unknown>,
		};
		const index = requests.length;
		requests.push(req);
		return responder(req, index);
	};

	const service = createOpenAiCompatibleCompletionService({
		providerLabel: 'Custom',
		getBaseUrl: (params) => params.baseUrl,
		fetch: mockFetch,
		createClient: (options) => {
			createdClients.push(options);
			return new OpenAI({
				...options,
				maxRetries: 0,
			});
		},
	});

	return { requests, createdClients, service };
}

test('sends exact { model, messages } payload without reasoning_effort or temperature overrides', async () => {
	const { requests, service } = createHarness(() =>
		completionResponse('整理后的文本'),
	);

	const result = await service.complete({
		apiKey: 'test-key',
		baseUrl: 'https://api.deepseek.com/v1',
		model: 'deepseek-chat',
		systemPrompt: '你是润色助手',
		userPrompt: '原始口语文本',
	});

	expect(result.error).toBeNull();
	expect(result.data).toBe('整理后的文本');
	expect(requests).toHaveLength(1);
	expect(requests[0]?.body).toEqual({
		model: 'deepseek-chat',
		messages: [
			{ role: 'system', content: '你是润色助手' },
			{ role: 'user', content: '原始口语文本' },
		],
	});
	expect(requests[0]?.body).not.toHaveProperty('reasoning_effort');
	expect(requests[0]?.body).not.toHaveProperty('temperature');
	expect(requests[0]?.body).not.toHaveProperty('thinking');
	expect(requests[0]?.body).not.toHaveProperty('enable_thinking');
	expect(requests[0]?.body).not.toHaveProperty('max_tokens');
});

test('surfaces HTTP 400/422/401/429/500 errors without extra payload retries', async () => {
	for (const status of [400, 401, 422, 429, 500]) {
		const { requests, service } = createHarness(() =>
			jsonResponse({ error: { message: `HTTP ${status}` } }, status),
		);
		const result = await service.complete({
			apiKey: 'k1',
			baseUrl: 'https://api.deepseek.com/v1',
			model: 'deepseek-chat',
			systemPrompt: 'sys',
			userPrompt: 'u1',
		});
		expect(result.error).not.toBeNull();
		expect(requests).toHaveLength(1);
	}
});

test('reuses OpenAI client per (baseUrl, apiKey) and creates new client when key or baseUrl changes', async () => {
	const { requests, createdClients, service } = createHarness(() =>
		completionResponse('ok'),
	);

	await service.complete({
		apiKey: 'key-a',
		baseUrl: 'https://api.deepseek.com/v1',
		model: 'm1',
		systemPrompt: 's',
		userPrompt: 'u1',
	});
	await service.complete({
		apiKey: 'key-a',
		baseUrl: 'https://api.deepseek.com/v1',
		model: 'm2',
		systemPrompt: 's',
		userPrompt: 'u2',
	});
	expect(createdClients).toHaveLength(1);
	expect(requests[0]?.authHeader).toBe('Bearer key-a');
	expect(requests[1]?.authHeader).toBe('Bearer key-a');

	// Key change creates new client and sends updated Authorization header
	await service.complete({
		apiKey: 'key-b',
		baseUrl: 'https://api.deepseek.com/v1',
		model: 'm1',
		systemPrompt: 's',
		userPrompt: 'u3',
	});
	expect(createdClients).toHaveLength(2);
	expect(requests[2]?.authHeader).toBe('Bearer key-b');

	// Base URL change creates new client and sends to new endpoint
	await service.complete({
		apiKey: 'key-b',
		baseUrl: 'https://example.com/v1',
		model: 'm1',
		systemPrompt: 's',
		userPrompt: 'u4',
	});
	expect(createdClients).toHaveLength(3);
	expect(requests[3]?.url).toBe('https://example.com/v1/chat/completions');
});
