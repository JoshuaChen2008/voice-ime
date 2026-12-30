import { describe, expect, test } from 'bun:test';
import { Ok } from 'wellcrafted/result';
import type { Settings } from '../../../settings';
import type { HttpService } from '../http';
import { createSpeachesTranscriptionService } from '../transcription/self-hosted/speaches';
import {
	buildClearSettingsPatchForProfile,
	buildSettingsPatchForProfile,
	createEmptyTranscriptionProfileRegistry,
	createProfileFromPreset,
	getTranscriptionPreset,
	normalizeGroqBaseUrl,
	normalizeOpenAiTranscriptionBaseUrl,
	normalizeSpeachesRootUrl,
	parseTranscriptionProfileRegistry,
	planLocalModelSync,
	planTranscriptionProfileMigration,
	resolveModelLedHealth,
	testTranscriptionProfileConnection,
	TRANSCRIPTION_PRESETS,
	transcriptionProfileMutations,
} from './index';

describe('transcription-profiles deep module', () => {
	test('normalizeSpeachesRootUrl strips trailing slashes and accidental /v1 suffixes', () => {
		expect(normalizeSpeachesRootUrl('http://127.0.0.1:8178/')).toBe(
			'http://127.0.0.1:8178',
		);
		expect(normalizeSpeachesRootUrl('http://127.0.0.1:8178/v1')).toBe(
			'http://127.0.0.1:8178',
		);
		expect(
			normalizeSpeachesRootUrl('http://192.168.1.9:8178/v1/audio/transcriptions/'),
		).toBe('http://192.168.1.9:8178');
		expect(normalizeSpeachesRootUrl('   ')).toBe('');
	});

	test('parseTranscriptionProfileRegistry salvages valid profiles and discards malformed ones', () => {
		const parsed = parseTranscriptionProfileRegistry({
			version: 1,
			activeProfileId: 'missing-id',
			legacyMigrationCompleted: true,
			profiles: [
				{
					id: 'p1',
					name: 'Local Qwen3',
					serviceId: 'speaches',
					baseUrl: 'http://127.0.0.1:8178/v1/',
					modelId: 'qwen3-asr-1.7b',
					modelPath: '',
					apiKey: '',
					note: 'Main',
				},
				{ id: '', name: 'Invalid empty id', serviceId: 'speaches' },
				'not-an-object',
				{
					id: 'p1',
					name: 'Duplicate id should be ignored',
					serviceId: 'OpenAI',
				},
				{
					id: 'p2',
					name: 'Groq Cloud',
					serviceId: 'Groq',
					baseUrl: 'https://api.groq.com/openai/v1/',
					modelId: 'whisper-large-v3-turbo',
					modelPath: '',
					apiKey: 'gsk_123',
					note: '',
				},
			],
		});

		expect(parsed.profiles).toHaveLength(2);
		expect(parsed.profiles[0]?.baseUrl).toBe('http://127.0.0.1:8178');
		expect(parsed.profiles[1]?.serviceId).toBe('Groq');
		expect(parsed.activeProfileId).toBe('p1');
		expect(parsed.legacyMigrationCompleted).toBe(true);
	});

	test('createProfileFromPreset spawns multiple independent customizable profiles with unique names', () => {
		const qwenPreset = getTranscriptionPreset('local-qwen3');
		expect(qwenPreset).toBeDefined();
		if (!qwenPreset) return;

		let state = createEmptyTranscriptionProfileRegistry();
		const first = createProfileFromPreset(qwenPreset, state.profiles);
		state = transcriptionProfileMutations.upsertProfile(state, first);

		const second = createProfileFromPreset(qwenPreset, state.profiles);
		second.baseUrl = 'http://192.168.1.50:8178/v1';
		second.apiKey = 'secret-lan-token';
		state = transcriptionProfileMutations.upsertProfile(state, second);

		expect(state.profiles).toHaveLength(2);
		expect(state.profiles[0]?.id).not.toBe(state.profiles[1]?.id);
		expect(state.profiles[0]?.name).toBe('Local Qwen3-ASR 1.7B');
		expect(state.profiles[1]?.name).toBe('Local Qwen3-ASR 1.7B #2');
		expect(state.profiles[1]?.baseUrl).toBe('http://192.168.1.50:8178');
		expect(state.activeProfileId).toBe(first.id);
	});

	test('duplicate, activate, delete, and buildSettingsPatchForProfile stay consistent', () => {
		const openaiPreset = getTranscriptionPreset('openai-whisper');
		expect(openaiPreset).toBeDefined();
		if (!openaiPreset) return;

		let state = createEmptyTranscriptionProfileRegistry();
		const base = createProfileFromPreset(openaiPreset, []);
		base.apiKey = 'sk-primary';
		base.baseUrl = 'https://proxy.example.com/v1/';
		base.modelId = 'gpt-4o-transcribe';
		state = transcriptionProfileMutations.upsertProfile(state, base);

		const dupResult = transcriptionProfileMutations.duplicateProfile(
			state,
			base.id,
		);
		expect(dupResult.duplicated).not.toBeNull();
		state = dupResult.state;
		const dup = dupResult.duplicated!;
		expect(dup.name).toBe('OpenAI Whisper (Copy)');

		state = transcriptionProfileMutations.setActiveProfile(state, dup.id);
		expect(state.activeProfileId).toBe(dup.id);

		const patch = buildSettingsPatchForProfile(dup);
		expect(patch['transcription.selectedTranscriptionService']).toBe('OpenAI');
		expect(patch['transcription.openai.model']).toBe('gpt-4o-transcribe');
		expect(patch['apiKeys.openai']).toBe('sk-primary');
		expect(patch['apiEndpoints.openai']).toBe('https://proxy.example.com/v1');

		state = transcriptionProfileMutations.deleteProfile(state, dup.id);
		expect(state.profiles).toHaveLength(1);
		expect(state.activeProfileId).toBe(base.id);
	});

	test('planTranscriptionProfileMigration seeds current local service, detected local siblings, and configured cloud keys idempotently', () => {
		const legacySettings = {
			'transcription.selectedTranscriptionService': 'speaches' as const,
			'transcription.speaches.baseUrl': 'http://127.0.0.1:8178',
			'transcription.speaches.modelId': 'qwen3-asr-1.7b',
			'transcription.speaches.apiKey': '',
			'transcription.openai.model': 'gpt-4o-mini-transcribe',
			'transcription.groq.model': 'whisper-large-v3-turbo',
			'transcription.deepgram.model': 'nova-3',
			'transcription.mistral.model': 'voxtral-mini-latest',
			'transcription.elevenlabs.model': 'scribe_v1',
			'transcription.parakeet.modelPath': '',
			'transcription.whispercpp.modelPath': '',
			'transcription.moonshine.modelPath': '',
			'apiKeys.openai': '',
			'apiKeys.groq': 'gsk_existing',
			'apiKeys.deepgram': '',
			'apiKeys.mistral': '',
			'apiKeys.elevenlabs': '',
			'apiEndpoints.openai': '',
			'apiEndpoints.groq': '',
		} as Settings;

		const firstRun = planTranscriptionProfileMigration({
			settings: legacySettings,
			existingRegistry: createEmptyTranscriptionProfileRegistry(),
			availableLocalModels: [
				'Qwen3-ASR-1.7B-Q8_0.gguf',
				'cohere-transcribe-2.0-Q8_0.gguf',
			],
		});

		expect(firstRun.changed).toBe(true);
		expect(firstRun.registry.legacyMigrationCompleted).toBe(true);
		expect(firstRun.registry.profiles).toHaveLength(3);
		expect(firstRun.registry.profiles[0]?.modelId).toBe('qwen3-asr-1.7b');
		expect(firstRun.registry.profiles[1]?.modelId).toBe(
			'cohere-transcribe-2.0',
		);
		expect(firstRun.registry.profiles[2]?.serviceId).toBe('Groq');
		expect(firstRun.registry.profiles[2]?.apiKey).toBe('gsk_existing');
		expect(firstRun.registry.activeProfileId).toBe(
			firstRun.registry.profiles[0]?.id ?? null,
		);

		const secondRun = planTranscriptionProfileMigration({
			settings: legacySettings,
			existingRegistry: firstRun.registry,
		});
		expect(secondRun.changed).toBe(false);
	});

	test('testTranscriptionProfileConnection falls back from /health 404 to /v1/models and sends Bearer auth', async () => {
		const calls: Array<{ url: string; auth: string | null }> = [];
		const mockFetch = async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			calls.push({ url, auth: headers.get('Authorization') });
			if (url.endsWith('/health')) {
				return new Response('Not Found', { status: 404 });
			}
			return new Response(JSON.stringify({ data: [{ id: 'qwen3-asr-1.7b' }] }), {
				status: 200,
			});
		};

		const preset = getTranscriptionPreset('remote-speaches')!;
		const profile = createProfileFromPreset(preset, []);
		profile.baseUrl = 'http://192.168.1.9:8178/v1';
		profile.apiKey = 'tok-abc';

		const res = await testTranscriptionProfileConnection(profile, {
			fetch: mockFetch,
		});
		expect(res.ok).toBe(true);
		expect(calls).toEqual([
			{ url: 'http://192.168.1.9:8178/health', auth: 'Bearer tok-abc' },
			{ url: 'http://192.168.1.9:8178/v1/models', auth: 'Bearer tok-abc' },
		]);
	});

	test('testTranscriptionProfileConnection validates missing cloud API key and local modelPath', async () => {
		const groqProfile = createProfileFromPreset(
			getTranscriptionPreset('groq-whisper')!,
			[],
		);
		const cloudRes = await testTranscriptionProfileConnection(groqProfile);
		expect(cloudRes.ok).toBe(false);
		expect(cloudRes.message).toContain('API key');

		const parakeetProfile = createProfileFromPreset(
			getTranscriptionPreset('local-parakeet')!,
			[],
		);
		const localRes = await testTranscriptionProfileConnection(parakeetProfile);
		expect(localRes.ok).toBe(false);

		parakeetProfile.modelPath = 'D:\\Whispering\\Model\\parakeet';
		const localOk = await testTranscriptionProfileConnection(parakeetProfile);
		expect(localOk.ok).toBe(true);
		expect(TRANSCRIPTION_PRESETS.some((p) => p.id === 'blank-custom')).toBe(
			true,
		);
	});

	test('speaches service forwards optional Authorization Bearer header on transcribe and warmup', async () => {
		const seenHeaders: Array<Record<string, string> | undefined> = [];
		const mockHttp: HttpService = {
			post: async ({ headers }) => {
				seenHeaders.push(headers);
				return Ok({ text: 'ok' }) as never;
			},
		};
		const svc = createSpeachesTranscriptionService({ HttpService: mockHttp });

		await svc.warmup({
			baseUrl: 'http://192.168.1.9:8178',
			modelId: 'qwen3-asr-1.7b',
			apiKey: 'remote-key',
		});
		await svc.transcribe(new Blob(['abc'], { type: 'audio/wav' }), {
			baseUrl: 'http://192.168.1.9:8178',
			modelId: 'qwen3-asr-1.7b',
			apiKey: 'remote-key',
			outputLanguage: 'zh',
			prompt: '',
			temperature: '0.0',
		});

		expect(seenHeaders[0]?.Authorization).toBe('Bearer remote-key');
		expect(seenHeaders[1]?.Authorization).toBe('Bearer remote-key');
	});

	test('speaches service defensively normalizes accidental /v1 suffixes in transcribe and warmup', async () => {
		const seenUrls: string[] = [];
		const mockHttp: HttpService = {
			post: async ({ url }) => {
				seenUrls.push(url);
				return Ok({ text: 'ok' }) as never;
			},
		};
		const svc = createSpeachesTranscriptionService({ HttpService: mockHttp });

		await svc.warmup({
			baseUrl: 'http://127.0.0.1:8178/v1/',
			modelId: 'qwen3-asr-1.7b',
		});
		await svc.transcribe(new Blob(['abc'], { type: 'audio/wav' }), {
			baseUrl: 'http://127.0.0.1:8178/v1/audio/transcriptions/',
			modelId: 'qwen3-asr-1.7b',
			outputLanguage: 'zh',
			prompt: '',
			temperature: '0.0',
		});

		expect(seenUrls).toEqual([
			'http://127.0.0.1:8178/v1/warmup',
			'http://127.0.0.1:8178/v1/audio/transcriptions',
		]);
	});

	test('normalizeGroqBaseUrl and normalizeOpenAiTranscriptionBaseUrl match SDK path expectations', () => {
		expect(normalizeGroqBaseUrl('https://api.groq.com/openai/v1/')).toBe(
			'https://api.groq.com',
		);
		expect(
			normalizeGroqBaseUrl(
				'https://proxy.example.com/openai/v1/audio/transcriptions',
			),
		).toBe('https://proxy.example.com');
		expect(
			normalizeOpenAiTranscriptionBaseUrl('https://proxy.example.com/'),
		).toBe('https://proxy.example.com/v1');
		expect(
			normalizeOpenAiTranscriptionBaseUrl(
				'https://proxy.example.com/v1/audio/transcriptions',
			),
		).toBe('https://proxy.example.com/v1');
		expect(
			normalizeOpenAiTranscriptionBaseUrl('https://proxy.example.com/custom#'),
		).toBe('https://proxy.example.com/custom');
	});

	test('planLocalModelSync adds late-arriving local models once and does not resurrect user-deleted profiles', () => {
		const legacySettings = {
			'transcription.selectedTranscriptionService': 'speaches' as const,
			'transcription.speaches.baseUrl': 'http://127.0.0.1:8178',
			'transcription.speaches.modelId': 'qwen3-asr-1.7b',
			'transcription.speaches.apiKey': '',
			'transcription.openai.model': 'gpt-4o-mini-transcribe',
			'transcription.groq.model': 'whisper-large-v3-turbo',
			'transcription.deepgram.model': 'nova-3',
			'transcription.mistral.model': 'voxtral-mini-latest',
			'transcription.elevenlabs.model': 'scribe_v1',
			'transcription.parakeet.modelPath': '',
			'transcription.whispercpp.modelPath': '',
			'transcription.moonshine.modelPath': '',
			'apiKeys.openai': '',
			'apiKeys.groq': '',
			'apiKeys.deepgram': '',
			'apiKeys.mistral': '',
			'apiKeys.elevenlabs': '',
			'apiEndpoints.openai': '',
			'apiEndpoints.groq': '',
		} as Settings;

		// First migration ran before desktopRpc.asr.status populated availableLocalModels.
		const initial = planTranscriptionProfileMigration({
			settings: legacySettings,
			existingRegistry: createEmptyTranscriptionProfileRegistry(),
			availableLocalModels: [],
		});
		expect(initial.registry.profiles).toHaveLength(1);

		// Late-arriving ASR status reports Cohere 2.0 on disk -> synced once.
		const synced = planLocalModelSync({
			existingRegistry: initial.registry,
			availableLocalModels: [
				'Qwen3-ASR-1.7B-Q8_0.gguf',
				'cohere-transcribe-2.0-Q8_0.gguf',
			],
		});
		expect(synced.changed).toBe(true);
		expect(synced.registry.profiles).toHaveLength(2);
		const cohereProfile = synced.registry.profiles.find(
			(p) => p.modelId === 'cohere-transcribe-2.0',
		);
		expect(cohereProfile).toBeDefined();

		// User deletes the auto-seeded Cohere profile -> subsequent sync must NOT resurrect it.
		const afterDelete = transcriptionProfileMutations.deleteProfile(
			synced.registry,
			cohereProfile!.id,
		);
		const resync = planLocalModelSync({
			existingRegistry: afterDelete,
			availableLocalModels: [
				'Qwen3-ASR-1.7B-Q8_0.gguf',
				'cohere-transcribe-2.0-Q8_0.gguf',
			],
		});
		expect(resync.changed).toBe(false);
		expect(resync.registry.profiles).toHaveLength(1);
	});

	test('buildClearSettingsPatchForProfile clears credentials when deleting the last profile', () => {
		const groq = createProfileFromPreset(
			getTranscriptionPreset('groq-whisper')!,
			[],
		);
		groq.apiKey = 'gsk_secret';
		groq.baseUrl = 'https://proxy.example.com';

		const patch = buildClearSettingsPatchForProfile(groq);
		expect(patch['apiKeys.groq']).toBe('');
		expect(patch['apiEndpoints.groq']).toBe('');

		const speaches = createProfileFromPreset(
			getTranscriptionPreset('remote-speaches')!,
			[],
		);
		speaches.baseUrl = 'http://192.168.1.9:8178';
		speaches.apiKey = 'tok';
		const speachesPatch = buildClearSettingsPatchForProfile(speaches);
		expect(speachesPatch['transcription.speaches.baseUrl']).toBe('');
		expect(speachesPatch['transcription.speaches.apiKey']).toBe('');
	});

	test('testTranscriptionProfileConnection probes normalized Groq/OpenAI custom URLs without API key and honors AbortSignal', async () => {
		const seenUrls: string[] = [];
		const mockFetch = async (input: string | URL | Request) => {
			seenUrls.push(String(input));
			return new Response(JSON.stringify({ data: [] }), { status: 200 });
		};

		const groqProxy = createProfileFromPreset(
			getTranscriptionPreset('groq-whisper')!,
			[],
		);
		groqProxy.baseUrl = 'https://groq-proxy.local/openai/v1/';
		groqProxy.apiKey = '';
		const groqRes = await testTranscriptionProfileConnection(groqProxy, {
			fetch: mockFetch,
		});
		expect(groqRes.ok).toBe(true);

		const openaiProxy = createProfileFromPreset(
			getTranscriptionPreset('openai-whisper')!,
			[],
		);
		openaiProxy.baseUrl = 'https://openai-proxy.local/';
		openaiProxy.apiKey = '';
		const openaiRes = await testTranscriptionProfileConnection(openaiProxy, {
			fetch: mockFetch,
		});
		expect(openaiRes.ok).toBe(true);

		expect(seenUrls).toEqual([
			'https://groq-proxy.local/openai/v1/models',
			'https://openai-proxy.local/v1/models',
		]);

		const controller = new AbortController();
		controller.abort();
		const abortedRes = await testTranscriptionProfileConnection(openaiProxy, {
			signal: controller.signal,
			fetch: async (_input, init) => {
				if (init?.signal?.aborted) {
					throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
				}
				return new Response('ok', { status: 200 });
			},
		});
		expect(abortedRes.ok).toBe(false);
	});

	test('resolveModelLedHealth maps healthy running/configured models to ready and missing/stopped/unconfigured to missing', () => {
		// Desktop local Speaches: running with loaded model -> ready (green)
		expect(
			resolveModelLedHealth({
				isDesktop: true,
				isLocalSpeaches: true,
				isConfigured: true,
				selectedModelId: 'qwen3-asr-1.7b',
				asrStatus: {
					state: 'running',
					loadedModel: 'Qwen3-ASR-1.7B-Q8_0.gguf',
					availableModels: ['Qwen3-ASR-1.7B-Q8_0.gguf'],
				},
			}),
		).toBe('ready');

		// Desktop local Speaches: running in standby with selected model on disk -> ready (green)
		expect(
			resolveModelLedHealth({
				isDesktop: true,
				isLocalSpeaches: true,
				isConfigured: true,
				selectedModelId: 'qwen3-asr-1.7b',
				asrStatus: {
					state: 'running',
					loadedModel: null,
					availableModels: ['Qwen3-ASR-1.7B-Q8_0.gguf'],
				},
			}),
		).toBe('ready');

		// Desktop local Speaches: selected model missing on disk -> missing (red)
		expect(
			resolveModelLedHealth({
				isDesktop: true,
				isLocalSpeaches: true,
				isConfigured: true,
				selectedModelId: 'cohere-transcribe-2.0',
				asrStatus: {
					state: 'running',
					loadedModel: null,
					availableModels: ['Qwen3-ASR-1.7B-Q8_0.gguf'],
				},
			}),
		).toBe('missing');

		// Desktop local Speaches: stopped / error / empty models -> missing (red)
		expect(
			resolveModelLedHealth({
				isDesktop: true,
				isLocalSpeaches: true,
				isConfigured: true,
				selectedModelId: 'qwen3-asr-1.7b',
				asrStatus: {
					state: 'stopped',
					loadedModel: null,
					availableModels: ['Qwen3-ASR-1.7B-Q8_0.gguf'],
				},
			}),
		).toBe('missing');
		expect(
			resolveModelLedHealth({
				isDesktop: true,
				isLocalSpeaches: true,
				isConfigured: true,
				selectedModelId: 'qwen3-asr-1.7b',
				asrStatus: {
					state: 'running',
					loadedModel: null,
					availableModels: [],
				},
			}),
		).toBe('missing');

		// Cloud / offline services follow configuration status
		expect(
			resolveModelLedHealth({
				isDesktop: true,
				isLocalSpeaches: false,
				isConfigured: true,
			}),
		).toBe('ready');
		expect(
			resolveModelLedHealth({
				isDesktop: true,
				isLocalSpeaches: false,
				isConfigured: false,
			}),
		).toBe('missing');
	});
});
