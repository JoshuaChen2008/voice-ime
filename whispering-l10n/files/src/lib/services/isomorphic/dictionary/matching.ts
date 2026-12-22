// Callers normalize the full text once for all terms. Only ASCII letters and
// digits need a boundary, so 用uv安装 matches while suv does not.
export function containsTerm(text: string, term: string) {
	if (!term) return false;
	const left = /^[a-z0-9]/.test(term);
	const right = /[a-z0-9]$/.test(term);
	for (let i = text.indexOf(term); i !== -1; i = text.indexOf(term, i + 1)) {
		if (left && /[a-z0-9]/.test(text.charAt(i - 1))) continue;
		if (right && /[a-z0-9]/.test(text.charAt(i + term.length))) continue;
		return true;
	}
	return false;
}

// Banded Levenshtein distance, stop once the cheapest path exceeds two edits.
export function withinTwoEdits(a: string, b: string) {
	if (Math.abs(a.length - b.length) > 2) return false;
	if (!a || !b) return true;
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const first = Math.max(1, i - 2);
		let diagonal = row[first - 1]!;
		row[first - 1] = first === 1 ? i : 3;
		let min = 3;
		for (let j = first; j <= Math.min(i + 2, b.length); j++) {
			const above = row[j]!;
			row[j] = Math.min(
				above + 1,
				row[j - 1]! + 1,
				diagonal + Number(a[i - 1] !== b[j - 1]),
			);
			diagonal = above;
			min = Math.min(min, row[j]!);
		}
		if (min > 2) return false;
	}
	return row[b.length]! <= 2;
}
