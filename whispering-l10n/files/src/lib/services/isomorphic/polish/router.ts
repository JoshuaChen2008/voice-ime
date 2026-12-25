import { countUnits, stripInvisibleChars } from '../completion/output-guard';
import { DEFAULT_TIER_TRANSFORMATION_IDS } from '../context/app-classifier';
import type {
	AppContextTier,
	InlineEditContext,
	PolishLevel,
	PunctuationStyle,
} from '../context/types';

export const DISABLED_TRANSFORMATION_SENTINEL = '__none__';

const CN_DIGITS = '零一二三四五六七八九';
const CN_DIGIT_MAP: Record<string, string> = {
	零: '0',
	〇: '0',
	一: '1',
	二: '2',
	三: '3',
	四: '4',
	五: '5',
	六: '6',
	七: '7',
	八: '8',
	九: '9',
};

const MODEL_CANONICAL_NAMES: Record<string, string> = {
	opus: 'Opus',
	sonnet: 'Sonnet',
	haiku: 'Haiku',
	claude: 'Claude',
	gemini: 'Gemini',
	qwen: 'Qwen',
	gpt: 'GPT',
};

// Rule A: "Opus五点六" / "Qwen 三点五" -> "Opus 5.6". Never touch clock times ("Zoom 三点五十分", "Slack 五点一刻").
const SPOKEN_DECIMAL_VER_RE = new RegExp(
	`(?<=[A-Za-z])(\\s*)([${CN_DIGITS}])点([${CN_DIGITS}])(?![${CN_DIGITS}十百刻分半整钟])`,
	'g',
);

const VERSION_UNIT_NEG_LOOKAHEAD =
	'(?![0-9.a-zA-Z%]|\\s*(?:年|月|日|号|人|个|次|天|小时|分钟|秒|毫秒|微秒|ms|px|元|块|刀|美元|美金|万|千|百|亿|行|页|条|篇|步|岁|楼|米|GB|MB|KB|TB|B\\b))';

const CLAUDE_VER_ASCII_RE = new RegExp(
	`(?<![A-Za-z0-9])(Opus|Sonnet|Haiku)[\\s\\-]*([3-9])([1-9])${VERSION_UNIT_NEG_LOOKAHEAD}`,
	'gi',
);
const CLAUDE_VER_CN_RE = new RegExp(
	`(?<![A-Za-z0-9])(Opus|Sonnet|Haiku)[\\s\\-]*([三四五六七八九])([一二三四五六七八九])${VERSION_UNIT_NEG_LOOKAHEAD}`,
	'gi',
);
const OTHER_LLM_VER_ASCII_RE = new RegExp(
	`(?<![A-Za-z0-9])(Claude|Gemini|Qwen|GPT)[\\s\\-]*([2-6])(5)${VERSION_UNIT_NEG_LOOKAHEAD}`,
	'gi',
);
const OTHER_LLM_VER_CN_RE = new RegExp(
	`(?<![A-Za-z0-9])(Claude|Gemini|Qwen|GPT)[\\s\\-]*([二三四五六])(五)${VERSION_UNIT_NEG_LOOKAHEAD}`,
	'gi',
);

// Matches asr_server/server.py `_DISALLOWED_SCRIPT_RE` (non-ZH/EN script leakage).
const DISALLOWED_SCRIPT_RE =
	/[\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u0590-\u06FF\u0750-\u077F\u0900-\u097F\u0E00-\u0E7F\u1100-\u11FF\u1E00-\u1EFF\u3040-\u309F\u30A0-\u30FF\u3130-\u318F\u31F0-\u31FF\uA960-\uA97F\uAC00-\uD7AF\uD7B0-\uD7FF\uFF66-\uFF9F]/;

const PUNCT_SPLIT_RE = /[，。！？,.!?;；：:\n]+/;

const STUTTER_PATTERNS = [
	/(这个|那个|就是|然后|如果|但是|而且|还是|因为|所以|可以|应该|可能|其实|觉得|感觉|比较|一个|还有)\s*[，,]?\s*\1/g,
	/([\u4e00-\u9fff])\1{2,}/g,
	/(我我|你你|他他|它它|做做|还跟我还跟我)/g,
	/\b([A-Za-z]{2,})\s+\1\b/gi,
	/([A-Za-z0-9\u4e00-\u9fff]{2,5})[，,\s]*\1/g,
	/一个[\u4e00-\u9fff]{1,4}一个[\u4e00-\u9fff]{0,4}一个/g,
] as const;

const REDUPLICATION_ALLOWLIST = new Set([
	'一个一个',
	'一步一步',
	'一点一点',
	'一天一天',
	'一次一次',
	'一遍一遍',
	'一起一起',
	'研究研究',
	'讨论讨论',
	'整理整理',
	'收拾收拾',
	'考虑考虑',
	'商量商量',
	'休息休息',
	'折腾折腾',
	'打磨打磨',
	'溜达溜达',
	'放松放松',
	'体验体验',
	'对比对比',
	'复盘复盘',
	'开源开源',
	'牛逼牛逼',
	'哈哈哈哈',
	'呵呵呵呵',
]);

