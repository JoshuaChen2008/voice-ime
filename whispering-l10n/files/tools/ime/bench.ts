import {
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { type } from 'arktype';
import type {
	AppContextTier,
	InlineEditContext,
} from '../../src/lib/services/isomorphic/context/types';
import type { DictionaryStore } from '../../src/lib/services/isomorphic/dictionary/schema';
import type { Transformation } from '../../src/lib/services/isomorphic/db/models';
import { resolveCompletionEndpoint } from '../../src/lib/services/isomorphic/providers/url';
import type { DatasetEntry } from './data';
import {
	assertPathOutsideDataDir,
	type BenchEnvConfig,
} from './env';
import {
	evaluatePostLlmOutput,
	type HeadlessPolishProfile,
	type PipelineSimulationResult,
	sha256Hex,
	simulatePipeline,
} from './pipeline';

const LEADING_THINK_BLOCK_RE = /^\s*<think>[\s\S]*?<\/think>\s*/i;

export const GoldenInlineEditContext = type({
	before: 'string',
	selected: 'string',
	after: 'string',
	'isInlineEdit?': 'boolean',
	'source?': '"uia_text_pattern2" | "uia_text_pattern"',
});

export const GoldenCase = type({
	id: 'string > 0',
	raw: 'string',
	'tier?':
		'"coding_terminal" | "agent_chat" | "chat_social" | "note_writing" | "browser_general" | "unknown"',
	'activeApp?': 'string | null',
	'windowTitle?': 'string | null',
	'inlineEditContext?': GoldenInlineEditContext.or('null'),
	'expectedMode?': 'string | null',
	'mustPreserve?': 'string[]',
	'mustRemove?': 'string[]',
	'structure?': 'string[]',
	'historicalOutput?': 'string | null',
	'notes?': 'string',
});
export type GoldenCase = typeof GoldenCase.infer;

export function hasGoldenAssertions(
	golden: GoldenCase | null | undefined,
): golden is GoldenCase {
	if (!golden) return false;
	const hasMode = Boolean(golden.expectedMode?.trim());
	const hasPreserve = (golden.mustPreserve ?? []).some((s) => s.trim().length > 0);
	const hasRemove = (golden.mustRemove ?? []).some((s) => s.trim().length > 0);
	return hasMode || hasPreserve || hasRemove;
}

export interface GoldenAssertionResult {
	passed: boolean;
	expectedModeOk: boolean;
	missingPreserve: string[];
	remainingRemove: string[];
}

export interface DeterministicCaseResult {
	id: string;
	appTier: AppContextTier;
	rawText: string;
	preFixed: string;
	autoApplyCount: number;
	polishLevel: string;
	score: number;
	reasons: string[];
	effectiveTransformationId: string | null;
	injectedHotwordCount: number;
	homophoneHintCount: number;
	systemPrefixSha256: string | null;
	skippedLlm: boolean;
	inferredSkipLlmText: string | null;
	historicalOutput: string | null;
	historicalGuardAction: string | null;
	historicalGuardReason: string | null;
	goldenCheck: GoldenAssertionResult | null;
}

export interface DeterministicBenchReport {
	kind: 'deterministic';
	createdAt: string;
	caseCount: number;
	uniqueSystemPrefixes: number;
	levelDistribution: Record<string, number>;
	autoApplyHits: number;
	homophoneHintCases: number;
	historicalGuardSummary: {
		checked: number;
		accept: number;
		fallbackRaw: number;
		retryPlain: number;
	};
	goldenSummary: {
		totalWithAssertions: number;
		passed: number;
		failed: number;
	};
	cases: DeterministicCaseResult[];
}

export interface LlmBenchCaseResult {
	id: string;
	appTier: AppContextTier;
	rawText: string;
	preFixed: string;
	polishLevel: string;
	effectiveTransformationId: string | null;
	skippedLlm: boolean;
	cached: boolean;
	latencyMs: number;
	retriedPlain: boolean;
	guardAction: string | null;
	guardReason: string | null;
	rawLlmOutput: string | null;
	finalSavedText: string;
	finalPasteText: string;
	historicalOutput: string | null;
	error: string | null;
	goldenCheck: GoldenAssertionResult | null;
}

export interface LlmBenchReport {
	kind: 'llm';
	createdAt: string;
	endpoint: string;
	model: string;
	caseCount: number;
	skippedLlmCount: number;
	llmCalledCount: number;
	cacheHits: number;
	errorCount: number;
	guardFallbacks: number;
	avgLatencyMs: number;
	goldenSummary: {
		totalWithAssertions: number;
		passed: number;
		failed: number;
	};
	cases: LlmBenchCaseResult[];
}

export type BenchFetchLike = (
	input: string | URL | Request,
	init?: RequestInit & { proxy?: string },
) => Promise<Response>;

export function stripLeadingThinkBlock(text: string): string {
	if (!LEADING_THINK_BLOCK_RE.test(text)) return text;
	const stripped = text.replace(LEADING_THINK_BLOCK_RE, '').trim();
	return stripped.length > 0 ? stripped : text;
}

export function loadGoldenJsonl(filePath: string): GoldenCase[] {
	const raw = readFileSync(filePath, 'utf8');
	const out: GoldenCase[] = [];
	const lines = raw.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]?.trim() ?? '';
		if (!line) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (err) {
			throw new Error(
				`Invalid JSON on line ${i + 1} of ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		const validated = GoldenCase(parsed);
		if (validated instanceof type.errors) {
			throw new Error(
				`Invalid GoldenCase schema on line ${i + 1} of ${filePath}: ${validated.summary}`,
			);
		}
		out.push(validated);
	}
	return out;
}

export function evaluateGoldenAssertions(params: {
	output: string;
	actualMode: string;
	golden: GoldenCase;
	checkTextAssertions?: boolean;
}): GoldenAssertionResult {
	const { output, actualMode, golden } = params;
	const checkText = params.checkTextAssertions ?? true;
	const expectedModeOk =
		!golden.expectedMode || golden.expectedMode === actualMode;
	const lowerOut = output.toLowerCase();

	const missingPreserve = checkText
		? (golden.mustPreserve ?? []).filter(
				(needle) => needle.trim() && !lowerOut.includes(needle.trim().toLowerCase()),
			)
		: [];
	const remainingRemove = checkText
		? (golden.mustRemove ?? []).filter(
				(needle) => needle.trim() && lowerOut.includes(needle.trim().toLowerCase()),
			)
		: [];

	return {
		passed:
			expectedModeOk &&
			missingPreserve.length === 0 &&
			remainingRemove.length === 0,
		expectedModeOk,
		missingPreserve,
		remainingRemove,
	};
}

export interface BenchInputItem {
	id: string;
	raw: string;
	appTier: AppContextTier;
	activeApp: string | null;
	windowTitle: string | null;
	inlineEditContext?: InlineEditContext | null;
	historicalOutput: string | null;
	golden: GoldenCase | null;
	source: 'recording' | 'golden';
}

export function datasetEntriesToBenchItems(
	entries: readonly DatasetEntry[],
): BenchInputItem[] {
	return entries
		.filter((e) => e.transcriptionStatus === 'DONE' && e.rawText.trim().length > 0)
		.map((e) => ({
			id: e.id,
			raw: e.rawText,
			appTier: e.appTier,
			activeApp: e.activeApp,
			windowTitle: e.windowTitle,
			historicalOutput: e.latestRun?.output ?? null,
			golden: null,
			source: 'recording',
		}));
}

export function goldenCasesToBenchItems(
	cases: readonly GoldenCase[],
): BenchInputItem[] {
	return cases.map((g) => ({
		id: g.id,
		raw: g.raw,
		appTier: g.tier ?? 'unknown',
		activeApp: g.activeApp ?? null,
		windowTitle: g.windowTitle ?? null,
		inlineEditContext: g.inlineEditContext
			? {
					before: g.inlineEditContext.before,
					selected: g.inlineEditContext.selected,
					after: g.inlineEditContext.after,
					isInlineEdit: g.inlineEditContext.isInlineEdit ?? true,
					source: g.inlineEditContext.source ?? 'uia_text_pattern2',
				}
			: null,
		historicalOutput: g.historicalOutput ?? null,
		golden: g,
		source: 'golden',
	}));
}

export async function runDeterministicBench(params: {
	items: readonly BenchInputItem[];
	store: DictionaryStore;
	transformations: ReadonlyMap<string, Transformation>;
	profile: HeadlessPolishProfile;
	overrideSystemPrompt?: string | null;
	overrideLegend?: string | null;
	outDir: string;
	dataDir: string;
	baselinePath?: string | null;
}): Promise<{
	report: DeterministicBenchReport;
	reportPath: string;
	diffPath: string | null;
	baselineDiffSummary: {
		levelChanges: number;
		autoApplyChanges: number;
		guardChanges: number;
		samples: Array<{ id: string; field: string; before: string; after: string }>;
	} | null;
}> {
	assertPathOutsideDataDir(params.outDir, params.dataDir);
	mkdirSync(params.outDir, { recursive: true });

	const cases: DeterministicCaseResult[] = [];
	const levelDistribution: Record<string, number> = {};
	const prefixSet = new Set<string>();
	let autoApplyHits = 0;
	let homophoneHintCases = 0;
	let histChecked = 0;
	let histAccept = 0;
	let histFallback = 0;
	let histRetry = 0;
	let goldenTotal = 0;
	let goldenPassed = 0;

	for (const item of params.items) {
		const sim = await simulatePipeline({
			rawText: item.raw,
			appTier: item.appTier,
			activeApp: item.activeApp,
			windowTitle: item.windowTitle,
			inlineEditContext: item.inlineEditContext ?? null,
			store: params.store,
			transformations: params.transformations,
			profile: params.profile,
			overrideSystemPrompt: params.overrideSystemPrompt,
			overrideLegend: params.overrideLegend,
			provenance: {
				source: item.source,
				recordingId: item.source === 'recording' ? item.id : undefined,
				windowTitleSource: item.windowTitle ? 'persisted_recording' : 'none',
				inlineContextSource: item.inlineEditContext
					? 'golden'
					: 'ephemeral_unavailable',
				screenOcrSource: 'ephemeral_unavailable',
			},
		});

		const lvl = sim.analysis.level;
		levelDistribution[lvl] = (levelDistribution[lvl] ?? 0) + 1;
		if (sim.autoApply.appliedRules.length > 0) autoApplyHits++;
		if (sim.context.homophoneHints.length > 0) homophoneHintCases++;
		if (sim.renderedPrompt?.systemPrefixSha256) {
			prefixSet.add(sim.renderedPrompt.systemPrefixSha256);
		}

		let historicalGuardAction: string | null = null;
		let historicalGuardReason: string | null = null;
		if (item.historicalOutput !== null) {
			histChecked++;
			const post = evaluatePostLlmOutput({
				simulation: sim,
				rawLlmOutput: item.historicalOutput,
				inlineEditContext: item.inlineEditContext ?? null,
			});
			historicalGuardAction = post.guardDecision?.action ?? 'accept';
			historicalGuardReason =
				post.guardDecision && post.guardDecision.action !== 'accept'
					? post.guardDecision.reason
					: null;
			if (historicalGuardAction === 'accept') histAccept++;
			else if (historicalGuardAction === 'retry_plain') histRetry++;
			else histFallback++;
		}

		let goldenCheck: GoldenAssertionResult | null = null;
		if (hasGoldenAssertions(item.golden)) {
			const hasEvaluatedOutput =
				(sim.skippedLlm && sim.inferredSkipLlmText !== null) ||
				item.historicalOutput !== null;
			const hasModeAssertion = Boolean(item.golden.expectedMode?.trim());
			// In deterministic mode, only assert mustPreserve/mustRemove when we have a real
			// skip_llm or historicalOutput text (avoid false-failing mustRemove on raw preFixed).
			if (hasEvaluatedOutput || hasModeAssertion) {
				goldenTotal++;
				const candidateOutput =
					sim.skippedLlm && sim.inferredSkipLlmText !== null
						? sim.inferredSkipLlmText
						: (item.historicalOutput ?? sim.preFixed);
				goldenCheck = evaluateGoldenAssertions({
					output: candidateOutput,
					actualMode: lvl,
					golden: item.golden,
					checkTextAssertions: hasEvaluatedOutput,
				});
				if (goldenCheck.passed) goldenPassed++;
			}
		}

		cases.push({
			id: item.id,
			appTier: item.appTier,
			rawText: item.raw,
			preFixed: sim.preFixed,
			autoApplyCount: sim.autoApply.appliedRules.length,
			polishLevel: lvl,
			score: sim.analysis.score,
			reasons: sim.analysis.reasons,
			effectiveTransformationId: sim.effectiveTransformationId,
			injectedHotwordCount: sim.hotwords.injectedEntryIds.length,
			homophoneHintCount: sim.context.homophoneHints.length,
			systemPrefixSha256: sim.renderedPrompt?.systemPrefixSha256 ?? null,
			skippedLlm: sim.skippedLlm,
			inferredSkipLlmText: sim.inferredSkipLlmText,
			historicalOutput: item.historicalOutput,
			historicalGuardAction,
			historicalGuardReason,
			goldenCheck,
		});
	}

	const report: DeterministicBenchReport = {
		kind: 'deterministic',
		createdAt: new Date().toISOString(),
		caseCount: cases.length,
		uniqueSystemPrefixes: prefixSet.size,
		levelDistribution,
		autoApplyHits,
		homophoneHintCases,
		historicalGuardSummary: {
			checked: histChecked,
			accept: histAccept,
			fallbackRaw: histFallback,
			retryPlain: histRetry,
		},
		goldenSummary: {
			totalWithAssertions: goldenTotal,
			passed: goldenPassed,
			failed: goldenTotal - goldenPassed,
		},
		cases,
	};

	const stamp = report.createdAt.replace(/[:.]/g, '-');
	const reportPath = join(params.outDir, `det-${stamp}.json`);
	writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

	let diffPath: string | null = null;
	let baselineDiffSummary: {
		levelChanges: number;
		autoApplyChanges: number;
		guardChanges: number;
		samples: Array<{ id: string; field: string; before: string; after: string }>;
	} | null = null;

	if (params.baselinePath && existsSync(params.baselinePath)) {
		const prev = JSON.parse(
			readFileSync(params.baselinePath, 'utf8'),
		) as DeterministicBenchReport;
		const prevMap = new Map(prev.cases.map((c) => [c.id, c]));
		let levelChanges = 0;
		let autoApplyChanges = 0;
		let guardChanges = 0;
		const samples: Array<{
			id: string;
			field: string;
			before: string;
			after: string;
		}> = [];

		for (const cur of cases) {
			const old = prevMap.get(cur.id);
			if (!old) continue;
			if (old.polishLevel !== cur.polishLevel) {
				levelChanges++;
				if (samples.length < 25) {
					samples.push({
						id: cur.id,
						field: 'polishLevel',
						before: old.polishLevel,
						after: cur.polishLevel,
					});
				}
			}
			if (old.preFixed !== cur.preFixed) {
				autoApplyChanges++;
				if (samples.length < 25) {
					samples.push({
						id: cur.id,
						field: 'preFixed',
						before: old.preFixed,
						after: cur.preFixed,
					});
				}
			}
			if (old.historicalGuardAction !== cur.historicalGuardAction) {
				guardChanges++;
				if (samples.length < 25) {
					samples.push({
						id: cur.id,
						field: 'historicalGuardAction',
						before: String(old.historicalGuardAction),
						after: String(cur.historicalGuardAction),
					});
				}
			}
		}

		baselineDiffSummary = {
			levelChanges,
			autoApplyChanges,
			guardChanges,
			samples,
		};

		diffPath = join(params.outDir, `det-diff-${stamp}.md`);
		const mdLines = [
			`# Deterministic Bench Diff (${report.createdAt})`,
			'',
			`- Baseline: \`${params.baselinePath}\``,
			`- Cases: ${report.caseCount} | Level changes: ${levelChanges} | PreFixed changes: ${autoApplyChanges} | Guard changes: ${guardChanges}`,
			'',
			'| ID | Field | Before | After |',
			'| --- | --- | --- | --- |',
			...samples.map(
				(s) =>
					`| ${mdCell(s.id)} | ${mdCell(s.field)} | ${mdCell(s.before)} | ${mdCell(s.after)} |`,
			),
		];
		writeFileSync(diffPath, `${mdLines.join('\n')}\n`, 'utf8');
	}

	return { report, reportPath, diffPath, baselineDiffSummary };
}

