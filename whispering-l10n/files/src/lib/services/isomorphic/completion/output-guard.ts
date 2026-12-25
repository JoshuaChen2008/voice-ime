/**
 * Shared LLM output guardrail implementation (Track 1: `paste-guard`).
 *
 * Track 2 (`context-polish`) imports `stripInvisibleChars`, `countUnits`,
 * `isCollapsed`, and `evaluateTransformOutput` exclusively from here.
 */

// Invisible editor filler characters (Feishu, Notion, web contenteditable).
// Intentionally excludes U+200D (ZWJ) so compound emoji sequences are preserved.
const INVISIBLE_RE = /[\u200b\u2060\ufeff\ufffc]/g;

// CJK Unified Ideographs (Ext A + BMP + Compatibility) OR Latin/number tokens
// (preserving versions/domains/identifiers like "Opus 5.5", "alexchen.dev", "qwen3-asr").
const UNIT_RE =
	/[\u3400-\u9fff\uf900-\ufaff]|[A-Za-z0-9]+(?:[.\-_'][A-Za-z0-9]+)*/g;
const CJK_UNIT_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
const LATIN_UNIT_RE = /[A-Za-z0-9]+(?:[.\-_'][A-Za-z0-9]+)*/g;

const XML_WRAPPER_RE = /^<(transcript|output)>\s*([\s\S]*?)\s*<\/\1>$/i;
const CODE_FENCE_RE = /^```(?:text|txt|markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i;

const META_PREFIX_PATTERNS: RegExp[] = [
	/^(?:好的[，,。！!]?\s*)?(?:以下是|这是)?(?:润色|整理|修改|优化|改写)后的(?:纯)?(?:文本|内容|结果)[：:]\s*/,
	/^\[(?:润色结果|整理结果|输出|待整理原文)\]\s*/,
	/^(?:Sure[,!.]?\s*)?(?:Here(?:'s| is) the (?:polished|cleaned|revised|edited) (?:text|transcript|version))[:：]\s*/i,
];

const ASSISTANT_REFUSAL_PATTERNS: RegExp[] = [
	/^(?:很?非常?)?(?:抱歉|对不起)[，,。！!]?\s*(?:我(?:无法|不能|没办法|没有权限|无法直接|作为)|作为(?:一个)?\s*(?:AI|人工智能|大型?语言模型|语音(?:输入法)?助手))/i,
	/^作为(?:一个)?\s*(?:AI|人工智能|大型?语言模型|语音(?:输入法)?助手)[，,]/i,
	/^我(?:无法|不能)(?:获取|查看|访问|执行|帮您|帮你|直接|回答)(?:实时|当前|你的|您的|该|这个)/,
	/^(?:i'?m\s+)?(?:sorry|apologize)[,.!]?\s+(?:but\s+)?i\s+(?:can'?t|cannot|am unable to|don'?t have access)/i,
	/^as an ai(?:\s+(?:language\s+model|assistant))?\b/i,
	/^i\s+(?:can'?t|cannot)\s+(?:assist|help|comply|fulfill|access|check|browse)\b/i,
	/^(?:好的|没问题|当然可以|明白了|收到)[，,。！!]?\s*(?:我来帮你|让我来|下面为你|以下是(?:关于|为你))/,
	/^(?:Sure|Certainly|Of course)[,!.]?\s+(?:here(?:'s| is) (?:how|a |an |the )|I can help you\b)/i,
];

const TRANSLATION_PROMPT_RE = /\btranslat(?:e|ion)\b|翻译成|译成/i;

export const MIN_SPOKEN_UNITS = 8;
export const MIN_KEPT_RATIO = 0.5;
export const SELF_CORRECTION_MIN_KEPT_RATIO = 0.25;
export const SELF_CORRECTION_MIN_OUTPUT_UNITS = 3;

export type GuardFailureReason =
	| 'empty_output'
	| 'collapsed'
	| 'assistant_refusal'
	| 'assistant_expansion';

export type TransformGuardMode = 'dictation' | 'inline_replace' | 'clipboard';

export interface TransformGuardInput {
	/** Pre-fixed input text (post-autoApply + post-normalizeSpokenVersions), returned verbatim on fallback_raw. */
	spoken: string;
	output: string;
	mode?: TransformGuardMode;
	systemPrompt?: string;
	allowExpansion?: boolean;
	/** True when Track 2 detected explicit self-correction markers (selfCorrectionHits > 0). */
	hasSelfCorrection?: boolean;
}

export type TransformGuardDecision =
	| {
			action: 'accept';
			text: string;
			sanitized: boolean;
			strippedWrapper: boolean;
			spokenUnits: number;
			outputUnits: number;
	  }
	| {
			action: 'retry_plain' | 'fallback_raw';
			text: string;
			reason: GuardFailureReason;
			spokenUnits: number;
			outputUnits: number;
			rawOutputSnippet: string;
	  };

export function stripInvisibleChars(text: string): string {
	return text ? text.replace(INVISIBLE_RE, '') : text;
}

export function countUnits(text: string): number {
	const cleaned = stripInvisibleChars(text);
	if (!cleaned) return 0;
	return cleaned.match(UNIT_RE)?.length ?? 0;
}

export function isCollapsed(
	spoken: string,
	polished: string,
	minSpokenUnits = MIN_SPOKEN_UNITS,
	minKeptRatio = MIN_KEPT_RATIO,
	minOutputUnits = 0,
): boolean {
	const said = countUnits(spoken);
	if (said < minSpokenUnits) return false;
	const kept = countUnits(polished);
	return kept < minOutputUnits || kept < said * minKeptRatio;
}

export function stripMetaWrapper(
	output: string,
	spoken = '',
): { text: string; strippedWrapper: boolean } {
	const spokenClean = stripInvisibleChars(spoken).trim();
	const spokenLower = spokenClean.toLowerCase();
	let current = stripInvisibleChars(output).trim();
	let strippedWrapper = false;

	for (let pass = 0; pass < 3 && current.length > 0; pass++) {
		let changed = false;

		const xmlMatch = current.match(XML_WRAPPER_RE);
		if (xmlMatch) {
			const tag = xmlMatch[1]!.toLowerCase();
			const inner = xmlMatch[2]!.trim();
			if (inner.length > 0 && !spokenLower.includes(`<${tag}>`)) {
				current = inner;
				strippedWrapper = true;
				changed = true;
				continue;
			}
		}

		const fenceMatch = current.match(CODE_FENCE_RE);
		if (fenceMatch && !spokenClean.includes('```')) {
			const inner = fenceMatch[1]!.trim();
			if (inner.length > 0) {
				current = inner;
				strippedWrapper = true;
				changed = true;
				continue;
			}
		}

		for (const pattern of META_PREFIX_PATTERNS) {
			const match = current.match(pattern);
			if (match && !pattern.test(spokenClean)) {
				const remainder = current.slice(match[0].length).trim();
				if (remainder.length > 0) {
					current = remainder;
					strippedWrapper = true;
					changed = true;
					break;
				}
			}
		}

		if (!changed) break;
	}

	return { text: current, strippedWrapper };
}

function detectAssistantRefusal(candidate: string, spoken: string): boolean {
	const spokenClean = stripInvisibleChars(spoken).trim().toLowerCase();
	for (const pattern of ASSISTANT_REFUSAL_PATTERNS) {
		const match = candidate.match(pattern);
		if (!match) continue;
		const matchedCore = match[0].trim().toLowerCase();
		if (matchedCore && !spokenClean.includes(matchedCore)) {
			return true;
		}
	}
	return false;
}

function isExplicitZhToEnTranslation(
	spoken: string,
	candidate: string,
	systemPrompt?: string,
): boolean {
	if (!systemPrompt || !TRANSLATION_PROMPT_RE.test(systemPrompt)) {
		return false;
	}
	const spokenTotal = countUnits(spoken);
	const candTotal = countUnits(candidate);
	if (spokenTotal === 0 || candTotal < Math.max(4, spokenTotal * 0.25)) {
		return false;
	}
	const spokenCjk = stripInvisibleChars(spoken).match(CJK_UNIT_RE)?.length ?? 0;
	const candLatin =
		stripInvisibleChars(candidate).match(LATIN_UNIT_RE)?.length ?? 0;
	return spokenCjk / spokenTotal >= 0.6 && candLatin / candTotal >= 0.6;
}

export function evaluateTransformOutput(
	input: TransformGuardInput,
): TransformGuardDecision {
	const mode: TransformGuardMode = input.mode ?? 'dictation';
	const spokenUnits = countUnits(input.spoken);
	const rawSnippet = stripInvisibleChars(input.output).trim().slice(0, 80);

	const { text: candidate, strippedWrapper } = stripMetaWrapper(
		input.output,
		input.spoken,
	);
	const outputUnits = countUnits(candidate);

	// 1. Empty / invisible-only output check (applies to all modes including clipboard)
	if (
		candidate.length === 0 &&
		stripInvisibleChars(input.spoken).trim().length > 0
	) {
		return {
			action: 'fallback_raw',
			text: input.spoken,
			reason: 'empty_output',
			spokenUnits,
			outputUnits: 0,
			rawOutputSnippet: rawSnippet,
		};
	}

	// Clipboard transforms may intentionally summarize or rewrite arbitrary text.
	if (mode === 'clipboard') {
		return {
			action: 'accept',
			text: candidate,
			sanitized: candidate !== input.output,
			strippedWrapper,
			spokenUnits,
			outputUnits,
		};
	}

	// 2. Assistant refusal / AI identity / conversational execution hijack check
	if (detectAssistantRefusal(candidate, input.spoken)) {
		return {
			action: 'fallback_raw',
			text: input.spoken,
			reason: 'assistant_refusal',
			spokenUnits,
			outputUnits,
			rawOutputSnippet: rawSnippet,
		};
	}

	// 3. Assistant answer expansion explosion check
	if (
		!input.allowExpansion &&
		spokenUnits >= 3 &&
		outputUnits > Math.max(spokenUnits * 2.5, spokenUnits + 25)
	) {
		return {
			action: 'fallback_raw',
			text: input.spoken,
			reason: 'assistant_expansion',
			spokenUnits,
			outputUnits,
			rawOutputSnippet: rawSnippet,
		};
	}

	// 4. Collapse / swallow check (strict 50% default; relaxed 25% + >=3 units only for
	// non-inline_replace self-correction utterances per #19).
	const relaxForSelfCorrection =
		mode !== 'inline_replace' && input.hasSelfCorrection === true;
	const minRatio = relaxForSelfCorrection
		? SELF_CORRECTION_MIN_KEPT_RATIO
		: MIN_KEPT_RATIO;
	const minOutUnits = relaxForSelfCorrection
		? SELF_CORRECTION_MIN_OUTPUT_UNITS
		: 0;

	if (
		!isExplicitZhToEnTranslation(input.spoken, candidate, input.systemPrompt) &&
		isCollapsed(input.spoken, candidate, MIN_SPOKEN_UNITS, minRatio, minOutUnits)
	) {
		return {
			action: mode === 'inline_replace' ? 'retry_plain' : 'fallback_raw',
			text: input.spoken,
			reason: 'collapsed',
			spokenUnits,
			outputUnits,
			rawOutputSnippet: rawSnippet,
		};
	}

	return {
		action: 'accept',
		text: candidate,
		sanitized: candidate !== input.output,
		strippedWrapper,
		spokenUnits,
		outputUnits,
	};
}