const SELF_CORRECTION_PATTERNS = [
	/(?<=.{4})(?:不对[，,]|不是[，,]我的意思是|重说|重来|算了[，,]|确切说|准确来说|换句话说|等一下[，,])/g,
	/(?:我要说啥|叫什么来着|这个叫什么|不是很[，,]就|它能不能[，,]?就是|打包成[，,]?就是|导出到[，,]?就)/g,
	/(?:当做|当作)[^\u4e00-\u9fff]{0,2}(?:一定要|改成|换成|变成)/g,
	/(?:有一个[^\n，。！？]{0,8}有一个|还是得我们[^\n，。！？]{0,4}还是得我)/g,
	/能不能[^，。！？?]{1,18}[，,]?\s*哦/g,
	/(?<=.{6})哦[，,]?\s*(?:还有|然后|对了)/g,
	/\b(?:i mean|wait no|actually no|scratch that|sorry i meant)\b/gi,
] as const;

const INCOMPLETE_CLAUSE_RESTART_PATTERNS = [
	/[\u4e00-\u9fff]{2,10}的[，,]\s*(?:就是|我是说|哎|然后|如果|其实|那个|这个|我可能)/g,
	/(?:我需要一个东西|我想说的(?:是|这里)|主要(?:就是|是)|关键(?:就是|是))[，,]\s*(?:就是|其实|它|那)/g,
	/(?:前[面边].{1,16}[，,].{0,8}(?:后[面边]|第一句)|那是这种)/g,
] as const;

const CROSS_CLAUSE_REPEAT_RE = /([\u4e00-\u9fff]{4,10}).{1,48}\1/g;
const CROSS_CLAUSE_REPEAT_IGNORE = [
	'如果',
	'因为',
	'所以',
	'但是',
	'虽然',
	'不是',
	'还是',
	'觉得',
	'可以',
	'应该',
];

const FILLER_RE =
	/(?:就是说|就是|然后|那个|这个|其实|比如说|怎么说|你知道吗|这种东西|什么东西|之类|什么的|(?:^|[，,。！？\s])(?:嗯|呃|哎|哦|啊|哈|嘛)(?=[，,。！？\s]|$)|\b(?:um|uh|you know|sort of|kind of)\b)/gi;

const TOPIC_TRANSITION_RE =
	/(?:然后|还有|另外|顺便|对了|以及|再一个|还有一个|第一|第二|第三|首先|其次|最后|一方面|另一方面)/g;

const DISCOURSE_MARKER_RE =
	/(?:另外|还有|再有|再|另)(?:的)?(?:一个|一)(?:小)?(?:点|个点|方面|件事)|回到(?:我)?(?:前面|刚才|刚刚|上面|一开始)|(?:前面|刚才|刚刚)(?:来)?(?:说|讲|提)(?:的|到|过)|(?:是什么|为什么|怎么做|做了什么|什么意思)[^，,。.？?\n]{0,12}[？?]\s*(?:首先|第一|其实|就是|因为|主要)/g;

const QUESTION_MARK_RE = /[?？]/g;

export type PolishAnalysis = {
	level: PolishLevel;
	units: number;
	score: number;
	reasons: string[];
	stutterHits: number;
	selfCorrectionHits: number;
	hasSelfCorrection: boolean;
	restartHits: number;
	fillerCount: number;
	discursive: boolean;
};

/**
 * Normalizes spoken AI/software versions:
 * - Rule A: "Opus 五点六" -> "Opus 5.6" (leaves clock times like "Zoom 三点五十分" intact)
 * - Rule B: "Opus 55" / "Opus 五五" -> "Opus 5.5", "Gemini 25" -> "Gemini 2.5", "GPT 45" -> "GPT-4.5"
 */
export function normalizeSpokenVersions(text: string): string {
	if (!text) return text;
	const fmt = (modelRaw: string, major: string, minor: string) => {
		const canon = MODEL_CANONICAL_NAMES[modelRaw.toLowerCase()] ?? modelRaw;
		const sep = canon === 'GPT' ? '-' : ' ';
		return `${canon}${sep}${major}.${minor}`;
	};

	let out = text.replace(
		SPOKEN_DECIMAL_VER_RE,
		(_m, ws: string, d1: string, d2: string) =>
			`${ws || ' '}${CN_DIGITS.indexOf(d1)}.${CN_DIGITS.indexOf(d2)}`,
	);
	out = out.replace(CLAUDE_VER_ASCII_RE, (_m, model: string, d1: string, d2: string) =>
		fmt(model, d1, d2),
	);
	out = out.replace(
		CLAUDE_VER_CN_RE,
		(_m, model: string, d1: string, d2: string) =>
			fmt(model, CN_DIGIT_MAP[d1] ?? d1, CN_DIGIT_MAP[d2] ?? d2),
	);
	out = out.replace(
		OTHER_LLM_VER_ASCII_RE,
		(_m, model: string, d1: string, d2: string) => fmt(model, d1, d2),
	);
	out = out.replace(
		OTHER_LLM_VER_CN_RE,
		(_m, model: string, d1: string, d2: string) =>
			fmt(model, CN_DIGIT_MAP[d1] ?? d1, CN_DIGIT_MAP[d2] ?? d2),
	);
	return out;
}