function mdCell(value: string | null | undefined): string {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/\|/g, '&#124;')
		.replace(/\r?\n/g, '<br>');
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function extractOpenAiResponse(parsed: unknown): {
	text: string;
	onlyReasoning: boolean;
} {
	if (!isPlainObj(parsed) || !Array.isArray(parsed.choices)) {
		return { text: '', onlyReasoning: false };
	}
	const choice = parsed.choices[0];
	if (!isPlainObj(choice) || !isPlainObj(choice.message)) {
		return { text: '', onlyReasoning: false };
	}
	const msg = choice.message;
	let text = '';
	if (typeof msg.content === 'string') {
		text = msg.content;
	} else if (Array.isArray(msg.content)) {
		text = msg.content
			.map((p) => {
				if (typeof p === 'string') return p;
				if (isPlainObj(p) && p.type === 'text' && typeof p.text === 'string') {
					return p.text;
				}
				return '';
			})
			.join('');
	}
	const reasoning =
		typeof msg.reasoning_content === 'string'
			? msg.reasoning_content.trim()
			: typeof msg.reasoning === 'string'
				? msg.reasoning.trim()
				: '';
	return {
		text: stripLeadingThinkBlock(text).trim(),
		onlyReasoning: !text.trim() && reasoning.length > 0,
	};
}

