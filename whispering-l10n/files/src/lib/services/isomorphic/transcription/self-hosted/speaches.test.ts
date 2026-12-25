import { expect, test } from 'bun:test';
import { Ok } from 'wellcrafted/result';
import {
	ConnectionErr,
	type HttpService,
	ParseErr,
	ResponseErr,
} from '../../http';
import {
	createSpeachesTranscriptionService,
	formatSpeachesModelLabel,
	getLocalSpeachesModelOptions,
	normalizeSpeachesModelAlias,
} from './speaches';

type PostCall = Parameters<HttpService['post']>[0];

function createMockHttp(
	handler: (call: PostCall) => ReturnType<HttpService['post']>,
) {
	const calls: PostCall[] = [];
	const HttpService: HttpService = {
		post: (config) => {
			calls.push(config);
			return handler(config);
		},
	};
	return { calls, HttpService };
}

test('warmup sends JSON POST /v1/warmup with model for local and remote URLs', async () => {
	let clock = 1_000;
	const { calls, HttpService } = createMockHttp(async () =>
		Ok({ status: 'loading', model: 'cohere-transcribe-2.0-Q8_0.gguf' }),
	);
	const service = createSpeachesTranscriptionService({
		HttpService,
		now: () => clock,
	});

	await service.warmup({
		baseUrl: ' http://127.0.0.1:8178/ ',
		modelId: 'cohere-transcribe-2.0-Q8_0.gguf',
	});
	await service.warmup({
		baseUrl: 'https://asr.example.com///',
		modelId: '   ',
	});

	expect(calls).toHaveLength(2);
	expect(calls[0]).toMatchObject({
		url: 'http://127.0.0.1:8178/v1/warmup',
		body: JSON.stringify({ model: 'cohere-transcribe-2.0-Q8_0.gguf' }),
		headers: { 'Content-Type': 'application/json' },
		timeoutMs: 2_500,
	});
	expect(calls[1]).toMatchObject({
		url: 'https://asr.example.com/v1/warmup',
		body: JSON.stringify({}),
		headers: { 'Content-Type': 'application/json' },
		timeoutMs: 2_500,
	});
});

test('warmup skips empty, malformed, or non-HTTP(S) URLs without calling HttpService', async () => {
	const { calls, HttpService } = createMockHttp(async () => Ok({}));
	const service = createSpeachesTranscriptionService({ HttpService });

	await service.warmup({ baseUrl: '' });
	await service.warmup({ baseUrl: '   ' });
	await service.warmup({ baseUrl: 'not a url' });
	await service.warmup({ baseUrl: 'file:///tmp/model' });
	await service.warmup({ baseUrl: 'ws://127.0.0.1:8178' });

	expect(calls).toHaveLength(0);
});

test('warmup silently swallows 404, 500, timeouts, parse errors, and thrown exceptions', async () => {
	let clock = 0;
	let step = 0;
	const { calls, HttpService } = createMockHttp(async () => {
		step += 1;
		if (step === 1) {
			return ResponseErr({ message: 'Not Found', context: { status: 404 } });
		}
		if (step === 2) {
			return ResponseErr({
				message: 'Server Error',
				context: { status: 500 },
			});
		}
		if (step === 3) {
			return ConnectionErr({ message: 'Request timed out after 2.5s' });
		}
		if (step === 4) {
			return ParseErr({ message: 'Invalid JSON' });
		}
		throw new Error('Unexpected fetch crash');
	});

	const service = createSpeachesTranscriptionService({
		HttpService,
		warmupCooldownMs: 1_000,
		now: () => clock,
	});

	for (let i = 0; i < 5; i++) {
		clock += 2_000;
		await expect(
			service.warmup({ baseUrl: 'http://127.0.0.1:8178', modelId: 'm1' }),
		).resolves.toBeUndefined();
	}
	expect(calls).toHaveLength(5);
});

