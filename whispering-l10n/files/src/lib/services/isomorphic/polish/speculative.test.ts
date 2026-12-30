import { describe, expect, test } from 'bun:test';
import { applyAutoApplyRules } from '../dictionary/autoApply';
import { defaultStore, newEntry } from '../dictionary/schema';
import type { Transformation } from '../db';
import {
	computeSpeculationKey,
	createSpeculativePolishCoordinator,
	isRateLimitErrorMessage,
	MAX_SPECULATIONS_PER_RECORDING,
	RATE_LIMIT_COOLDOWN_MS,
	type SpeculativeExecutionResult,
	type SpeculativeExecutionSuccess,
	type SpeculationKeyInput,
} from './speculative';

function makeTransformation(
	overrides: Partial<Transformation> = {},
): Transformation {
	return {
		id: 'tf-polish',
		title: 'DeepSeek Polish',
		description: '',
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		steps: [
			{
				id: 'step-1',
				version: 3,
				type: 'prompt_transform',
				'prompt_transform.modelSource': 'override',
				'prompt_transform.providerId': 'card-deepseek',
				'prompt_transform.modelId': 'deepseek-chat',
				'prompt_transform.systemPromptTemplate': 'Polish speech cleanly.',
				'prompt_transform.userPromptTemplate': '{{input}}',
				'find_replace.findText': '',
				'find_replace.replaceText': '',
				'find_replace.useRegex': false,
			},
		],
		...overrides,
	};
}

function makeKeyInput(
	overrides: Partial<SpeculationKeyInput> = {},
): SpeculationKeyInput {
	return {
		recordingId: 'rec-1',
		transformation: makeTransformation(),
		preFixedText: '测试一下这个功能的具体表现',
		polishLevel: 'light',
		hasSelfCorrection: false,
		punctuationStyle: 'casual',
		halfWidthCasual: false,
		adaptiveEnabled: true,
		outputGuardEnabled: true,
		dictionaryVersion: '2026-01-01T00:00:00.000Z:12:true',
		context: {
			activeApp: 'Cursor',
			appTier: 'coding_terminal',
			windowTitle: 'speculative.ts - voice-ime',
			inlineEditContext: null,
			screenText: null,
			contextTerms: ['SpeculationKey'],
		},
		homophoneHints: [],
		...overrides,
	};
}

function makeSuccess(output = '测试一下这个功能的具体表现'): SpeculativeExecutionSuccess {
	return {
		status: 'completed',
		output,
		stepResults: [
			{
				stepId: 'step-1',
				input: '测试一下这个功能的具体表现',
				output,
			},
		],
		fellBackRaw: false,
		injectedHotwordIds: ['hw-1'],
		startedAt: '2026-01-01T00:00:00.000Z',
		completedAt: '2026-01-01T00:00:00.400Z',
	};
}

describe('computeSpeculationKey', () => {
	test('changes on any transcript, context, UIA, OCR, homophone, dictionary, or step delta', () => {
		const base = computeSpeculationKey(makeKeyInput());
		expect(base).toBe(computeSpeculationKey(makeKeyInput()));

		// Extra spoken word
		expect(
			computeSpeculationKey(
				makeKeyInput({ preFixedText: '测试一下这个功能的具体表现吧' }),
			),
		).not.toBe(base);

		// Late OCR arrived before stop
		expect(
			computeSpeculationKey(
				makeKeyInput({
					context: {
						...makeKeyInput().context!,
						screenText: 'SpeculativePolishCoordinator',
					},
				}),
			),
		).not.toBe(base);

		// Late UIA caret context arrived before stop
		expect(
			computeSpeculationKey(
				makeKeyInput({
					context: {
						...makeKeyInput().context!,
						inlineEditContext: {
							before: 'prefix ',
							selected: 'old',
							after: ' suffix',
							isInlineEdit: true,
							source: 'uia_text_pattern2',
						},
					},
				}),
			),
		).not.toBe(base);

		// Homophone hints changed
		expect(
			computeSpeculationKey(
				makeKeyInput({
					homophoneHints: [
						{
							span: '具体表现',
							candidate: 'Speculation',
							origin: 'screen_ocr',
							score: 0.9,
						},
					],
				}),
			),
		).not.toBe(base);

		// Transformation step model or providerRegistryDigest changed
		const tf2 = makeTransformation();
		tf2.steps[0]!['prompt_transform.modelId'] = 'deepseek-reasoner';
		expect(
			computeSpeculationKey(makeKeyInput({ transformation: tf2 })),
		).not.toBe(base);
		expect(
			computeSpeculationKey(
				makeKeyInput({ providerRegistryDigest: 'dashscope:qwen3-30b-a3b:off' }),
			),
		).not.toBe(base);

		// Polish level / punctuation / global customBaseUrl / contextTerms[10] / dictionary version changed
		expect(
			computeSpeculationKey(makeKeyInput({ polishLevel: 'medium' })),
		).not.toBe(base);
		expect(
			computeSpeculationKey(makeKeyInput({ punctuationStyle: 'formal' })),
		).not.toBe(base);
		expect(
			computeSpeculationKey(
				makeKeyInput({ customBaseUrl: 'https://api.deepseek.com/v1' }),
			),
		).not.toBe(base);
		expect(
			computeSpeculationKey(
				makeKeyInput({
					context: {
						...makeKeyInput().context!,
						contextTerms: Array.from({ length: 12 }, (_, i) => `Term${i}`),
					},
				}),
			),
		).not.toBe(
			computeSpeculationKey(
				makeKeyInput({
					context: {
						...makeKeyInput().context!,
						contextTerms: Array.from({ length: 12 }, (_, i) =>
							i === 10 ? 'ChangedTerm10' : `Term${i}`,
						),
					},
				}),
			),
		);
		expect(
			computeSpeculationKey(
				makeKeyInput({ dictionaryVersion: '2026-01-02T00:00:00.000Z:13:true' }),
			),
		).not.toBe(base);
	});
});

