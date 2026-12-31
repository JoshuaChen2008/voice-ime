import { createHash } from 'node:crypto';
import {
	evaluateTransformOutput,
	type TransformGuardDecision,
	type TransformGuardMode,
} from '../../src/lib/services/isomorphic/completion/output-guard';
import {
	extractContextHomophoneHints,
	extractContextTerms,
} from '../../src/lib/services/isomorphic/context/term-extractor';
import type {
	AppContextTier,
	ContextHomophoneHint,
	InlineEditContext,
	PolishLevel,
	PunctuationStyle,
	RecordingContextSnapshot,
} from '../../src/lib/services/isomorphic/context/types';
import {
	type AppliedAutoRule,
	applyAutoApplyRules,
} from '../../src/lib/services/isomorphic/dictionary/autoApply';
import { createHotwordSession } from '../../src/lib/services/isomorphic/dictionary/prompt';
import {
	buildHotwordPromptContext,
	hasDictionaryRecallCandidate,
	selectAsrVocabulary,
} from '../../src/lib/services/isomorphic/dictionary/recall';
import type { DictionaryStore } from '../../src/lib/services/isomorphic/dictionary/schema';
import type {
	Transformation,
	TransformationStep,
} from '../../src/lib/services/isomorphic/db/models';
import {
	ADAPTIVE_SYSTEM_LEGEND,
	resolvePrimaryPromptRenderOptions,
} from '../../src/lib/services/isomorphic/polish/directives';
import {
	applyPunctuationStyle,
	stripXmlWrappers,
} from '../../src/lib/services/isomorphic/polish/punctuation';
import {
	analyzePolishLevel,
	normalizeSpokenVersions,
	type PolishAnalysis,
	resolveAppTransformationId,
	resolvePunctuationStyle,
	type TierRoutingOverrides,
} from '../../src/lib/services/isomorphic/polish/router';
import {
	adjustSmartPunctuation,
	sanitizeInlineReplacement,
} from '../../src/lib/services/isomorphic/polish/smart-punctuation';
import { createInMemoryDictionaryService } from './data';

export interface HeadlessPolishProfile {
	adaptiveEnabled: boolean;
	skipLlmForShortClean: boolean;
	punctuationStyleSetting: 'auto' | 'casual' | 'formal';
	halfWidthCasual: boolean;
	outputGuardEnabled: boolean;
	smartPunctuationEnabled: boolean;
	routingMode: 'auto' | 'manual';
	selectedTransformationId: string | null;
	tierOverrides: TierRoutingOverrides;
}

export const DEFAULT_HEADLESS_POLISH_PROFILE: HeadlessPolishProfile = {
	adaptiveEnabled: true,
	skipLlmForShortClean: true,
	punctuationStyleSetting: 'auto',
	halfWidthCasual: false,
	outputGuardEnabled: true,
	smartPunctuationEnabled: true,
	routingMode: 'auto',
	selectedTransformationId: 'ds-default-chat',
	tierOverrides: {},
};

/**
 * Resolves the headless fallback `selectedTransformationId` so `resolveAppTransformationId`
 * never silently collapses every tier to `null` just because `localStorage` is unavailable.
 */
export function resolveHeadlessSelectedTransformationId(
	availableIds: ReadonlySet<string>,
	explicitOption?: string | null,
	envDefault?: string | null,
): string | null {
	const raw = explicitOption?.trim();
	if (raw) {
		if (raw.toLowerCase() === 'none' || raw === '__none__') return null;
		return raw;
	}
	const fromEnv = envDefault?.trim();
	if (fromEnv && availableIds.has(fromEnv)) return fromEnv;
	if (availableIds.has('ds-default-chat')) return 'ds-default-chat';
	for (const id of availableIds) {
		return id;
	}
	return null;
}