export async function completeOpenAiCompatible(params: {
	baseUrl: string;
	apiKey: string;
	model: string;
	systemPrompt: string;
	userPrompt: string;
	timeoutMs: number;
	proxy?: string;
	fetchImpl?: BenchFetchLike;
	maxRetries?: number;
}): Promise<{ text: string; latencyMs: number; endpoint: string }> {
	const endpoint = resolveCompletionEndpoint('openai-compatible', params.baseUrl);
	if (!endpoint) {
		throw new Error(`Invalid IME_BENCH_BASE_URL: "${params.baseUrl}"`);
	}
	const fetchImpl: BenchFetchLike =
		params.fetchImpl ?? (globalThis.fetch.bind(globalThis) as BenchFetchLike);
	const maxRetries = params.maxRetries ?? 2;

	let lastErr: Error | null = null;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		const controller = new AbortController();
		const timer = setTimeout(
			() => controller.abort(new Error(`Timeout after ${params.timeoutMs}ms`)),
			params.timeoutMs,
		);
		const t0 = performance.now();
		try {
			const init: RequestInit & { proxy?: string } = {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(params.apiKey ? { Authorization: `Bearer ${params.apiKey}` } : {}),
				},
				body: JSON.stringify({
					model: params.model,
					messages: [
						{ role: 'system', content: params.systemPrompt },
						{ role: 'user', content: params.userPrompt },
					],
				}),
				signal: controller.signal,
			};
			if (params.proxy?.trim()) {
				init.proxy = params.proxy.trim();
			}

			const response = await fetchImpl(endpoint, init);
			const rawText = await response.text();
			const latencyMs = Math.round(performance.now() - t0);

			if (!response.ok) {
				const retryable = response.status === 429 || response.status >= 500;
				const err = new Error(
					`HTTP ${response.status}: ${rawText.trim().slice(0, 240)}`,
				);
				if (retryable && attempt < maxRetries) {
					lastErr = err;
					await Bun.sleep(400 * 2 ** attempt);
					continue;
				}
				throw err;
			}

			let parsed: unknown;
			try {
				parsed = JSON.parse(rawText);
			} catch {
				throw new Error(
					`Non-JSON response from ${endpoint}: ${rawText.trim().slice(0, 160)}`,
				);
			}

			const { text, onlyReasoning } = extractOpenAiResponse(parsed);
			if (onlyReasoning) {
				throw new Error(
					`Model "${params.model}" returned only reasoning tokens with empty content`,
				);
			}
			if (!text) {
				throw new Error(`Model "${params.model}" returned empty completion text`);
			}

			return { text, latencyMs, endpoint };
		} catch (err) {
			lastErr = err instanceof Error ? err : new Error(String(err));
			if (attempt < maxRetries && /timeout|429|5\d\d|fetch failed|econnreset/i.test(lastErr.message)) {
				await Bun.sleep(400 * 2 ** attempt);
				continue;
			}
			throw lastErr;
		} finally {
			clearTimeout(timer);
		}
	}
	throw lastErr ?? new Error('Completion failed');
}

