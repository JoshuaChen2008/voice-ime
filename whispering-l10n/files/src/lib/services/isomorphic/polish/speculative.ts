import type { TransformGuardDecision } from '../completion/output-guard';
import type {
	AppContextTier,
	ContextHomophoneHint,
	InlineEditContext,
	PolishLevel,
	PunctuationStyle,
	RecordingContextSnapshot,
} from '../context/types';
import type { Transformation, TransformationStep } from '../db';

export const MAX_SPECULATIONS_PER_RECORDING = 2;
export const RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;
export const DEFAULT_INFLIGHT_AWAIT_TIMEOUT_MS = 12_000;
const MAX_FROZEN_TASKS = 4;
const FROZEN_TASK_TTL_MS = 60_000;

export type SpeculativeStepResult = {
	stepId: string;
	input: string;
	output: string;
};

export type SpeculativeExecutionSuccess = {
	status: 'completed';
	output: string;
	stepResults: SpeculativeStepResult[];
	guardDecision?: TransformGuardDecision;
	fellBackRaw: boolean;
	injectedHotwordIds: string[];
	startedAt: string;
	completedAt: string;
};

export type SpeculativeExecutionFailure = {
	status: 'failed';
	error: string;
	isRateLimit: boolean;
};

export type SpeculativeExecutionResult =
	| SpeculativeExecutionSuccess
	| SpeculativeExecutionFailure;

export type SpeculationKeyInput = {
	recordingId: string;
	transformation: Pick<Transformation, 'id' | 'steps'>;
	preFixedText: string;
	polishLevel: PolishLevel;
	hasSelfCorrection: boolean;
	punctuationStyle: PunctuationStyle;
	halfWidthCasual: boolean;
	adaptiveEnabled: boolean;
	outputGuardEnabled: boolean;
	customBaseUrl?: string | null;
	providerRegistryDigest?: string | null;
	dictionaryVersion?: string | null;
	context?: Pick<
		RecordingContextSnapshot,
		| 'activeApp'
		| 'appTier'
		| 'windowTitle'
		| 'inlineEditContext'
		| 'screenText'
		| 'contextTerms'
	> | null;
	homophoneHints?: readonly ContextHomophoneHint[];
};

export function isRateLimitErrorMessage(message: string): boolean {
	return /\b429\b|rate[_\s-]?limit|too many requests|resource[_\s-]?exhausted/i.test(
		message,
	);
}

function digestStep(step: TransformationStep): unknown {
	if (step.type === 'find_replace') {
		return [
			'fr',
			step.id,
			step['find_replace.findText'],
			step['find_replace.replaceText'],
			step['find_replace.useRegex'],
		];
	}
	const legacy = step._legacyInference
		? [
				step._legacyInference.provider,
				step._legacyInference.model,
				step._legacyInference.stepBaseUrl,
			]
		: null;
	return [
		'pt-v3',
		step.id,
		step['prompt_transform.modelSource'],
		step['prompt_transform.providerId'],
		step['prompt_transform.modelId'],
		legacy,
		step['prompt_transform.systemPromptTemplate'],
		step['prompt_transform.userPromptTemplate'],
	];
}

function normalizeInlineContext(
	inline: InlineEditContext | null | undefined,
): unknown {
	if (!inline) return null;
	return [
		inline.before,
		inline.selected,
		inline.after,
		inline.isInlineEdit,
		inline.source,
	];
}

function normalizeHomophoneHints(
	hints: readonly ContextHomophoneHint[] | undefined,
): unknown {
	if (!hints?.length) return [];
	return hints.map((h) => [h.span, h.candidate, h.origin, h.score]);
}

/**
 * Deterministic request fingerprint for pause-time speculative polish.
 * Any difference in transcript, transformation steps, polish mode, punctuation,
 * dictionary version, or context snapshot (app, title, UIA caret, OCR, hints)
 * yields a different key so stale speculations are never adopted.
 */
export function computeSpeculationKey(input: SpeculationKeyInput): string {
	const ctx = input.context ?? null;
	const appTier: AppContextTier = ctx?.appTier ?? 'unknown';
	return JSON.stringify([
		'spec-v1',
		input.recordingId,
		input.transformation.id,
		input.transformation.steps.map(digestStep),
		input.preFixedText,
		input.polishLevel,
		input.hasSelfCorrection,
		input.punctuationStyle,
		input.halfWidthCasual,
		input.adaptiveEnabled,
		input.outputGuardEnabled,
		input.customBaseUrl?.trim() || null,
		input.providerRegistryDigest ?? null,
		input.dictionaryVersion ?? null,
		ctx?.activeApp ?? null,
		appTier,
		ctx?.windowTitle ?? null,
		normalizeInlineContext(ctx?.inlineEditContext),
		ctx?.screenText ?? null,
		ctx?.contextTerms?.slice(0, 16) ?? [],
		normalizeHomophoneHints(input.homophoneHints),
	]);
}

