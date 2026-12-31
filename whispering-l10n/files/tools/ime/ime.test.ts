import { afterEach, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import matter from 'gray-matter';
import {
	defaultStore,
	newEntry,
} from '../../src/lib/services/isomorphic/dictionary/schema';
import {
	datasetEntriesToBenchItems,
	evaluateGoldenAssertions,
	goldenCasesToBenchItems,
	hasGoldenAssertions,
	loadGoldenJsonl,
	runDeterministicBench,
	runLlmBench,
	stripLeadingThinkBlock,
} from './bench';
import { parseArgs } from './cli';
import {
	computeDatasetStats,
	joinDataset,
	loadDictionaryFromFileReadOnly,
	loadDictionaryReadOnly,
	loadTransformations,
	toGoldenTemplates,
} from './data';
import {
	assertPathOutsideDataDir,
	detectWindowsProcesses,
	GuardrailError,
	isPathInsideDir,
	loadBenchEnv,
	rawLoopbackHttpRequest,
} from './env';
import {
	isLexiconLearnFailure,
	lexiconAudit,
	lexiconDiagnose,
	lexiconLearn,
	lexiconList,
} from './lexicon';
import {
	DEFAULT_HEADLESS_POLISH_PROFILE,
	evaluatePostLlmOutput,
	resolveHeadlessSelectedTransformationId,
	simulatePipeline,
} from './pipeline';
import {
	applySyncPrompts,
	filesHaveEquivalentContent,
	hasCrlfBytes,
	parseRepoPromptsMarkdown,
	renderDynamicFencedBlock,
	updateTransformationSystemPromptSurgically,
} from './sync';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ime-cli-test-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// ignore Windows temp cleanup races
		}
	}
});