async function runWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const poolSize = Math.max(1, Math.min(concurrency, items.length || 1));

	await Promise.all(
		Array.from({ length: poolSize }, async () => {
			while (true) {
				const idx = nextIndex++;
				if (idx >= items.length) break;
				results[idx] = await worker(items[idx]!, idx);
			}
		}),
	);
	return results;
}

export async function runLlmBench(params: {
	items: readonly BenchInputItem[];
	store: DictionaryStore;
	transformations: ReadonlyMap<string, Transformation>;
	profile: HeadlessPolishProfile;
	envConfig: BenchEnvConfig;
	overrideSystemPrompt?: string | null;
	overrideLegend?: string | null;
	outDir: string;
	cacheDir: string;
	dataDir: string;
	noCache?: boolean;
	concurrency?: number;
	baselinePath?: string | null;
	fetchImpl?: BenchFetchLike;
}): Promise<{
	report: LlmBenchReport;
	reportPath: string;
	diffPath: string;
}> {
	assertPathOutsideDataDir(params.outDir, params.dataDir);
	assertPathOutsideDataDir(params.cacheDir, params.dataDir);
	mkdirSync(params.outDir, { recursive: true });
	mkdirSync(params.cacheDir, { recursive: true });

	const endpoint = resolveCompletionEndpoint(
		'openai-compatible',
		params.envConfig.baseUrl,
	);
	if (!endpoint) {
		throw new Error(`Invalid IME_BENCH_BASE_URL: "${params.envConfig.baseUrl}"`);
	}
	if (!params.envConfig.apiKey && !params.fetchImpl) {
		throw new Error(
			`Missing API key for --mode llm. Create "${params.envConfig.envFilePath}" (see bench.env.example) or set IME_BENCH_API_KEY.`,
		);
	}

	const callCached = async (
		systemPrompt: string,
		userPrompt: string,
	): Promise<{ text: string; latencyMs: number; cached: boolean }> => {
		const cacheKey = sha256Hex(
			JSON.stringify({
				endpoint,
				model: params.envConfig.model,
				systemPrompt,
				userPrompt,
			}),
		);
		const cachePath = join(params.cacheDir, `${cacheKey}.json`);
		if (!params.noCache && existsSync(cachePath)) {
			try {
				const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as {
					text?: string;
				};
				if (typeof cached.text === 'string' && cached.text.trim()) {
					return { text: cached.text, latencyMs: 0, cached: true };
				}
			} catch {
				// Ignore corrupted cache file and refetch
			}
		}

		const fresh = await completeOpenAiCompatible({
			baseUrl: params.envConfig.baseUrl,
			apiKey: params.envConfig.apiKey,
			model: params.envConfig.model,
			systemPrompt,
			userPrompt,
			timeoutMs: params.envConfig.timeoutMs,
			proxy: params.envConfig.proxy,
			fetchImpl: params.fetchImpl,
		});

		// Cache ONLY HTTP 200 non-empty valid completions.
		if (!params.noCache && fresh.text.trim()) {
			writeFileSync(
				cachePath,
				`${JSON.stringify(
					{
						endpoint,
						model: params.envConfig.model,
						text: fresh.text,
						cachedAt: new Date().toISOString(),
					},
					null,
					2,
				)}\n`,
				'utf8',
			);
		}
		return { text: fresh.text, latencyMs: fresh.latencyMs, cached: false };
	};

	const concurrency = params.concurrency ?? params.envConfig.concurrency;
	const cases = await runWithConcurrency(
		params.items,
		concurrency,
		async (item): Promise<LlmBenchCaseResult> => {
			const sim: PipelineSimulationResult = await simulatePipeline({
				rawText: item.raw,
				appTier: item.appTier,
				activeApp: item.activeApp,
				windowTitle: item.windowTitle,
				inlineEditContext: item.inlineEditContext ?? null,
				store: params.store,
				transformations: params.transformations,
				profile: params.profile,
				overrideSystemPrompt: params.overrideSystemPrompt,
				overrideLegend: params.overrideLegend,
				provenance: {
					source: item.source,
					recordingId: item.source === 'recording' ? item.id : undefined,
					windowTitleSource: item.windowTitle ? 'persisted_recording' : 'none',
					inlineContextSource: item.inlineEditContext
						? 'golden'
						: 'ephemeral_unavailable',
					screenOcrSource: 'ephemeral_unavailable',
				},
			});

			if (sim.skippedLlm || !sim.renderedPrompt) {
				const finalSaved = sim.inferredSkipLlmText ?? sim.preFixed;
				const finalPaste = sim.inferredSkipLlmPasteText ?? finalSaved;
				const goldenCheck = hasGoldenAssertions(item.golden)
					? evaluateGoldenAssertions({
							output: finalSaved,
							actualMode: sim.analysis.level,
							golden: item.golden,
						})
					: null;
				return {
					id: item.id,
					appTier: item.appTier,
					rawText: item.raw,
					preFixed: sim.preFixed,
					polishLevel: sim.analysis.level,
					effectiveTransformationId: sim.effectiveTransformationId,
					skippedLlm: true,
					cached: false,
					latencyMs: 0,
					retriedPlain: false,
					guardAction: null,
					guardReason: null,
					rawLlmOutput: null,
					finalSavedText: finalSaved,
					finalPasteText: finalPaste,
					historicalOutput: item.historicalOutput,
					error: null,
					goldenCheck,
				};
			}

			try {
				const primary = await callCached(
					sim.renderedPrompt.systemPrompt,
					sim.renderedPrompt.userPrompt,
				);
				let latencyMs = primary.latencyMs;
				let cached = primary.cached;
				let rawOut = primary.text;
				let retriedPlain = false;

				let post = evaluatePostLlmOutput({
					simulation: sim,
					rawLlmOutput: rawOut,
					inlineEditContext: item.inlineEditContext ?? null,
				});

				// 1-shot recovery matching transformer.ts L465 when inline_replace collapses.
				if (post.needsRetryPlain && sim.retryPlainPrompt) {
					retriedPlain = true;
					try {
						const retry = await callCached(
							sim.retryPlainPrompt.systemPrompt,
							sim.retryPlainPrompt.userPrompt,
						);
						latencyMs += retry.latencyMs;
						cached = cached && retry.cached;
						rawOut = retry.text;
						post = evaluatePostLlmOutput({
							simulation: sim,
							rawLlmOutput: rawOut,
							inlineEditContext: item.inlineEditContext ?? null,
							usedInlineReplaceOverride: false,
						});
					} catch {
						// Retain fallback_raw from initial decision
					}
				}

				const goldenCheck = hasGoldenAssertions(item.golden)
					? evaluateGoldenAssertions({
							output: post.finalSavedText,
							actualMode: sim.analysis.level,
							golden: item.golden,
						})
					: null;

				return {
					id: item.id,
					appTier: item.appTier,
					rawText: item.raw,
					preFixed: sim.preFixed,
					polishLevel: sim.analysis.level,
					effectiveTransformationId: sim.effectiveTransformationId,
					skippedLlm: false,
					cached,
					latencyMs,
					retriedPlain,
					guardAction: post.guardDecision?.action ?? 'accept',
					guardReason:
						post.guardDecision && post.guardDecision.action !== 'accept'
							? post.guardDecision.reason
							: null,
					rawLlmOutput: rawOut,
					finalSavedText: post.finalSavedText,
					finalPasteText: post.finalPasteText,
					historicalOutput: item.historicalOutput,
					error: null,
					goldenCheck,
				};
			} catch (err) {
				return {
					id: item.id,
					appTier: item.appTier,
					rawText: item.raw,
					preFixed: sim.preFixed,
					polishLevel: sim.analysis.level,
					effectiveTransformationId: sim.effectiveTransformationId,
					skippedLlm: false,
					cached: false,
					latencyMs: 0,
					retriedPlain: false,
					guardAction: null,
					guardReason: null,
					rawLlmOutput: null,
					finalSavedText: sim.preFixed,
					finalPasteText: sim.preFixed,
					historicalOutput: item.historicalOutput,
					error: err instanceof Error ? err.message : String(err),
					goldenCheck: hasGoldenAssertions(item.golden)
						? {
								passed: false,
								expectedModeOk: false,
								missingPreserve: item.golden.mustPreserve ?? [],
								remainingRemove: [],
							}
						: null,
				};
			}
		},
	);

	const skippedLlmCount = cases.filter((c) => c.skippedLlm).length;
	const llmCalled = cases.filter((c) => !c.skippedLlm);
	const cacheHits = llmCalled.filter((c) => c.cached).length;
	const errorCount = cases.filter((c) => c.error !== null).length;
	const guardFallbacks = cases.filter(
		(c) => c.guardAction === 'fallback_raw' || c.guardAction === 'retry_plain',
	).length;
	const uncachedLatencies = llmCalled
		.filter((c) => !c.cached && c.error === null)
		.map((c) => c.latencyMs);
	const avgLatencyMs =
		uncachedLatencies.length > 0
			? Math.round(
					uncachedLatencies.reduce((a, b) => a + b, 0) / uncachedLatencies.length,
				)
			: 0;

	const goldenCasesChecked = cases.filter((c) => c.goldenCheck !== null);
	const goldenPassed = goldenCasesChecked.filter(
		(c) => c.goldenCheck?.passed,
	).length;

	const report: LlmBenchReport = {
		kind: 'llm',
		createdAt: new Date().toISOString(),
		endpoint,
		model: params.envConfig.model,
		caseCount: cases.length,
		skippedLlmCount,
		llmCalledCount: llmCalled.length,
		cacheHits,
		errorCount,
		guardFallbacks,
		avgLatencyMs,
		goldenSummary: {
			totalWithAssertions: goldenCasesChecked.length,
			passed: goldenPassed,
			failed: goldenCasesChecked.length - goldenPassed,
		},
		cases,
	};

	const stamp = report.createdAt.replace(/[:.]/g, '-');
	const reportPath = join(params.outDir, `llm-${stamp}.json`);
	writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

	let baselineById: Map<string, LlmBenchCaseResult> | null = null;
	if (params.baselinePath && existsSync(params.baselinePath)) {
		try {
			const prev = JSON.parse(
				readFileSync(params.baselinePath, 'utf8'),
			) as LlmBenchReport;
			if (Array.isArray(prev.cases)) {
				baselineById = new Map(prev.cases.map((c) => [c.id, c]));
			}
		} catch {
			baselineById = null;
		}
	}

	const diffPath = join(params.outDir, `llm-diff-${stamp}.md`);
	const md: string[] = [
		`# LLM Bench Report (${report.createdAt})`,
		'',
		`- Model: \`${report.model}\` · Endpoint: \`${report.endpoint}\``,
		`- Cases: ${report.caseCount} (LLM: ${report.llmCalledCount}, skip_llm: ${report.skippedLlmCount}, cacheHits: ${report.cacheHits}, errors: ${report.errorCount}, guardFallbacks: ${report.guardFallbacks}, avgLatency: ${report.avgLatencyMs}ms)`,
		`- Golden assertions: ${report.goldenSummary.passed}/${report.goldenSummary.totalWithAssertions} passed`,
		'',
		'| ID / Mode | Raw | Baseline / Historical | Candidate Output | Status |',
		'| --- | --- | --- | --- | --- |',
	];

	for (const c of cases) {
		const refOut =
			baselineById?.get(c.id)?.finalSavedText ??
			c.historicalOutput ??
			'(none)';
		const statusParts: string[] = [];
		if (c.error) statusParts.push(`ERR: ${c.error}`);
		else if (c.skippedLlm) statusParts.push('skip_llm');
		else {
			statusParts.push(c.guardAction ?? 'ok');
			if (c.guardReason) statusParts.push(c.guardReason);
			if (c.cached) statusParts.push('cached');
		}
		if (c.goldenCheck) {
			statusParts.push(c.goldenCheck.passed ? 'GOLDEN PASS' : 'GOLDEN FAIL');
			if (c.goldenCheck.missingPreserve.length) {
				statusParts.push(`missing: ${c.goldenCheck.missingPreserve.join(', ')}`);
			}
			if (c.goldenCheck.remainingRemove.length) {
				statusParts.push(`kept: ${c.goldenCheck.remainingRemove.join(', ')}`);
			}
		}
		md.push(
			`| ${mdCell(c.id)}<br>\`${mdCell(c.polishLevel)}\` | ${mdCell(c.rawText)} | ${mdCell(refOut)} | ${mdCell(c.finalSavedText)} | ${mdCell(statusParts.join(' · '))} |`,
		);
	}

	writeFileSync(diffPath, `${md.join('\n')}\n`, 'utf8');
	return { report, reportPath, diffPath };
}
