import {
	cleanPairSide,
	isCjkText,
	isPunctOrSpace,
	LEARN_MAX_LEN,
} from './phonetics';

const UNIT_RE = /[A-Za-z0-9][A-Za-z0-9.\-_+']*|[㐀-鿿]|\s+|./gs;
const CJK_SINGLE_RE = /^[\u3400-\u9fff]$/;

const MAX_DIFF_UNITS = 2_048;
const MAX_PAIR_UNITS = 8;
const MAX_UNSPACED_CHARS = 24;
const MAX_TARGETS_PER_OBSERVATION = 3;

export type EditPair = {
	wrong: string;
	right: string;
};

type Opcode = {
	tag: 'equal' | 'replace' | 'delete' | 'insert';
	i1: number;
	i2: number;
	j1: number;
	j2: number;
};

/**
 * Produce a comparison-only normalized representation aligned with
 * Rust `lexicon_observer::accessibility_comparable`.
 */
export function normalizeComparableText(text: string): string {
	return (text || '')
		.replace(/\r\n/g, '\n')
		.replace(/\r/g, '\n')
		.replace(/\u2028|\u2029/g, '\n')
		.replace(/\u00a0/g, ' ')
		.replace(/[\u200b\u2060\ufeff\ufffc]/g, '')
		.split('\n')
		.map((line) => (line.trim().length === 0 ? '' : line))
		.join('\n')
		.trim()
		.normalize('NFC');
}

export function tokenizeUnits(text: string): string[] {
	if (!text) return [];
	return text.match(UNIT_RE) ?? [];
}

/**
 * Compute minimal diff opcodes over unit arrays using prefix/suffix trimming
 * plus DP LCS on the differing middle span. Bounded by `MAX_DIFF_UNITS`.
 */
function diffOpcodes(a: readonly string[], b: readonly string[]): Opcode[] {
	const n = a.length;
	const m = b.length;

	let prefix = 0;
	while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < n - prefix &&
		suffix < m - prefix &&
		a[n - 1 - suffix] === b[m - 1 - suffix]
	) {
		suffix++;
	}

	const aMidLen = n - prefix - suffix;
	const bMidLen = m - prefix - suffix;
	const ops: Opcode[] = [];
	if (prefix > 0) {
		ops.push({ tag: 'equal', i1: 0, i2: prefix, j1: 0, j2: prefix });
	}

	if (aMidLen === 0 && bMidLen === 0) {
		if (suffix > 0) {
			ops.push({
				tag: 'equal',
				i1: n - suffix,
				i2: n,
				j1: m - suffix,
				j2: m,
			});
		}
		return ops;
	}

	if (aMidLen === 0) {
		ops.push({
			tag: 'insert',
			i1: prefix,
			i2: prefix,
			j1: prefix,
			j2: prefix + bMidLen,
		});
	} else if (bMidLen === 0) {
		ops.push({
			tag: 'delete',
			i1: prefix,
			i2: prefix + aMidLen,
			j1: prefix,
			j2: prefix,
		});
	} else if (aMidLen * bMidLen > 650_000) {
		// Huge differing middle span is always a wholesale rewrite (>50% changed).
		ops.push({
			tag: 'replace',
			i1: prefix,
			i2: prefix + aMidLen,
			j1: prefix,
			j2: prefix + bMidLen,
		});
	} else {
		// Standard LCS table on the differing middle span.
		const cols = bMidLen + 1;
		const dp = new Int32Array((aMidLen + 1) * cols);
		for (let i = aMidLen - 1; i >= 0; i--) {
			const ai = a[prefix + i];
			const rowOffset = i * cols;
			const nextRowOffset = (i + 1) * cols;
			for (let j = bMidLen - 1; j >= 0; j--) {
				if (ai === b[prefix + j]) {
					dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
				} else {
					const down = dp[nextRowOffset + j]!;
					const right = dp[rowOffset + j + 1]!;
					dp[rowOffset + j] = down >= right ? down : right;
				}
			}
		}

		// Reconstruct matches and group contiguous non-matching spans into opcodes.
		let i = 0;
		let j = 0;
		let hunkStartI = -1;
		let hunkStartJ = -1;

		const flushHunk = (endI: number, endJ: number) => {
			if (hunkStartI === -1) return;
			const hasDel = endI > hunkStartI;
			const hasIns = endJ > hunkStartJ;
			if (hasDel && hasIns) {
				ops.push({
					tag: 'replace',
					i1: prefix + hunkStartI,
					i2: prefix + endI,
					j1: prefix + hunkStartJ,
					j2: prefix + endJ,
				});
			} else if (hasDel) {
				ops.push({
					tag: 'delete',
					i1: prefix + hunkStartI,
					i2: prefix + endI,
					j1: prefix + hunkStartJ,
					j2: prefix + endJ,
				});
			} else if (hasIns) {
				ops.push({
					tag: 'insert',
					i1: prefix + hunkStartI,
					i2: prefix + endI,
					j1: prefix + hunkStartJ,
					j2: prefix + endJ,
				});
			}
			hunkStartI = -1;
			hunkStartJ = -1;
		};

		while (i < aMidLen && j < bMidLen) {
			if (a[prefix + i] === b[prefix + j]) {
				flushHunk(i, j);
				const eqStartI = i;
				const eqStartJ = j;
				while (
					i < aMidLen &&
					j < bMidLen &&
					a[prefix + i] === b[prefix + j]
				) {
					i++;
					j++;
				}
				ops.push({
					tag: 'equal',
					i1: prefix + eqStartI,
					i2: prefix + i,
					j1: prefix + eqStartJ,
					j2: prefix + j,
				});
			} else {
				if (hunkStartI === -1) {
					hunkStartI = i;
					hunkStartJ = j;
				}
				const down = dp[(i + 1) * cols + j]!;
				const right = dp[i * cols + j + 1]!;
				if (down >= right) i++;
				else j++;
			}
		}

		if (i < aMidLen || j < bMidLen) {
			if (hunkStartI === -1) {
				hunkStartI = i;
				hunkStartJ = j;
			}
			flushHunk(aMidLen, bMidLen);
		} else {
			flushHunk(i, j);
		}
	}

	if (suffix > 0) {
		ops.push({
			tag: 'equal',
			i1: n - suffix,
			i2: n,
			j1: m - suffix,
			j2: m,
		});
	}
	return ops;
}