function createSyntheticDataDir(): {
	root: string;
	dataDir: string;
	recordingsDir: string;
	runsDir: string;
	transformationsDir: string;
	dictionaryDir: string;
} {
	const root = makeTempDir('ime-sandbox-');
	const dataDir = join(root, 'data');
	const recordingsDir = join(dataDir, 'recordings');
	const runsDir = join(dataDir, 'transformation-runs');
	const transformationsDir = join(dataDir, 'transformations');
	const dictionaryDir = join(dataDir, 'dictionary');
	mkdirSync(recordingsDir, { recursive: true });
	mkdirSync(runsDir, { recursive: true });
	mkdirSync(transformationsDir, { recursive: true });
	mkdirSync(dictionaryDir, { recursive: true });

	// 1. Recording with completed transformation run (raw != preFixed!)
	writeFileSync(
		join(recordingsDir, 'rec-1.md'),
		matter.stringify('嗯那个我今天在测微斯普林和 Opus 五点六', {
			id: 'rec-1',
			title: '',
			subtitle: '',
			timestamp: '2026-12-30T10:00:00.000Z',
			createdAt: '2026-12-30T10:00:00.000Z',
			updatedAt: '2026-12-30T10:00:01.000Z',
			transcriptionStatus: 'DONE',
			activeApp: 'Code.exe',
			appTier: 'coding_terminal',
			windowTitle: 'router.ts - voice-ime - Visual Studio Code',
		}),
		'utf8',
	);
	writeFileSync(join(recordingsDir, 'rec-1.wav'), Buffer.from('RIFF0000WAVE'));

	writeFileSync(
		join(runsDir, 'run-1.md'),
		matter.stringify('', {
			id: 'run-1',
			transformationId: 'ds-dev-ai',
			recordingId: 'rec-1',
			input: '嗯那个我今天在测Whispering和 Opus 5.6',
			startedAt: '2026-12-30T10:00:01.000Z',
			completedAt: '2026-12-30T10:00:02.200Z',
			status: 'completed',
			stepRuns: [],
			output: '我今天在测 Whispering 和 Opus 5.6',
		}),
		'utf8',
	);

	// 2. Short clean recording with NO run on disk (simulates skip_llm)
	writeFileSync(
		join(recordingsDir, 'rec-2.md'),
		matter.stringify('好的收到。', {
			id: 'rec-2',
			title: '',
			subtitle: '',
			timestamp: '2026-12-30T10:05:00.000Z',
			createdAt: '2026-12-30T10:05:00.000Z',
			updatedAt: '2026-12-30T10:05:00.500Z',
			transcriptionStatus: 'DONE',
			activeApp: 'WeChat.exe',
			appTier: 'chat_social',
		}),
		'utf8',
	);

	// 3. Short recording whose windowTitle triggers a homophone hint (blocks skip_llm!)
	writeFileSync(
		join(recordingsDir, 'rec-3.md'),
		matter.stringify('看数据标住', {
			id: 'rec-3',
			title: '',
			subtitle: '',
			timestamp: '2026-12-30T10:06:00.000Z',
			createdAt: '2026-12-30T10:06:00.000Z',
			updatedAt: '2026-12-30T10:06:00.500Z',
			transcriptionStatus: 'DONE',
			activeApp: 'chrome.exe',
			appTier: 'browser_general',
			windowTitle: '数据标注平台 - Google Chrome',
		}),
		'utf8',
	);

	// V2 transformation file (preserves Custom.model on surgical prompt update!)
	writeFileSync(
		join(transformationsDir, 'ds-default-chat.md'),
		matter.stringify('', {
			id: 'ds-default-chat',
			title: 'Default Chat',
			description: 'Default polish',
			createdAt: '2026-12-18T00:00:00.000Z',
			updatedAt: '2026-12-20T00:00:00.000Z',
			steps: [
				{
					version: 2,
					id: 'step-default-1',
					type: 'prompt_transform',
					'prompt_transform.inference.provider': 'Custom',
					'prompt_transform.inference.provider.OpenAI.model': 'gpt-4o',
					'prompt_transform.inference.provider.Groq.model':
						'llama-3.3-70b-versatile',
					'prompt_transform.inference.provider.Anthropic.model':
						'claude-sonnet-4-0',
					'prompt_transform.inference.provider.Google.model': 'gemini-2.5-flash',
					'prompt_transform.inference.provider.OpenRouter.model':
						'mistralai/mixtral-8x7b',
					'prompt_transform.inference.provider.Custom.model':
						'deepseek-2/deepseek-flash',
					'prompt_transform.inference.provider.Custom.baseUrl': '',
					'prompt_transform.systemPromptTemplate': '旧默认提示词。',
					'prompt_transform.userPromptTemplate': '{{input}}',
					'find_replace.findText': '',
					'find_replace.replaceText': '',
					'find_replace.useRegex': false,
				},
			],
		}),
		'utf8',
	);

	// V3 transformation file with a leading find_replace step
	writeFileSync(
		join(transformationsDir, 'ds-dev-ai.md'),
		matter.stringify('', {
			id: 'ds-dev-ai',
			title: 'Dev AI',
			description: 'Developer polish',
			createdAt: '2026-12-18T00:00:00.000Z',
			updatedAt: '2026-12-20T00:00:00.000Z',
			steps: [
				{
					version: 3,
					id: 'step-pre-fr',
					type: 'find_replace',
					'prompt_transform.modelSource': 'global',
					'prompt_transform.providerId': '',
					'prompt_transform.modelId': '',
					'prompt_transform.systemPromptTemplate': '',
					'prompt_transform.userPromptTemplate': '',
					'find_replace.findText': 'FOO_TOKEN',
					'find_replace.replaceText': 'BAR_TOKEN',
					'find_replace.useRegex': false,
				},
				{
					version: 3,
					id: 'step-dev-1',
					type: 'prompt_transform',
					'prompt_transform.modelSource': 'override',
					'prompt_transform.providerId': 'legacy-openai',
					'prompt_transform.modelId': 'qwen3.7-max',
					'prompt_transform.systemPromptTemplate': '你是开发者语音后处理助手。',
					'prompt_transform.userPromptTemplate': '{{input}}',
					'find_replace.findText': '',
					'find_replace.replaceText': '',
					'find_replace.useRegex': false,
				},
			],
		}),
		'utf8',
	);

	// Dictionary with 1 autoApply rule
	const store = defaultStore();
	store.settings.agentWritebackEnabled = false;
	store.entries.push(
		newEntry({
			term: 'Whispering',
			aliases: ['微斯普林'],
			category: 'product',
			source: 'manual',
			enabled: true,
			pinned: true,
			autoApply: true,
			aliasEvidence: [
				{
					alias: '微斯普林',
					votes: 5,
					userVotes: 5,
					rejections: 0,
					autoApply: true,
					ownerLockedAutoApply: true,
					lastSeenAt: null,
				},
			],
		}),
	);
	writeFileSync(
		join(dictionaryDir, 'hotwords.json'),
		JSON.stringify(store, null, 2),
		'utf8',
	);

	return {
		root,
		dataDir,
		recordingsDir,
		runsDir,
		transformationsDir,
		dictionaryDir,
	};
}

