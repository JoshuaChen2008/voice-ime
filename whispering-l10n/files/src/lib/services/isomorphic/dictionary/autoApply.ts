import { isAsciiText } from './phonetics';
import {
	normalize,
	resolveDictionarySettings,
	type DictionaryStore,
} from './schema';

export type AppliedAutoRule = {
	entryId: string;
	wrong: string;
	right: string;
};

export type AutoApplyResult = {
	text: string;
	appliedRules: AppliedAutoRule[];
};

type CompiledRule = {
	entryId: string;
	wrong: string;
	wrongKey: string;
	right: string;
	isPureAscii: boolean;
	hasDotOrHyphen: boolean;
};

type CompiledMatcher = {
	signature: string;
	regex: RegExp | null;
	rulesByLower: Map<string, CompiledRule>;
};

let cachedMatcher: CompiledMatcher | null = null;

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPureAsciiString(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) >= 128) return false;
	}
	return text.length > 0;
}

function isAsciiWordOrDash(ch: string): boolean {
	return /^[A-Za-z0-9_-]$/.test(ch);
}

function isAsciiWordDotDash(ch: string): boolean {
	return /^[A-Za-z0-9_.-]$/.test(ch);
}

function isAsciiAlnum(ch: string): boolean {
	return /^[A-Za-z0-9]$/.test(ch);
}

function hasValidAsciiBoundaries(
	text: string,
	index: number,
	length: number,
	hasDotOrHyphen: boolean,
): boolean {
	const prev = index > 0 ? text.charAt(index - 1) : '';
	const next = index + length < text.length ? text.charAt(index + length) : '';
	const nextNext =
		index + length + 1 < text.length ? text.charAt(index + length + 1) : '';

	if (hasDotOrHyphen) {
		if (prev && /^[A-Za-z0-9_]$/.test(prev)) return false;
		if (next && /^[A-Za-z0-9_]$/.test(next)) return false;
		return true;
	}

	if (prev && isAsciiWordDotDash(prev)) return false;
	if (next && isAsciiWordOrDash(next)) return false;
	if (next === '.' && nextNext && isAsciiAlnum(nextNext)) return false;
	return true;
}

function buildSignature(store: DictionaryStore): string {
	const settings = resolveDictionarySettings(store.settings);
	if (!settings.autoApplyEnabled) return 'off';
	const parts: string[] = [store.updatedAt, String(store.entries.length)];
	for (const entry of store.entries) {
		if (!entry.enabled || !entry.autoApply) continue;
		const active = (entry.aliasEvidence ?? [])
			.filter((ev) => ev.autoApply && ev.rejections === 0)
			.map((ev) => `${ev.alias}->${entry.term}`);
		if (active.length) parts.push(`${entry.id}:${active.join(',')}`);
	}
	return parts.join('|');
}

function compileMatcher(store: DictionaryStore): CompiledMatcher {
	const signature = buildSignature(store);
	if (cachedMatcher && cachedMatcher.signature === signature) {
		return cachedMatcher;
	}

	const settings = resolveDictionarySettings(store.settings);
	if (!settings.autoApplyEnabled) {
		cachedMatcher = { signature, regex: null, rulesByLower: new Map() };
		return cachedMatcher;
	}

	const rules: CompiledRule[] = [];
	const seenWrong = new Set<string>();

	for (const entry of store.entries) {
		if (!entry.enabled || !entry.autoApply) continue;
		const term = entry.term.trim();
		if (!term) continue;

		for (const ev of entry.aliasEvidence ?? []) {
			if (!ev.autoApply || ev.rejections > 0) continue;
			const wrong = ev.alias.trim();
			if (!wrong) continue;
			const wrongKey = normalize(wrong);
			if (!wrongKey || wrong === term || seenWrong.has(wrongKey)) {
				continue;
			}
			// Guard: non-ASCII rules require >=2 characters.
			const pureAscii = isPureAsciiString(wrong) && isAsciiText(wrong);
			if (!pureAscii && Array.from(wrong).length < 2) continue;

			seenWrong.add(wrongKey);
			rules.push({
				entryId: entry.id,
				wrong,
				wrongKey,
				right: term,
				isPureAscii: pureAscii,
				hasDotOrHyphen: wrong.includes('.') || wrong.includes('-'),
			});
		}
	}

	if (rules.length === 0) {
		cachedMatcher = { signature, regex: null, rulesByLower: new Map() };
		return cachedMatcher;
	}

	// Longest-match-first prevents shorter substrings from hijacking longer phrases.
	rules.sort(
		(a, b) =>
			b.wrong.length - a.wrong.length || a.wrongKey.localeCompare(b.wrongKey),
	);

	const rulesByLower = new Map<string, CompiledRule>();
	const branches: string[] = [];
	for (const rule of rules) {
		rulesByLower.set(rule.wrongKey, rule);
		branches.push(escapeRegex(rule.wrong));
	}

	// Single-pass alternation ensures replacements are NEVER re-scanned (no A->B->C chaining).
	const regex = new RegExp(branches.join('|'), 'gi');
	cachedMatcher = { signature, regex, rulesByLower };
	return cachedMatcher;
}

/**
 * Deterministically apply eligible `autoApply` alias -> term replacements in a
 * single non-overlapping pass (longest-match-first, ASCII boundary-aware).
 */
export function applyAutoApplyRules(
	text: string,
	store: DictionaryStore,
): AutoApplyResult {
	if (!text) return { text, appliedRules: [] };
	const compiled = compileMatcher(store);
	if (!compiled.regex) return { text, appliedRules: [] };

	const applied: AppliedAutoRule[] = [];
	const seenApplied = new Set<string>();
	compiled.regex.lastIndex = 0;

	const output = text.replace(compiled.regex, (matched, offset: number) => {
		const rule = compiled.rulesByLower.get(matched.toLowerCase());
		if (!rule) return matched;
		if (
			rule.isPureAscii &&
			!hasValidAsciiBoundaries(text, offset, matched.length, rule.hasDotOrHyphen)
		) {
			return matched;
		}
		if (matched === rule.right) return matched;
		const key = `${rule.entryId}\0${rule.wrongKey}`;
		if (!seenApplied.has(key)) {
			seenApplied.add(key);
			applied.push({
				entryId: rule.entryId,
				wrong: rule.wrong,
				right: rule.right,
			});
		}
		return rule.right;
	});

	return { text: output, appliedRules: applied };
}

/** Test-only helper to clear the compiled matcher cache. */
export function clearAutoApplyCache(): void {
	cachedMatcher = null;
}