export interface PipelineSimulationInput {
	rawText: string;
	appTier?: AppContextTier;
	activeApp?: string | null;
	windowTitle?: string | null;
	inlineEditContext?: InlineEditContext | null;
	screenText?: string | null;
	extraContextTerms?: readonly string[];
	store: DictionaryStore;
	transformations: ReadonlyMap<string, Transformation>;
	profile: HeadlessPolishProfile;
	/** Optional experiment override for primary step's systemPromptTemplate. */
	overrideSystemPrompt?: string | null;
	/** Optional experiment override replacing ADAPTIVE_SYSTEM_LEGEND. */
	overrideLegend?: string | null;
	/** Explicit provenance labels shown to the user/agent. */
	provenance?: {
		source: 'recording' | 'input_file' | 'text' | 'golden';
		recordingId?: string;
		windowTitleSource: 'persisted_recording' | 'cli_arg' | 'none';
		inlineContextSource: 'simulated_file' | 'golden' | 'ephemeral_unavailable';
		screenOcrSource: 'simulated' | 'ephemeral_unavailable';
	};
}

export interface FindReplaceTrace {
	stepId: string;
	before: string;
	after: string;
	changed: boolean;
	error?: string;
}

export interface PipelineSimulationResult {
	profileAssumptions: {
		adaptiveEnabled: boolean;
		skipLlmForShortClean: boolean;
		punctuationStyleSetting: 'auto' | 'casual' | 'formal';
		halfWidthCasual: boolean;
		outputGuardEnabled: boolean;
		routingMode: 'auto' | 'manual';
		selectedTransformationId: string | null;
	};
	provenance: NonNullable<PipelineSimulationInput['provenance']>;
	rawText: string;
	autoApply: {
		text: string;
		appliedRules: AppliedAutoRule[];
	};
	preFixed: string;
	context: {
		appTier: AppContextTier;
		activeApp: string | null;
		windowTitle: string | null;
		contextTerms: string[];
		asrContextVocabulary: string[];
		homophoneHints: ContextHomophoneHint[];
	};
	hasDictionaryCandidate: boolean;
	hasDictOrCtxCandidate: boolean;
	analysis: PolishAnalysis;
	punctuationStyle: PunctuationStyle;
	effectiveTransformationId: string | null;
	primaryPromptStepIndex: number;
	prePromptFindReplaceSteps: FindReplaceTrace[];
	postPromptFindReplaceSteps: TransformationStep[];
	primaryStepInput: string;
	hotwords: {
		autoInjectEnabled: boolean;
		coreTerms: string[];
		dynamicTerms: string[];
		injectedEntryIds: string[];
		asrVocabulary: string[];
	};
	skippedLlm: boolean;
	inferredSkipLlmText: string | null;
	inferredSkipLlmPasteText: string | null;
	renderedPrompt: {
		applyAdaptive: boolean;
		initialLevel: Exclude<PolishLevel, 'skip_llm'> | null;
		systemPrompt: string;
		userPrompt: string;
		systemPrefixSha256: string;
	} | null;
	/** Pre-rendered retry_plain prompt (mode=light without inline tags) when initialLevel === 'inline_replace'. */
	retryPlainPrompt: {
		systemPrompt: string;
		userPrompt: string;
	} | null;
}

export interface PostLlmEvaluationResult {
	rawLlmOutput: string;
	guardDecision: TransformGuardDecision | null;
	fellBackRaw: boolean;
	needsRetryPlain: boolean;
	afterGuard: string;
	afterXmlStrip: string;
	afterVersionNorm: string;
	afterPunctuation: string;
	finalSavedText: string;
	finalPasteText: string;
}