export function hasDisallowedScript(text: string): boolean {
	return DISALLOWED_SCRIPT_RE.test(text);
}

function countStutterHits(text: string): number {
	let hits = 0;
	for (let idx = 0; idx < STUTTER_PATTERNS.length; idx++) {
		const pat = STUTTER_PATTERNS[idx]!;
		for (const m of text.matchAll(pat)) {
			if (idx === 4 && REDUPLICATION_ALLOWLIST.has(m[0])) continue;
			hits += 1;
		}
	}
	return hits;
}

function countRestartHits(text: string): number {
	let hits = 0;
	for (const pat of INCOMPLETE_CLAUSE_RESTART_PATTERNS) {
		hits += Array.from(text.matchAll(pat)).length;
	}
	for (const m of text.matchAll(CROSS_CLAUSE_REPEAT_RE)) {
		const phrase = m[1] ?? '';
		if (
			!CROSS_CLAUSE_REPEAT_IGNORE.some(
				(ig) => phrase.startsWith(ig) && phrase.length <= 4,
			)
		) {
			hits += 1;
		}
	}
	return hits;
}

function countMatches(text: string, re: RegExp): number {
	return Array.from(text.matchAll(re)).length;
}

export function isTrueInlineEdit(
	inlineEditContext: InlineEditContext | null | undefined,
): boolean {
	if (!inlineEditContext) return false;
	const visSelected = stripInvisibleChars(inlineEditContext.selected).trim();
	const visAfter = stripInvisibleChars(inlineEditContext.after).trim();
	return visSelected.length > 0 || visAfter.length > 0;
}

/**
 * Local zero-latency heuristic polish router (`skip_llm` / `light` / `medium` / `restructure` / `inline_replace`).
 * Uses `countUnits` and `stripInvisibleChars` exclusively from Track 1 `completion/output-guard.ts`.
 */