describe('env guardrails & loopback raw TCP', () => {
	test('assertPathOutsideDataDir blocks dataDir & case variants but allows sibling data-bench', () => {
		const root = makeTempDir('ime-guard-');
		const dataDir = join(root, 'data');
		const sibling = join(root, 'data-bench');
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(sibling, { recursive: true });

		expect(() => assertPathOutsideDataDir(dataDir, dataDir)).toThrow(
			GuardrailError,
		);
		expect(() =>
			assertPathOutsideDataDir(join(dataDir, 'sub', 'out.json'), dataDir),
		).toThrow(GuardrailError);
		if (process.platform === 'win32') {
			expect(
				isPathInsideDir(join(root, 'DATA', 'out.json'), dataDir),
			).toBe(true);
		}
		expect(() =>
			assertPathOutsideDataDir(join(sibling, 'out.json'), dataDir),
		).not.toThrow();
	});

	test('rawLoopbackHttpRequest bypasses HTTP_PROXY and sends strict HTTP/1.1', async () => {
		let receivedRaw = '';
		const server = createServer((socket) => {
			socket.on('data', (chunk) => {
				receivedRaw += chunk.toString('utf8');
				if (receivedRaw.includes('\r\n\r\n')) {
					const body = JSON.stringify({ ok: true, bridgeReady: true });
					socket.end(
						`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
					);
				}
			});
		});

		await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
		const addr = server.address();
		const port = typeof addr === 'object' && addr ? addr.port : 0;

		const prevProxy = process.env.HTTP_PROXY;
		process.env.HTTP_PROXY = 'http://127.0.0.1:1';
		try {
			const resp = await rawLoopbackHttpRequest({
				port,
				method: 'POST',
				path: '/v1/lexicon/learn',
				headers: {
					'Content-Type': 'application/json',
					Origin: 'https://evil.example', // must be stripped!
				},
				body: JSON.stringify({ wrong: '微斯普林', right: 'Whispering' }),
			});
			expect(resp.statusCode).toBe(200);
			expect(JSON.parse(resp.body)).toEqual({ ok: true, bridgeReady: true });
			expect(receivedRaw).toContain(`Host: 127.0.0.1:${port}`);
			expect(receivedRaw).toContain('Content-Length:');
			expect(receivedRaw.toLowerCase()).not.toContain('origin:');
			expect(receivedRaw.toLowerCase()).not.toContain('transfer-encoding');
		} finally {
			if (prevProxy === undefined) delete process.env.HTTP_PROXY;
			else process.env.HTTP_PROXY = prevProxy;
			server.close();
		}
	});

	test('detectWindowsProcesses runs quickly without throwing', () => {
		const res = detectWindowsProcesses('nonexistent_dummy_process_xyz.exe');
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.pids).toEqual([]);
		}
	});

	test('rawLoopbackHttpRequest rejects truncated body when Content-Length is not met', async () => {
		const server = createServer((socket) => {
			socket.on('data', () => {
				socket.end(
					'HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nshort',
				);
			});
		});
		await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
		const addr = server.address();
		const port = typeof addr === 'object' && addr ? addr.port : 0;
		try {
			await expect(
				rawLoopbackHttpRequest({ port, method: 'GET', path: '/health' }),
			).rejects.toThrow(/Truncated HTTP response/);
		} finally {
			server.close();
		}
	});

	test('parseArgs rejects unknown flags and missing values for value flags', () => {
		expect(() => parseArgs(['bench', '--promtp-file', 'x.md'])).toThrow(
			/Unknown option "--promtp-file"/,
		);
		expect(() => parseArgs(['dataset', 'export', '--out', '--json'])).toThrow(
			/requires a value/,
		);
		expect(() => parseArgs(['doctor', '--json=true'])).toThrow(
			/does not take a value/,
		);
		const ok = parseArgs(['dataset', 'export', '--out', 'a.jsonl', '--json']);
		expect(ok.flags.get('out')).toBe('a.jsonl');
		expect(ok.flags.get('json')).toBe(true);
	});
});

describe('dataset & pipeline simulation fidelity', () => {
	test('joins recordings with runs, marks skip_llm none_on_disk, and exports golden templates', () => {
		const env = createSyntheticDataDir();
		const joined = joinDataset({
			recordingsDir: env.recordingsDir,
			runsDir: env.runsDir,
		});
		expect(joined.totalRecordings).toBe(3);
		expect(joined.totalRuns).toBe(1);

		const rec1 = joined.entries.find((e) => e.id === 'rec-1')!;
		expect(rec1.hasAudio).toBe(true);
		expect(rec1.runStatus).toBe('completed');
		expect(rec1.latestRun?.latencyMs).toBe(1200);

		const rec2 = joined.entries.find((e) => e.id === 'rec-2')!;
		expect(rec2.runStatus).toBe('none_on_disk');
		expect(rec2.runStatusNote).toContain('skip_llm');

		const stats = computeDatasetStats(joined.entries, joined.totalRuns, 2);
		expect(stats.withCompletedRun).toBe(1);
		expect(stats.withoutRunOnDisk).toBe(2);
		expect(stats.withAudioFiles).toBe(1);

		const templates = toGoldenTemplates(joined.entries);
		expect(templates).toHaveLength(3);
		expect(templates[0]?.mustPreserve).toEqual([]);
	});

	test('headless selectedTransformationId never silently defaults to null', () => {
		const ids = new Set(['ds-default-chat', 'ds-dev-ai']);
		expect(resolveHeadlessSelectedTransformationId(ids)).toBe('ds-default-chat');
		expect(resolveHeadlessSelectedTransformationId(ids, 'none')).toBeNull();
		expect(resolveHeadlessSelectedTransformationId(ids, undefined, 'ds-dev-ai')).toBe(
			'ds-dev-ai',
		);
	});

	test('pipeline starts from rawText, applies autoApply + version norm + windowTitle homophone hints + pre-step find_replace', async () => {
		const env = createSyntheticDataDir();
		const { store } = await loadDictionaryReadOnly(env.dictionaryDir);
		const { items } = loadTransformations(env.transformationsDir);
		const transMap = new Map(items.map((i) => [i.id, i.transformation]));

		// rec-1: autoApply + normalizeSpokenVersions + coding_terminal -> ds-dev-ai + pre-step find_replace
		const sim1 = await simulatePipeline({
			rawText: '嗯那个我今天在测微斯普林和 Opus 五点六 FOO_TOKEN',
			appTier: 'coding_terminal',
			windowTitle: 'router.ts - voice-ime',
			store,
			transformations: transMap,
			profile: DEFAULT_HEADLESS_POLISH_PROFILE,
		});
		expect(sim1.autoApply.appliedRules).toHaveLength(1);
		expect(sim1.preFixed).toContain('Whispering');
		expect(sim1.preFixed).toContain('Opus 5.6');
		expect(sim1.effectiveTransformationId).toBe('ds-dev-ai');
		expect(sim1.primaryStepInput).toContain('BAR_TOKEN');
		expect(sim1.renderedPrompt?.systemPrompt).toContain('Whispering');
		expect(sim1.renderedPrompt?.userPrompt).toContain('<transcript>');

		// rec-2: clean short sentence -> skip_llm
		const sim2 = await simulatePipeline({
			rawText: '好的收到。',
			appTier: 'chat_social',
			store,
			transformations: transMap,
			profile: DEFAULT_HEADLESS_POLISH_PROFILE,
		});
		expect(sim2.analysis.level).toBe('skip_llm');
		expect(sim2.skippedLlm).toBe(true);
		expect(sim2.inferredSkipLlmText).toBe('好的收到'); // casual strips trailing 。

		// rec-3: short utterance with persisted windowTitle containing '数据标注' -> homophone hint blocks skip_llm!
		const sim3 = await simulatePipeline({
			rawText: '看数据标住',
			appTier: 'browser_general',
			windowTitle: '数据标注平台 - Google Chrome',
			store,
			transformations: transMap,
			profile: DEFAULT_HEADLESS_POLISH_PROFILE,
		});
		expect(sim3.context.homophoneHints.length).toBeGreaterThan(0);
		expect(sim3.hasDictOrCtxCandidate).toBe(true);
		expect(sim3.analysis.level).not.toBe('skip_llm');

		// Post-LLM guard uses preFixed as spoken denominator and strips XML/casual period
		const post = evaluatePostLlmOutput({
			simulation: sim1,
			rawLlmOutput: '<output>我今天在测 Whispering 和 Opus 5.6 BAR_TOKEN。</output>',
		});
		expect(post.guardDecision?.action).toBe('accept');
		expect(post.finalSavedText).toBe('我今天在测 Whispering 和 Opus 5.6 BAR_TOKEN');
	});

	test('read-only dictionary adapter never writes .corrupt files inside dataDir', async () => {
		const env = createSyntheticDataDir();
		writeFileSync(join(env.dictionaryDir, 'hotwords.json'), '{broken json', 'utf8');
		const loaded = await loadDictionaryReadOnly(env.dictionaryDir);
		expect(loaded.warnings.length).toBeGreaterThan(0);
		const files = await Array.fromAsync(
			new Bun.Glob('*').scan({ cwd: env.dictionaryDir }),
		);
		expect(files.some((f) => f.includes('.corrupt'))).toBe(false);
	});
});

describe('lexicon diagnostics & safe dual-channel learn', () => {
	test('diagnose, list, and audit candidate blast radius across recordings', async () => {
		const env = createSyntheticDataDir();
		const list = await lexiconList(env.dictionaryDir);
		expect(list.enabledEntries).toBe(1);
		expect(list.entries[0]?.inAsrVocab).toBe(true);

		const diag = await lexiconDiagnose(env.dictionaryDir, {
			wrong: '迪普西克',
			right: 'DeepSeek',
		});
		expect(diag.explicitClassification.accepted).toBe(true);
		expect(diag.afterSimulatedLearn.recalledInPrompt).toBe(true);
		expect(diag.afterSimulatedLearn.includedInAsrVocabulary).toBe(true);

		const joined = joinDataset({
			recordingsDir: env.recordingsDir,
			runsDir: env.runsDir,
		});
		const audit = await lexiconAudit(env.dictionaryDir, joined.entries, {
			wrong: '数据标住',
			right: '数据标注',
		});
		expect(audit.candidateBlastRadius?.hitCount).toBe(1);
		expect(audit.candidateBlastRadius?.hits[0]?.recordingId).toBe('rec-3');
	});

	test('lexiconLearn REFUSES offline disk write when whispering.exe is running and 8179 is down', async () => {
		const env = createSyntheticDataDir();
		await expect(
			lexiconLearn(
				env.dictionaryDir,
				{ wrong: '迪普西克', right: 'DeepSeek' },
				{
					loopbackRequest: async () => {
						throw new Error('ECONNREFUSED');
					},
					detectProcesses: () => ({ ok: true, pids: [12345] }),
				},
			),
		).rejects.toThrow(GuardrailError);
	});

	test('lexiconLearn REFUSES offline disk write when process detection fails (fail-closed)', async () => {
		const env = createSyntheticDataDir();
		await expect(
			lexiconLearn(
				env.dictionaryDir,
				{ wrong: '迪普西克', right: 'DeepSeek' },
				{
					loopbackRequest: async () => {
						throw new Error('ECONNREFUSED');
					},
					detectProcesses: () => ({ ok: false, error: 'FFI unavailable' }),
				},
			),
		).rejects.toThrow(GuardrailError);
	});

	test('lexiconLearn writes atomically offline ONLY when whispering.exe is stopped', async () => {
		const env = createSyntheticDataDir();
		const outcome = await lexiconLearn(
			env.dictionaryDir,
			{ wrong: '迪普西克', right: 'DeepSeek', category: 'product' },
			{
				loopbackRequest: async () => {
					throw new Error('ECONNREFUSED');
				},
				detectProcesses: () => ({ ok: true, pids: [] }),
			},
		);
		expect(outcome.channel).toBe('offline_disk');
		const reloaded = await loadDictionaryReadOnly(env.dictionaryDir);
		expect(reloaded.store.entries.some((e) => e.term === 'DeepSeek')).toBe(true);
	});

	test('lexiconLearn prefers 8179 HTTP bridge when ready and sends Bearer token', async () => {
		const env = createSyntheticDataDir();
		const storePath = join(env.dictionaryDir, 'hotwords.json');
		const rawStore = JSON.parse(readFileSync(storePath, 'utf8'));
		rawStore.settings.agentWritebackEnabled = true;
		rawStore.settings.agentWritebackToken = 'local-test-token-123';
		writeFileSync(storePath, JSON.stringify(rawStore, null, 2), 'utf8');

		let capturedAuth = '';
		const outcome = await lexiconLearn(
			env.dictionaryDir,
			{ wrong: '迪普西克', right: 'DeepSeek' },
			{
				loopbackRequest: async (req) => {
					capturedAuth = req.headers?.Authorization ?? '';
					if (req.path === '/v1/lexicon/health') {
						return {
							statusCode: 200,
							headers: {},
							body: JSON.stringify({ ok: true, bridgeReady: true }),
						};
					}
					return {
						statusCode: 200,
						headers: {},
						body: JSON.stringify({ ok: true, status: 'learned' }),
					};
				},
				detectProcesses: () => ({ ok: true, pids: [9999] }),
			},
		);
		expect(outcome.channel).toBe('http_8179');
		expect(capturedAuth).toBe('Bearer local-test-token-123');
		expect(isLexiconLearnFailure(outcome)).toBe(false);
		expect(
			isLexiconLearnFailure({
				channel: 'http_8179',
				port: 8179,
				httpStatus: 422,
				result: { ok: false, status: 'rejected', reason: 'not_sound_alike' },
			}),
		).toBe(true);
		expect(
			isLexiconLearnFailure({
				channel: 'offline_disk',
				port: 8179,
				result: { ok: false, status: 'disabled_by_owner' },
			}),
		).toBe(true);
	});
});

describe('bench deterministic + cached LLM + golden assertions', () => {
	test('deterministic bench creates baseline & diff outside dataDir', async () => {
		const env = createSyntheticDataDir();
		const outDir = join(env.root, 'bench-out');
		const { store } = await loadDictionaryReadOnly(env.dictionaryDir);
		const { items } = loadTransformations(env.transformationsDir);
		const transMap = new Map(items.map((i) => [i.id, i.transformation]));
		const joined = joinDataset({
			recordingsDir: env.recordingsDir,
			runsDir: env.runsDir,
		});

		const run1 = await runDeterministicBench({
			items: datasetEntriesToBenchItems(joined.entries),
			store,
			transformations: transMap,
			profile: DEFAULT_HEADLESS_POLISH_PROFILE,
			outDir,
			dataDir: env.dataDir,
		});
		expect(run1.report.caseCount).toBe(3);
		expect(run1.report.historicalGuardSummary.checked).toBe(1);
		expect(run1.report.historicalGuardSummary.accept).toBe(1);
		expect(existsSync(run1.reportPath)).toBe(true);

		const run2 = await runDeterministicBench({
			items: datasetEntriesToBenchItems(joined.entries),
			store,
			transformations: transMap,
			profile: DEFAULT_HEADLESS_POLISH_PROFILE,
			outDir,
			dataDir: env.dataDir,
			baselinePath: run1.reportPath,
		});
		expect(run2.baselineDiffSummary?.levelChanges).toBe(0);
		expect(run2.diffPath && existsSync(run2.diffPath)).toBe(true);
	});

	test('LLM bench strips <think>, caches ONLY HTTP 200 valid outputs, and evaluates Golden assertions', async () => {
		const env = createSyntheticDataDir();
		const outDir = join(env.root, 'bench-out');
		const cacheDir = join(env.root, 'cache');
		const goldenPath = join(env.root, 'golden.jsonl');

		writeFileSync(
			goldenPath,
			`${JSON.stringify({
				id: 'g-1',
				raw: '嗯那个我想今天测试微斯普林和 Opus 五点六然后提交代码',
				tier: 'coding_terminal',
				expectedMode: 'medium',
				mustPreserve: ['Whispering', 'Opus 5.6'],
				mustRemove: ['嗯那个'],
			})}\n`,
			'utf8',
		);

		const goldenCases = loadGoldenJsonl(goldenPath);
		const { store } = await loadDictionaryReadOnly(env.dictionaryDir);
		const { items } = loadTransformations(env.transformationsDir);
		const transMap = new Map(items.map((i) => [i.id, i.transformation]));

		let fetchCalls = 0;
		const mockFetch = async () => {
			fetchCalls++;
			return new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content:
									'<think>reasoning trace</think>我想今天测试 Whispering 和 Opus 5.6，然后提交代码。',
							},
						},
					],
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			);
		};

		const envConfig = {
			...loadBenchEnv(join(env.root, 'missing.env')),
			apiKey: 'dummy-bench-key',
			baseUrl: 'https://api.example.test/v1',
			model: 'dummy-model',
		};

		const first = await runLlmBench({
			items: goldenCasesToBenchItems(goldenCases),
			store,
			transformations: transMap,
			profile: DEFAULT_HEADLESS_POLISH_PROFILE,
			envConfig,
			outDir,
			cacheDir,
			dataDir: env.dataDir,
			fetchImpl: mockFetch,
		});
		expect(fetchCalls).toBe(1);
		expect(first.report.cacheHits).toBe(0);
		expect(first.report.goldenSummary.passed).toBe(1);
		expect(first.report.cases[0]?.finalSavedText).toBe(
			'我想今天测试 Whispering 和 Opus 5.6，然后提交代码',
		);

		// Second run hits cache -> 0 network fetches!
		const second = await runLlmBench({
			items: goldenCasesToBenchItems(goldenCases),
			store,
			transformations: transMap,
			profile: DEFAULT_HEADLESS_POLISH_PROFILE,
			envConfig,
			outDir,
			cacheDir,
			dataDir: env.dataDir,
			baselinePath: first.reportPath,
			fetchImpl: mockFetch,
		});
		expect(fetchCalls).toBe(1);
		expect(second.report.cacheHits).toBe(1);
		expect(existsSync(second.diffPath)).toBe(true);

		// Failed HTTP 500 responses must NEVER be cached!
		const errCacheDir = join(env.root, 'err-cache');
		let errCalls = 0;
		const failingFetch = async () => {
			errCalls++;
			return new Response('Internal Server Error', { status: 500 });
		};
		const failed = await runLlmBench({
			items: goldenCasesToBenchItems(goldenCases),
			store,
			transformations: transMap,
			profile: DEFAULT_HEADLESS_POLISH_PROFILE,
			envConfig: { ...envConfig, timeoutMs: 2000 },
			outDir,
			cacheDir: errCacheDir,
			dataDir: env.dataDir,
			fetchImpl: failingFetch,
		});
		expect(failed.report.errorCount).toBe(1);
		expect(errCalls).toBeGreaterThanOrEqual(1);
		const cachedFiles = await Array.fromAsync(
			new Bun.Glob('*.json').scan({ cwd: errCacheDir }),
		);
		expect(cachedFiles).toHaveLength(0);
	});

	test('stripLeadingThinkBlock and evaluateGoldenAssertions handle edge cases', () => {
		expect(stripLeadingThinkBlock('<think>a</think>\nhello')).toBe('hello');
		expect(stripLeadingThinkBlock('<think>only</think>')).toBe(
			'<think>only</think>',
		);
		const check = evaluateGoldenAssertions({
			output: '嗯，测试 Whispering',
			actualMode: 'light',
			golden: {
				id: 'x',
				raw: 'x',
				expectedMode: 'medium',
				mustPreserve: ['Whispering', 'MissingTerm'],
				mustRemove: ['嗯'],
			},
		});
		expect(check.passed).toBe(false);
		expect(check.expectedModeOk).toBe(false);
		expect(check.missingPreserve).toEqual(['MissingTerm']);
		expect(check.remainingRemove).toEqual(['嗯']);

		// Blank golden template must NOT inflate totalWithAssertions
		expect(
			hasGoldenAssertions({
				id: 'blank',
				raw: 'hello',
				expectedMode: null,
				mustPreserve: [],
				mustRemove: [],
			}),
		).toBe(false);
		expect(
			hasGoldenAssertions({
				id: 'preserve-only',
				raw: 'hello',
				expectedMode: null,
				mustPreserve: ['Whispering'],
				mustRemove: [],
			}),
		).toBe(true);

		// GoldenCase preserves inlineEditContext for inline_replace benchmarks
		const inlineItems = goldenCasesToBenchItems([
			{
				id: 'inline-1',
				raw: '新的短语',
				inlineEditContext: {
					before: '前面是',
					selected: '旧短语',
					after: '后面是',
				},
			},
		]);
		expect(inlineItems[0]?.inlineEditContext?.selected).toBe('旧短语');
	});

	test('loadDictionaryFromFileReadOnly reads custom filename without touching disk', async () => {
		const root = makeTempDir('ime-custom-hw-');
		const customPath = join(root, 'experiment-hotwords.json');
		const store = defaultStore();
		store.entries.push(newEntry({ term: 'CustomBenchTerm', source: 'manual' }));
		writeFileSync(customPath, JSON.stringify(store), 'utf8');
		const loaded = await loadDictionaryFromFileReadOnly(customPath);
		expect(loaded.store.entries.some((e) => e.term === 'CustomBenchTerm')).toBe(
			true,
		);
	});
});

describe('sync prompts surgical V2/V3 preservation & dynamic fences', () => {
	test('surgical prompt update preserves V2 Custom.model and V3 override fields intact', () => {
		const env = createSyntheticDataDir();
		const v2Path = join(env.transformationsDir, 'ds-default-chat.md');
		const v3Path = join(env.transformationsDir, 'ds-dev-ai.md');

		const resV2 = updateTransformationSystemPromptSurgically({
			filePath: v2Path,
			newSystemPrompt: '全新默认提示词\n保留全部原意。',
			dryRun: false,
		});
		expect(resV2.changed).toBe(true);

		const parsedV2 = matter(readFileSync(v2Path, 'utf8'));
		const stepV2 = (parsedV2.data.steps as Record<string, unknown>[])[0]!;
		expect(stepV2.version).toBe(2);
		expect(stepV2['prompt_transform.inference.provider']).toBe('Custom');
		expect(stepV2['prompt_transform.inference.provider.Custom.model']).toBe(
			'deepseek-2/deepseek-flash',
		);
		expect(stepV2['prompt_transform.systemPromptTemplate']).toBe(
			'全新默认提示词\n保留全部原意。',
		);

		const resV3 = updateTransformationSystemPromptSurgically({
			filePath: v3Path,
			newSystemPrompt: '全新开发提示词。',
			dryRun: false,
		});
		expect(resV3.changed).toBe(true);
		const parsedV3 = matter(readFileSync(v3Path, 'utf8'));
		const stepsV3 = parsedV3.data.steps as Record<string, unknown>[];
		expect(stepsV3[0]?.type).toBe('find_replace');
		expect(stepsV3[1]?.['prompt_transform.modelId']).toBe('qwen3.7-max');
		expect(stepsV3[1]?.['prompt_transform.systemPromptTemplate']).toBe(
			'全新开发提示词。',
		);
	});

	test('dynamic backtick fences round-trip prompts containing triple backticks & preserve CRLF', () => {
		const env = createSyntheticDataDir();
		const repoRoot = join(env.root, 'repo');
		mkdirSync(join(repoRoot, 'prompts'), { recursive: true });
		const repoPromptsPath = join(repoRoot, 'prompts', 'deepseek-prompts.md');
		const initialMd =
			'# Prompts\r\n\r\n## 1. Chat — `ds-default-chat.md`\r\n```text\r\n旧默认提示词。\r\n```\r\n';
		writeFileSync(repoPromptsPath, initialMd, 'utf8');

		// Put triple backticks inside data/transformations/ds-default-chat.md
		const trickyPrompt = '规则：\n不要输出 ```json\n{}\n``` 围栏。';
		updateTransformationSystemPromptSurgically({
			filePath: join(env.transformationsDir, 'ds-default-chat.md'),
			newSystemPrompt: trickyPrompt,
			dryRun: false,
		});

		const syncRes = applySyncPrompts({
			voiceImeRoot: repoRoot,
			transformationsDir: env.transformationsDir,
			from: 'data',
			target: 'ds-default-chat',
			dryRun: false,
		});
		expect(syncRes.updated[0]?.changed).toBe(true);

		const updatedBuf = readFileSync(repoPromptsPath);
		expect(hasCrlfBytes(updatedBuf)).toBe(true); // preserved original CRLF!
		const updatedText = updatedBuf.toString('utf8');
		expect(updatedText).toContain('````text\r\n');

		// Reparsing must recover exact trickyPrompt without truncating on inner ```!
		const reparsed = parseRepoPromptsMarkdown(updatedText);
		expect(reparsed.get('ds-default-chat')?.prompt).toBe(trickyPrompt);
		expect(renderDynamicFencedBlock('plain', '\n')).toStartWith('```text\n');
	});

	test('sync prompts --from file updates BOTH data and repo prompts keeping zero drift', () => {
		const env = createSyntheticDataDir();
		const repoRoot = join(env.root, 'repo-file');
		mkdirSync(join(repoRoot, 'prompts'), { recursive: true });
		const repoPromptsPath = join(repoRoot, 'prompts', 'deepseek-prompts.md');
		writeFileSync(
			repoPromptsPath,
			'# Prompts\n\n## 1. Default — `ds-default-chat.md`\n```text\n旧默认提示词。\n```\n',
			'utf8',
		);
		const candPath = join(env.root, 'candidate.md');
		writeFileSync(candPath, '来自候选文件的新提示词。', 'utf8');

		const res = applySyncPrompts({
			voiceImeRoot: repoRoot,
			transformationsDir: env.transformationsDir,
			from: 'file',
			target: 'ds-default-chat',
			fromFile: candPath,
			dryRun: false,
		});
		expect(res.direction).toContain('data + repo');
		expect(res.updated[0]?.changed).toBe(true);

		const reparsed = parseRepoPromptsMarkdown(
			readFileSync(repoPromptsPath, 'utf8'),
		);
		expect(reparsed.get('ds-default-chat')?.prompt).toBe(
			'来自候选文件的新提示词。',
		);
		const parsedData = matter(
			readFileSync(join(env.transformationsDir, 'ds-default-chat.md'), 'utf8'),
		);
		const step0 = (parsedData.data.steps as Record<string, unknown>[])[0]!;
		expect(step0['prompt_transform.systemPromptTemplate']).toBe(
			'来自候选文件的新提示词。',
		);
		expect(step0['prompt_transform.inference.provider.Custom.model']).toBe(
			'deepseek-2/deepseek-flash',
		);
	});

	test('filesHaveEquivalentContent normalizes CRLF/LF for text but stays byte-strict for binary', () => {
		const root = makeTempDir('ime-eol-');
		const lf = join(root, 'a.ts');
		const crlf = join(root, 'b.ts');
		writeFileSync(lf, 'const x = 1;\nconst y = 2;\n', 'utf8');
		writeFileSync(crlf, 'const x = 1;\r\nconst y = 2;\r\n', 'utf8');
		expect(filesHaveEquivalentContent(lf, crlf)).toBe(true);

		const binA = join(root, 'a.bin');
		const binB = join(root, 'b.bin');
		writeFileSync(binA, Buffer.from([0x89, 0x50, 0x00, 0x0d, 0x0a]));
		writeFileSync(binB, Buffer.from([0x89, 0x50, 0x00, 0x0a]));
		expect(filesHaveEquivalentContent(binA, binB)).toBe(false);
	});
});