test('warmup deduplicates concurrent in-flight requests and enforces cooldown per target', async () => {
	let clock = 10_000;
	let resolveFirst!: () => void;
	const { calls, HttpService } = createMockHttp(
		() =>
			new Promise((resolve) => {
				if (calls.length === 1) {
					resolveFirst = () => resolve(Ok({ status: 'loading' }));
				} else {
					resolve(Ok({ status: 'ready' }));
				}
			}),
	);

	const service = createSpeachesTranscriptionService({
		HttpService,
		warmupCooldownMs: 2_000,
		now: () => clock,
	});

	// Rapid double trigger while first request is still in flight -> only 1 POST
	const p1 = service.warmup({ baseUrl: 'http://127.0.0.1:8178', modelId: 'a' });
	const p2 = service.warmup({ baseUrl: 'http://127.0.0.1:8178', modelId: 'a' });
	expect(p2).toBe(p1);
	expect(calls).toHaveLength(1);

	// Different model on same server is NOT deduplicated
	await service.warmup({ baseUrl: 'http://127.0.0.1:8178', modelId: 'b' });
	expect(calls).toHaveLength(2);

	resolveFirst();
	await p1;

	// Within cooldown (500ms < 2000ms) -> skipped
	clock += 500;
	await service.warmup({ baseUrl: 'http://127.0.0.1:8178', modelId: 'a' });
	expect(calls).toHaveLength(2);

	// Past cooldown (2500ms >= 2000ms) -> fires again
	clock += 2_000;
	await service.warmup({ baseUrl: 'http://127.0.0.1:8178', modelId: 'a' });
	expect(calls).toHaveLength(3);
});

test('transcribe appends JSON vocabulary form field when non-empty and omits it when empty or undefined', async () => {
	const { calls, HttpService } = createMockHttp(async () =>
		Ok({ text: 'ok' }),
	);
	const service = createSpeachesTranscriptionService({ HttpService });
	const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' });
	const baseOpts = {
		prompt: '',
		temperature: '0',
		outputLanguage: 'zh' as const,
		modelId: 'qwen3-asr-1.7b',
		baseUrl: 'http://127.0.0.1:8178/',
	};

	await service.transcribe(blob, {
		...baseOpts,
		vocabulary: [' Whispering ', '', '  ', 'DeepSeek', '热词库'],
	});
	await service.transcribe(blob, { ...baseOpts, vocabulary: [] });
	await service.transcribe(blob, { ...baseOpts, vocabulary: ['   '] });
	await service.transcribe(blob, baseOpts);

	expect(calls).toHaveLength(4);
	const form0 = calls[0]?.body as FormData;
	expect(calls[0]?.url).toBe('http://127.0.0.1:8178/v1/audio/transcriptions');
	expect(form0.get('vocabulary')).toBe(
		JSON.stringify(['Whispering', 'DeepSeek', '热词库']),
	);

	for (const i of [1, 2, 3]) {
		const form = calls[i]?.body as FormData;
		expect(form.has('vocabulary')).toBe(false);
	}
});

test('transcribe appends live_session form field only when liveSessionId is non-empty', async () => {
	const { calls, HttpService } = createMockHttp(async () =>
		Ok({ text: 'live ok' }),
	);
	const service = createSpeachesTranscriptionService({ HttpService });
	const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' });
	const baseOpts = {
		prompt: '',
		temperature: '0',
		outputLanguage: 'zh' as const,
		modelId: 'qwen3-asr-1.7b',
		baseUrl: 'http://127.0.0.1:8178',
	};

	await service.transcribe(blob, {
		...baseOpts,
		liveSessionId: ' sess-abc-123 ',
	});
	await service.transcribe(blob, { ...baseOpts, liveSessionId: '   ' });
	await service.transcribe(blob, baseOpts);

	expect(calls).toHaveLength(3);
	expect((calls[0]?.body as FormData).get('live_session')).toBe('sess-abc-123');
	expect((calls[1]?.body as FormData).has('live_session')).toBe(false);
	expect((calls[2]?.body as FormData).has('live_session')).toBe(false);
});

test('local Speaches model alias normalization and option sorting', () => {
	expect(normalizeSpeachesModelAlias('Qwen3-ASR-1.7B-Q8_0.gguf')).toBe(
		'qwen3-asr-1.7b',
	);
	expect(normalizeSpeachesModelAlias('cohere-transcribe-2.0-Q8_0.gguf')).toBe(
		'cohere-transcribe-2.0',
	);
	expect(formatSpeachesModelLabel('Qwen3-ASR-1.7B-Q8_0.gguf')).toBe(
		'Qwen3-ASR 1.7B',
	);
	expect(formatSpeachesModelLabel('cohere-transcribe-2.0')).toBe('Cohere 2.0');

	expect(
		getLocalSpeachesModelOptions([
			'cohere-transcribe-2.0-Q8_0.gguf',
			'Qwen3-ASR-1.7B-Q8_0.gguf',
			'Qwen3-ASR-1.7B-Q4_K_M.gguf',
			'custom-model.gguf',
		]),
	).toEqual([
		{ id: 'qwen3-asr-1.7b', label: 'Qwen3-ASR 1.7B' },
		{ id: 'cohere-transcribe-2.0', label: 'Cohere 2.0' },
		{ id: 'custom-model', label: 'custom-model' },
	]);
});