export function sha256Hex(value: string): string {
	return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function applyFindReplaceStep(
	input: string,
	step: TransformationStep,
): { output: string; error?: string } {
	const findText = step['find_replace.findText'];
	const replaceText = step['find_replace.replaceText'];
	const useRegex = step['find_replace.useRegex'];
	if (useRegex) {
		try {
			const regex = new RegExp(findText, 'g');
			return { output: input.replace(regex, replaceText) };
		} catch (error) {
			return {
				output: input,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
	return { output: input.replaceAll(findText, replaceText) };
}

function buildSnapshot(params: {
	appTier: AppContextTier;
	activeApp: string | null;
	windowTitle: string | null;
	inlineEditContext: InlineEditContext | null;
	screenText: string | null;
	contextTerms: string[];
	asrContextVocabulary: string[];
}): RecordingContextSnapshot {
	return {
		captureId: 'ime-headless',
		capturedAtMs: 0,
		targetHwnd: 0,
		targetPid: 0,
		effectivePid: 0,
		isSelfWindow: false,
		isSensitiveApp: false,
		activeApp: params.activeApp,
		processName: params.activeApp,
		windowClass: null,
		windowTitle: params.windowTitle,
		appTier: params.appTier,
		inlineEditContext: params.inlineEditContext,
		screenText: params.screenText,
		contextTerms: params.contextTerms,
		asrContextVocabulary: params.asrContextVocabulary,
		diagnostics: {
			tier1Ms: 0,
			uiaMs: null,
			uiaStatus: params.inlineEditContext ? 'ok' : 'disabled',
			ocrMs: null,
			ocrStatus: params.screenText ? 'ok' : 'disabled',
			ocrLanguage: null,
		},
	};
}

export async function simulatePipeline(
	input: PipelineSimulationInput,
): Promise<PipelineSimulationResult> {
	const appTier: AppContextTier = input.appTier ?? 'unknown';
	const activeApp = input.activeApp ?? null;
	const windowTitle = input.windowTitle ?? null;
	const inlineEditContext = input.inlineEditContext ?? null;
	const screenText = input.screenText ?? null;
	const { profile, store } = input;

	const provenance = input.provenance ?? {
		source: 'text',
		windowTitleSource: windowTitle ? 'cli_arg' : 'none',
		inlineContextSource: inlineEditContext
			? 'simulated_file'
			: 'ephemeral_unavailable',
		screenOcrSource: screenText ? 'simulated' : 'ephemeral_unavailable',
	};

	// Step 1: Deterministic autoApply + spoken version normalization (identical to actions.ts)
	const autoApply = applyAutoApplyRules(input.rawText, store);
	const preFixed = normalizeSpokenVersions(autoApply.text);

	// Step 2: Context term + homophone extraction (persisted windowTitle + optional simulated inline/OCR)
	const inlineText = inlineEditContext
		? [
				inlineEditContext.before,
				inlineEditContext.selected,
				inlineEditContext.after,
			]
				.filter(Boolean)
				.join(' ')
		: null;
	const extractedTerms = extractContextTerms(
		{ windowTitle, inlineText, screenText },
		{ limit: 150, blocklist: store.blocklist },
	);
	const mergedTerms: string[] = [...extractedTerms];
	const seenTerms = new Set(mergedTerms.map((t) => t.toLowerCase()));
	for (const extra of input.extraContextTerms ?? []) {
		const clean = extra.trim();
		if (!clean || seenTerms.has(clean.toLowerCase())) continue;
		seenTerms.add(clean.toLowerCase());
		mergedTerms.push(clean);
	}
	const asrContextVocabulary = mergedTerms.slice(0, 24);
	const homophoneHints = extractContextHomophoneHints(
		preFixed,
		{ windowTitle, inlineText, screenText },
		{ maxHints: 6, budgetMs: 12, blocklist: store.blocklist },
	);

	// Step 3: Local heuristic router (analyzePolishLevel)
	const hasDictionaryCandidate = hasDictionaryRecallCandidate(preFixed, store);
	const hasDictOrCtxCandidate =
		homophoneHints.length > 0 || hasDictionaryCandidate;

	const analysis = analyzePolishLevel({
		text: preFixed,
		inlineEditContext,
		skipLlmEnabled: profile.adaptiveEnabled && profile.skipLlmForShortClean,
		hasDictionaryOrContextCandidate: hasDictOrCtxCandidate,
	});

	const punctuationStyle = resolvePunctuationStyle(
		profile.punctuationStyleSetting,
		appTier,
	);

	// Step 4: Transformation routing
	const availableIds = new Set(input.transformations.keys());
	const effectiveTransformationId = resolveAppTransformationId({
		appTier,
		routingMode: profile.routingMode,
		selectedTransformationId: profile.selectedTransformationId,
		tierOverrides: profile.tierOverrides,
		availableTransformationIds: availableIds,
	});
	const transformation = effectiveTransformationId
		? (input.transformations.get(effectiveTransformationId) ?? null)
		: null;

	// Step 5: Fast-path skip_llm or multi-step transformation find_replace + rendering
	const skippedLlm =
		!transformation || analysis.level === 'skip_llm';
	let inferredSkipLlmText: string | null = null;
	let inferredSkipLlmPasteText: string | null = null;

	if (analysis.level === 'skip_llm' || !transformation) {
		inferredSkipLlmText = applyPunctuationStyle(preFixed, punctuationStyle, {
			halfWidthCasual: profile.halfWidthCasual,
		});
		inferredSkipLlmPasteText = profile.smartPunctuationEnabled
			? adjustSmartPunctuation(inferredSkipLlmText, inlineEditContext)
			: inferredSkipLlmText;
	}

	let primaryPromptStepIndex = -1;
	const prePromptFindReplaceSteps: FindReplaceTrace[] = [];
	const postPromptFindReplaceSteps: TransformationStep[] = [];
	let primaryStepInput = preFixed;
	let renderedPrompt: PipelineSimulationResult['renderedPrompt'] = null;
	let retryPlainPrompt: PipelineSimulationResult['retryPlainPrompt'] = null;

	if (transformation) {
		primaryPromptStepIndex = transformation.steps.findIndex(
			(s) => s.type === 'prompt_transform',
		);

		let rolling = preFixed;
		const preEnd =
			primaryPromptStepIndex === -1
				? transformation.steps.length
				: primaryPromptStepIndex;
		for (let i = 0; i < preEnd; i++) {
			const step = transformation.steps[i];
			if (!step || step.type !== 'find_replace') continue;
			const res = applyFindReplaceStep(rolling, step);
			prePromptFindReplaceSteps.push({
				stepId: step.id,
				before: rolling,
				after: res.output,
				changed: res.output !== rolling,
				error: res.error,
			});
			rolling = res.output;
		}
		primaryStepInput = rolling;
	}

	// Step 6: Hotword recall (evaluated on post-find_replace `primaryStepInput` to match session.render 1:1) & ASR vocabulary selection
	const hotwordCtx = buildHotwordPromptContext(primaryStepInput, store);
	const asrVocabulary = selectAsrVocabulary(store, 80, asrContextVocabulary, 96);
	const coreTerms = hotwordCtx.systemBlock
		? hotwordCtx.systemBlock
				.split('\n')
				.map((l) => l.replace(/^- /, '').trim())
				.filter(Boolean)
		: [];
	const dynamicTerms = hotwordCtx.userBlock
		? hotwordCtx.userBlock
				.split('\n')
				.map((l) => l.replace(/^- /, '').trim())
				.filter(Boolean)
		: [];

	if (transformation) {
		if (primaryPromptStepIndex !== -1) {
			for (
				let i = primaryPromptStepIndex + 1;
				i < transformation.steps.length;
				i++
			) {
				const step = transformation.steps[i];
				if (step && step.type === 'find_replace') {
					postPromptFindReplaceSteps.push(step);
				}
			}

			const primaryStep = transformation.steps[primaryPromptStepIndex]!;
			const snapshot = buildSnapshot({
				appTier,
				activeApp,
				windowTitle,
				inlineEditContext,
				screenText,
				contextTerms: mergedTerms,
				asrContextVocabulary,
			});

			const effectiveLevel: PolishLevel =
				analysis.level === 'skip_llm' ? 'light' : analysis.level;
			const resolution = resolvePrimaryPromptRenderOptions(
				{
					context: snapshot,
					level: effectiveLevel,
					punctuationStyle,
					homophoneHints,
					adaptiveEnabled: profile.adaptiveEnabled,
				},
				true,
			);

			const dictService = createInMemoryDictionaryService(store);
			const session = createHotwordSession(dictService);

			const baseSystemTemplate =
				input.overrideSystemPrompt !== undefined &&
				input.overrideSystemPrompt !== null
					? input.overrideSystemPrompt
					: primaryStep['prompt_transform.systemPromptTemplate'];
			const baseUserTemplate =
				primaryStep['prompt_transform.userPromptTemplate'];

			const rendered = await session.render(
				primaryStepInput,
				baseSystemTemplate,
				baseUserTemplate,
				resolution.renderOptions,
			);

			let finalSystemPrompt = rendered.systemPrompt;
			if (
				input.overrideLegend !== undefined &&
				input.overrideLegend !== null &&
				finalSystemPrompt.includes(ADAPTIVE_SYSTEM_LEGEND)
			) {
				finalSystemPrompt = finalSystemPrompt.replace(
					ADAPTIVE_SYSTEM_LEGEND,
					input.overrideLegend.trim(),
				);
			}

			renderedPrompt = {
				applyAdaptive: resolution.applyAdaptive,
				initialLevel: resolution.initialLevel,
				systemPrompt: finalSystemPrompt,
				userPrompt: rendered.userPrompt,
				systemPrefixSha256: sha256Hex(finalSystemPrompt),
			};

			if (resolution.initialLevel === 'inline_replace') {
				const retrySession = createHotwordSession(dictService);
				const retryRendered = await retrySession.render(
					primaryStepInput,
					baseSystemTemplate,
					baseUserTemplate,
					resolution.applyAdaptive
						? {
								includeAdaptiveLegend: true,
								adaptive: {
									level: 'light',
									punctuationStyle,
									appTier,
									inlineEditContext: null,
									homophoneHints,
									contextTerms: mergedTerms,
								},
							}
						: undefined,
				);
				let retrySystem = retryRendered.systemPrompt;
				if (
					input.overrideLegend !== undefined &&
					input.overrideLegend !== null &&
					retrySystem.includes(ADAPTIVE_SYSTEM_LEGEND)
				) {
					retrySystem = retrySystem.replace(
						ADAPTIVE_SYSTEM_LEGEND,
						input.overrideLegend.trim(),
					);
				}
				retryPlainPrompt = {
					systemPrompt: retrySystem,
					userPrompt: retryRendered.userPrompt,
				};
			}
		}
	}

	return {
		profileAssumptions: {
			adaptiveEnabled: profile.adaptiveEnabled,
			skipLlmForShortClean: profile.skipLlmForShortClean,
			punctuationStyleSetting: profile.punctuationStyleSetting,
			halfWidthCasual: profile.halfWidthCasual,
			outputGuardEnabled: profile.outputGuardEnabled,
			routingMode: profile.routingMode,
			selectedTransformationId: profile.selectedTransformationId,
		},
		provenance,
		rawText: input.rawText,
		autoApply,
		preFixed,
		context: {
			appTier,
			activeApp,
			windowTitle,
			contextTerms: mergedTerms,
			asrContextVocabulary,
			homophoneHints,
		},
		hasDictionaryCandidate,
		hasDictOrCtxCandidate,
		analysis,
		punctuationStyle,
		effectiveTransformationId,
		primaryPromptStepIndex,
		prePromptFindReplaceSteps,
		postPromptFindReplaceSteps,
		primaryStepInput,
		hotwords: {
			autoInjectEnabled: store.settings.autoInject,
			coreTerms,
			dynamicTerms,
			injectedEntryIds: hotwordCtx.injectedEntryIds,
			asrVocabulary,
		},
		skippedLlm,
		inferredSkipLlmText,
		inferredSkipLlmPasteText,
		renderedPrompt,
		retryPlainPrompt,
	};
}

/**
 * Applies the exact production post-LLM pipeline from `transformer.ts` L415-525:
 * 1) `evaluateTransformOutput({ spoken: primaryStepInput (preFixed), output })`
 * 2) `stripXmlWrappers`
 * 3) `normalizeSpokenVersions`
 * 4) `applyPunctuationStyle`
 * 5) `sanitizeInlineReplacement` (if inline_replace & accepted)
 * 6) Trailing `find_replace` steps (if any)
 * 7) `adjustSmartPunctuation` (paste-time boundary adjustment)
 */
export function evaluatePostLlmOutput(params: {
	simulation: PipelineSimulationResult;
	rawLlmOutput: string;
	inlineEditContext?: InlineEditContext | null;
	outputGuardEnabled?: boolean;
	smartPunctuationEnabled?: boolean;
	halfWidthCasual?: boolean;
	usedInlineReplaceOverride?: boolean;
}): PostLlmEvaluationResult {
	const { simulation, rawLlmOutput } = params;
	const inlineCtx = params.inlineEditContext ?? null;
	const outputGuardEnabled =
		params.outputGuardEnabled ?? simulation.profileAssumptions.outputGuardEnabled;
	const smartPunctEnabled = params.smartPunctuationEnabled ?? true;
	const halfWidthCasual =
		params.halfWidthCasual ?? simulation.profileAssumptions.halfWidthCasual;

	const usedInlineReplace =
		params.usedInlineReplaceOverride ??
		simulation.renderedPrompt?.initialLevel === 'inline_replace';
	const effectiveMode: TransformGuardMode = usedInlineReplace
		? 'inline_replace'
		: 'dictation';

	let guardDecision: TransformGuardDecision | null = null;
	let fellBackRaw = false;
	let needsRetryPlain = false;
	let afterGuard = rawLlmOutput;

	if (outputGuardEnabled) {
		const decision = evaluateTransformOutput({
			spoken: simulation.primaryStepInput,
			output: rawLlmOutput,
			mode: effectiveMode,
			systemPrompt: simulation.renderedPrompt?.systemPrompt,
			hasSelfCorrection: simulation.analysis.hasSelfCorrection,
		});
		guardDecision = decision;
		if (decision.action === 'retry_plain') {
			needsRetryPlain = true;
			fellBackRaw = true;
			afterGuard = decision.text;
		} else if (decision.action === 'fallback_raw') {
			fellBackRaw = true;
			afterGuard = decision.text;
		} else {
			afterGuard = decision.text;
		}
	}

	const afterXmlStrip = stripXmlWrappers(afterGuard);
	const afterVersionNorm = normalizeSpokenVersions(afterXmlStrip);
	const afterPunctuation = applyPunctuationStyle(
		afterVersionNorm,
		simulation.punctuationStyle,
		{ halfWidthCasual },
	);

	let saved = afterPunctuation;
	if (
		usedInlineReplace &&
		(!guardDecision || guardDecision.action === 'accept') &&
		inlineCtx &&
		saved
	) {
		saved = sanitizeInlineReplacement(
			saved,
			inlineCtx.before,
			inlineCtx.selected,
			inlineCtx.after,
		);
	}
	saved = saved || simulation.primaryStepInput;

	for (const step of simulation.postPromptFindReplaceSteps) {
		const res = applyFindReplaceStep(saved, step);
		saved = res.output;
	}

	const finalPasteText = smartPunctEnabled
		? adjustSmartPunctuation(saved, inlineCtx)
		: saved;

	return {
		rawLlmOutput,
		guardDecision,
		fellBackRaw,
		needsRetryPlain,
		afterGuard,
		afterXmlStrip,
		afterVersionNorm,
		afterPunctuation,
		finalSavedText: saved,
		finalPasteText,
	};
}