export function analyzePolishLevel(params: {
	text: string;
	inlineEditContext?: InlineEditContext | null;
	skipLlmEnabled?: boolean;
	hasDictionaryOrContextCandidate?: boolean;
}): PolishAnalysis {
	const text = stripInvisibleChars(params.text).trim();
	const units = countUnits(text);

	let score = 0;
	const reasons: string[] = [];

	const stutterHits = units > 10 ? countStutterHits(text) : 0;
	if (stutterHits >= 2) {
		score += 3;
		reasons.push(`stutter:${stutterHits}`);
	} else if (stutterHits === 1) {
		score += 2;
		reasons.push('stutter:1');
	}

	let selfCorrectionHits = 0;
	for (const pat of SELF_CORRECTION_PATTERNS) {
		selfCorrectionHits += countMatches(text, pat);
	}
	if (selfCorrectionHits >= 2) {
		score += 5;
		reasons.push(`self_correction:${selfCorrectionHits}`);
	} else if (selfCorrectionHits === 1) {
		score += 3;
		reasons.push('self_correction:1');
	}

	const restartHits = units >= 18 ? countRestartHits(text) : 0;
	if (restartHits >= 2) {
		score += 5;
		reasons.push(`restart:${restartHits}`);
	} else if (restartHits === 1) {
		score += 3;
		reasons.push('restart:1');
	}

	const fillerCount = countMatches(text, FILLER_RE);
	const fillerDensity = fillerCount / Math.max(units, 1);
	if (fillerCount >= 5 || (units >= 22 && fillerDensity >= 0.08)) {
		score += 3;
		reasons.push(`fillers:${fillerCount}`);
	} else if (fillerCount >= 2 || (units >= 22 && fillerDensity >= 0.05)) {
		score += 2;
		reasons.push(`fillers:${fillerCount}`);
	}

	const topicCount = countMatches(text, TOPIC_TRANSITION_RE);
	const qCount = countMatches(text, QUESTION_MARK_RE);
	if (topicCount >= 3 || (units >= 55 && qCount >= 3)) {
		score += 3;
		reasons.push(`multi_topic:${topicCount}/q:${qCount}`);
	} else if (topicCount >= 2 || (units >= 45 && qCount >= 2)) {
		score += 2;
		reasons.push(`multi_topic:${topicCount}/q:${qCount}`);
	}

	const discourseCount = countMatches(text, DISCOURSE_MARKER_RE);
	const discursive = units >= 100 && discourseCount >= 2;
	if (discursive) {
		score += 5;
		reasons.push(`discursive:${discourseCount}`);
	}

	const ranhouCount = countMatches(text, /然后/g);
	const jiushiCount = countMatches(text, /就是/g);
	if (ranhouCount >= 2 || jiushiCount >= 3) {
		score += 2;
		reasons.push(`chained:rh${ranhouCount}/js${jiushiCount}`);
	}

	const spans = text
		.split(PUNCT_SPLIT_RE)
		.map((s) => s.trim())
		.filter(Boolean)
		.map((s) => countUnits(s));
	const maxSpan = spans.length > 0 ? Math.max(...spans) : 0;
	if (maxSpan >= 32) {
		score += 2;
		reasons.push(`run_on:${maxSpan}`);
	}

	if (units >= 100) {
		score += 3;
		reasons.push(`very_long:${units}`);
	} else if (units >= 68) {
		score += 2;
		reasons.push(`long:${units}`);
	} else if (units >= 36) {
		score += 1;
		reasons.push(`medium_len:${units}`);
	}

	const inlineEdit = isTrueInlineEdit(params.inlineEditContext);
	let level: PolishLevel;
	if (inlineEdit) {
		level = 'inline_replace';
		reasons.push('inline_edit');
	} else if (
		(params.skipLlmEnabled ?? true) &&
		units > 0 &&
		units <= 6 &&
		stutterHits === 0 &&
		selfCorrectionHits === 0 &&
		restartHits === 0 &&
		fillerCount === 0 &&
		!hasDisallowedScript(text) &&
		!params.hasDictionaryOrContextCandidate
	) {
		level = 'skip_llm';
		reasons.push('short_clean');
	} else if (
		units <= 15 &&
		selfCorrectionHits === 0 &&
		stutterHits === 0 &&
		restartHits === 0
	) {
		level = 'light';
	} else if (
		score >= 4 ||
		(units >= 45 && (restartHits >= 1 || selfCorrectionHits >= 1)) ||
		(units >= 60 && score >= 3) ||
		units >= 85
	) {
		level = 'restructure';
	} else if (
		score >= 2 ||
		units >= 32 ||
		restartHits >= 1 ||
		selfCorrectionHits >= 1
	) {
		level = 'medium';
	} else {
		level = 'light';
	}

	return {
		level,
		units,
		score,
		reasons,
		stutterHits,
		selfCorrectionHits,
		hasSelfCorrection: selfCorrectionHits > 0,
		restartHits,
		fillerCount,
		discursive,
	};
}

export function resolvePunctuationStyle(
	setting: 'auto' | 'casual' | 'formal',
	appTier: AppContextTier,
): PunctuationStyle {
	if (setting === 'casual' || setting === 'formal') return setting;
	switch (appTier) {
		case 'coding_terminal':
		case 'agent_chat':
		case 'chat_social':
			return 'casual';
		case 'note_writing':
		case 'browser_general':
		case 'unknown':
			return 'formal';
	}
}

export type TierRoutingOverrides = Partial<
	Record<Exclude<AppContextTier, 'unknown'>, string | null>
>;

/**
 * Resolves the effective Transformation ID for the current foreground app tier.
 *
 * Explicit opt-out safety (#19 T2.4): when `selectedTransformationId === null` AND
 * no per-tier override is configured for the current tier, `'auto'` routing MUST
 * return `null` (never silently activating a cloud LLM transformation).
 */
export function resolveAppTransformationId(params: {
	appTier: AppContextTier;
	routingMode: 'auto' | 'manual';
	selectedTransformationId: string | null;
	tierOverrides: TierRoutingOverrides;
	availableTransformationIds: ReadonlySet<string>;
}): string | null {
	const {
		appTier,
		routingMode,
		selectedTransformationId,
		tierOverrides,
		availableTransformationIds,
	} = params;

	if (routingMode === 'manual') {
		return selectedTransformationId;
	}

	const tierOverride =
		appTier !== 'unknown' ? (tierOverrides[appTier] ?? null) : null;

	if (tierOverride === DISABLED_TRANSFORMATION_SENTINEL) {
		return null;
	}
	if (tierOverride && availableTransformationIds.has(tierOverride)) {
		return tierOverride;
	}

	// Explicit opt-out safety: do not auto-activate LLM if user deselected transformations globally.
	if (!selectedTransformationId) {
		return null;
	}

	const presetId = DEFAULT_TIER_TRANSFORMATION_IDS[appTier];
	if (presetId && availableTransformationIds.has(presetId)) {
		return presetId;
	}

	return selectedTransformationId;
}