type InternalSpeculativeTask = {
	recordingId: string;
	key: string;
	generation: number;
	createdAt: number;
	state: 'inflight' | 'completed' | 'failed';
	abortController: AbortController;
	promise: Promise<SpeculativeExecutionResult>;
	result?: SpeculativeExecutionResult;
};

export type SpeculativeCoordinatorOptions = {
	now?: () => number;
	maxSpeculationsPerRecording?: number;
	rateLimitCooldownMs?: number;
	awaitTimeoutMs?: number;
};

export function createSpeculativePolishCoordinator(
	options: SpeculativeCoordinatorOptions = {},
) {
	const now = options.now ?? Date.now;
	const maxPerRecording =
		options.maxSpeculationsPerRecording ?? MAX_SPECULATIONS_PER_RECORDING;
	const cooldownMs = options.rateLimitCooldownMs ?? RATE_LIMIT_COOLDOWN_MS;
	const awaitTimeoutMs =
		options.awaitTimeoutMs ?? DEFAULT_INFLIGHT_AWAIT_TIMEOUT_MS;

	let activeRecordingId: string | null = null;
	let generation = 0;
	let countForRecording = 0;
	let activeTask: InternalSpeculativeTask | null = null;
	let cooldownUntilMs = 0;
	const frozenTasks = new Map<string, InternalSpeculativeTask>();

	function pruneFrozen() {
		const ts = now();
		for (const [id, task] of frozenTasks) {
			if (ts - task.createdAt > FROZEN_TASK_TTL_MS) {
				task.abortController.abort();
				frozenTasks.delete(id);
			}
		}
		while (frozenTasks.size > MAX_FROZEN_TASKS) {
			const oldest = frozenTasks.keys().next().value;
			if (oldest === undefined) break;
			frozenTasks.get(oldest)?.abortController.abort();
			frozenTasks.delete(oldest);
		}
	}

	function abortActiveTask() {
		if (activeTask) {
			activeTask.abortController.abort();
			activeTask = null;
		}
	}

	function isInCooldown(): boolean {
		return now() < cooldownUntilMs;
	}

	function getTaskForRecording(
		recordingId: string,
	): InternalSpeculativeTask | null {
		pruneFrozen();
		const frozen = frozenTasks.get(recordingId);
		if (frozen) return frozen;
		if (activeTask && activeTask.recordingId === recordingId) {
			return activeTask;
		}
		return null;
	}

	return {
		beginRecording(recordingId: string): void {
			generation += 1;
			abortActiveTask();
			activeRecordingId = recordingId;
			countForRecording = 0;
			pruneFrozen();
		},

		canStartQuiet(recordingId: string): { generation: number } | null {
			if (!recordingId || recordingId !== activeRecordingId) return null;
			if (countForRecording >= maxPerRecording) return null;
			if (isInCooldown()) return null;
			return { generation };
		},

		launch(params: {
			recordingId: string;
			expectedGeneration: number;
			key: string;
			run: (signal: AbortSignal) => Promise<SpeculativeExecutionResult>;
		}): boolean {
			const { recordingId, expectedGeneration, key, run } = params;
			if (!recordingId || recordingId !== activeRecordingId) return false;
			if (expectedGeneration !== generation) return false;
			if (countForRecording >= maxPerRecording) return false;
			if (isInCooldown()) return false;

			// Deduplicate identical active/completed speculation for the exact same key
			if (
				activeTask &&
				activeTask.recordingId === recordingId &&
				activeTask.key === key &&
				activeTask.state !== 'failed' &&
				!activeTask.abortController.signal.aborted
			) {
				return false;
			}

			abortActiveTask();
			countForRecording += 1;
			const abortController = new AbortController();
			const taskGen = generation;

			let safePromise: Promise<SpeculativeExecutionResult>;
			try {
				safePromise = Promise.resolve(run(abortController.signal)).catch(
					(err): SpeculativeExecutionFailure => {
						const msg = err instanceof Error ? err.message : String(err);
						return {
							status: 'failed',
							error: msg,
							isRateLimit: isRateLimitErrorMessage(msg),
						};
					},
				);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				safePromise = Promise.resolve({
					status: 'failed',
					error: msg,
					isRateLimit: isRateLimitErrorMessage(msg),
				});
			}

			const task: InternalSpeculativeTask = {
				recordingId,
				key,
				generation: taskGen,
				createdAt: now(),
				state: 'inflight',
				abortController,
				promise: safePromise,
			};
			activeTask = task;

			void safePromise.then((res) => {
				// Always observe HTTP 429 cooldown even if the speculation was later superseded.
				if (res.status === 'failed' && res.isRateLimit) {
					cooldownUntilMs = Math.max(cooldownUntilMs, now() + cooldownMs);
				}
				if (abortController.signal.aborted) return;
				task.result = res;
				task.state = res.status === 'completed' ? 'completed' : 'failed';
			});

			return true;
		},

		handleResume(recordingId: string): void {
			if (!recordingId || recordingId !== activeRecordingId) return;
			generation += 1;
			abortActiveTask();
		},

		cancelRecording(recordingId?: string | null): void {
			if (!recordingId || recordingId === activeRecordingId) {
				generation += 1;
				abortActiveTask();
				activeRecordingId = null;
				countForRecording = 0;
			}
			if (recordingId) {
				const frozen = frozenTasks.get(recordingId);
				if (frozen) {
					frozen.abortController.abort();
					frozenTasks.delete(recordingId);
				}
			}
		},

		/**
		 * Freeze the active recording's speculative task when the user stops recording so
		 * post-stop events cannot cancel or supersede it and a new recording can start
		 * concurrently without clobbering it.
		 */
		freezeForFinalize(recordingId: string | null | undefined): void {
			if (!recordingId || recordingId !== activeRecordingId) return;
			generation += 1;
			activeRecordingId = null;
			countForRecording = 0;
			if (activeTask && activeTask.recordingId === recordingId) {
				pruneFrozen();
				frozenTasks.set(recordingId, activeTask);
				activeTask = null;
			}
		},

		peekMatchState(
			recordingId: string,
			finalKey: string,
		): 'none' | 'completed' | 'inflight' {
			const task = getTaskForRecording(recordingId);
			if (!task || task.abortController.signal.aborted) return 'none';
			if (task.key !== finalKey) return 'none';
			if (task.state === 'completed' && task.result?.status === 'completed') {
				return 'completed';
			}
			if (task.state === 'inflight') {
				return 'inflight';
			}
			return 'none';
		},

		async takeSpeculativePolish(
			recordingId: string,
			finalKey: string,
		): Promise<SpeculativeExecutionSuccess | null> {
			pruneFrozen();
			let task: InternalSpeculativeTask | null = null;
			if (frozenTasks.has(recordingId)) {
				task = frozenTasks.get(recordingId) ?? null;
				frozenTasks.delete(recordingId);
			} else if (activeTask && activeTask.recordingId === recordingId) {
				task = activeTask;
				activeTask = null;
			}

			if (!task || task.abortController.signal.aborted) {
				return null;
			}

			if (task.key !== finalKey) {
				task.abortController.abort();
				return null;
			}

			if (task.state === 'completed' && task.result?.status === 'completed') {
				return task.result;
			}
			if (task.state === 'failed') {
				return null;
			}

			// In-flight exact key match: await remaining latency with bounded timeout fallback.
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timedOut = Symbol('timeout');
			try {
				const outcome = await Promise.race([
					task.promise,
					new Promise<typeof timedOut>((resolve) => {
						timer = setTimeout(() => resolve(timedOut), awaitTimeoutMs);
					}),
				]);
				if (outcome === timedOut) {
					task.abortController.abort();
					return null;
				}
				if (
					task.abortController.signal.aborted ||
					outcome.status !== 'completed'
				) {
					return null;
				}
				return outcome;
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		},

		discardForRecording(recordingId: string | null | undefined): void {
			if (!recordingId) return;
			const frozen = frozenTasks.get(recordingId);
			if (frozen) {
				frozen.abortController.abort();
				frozenTasks.delete(recordingId);
			}
			if (activeTask && activeTask.recordingId === recordingId) {
				abortActiveTask();
			}
		},

		getCooldownRemainingMs(): number {
			return Math.max(0, cooldownUntilMs - now());
		},

		getLaunchCountForActiveRecording(): number {
			return countForRecording;
		},

		reset(): void {
			generation += 1;
			abortActiveTask();
			for (const task of frozenTasks.values()) {
				task.abortController.abort();
			}
			frozenTasks.clear();
			activeRecordingId = null;
			countForRecording = 0;
			cooldownUntilMs = 0;
		},
	};
}

export type SpeculativePolishCoordinator = ReturnType<
	typeof createSpeculativePolishCoordinator
>;