describe('SpeculativePolishCoordinator', () => {
	test('reuses completed speculation in 0 ms and awaits matching in-flight promise', async () => {
		const coord = createSpeculativePolishCoordinator();
		const key = computeSpeculationKey(makeKeyInput());

		// 1) Completed hit
		coord.beginRecording('rec-1');
		const t1 = coord.canStartQuiet('rec-1');
		expect(t1).not.toBeNull();
		const expected = makeSuccess('润色完成');
		const launched = coord.launch({
			recordingId: 'rec-1',
			expectedGeneration: t1!.generation,
			key,
			run: async () => expected,
		});
		expect(launched).toBe(true);
		await Promise.resolve();
		await Promise.resolve();

		coord.freezeForFinalize('rec-1');
		expect(coord.peekMatchState('rec-1', key)).toBe('completed');
		const hit = await coord.takeSpeculativePolish('rec-1', key);
		expect(hit).toEqual(expected);
		// Consuming is single-shot
		expect(await coord.takeSpeculativePolish('rec-1', key)).toBeNull();

		// 2) In-flight hit awaited cleanly even if a second recording begins concurrently
		const key2 = computeSpeculationKey(makeKeyInput({ recordingId: 'rec-2' }));
		let resolveInflight!: (res: SpeculativeExecutionResult) => void;
		coord.beginRecording('rec-2');
		const t2 = coord.canStartQuiet('rec-2')!;
		coord.launch({
			recordingId: 'rec-2',
			expectedGeneration: t2.generation,
			key: key2,
			run: () =>
				new Promise<SpeculativeExecutionResult>((resolve) => {
					resolveInflight = resolve;
				}),
		});
		coord.freezeForFinalize('rec-2');
		// Start rec-3 while rec-2 is finalizing -> MUST NOT clobber rec-2's frozen task
		coord.beginRecording('rec-3');
		expect(coord.peekMatchState('rec-2', key2)).toBe('inflight');

		const pendingTake = coord.takeSpeculativePolish('rec-2', key2);
		const inflightOut = makeSuccess('飞行中命中');
		resolveInflight(inflightOut);
		expect(await pendingTake).toEqual(inflightOut);
	});

	test('aborts and discards speculation on resume, cancel, key mismatch, and timeout', async () => {
		const coord = createSpeculativePolishCoordinator({ awaitTimeoutMs: 40 });
		const key = computeSpeculationKey(makeKeyInput());

		// 1) Resume cancels active task AND invalidates in-progress async prep tickets
		coord.beginRecording('rec-1');
		const prepTicket = coord.canStartQuiet('rec-1')!;
		let signalAborted = false;
		coord.launch({
			recordingId: 'rec-1',
			expectedGeneration: prepTicket.generation,
			key,
			run: (signal) =>
				new Promise<SpeculativeExecutionResult>((resolve) => {
					signal.addEventListener('abort', () => {
						signalAborted = true;
						resolve({
							status: 'failed',
							error: 'aborted',
							isRateLimit: false,
						});
					});
				}),
		});
		coord.handleResume('rec-1');
		expect(signalAborted).toBe(true);
		// Stale ticket captured before resume cannot launch
		expect(
			coord.launch({
				recordingId: 'rec-1',
				expectedGeneration: prepTicket.generation,
				key,
				run: async () => makeSuccess(),
			}),
		).toBe(false);
		expect(await coord.takeSpeculativePolish('rec-1', key)).toBeNull();

		// 2) Key mismatch on stop aborts & discards
		const keyA = computeSpeculationKey(makeKeyInput({ recordingId: 'rec-a' }));
		const keyB = computeSpeculationKey(
			makeKeyInput({ recordingId: 'rec-a', preFixedText: '多说了半个词' }),
		);
		let mismatchAborted = false;
		coord.beginRecording('rec-a');
		const ta = coord.canStartQuiet('rec-a')!;
		coord.launch({
			recordingId: 'rec-a',
			expectedGeneration: ta.generation,
			key: keyA,
			run: (signal) =>
				new Promise<SpeculativeExecutionResult>((resolve) => {
					signal.addEventListener('abort', () => {
						mismatchAborted = true;
						resolve({ status: 'failed', error: 'aborted', isRateLimit: false });
					});
				}),
		});
		coord.freezeForFinalize('rec-a');
		expect(await coord.takeSpeculativePolish('rec-a', keyB)).toBeNull();
		expect(mismatchAborted).toBe(true);

		// 3) Cancel recording aborts cleanly
		let cancelAborted = false;
		coord.beginRecording('rec-c');
		const tc = coord.canStartQuiet('rec-c')!;
		coord.launch({
			recordingId: 'rec-c',
			expectedGeneration: tc.generation,
			key: computeSpeculationKey(makeKeyInput({ recordingId: 'rec-c' })),
			run: (signal) =>
				new Promise<SpeculativeExecutionResult>(() => {
					signal.addEventListener('abort', () => {
						cancelAborted = true;
					});
				}),
		});
		coord.cancelRecording('rec-c');
		expect(cancelAborted).toBe(true);

		// 4) Stalled in-flight promise falls back after bounded timeout
		const keySlow = computeSpeculationKey(
			makeKeyInput({ recordingId: 'rec-slow' }),
		);
		let slowAborted = false;
		coord.beginRecording('rec-slow');
		const ts = coord.canStartQuiet('rec-slow')!;
		coord.launch({
			recordingId: 'rec-slow',
			expectedGeneration: ts.generation,
			key: keySlow,
			run: (signal) =>
				new Promise<SpeculativeExecutionResult>(() => {
					signal.addEventListener('abort', () => {
						slowAborted = true;
					});
				}),
		});
		coord.freezeForFinalize('rec-slow');
		expect(await coord.takeSpeculativePolish('rec-slow', keySlow)).toBeNull();
		expect(slowAborted).toBe(true);
	});

	test('enforces MAX_SPECULATIONS_PER_RECORDING = 2 and 10-minute HTTP 429 cooldown', async () => {
		let clock = 1_000_000;
		const coord = createSpeculativePolishCoordinator({ now: () => clock });
		expect(MAX_SPECULATIONS_PER_RECORDING).toBe(2);
		expect(RATE_LIMIT_COOLDOWN_MS).toBe(600_000);

		coord.beginRecording('rec-cap');
		for (let i = 1; i <= 2; i++) {
			const ticket = coord.canStartQuiet('rec-cap');
			expect(ticket).not.toBeNull();
			const ok = coord.launch({
				recordingId: 'rec-cap',
				expectedGeneration: ticket!.generation,
				key: `k-${i}`,
				run: async () => makeSuccess(`out-${i}`),
			});
			expect(ok).toBe(true);
			coord.handleResume('rec-cap');
		}
		// 3rd speculation in the same recording MUST be blocked
		expect(coord.getLaunchCountForActiveRecording()).toBe(2);
		expect(coord.canStartQuiet('rec-cap')).toBeNull();

		// HTTP 429 rate-limit detection & 10-minute cooldown
		expect(isRateLimitErrorMessage('429 Too Many Requests')).toBe(true);
		expect(
			isRateLimitErrorMessage('Custom rate limit exceeded. Please try again.'),
		).toBe(true);
		expect(isRateLimitErrorMessage('500 Internal Server Error')).toBe(false);

		coord.beginRecording('rec-429');
		const t429 = coord.canStartQuiet('rec-429')!;
		coord.launch({
			recordingId: 'rec-429',
			expectedGeneration: t429.generation,
			key: 'k-429',
			run: async () => ({
				status: 'failed',
				error: '429 rate limit exceeded',
				isRateLimit: true,
			}),
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(coord.getCooldownRemainingMs()).toBe(RATE_LIMIT_COOLDOWN_MS);
		// New recording during cooldown cannot trigger speculative polish
		coord.beginRecording('rec-during-cooldown');
		expect(coord.canStartQuiet('rec-during-cooldown')).toBeNull();

		// Advance 9m59s -> still cooling down
		clock += RATE_LIMIT_COOLDOWN_MS - 1_000;
		expect(coord.canStartQuiet('rec-during-cooldown')).toBeNull();

		// Advance past 10m -> speculative polish re-enabled cleanly
		clock += 1_000;
		expect(coord.getCooldownRemainingMs()).toBe(0);
		expect(coord.canStartQuiet('rec-during-cooldown')).not.toBeNull();
	});

	test('read-only autoApply preview matches canonical autoApply without mutating store or tracking state', () => {
		const store = defaultStore();
		const entry = newEntry({
			term: 'DeepSeek',
			aliases: ['低普西克'],
			autoApply: true,
			aliasEvidence: [
				{
					alias: '低普西克',
					votes: 6,
					userVotes: 4,
					rejections: 0,
					autoApply: true,
					ownerLockedAutoApply: false,
					lastSeenAt: '2026-01-01T00:00:00.000Z',
				},
			],
		});
		store.entries.push(entry);
		const snapshotBefore = JSON.stringify(store);

		const res = applyAutoApplyRules('我用低普西克写代码', store);
		expect(res.text).toBe('我用DeepSeek写代码');
		expect(JSON.stringify(store)).toBe(snapshotBefore);
		expect(entry.hitCount).toBe(0);
	});
});