/**
 * True while `corrected` preserves at least half of original spaced ASCII/Latin words
 * (case-insensitive). Unspaced scripts (CJK) are checked by unit-change budget.
 */
export function keepsMostWords(original: string, corrected: string): boolean {
	const extractSpaced = (text: string) =>
		normalizeComparableText(text)
			.match(/[A-Za-z0-9][A-Za-z0-9.\-_+']*/g)
			?.map((w) => w.toLowerCase()) ?? [];
	const origWords = extractSpaced(original);
	if (origWords.length === 0) return true;
	const corrWords = extractSpaced(corrected);
	const ops = diffOpcodes(origWords, corrWords);
	let removed = 0;
	for (const op of ops) {
		if (op.tag === 'delete' || op.tag === 'replace') {
			removed += op.i2 - op.i1;
		}
	}
	return removed * 2 <= origWords.length;
}

/**
 * Extract minimal word-level `(wrong -> right)` replacement pairs between
 * originally pasted text and the user's finalized text.
 *
 * Returns `[]` for whole-sentence rewrites (`> maxOps` non-trivial ops or
 * `> 50%` units changed), pure insertions/deletions, or punctuation-only edits.
 */
export function extractEditPairs(
	original: string,
	edited: string,
	{ maxOps = 4 }: { maxOps?: number } = {},
): EditPair[] {
	const normOrig = normalizeComparableText(original);
	const normEdit = normalizeComparableText(edited);
	if (!normOrig || !normEdit || normOrig === normEdit) return [];

	const a = tokenizeUnits(normOrig);
	const b = tokenizeUnits(normEdit);
	if (
		a.length === 0 ||
		b.length === 0 ||
		a.length > MAX_DIFF_UNITS ||
		b.length > MAX_DIFF_UNITS
	) {
		return [];
	}

	if (!keepsMostWords(normOrig, normEdit)) return [];

	const nonEqual = diffOpcodes(a, b).filter((op) => {
		if (op.tag === 'equal') return false;
		const left = a.slice(op.i1, op.i2).join('');
		const right = b.slice(op.j1, op.j2).join('');
		return !(isPunctOrSpace(left) && isPunctOrSpace(right));
	});

	if (nonEqual.length === 0 || nonEqual.length > maxOps) return [];

	const changedUnits = nonEqual.reduce(
		(acc, op) => acc + Math.max(op.i2 - op.i1, op.j2 - op.j1),
		0,
	);
	if (changedUnits > Math.max(6, Math.floor(0.5 * Math.max(a.length, b.length)))) {
		return [];
	}

	const pairs: EditPair[] = [];
	const seenPairs = new Set<string>();
	const seenTargets = new Set<string>();

	for (const op of nonEqual) {
		if (op.tag !== 'replace') continue;
		let { i1, i2, j1, j2 } = op;

		// Expand single-char CJK edits with shared adjacent CJK neighbors so the pair
		// retains phonetic context (e.g. "用花" -> "优化" diffs as "用" -> "优", expanding to "用花" -> "优化").
		for (let step = 0; step < 2; step++) {
			const wCur = a.slice(i1, i2).join('').trim();
			const rCur = b.slice(j1, j2).join('').trim();
			if (
				!(isCjkText(wCur) && isCjkText(rCur)) ||
				(Array.from(wCur).length >= 2 && Array.from(rCur).length >= 2)
			) {
				break;
			}
			if (
				i1 > 0 &&
				j1 > 0 &&
				a[i1 - 1] === b[j1 - 1] &&
				CJK_SINGLE_RE.test(a[i1 - 1]!)
			) {
				i1--;
				j1--;
			} else if (
				i2 < a.length &&
				j2 < b.length &&
				a[i2] === b[j2] &&
				CJK_SINGLE_RE.test(a[i2]!)
			) {
				i2++;
				j2++;
			} else {
				break;
			}
		}

		if (i2 - i1 > MAX_PAIR_UNITS || j2 - j1 > MAX_PAIR_UNITS) continue;

		const rawW = a.slice(i1, i2).join('').trim();
		const rawR = b.slice(j1, j2).join('').trim();
		const w = cleanPairSide(rawW);
		const r = cleanPairSide(rawR);
		if (!w || !r || w === r) continue;

		const wLen = Array.from(w).length;
		const rLen = Array.from(r).length;
		if (wLen > LEARN_MAX_LEN || rLen > LEARN_MAX_LEN) continue;
		if (
			(isCjkText(w) || isCjkText(r)) &&
			!w.includes(' ') &&
			!r.includes(' ') &&
			(wLen > MAX_UNSPACED_CHARS || rLen > MAX_UNSPACED_CHARS)
		) {
			continue;
		}

		const pairKey = `${w.toLowerCase()}\0${r.toLowerCase()}`;
		if (seenPairs.has(pairKey)) continue;

		const targetKey = r.toLowerCase();
		if (
			!seenTargets.has(targetKey) &&
			seenTargets.size >= MAX_TARGETS_PER_OBSERVATION
		) {
			continue;
		}

		seenPairs.add(pairKey);
		seenTargets.add(targetKey);
		pairs.push({ wrong: w, right: r });
	}

	return pairs;
}
