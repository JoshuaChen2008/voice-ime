import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { type } from 'arktype';
import matter from 'gray-matter';
import { Transformation } from '../../src/lib/services/isomorphic/db/models';
import { loadTransformations } from './data';

const UPSTREAM_BASE_COMMIT = 'a6b15c28db9076742d7ae7014f8ec9f97aa615d1';

export interface FileDriftItem {
	relPath: string;
	kind: 'modified' | 'missing_in_src' | 'missing_in_mirror';
}

export interface PromptDriftItem {
	id: string;
	status: 'in_sync' | 'drifted' | 'missing_in_repo' | 'missing_in_data';
	repoChars: number;
	dataChars: number;
}

export interface SyncCheckReport {
	inSync: boolean;
	files: {
		checked: number;
		zhCnInSync: boolean;
		drifts: FileDriftItem[];
	};
	patch: {
		exists: boolean;
		isPureLf: boolean;
		reverseCheckOk: boolean;
		matchesLiveDiff: boolean;
		detail: string;
	};
	prompts: {
		items: PromptDriftItem[];
		allInSync: boolean;
	};
}

function normalizePromptText(text: string): string {
	return text.replace(/\r\n/g, '\n').trimEnd();
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
	const checkLen = Math.min(buf.length, 8192);
	for (let i = 0; i < checkLen; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

/**
 * Compares two files for semantic equality: binary files are compared byte-for-byte,
 * while text files normalize CRLF/LF so Windows Git `core.autocrlf` differences
 * between `voice-ime` and `whispering-src` never trigger false mirror drift.
 */
export function filesHaveEquivalentContent(pathA: string, pathB: string): boolean {
	const bufA = readFileSync(pathA);
	const bufB = readFileSync(pathB);
	if (Buffer.compare(bufA, bufB) === 0) return true;
	if (isLikelyBinaryBuffer(bufA) || isLikelyBinaryBuffer(bufB)) return false;
	const normA = bufA.toString('utf8').replace(/\r\n/g, '\n');
	const normB = bufB.toString('utf8').replace(/\r\n/g, '\n');
	return normA === normB;
}

function walkFiles(dir: string, baseDir = dir): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			out.push(...walkFiles(full, baseDir));
		} else if (st.isFile()) {
			out.push(relative(baseDir, full).replace(/\\/g, '/'));
		}
	}
	return out.sort();
}

function runGit(cwd: string, args: string[]): { exitCode: number; stdout: string; stderr: string } {
	const proc = Bun.spawnSync(
		['git', '-c', 'core.autocrlf=false', ...args],
		{
			cwd,
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	return {
		exitCode: proc.exitCode,
		stdout: Buffer.from(proc.stdout).toString('utf8'),
		stderr: Buffer.from(proc.stderr).toString('utf8'),
	};
}

export interface ParsedRepoPromptSection {
	id: string;
	prompt: string;
	fenceStartIndex: number;
	fenceEndIndex: number;
}

/**
 * Parses `prompts/deepseek-prompts.md` using CommonMark dynamic backtick fence rules:
 * locates each `## ... \`(ds-[a-z0-9-]+).md\`` section and its first fenced code block,
 * closing only on a line with `>= openingBackticks.length` backticks so embedded triple
 * backticks inside prompts never truncate parsing.
 */
export function parseRepoPromptsMarkdown(
	markdown: string,
): Map<string, ParsedRepoPromptSection> {
	const map = new Map<string, ParsedRepoPromptSection>();
	const headingRe = /^##\s+[^\r\n]*?`(ds-[a-z0-9-]+)\.md`[^\r\n]*$/gm;
	const matches: Array<{ id: string; start: number; afterHeading: number }> = [];

	let m: RegExpExecArray | null;
	while ((m = headingRe.exec(markdown)) !== null) {
		const id = m[1];
		if (!id) continue;
		matches.push({
			id,
			start: m.index,
			afterHeading: m.index + m[0].length,
		});
	}

	for (let i = 0; i < matches.length; i++) {
		const cur = matches[i]!;
		const nextStart = matches[i + 1]?.start ?? markdown.length;
		const sectionSlice = markdown.slice(cur.afterHeading, nextStart);

		// Walk line-by-line keeping exact UTF-16 offsets inside sectionSlice
		let offset = 0;
		let openLen = 0;
		let fenceStart = -1;
		let contentStart = -1;
		let contentEnd = -1;
		let fenceEnd = -1;

		while (offset < sectionSlice.length) {
			const nl = sectionSlice.indexOf('\n', offset);
			const lineEnd = nl === -1 ? sectionSlice.length : nl + 1;
			const rawLine = sectionSlice.slice(offset, lineEnd);
			const lineNoEol = rawLine.replace(/\r?\n$/, '');

			if (openLen === 0) {
				const openMatch = /^(`{3,})[^\r\n]*$/.exec(lineNoEol);
				if (openMatch?.[1]) {
					openLen = openMatch[1].length;
					fenceStart = cur.afterHeading + offset;
					contentStart = cur.afterHeading + lineEnd;
				}
			} else {
				const closeMatch = /^(`{3,})\s*$/.exec(lineNoEol);
				if (closeMatch?.[1] && closeMatch[1].length >= openLen) {
					contentEnd = cur.afterHeading + offset;
					fenceEnd = cur.afterHeading + lineEnd;
					break;
				}
			}
			offset = lineEnd;
		}

		if (fenceStart !== -1 && contentStart !== -1 && contentEnd !== -1 && fenceEnd !== -1) {
			const promptText = markdown.slice(contentStart, contentEnd);
			map.set(cur.id, {
				id: cur.id,
				prompt: normalizePromptText(promptText),
				fenceStartIndex: fenceStart,
				fenceEndIndex: fenceEnd,
			});
		}
	}

	return map;
}

export function renderDynamicFencedBlock(
	promptText: string,
	eol: '\r\n' | '\n',
): string {
	const clean = normalizePromptText(promptText);
	let maxBackticks = 0;
	for (const match of clean.matchAll(/`+/g)) {
		if (match[0].length > maxBackticks) {
			maxBackticks = match[0].length;
		}
	}
	const fence = '`'.repeat(Math.max(3, maxBackticks + 1));
	const body = clean.replace(/\n/g, eol);
	return `${fence}text${eol}${body}${eol}${fence}${eol}`;
}

function getPrimaryPromptFromLoaded(
	rawFrontMatter: Record<string, unknown>,
): { stepIndex: number; prompt: string } | null {
	const steps = rawFrontMatter.steps;
	if (!Array.isArray(steps)) return null;
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		if (
			typeof step === 'object' &&
			step !== null &&
			(step as Record<string, unknown>).type === 'prompt_transform'
		) {
			const val = (step as Record<string, unknown>)[
				'prompt_transform.systemPromptTemplate'
			];
			return {
				stepIndex: i,
				prompt: typeof val === 'string' ? normalizePromptText(val) : '',
			};
		}
	}
	return null;
}

export function hasCrlfBytes(buf: Buffer): boolean {
	for (let i = 0; i < buf.length - 1; i++) {
		if (buf[i] === 13 && buf[i + 1] === 10) return true;
	}
	return false;
}

function computeLiveUpstreamDiff(params: {
	whisperingSrc: string;
	mirroredRelPaths: readonly string[];
}): { ok: boolean; diffLf: string; error?: string } {
	const excludes = [
		':(exclude)bun.lock',
		':(exclude)apps/whispering/src/lib/i18n/zh-cn.ts',
		':(exclude)apps/whispering/src-tauri/resources/asr_server',
		':(exclude)apps/whispering/src-tauri/icons',
		':(exclude)apps/whispering/src-tauri/recorder-state-icons',
		':(exclude)apps/whispering/static',
		...params.mirroredRelPaths.map((p) => `:(exclude)apps/whispering/${p}`),
	];
	const res = runGit(params.whisperingSrc, [
		'diff',
		'--diff-filter=MD',
		UPSTREAM_BASE_COMMIT,
		'--',
		'.',
		...excludes,
	]);
	if (res.exitCode !== 0) {
		return {
			ok: false,
			diffLf: '',
			error: res.stderr.trim() || `git diff exited with ${res.exitCode}`,
		};
	}
	return { ok: true, diffLf: res.stdout.replace(/\r\n/g, '\n') };
}

export function runSyncCheck(params: {
	voiceImeRoot: string;
	whisperingSrc: string;
	transformationsDir: string;
}): SyncCheckReport {
	const appDir = join(params.whisperingSrc, 'apps', 'whispering');
	const l10nDir = join(params.voiceImeRoot, 'whispering-l10n');
	const filesMirrorDir = join(l10nDir, 'files');

	// 1. Check mirrored files + zh-cn.ts + untracked/added files in whispering-src
	const mirroredRelPaths = walkFiles(filesMirrorDir);
	const mirroredSet = new Set(mirroredRelPaths);
	const drifts: FileDriftItem[] = [];

	for (const rel of mirroredRelPaths) {
		const mirrorPath = join(filesMirrorDir, rel);
		const srcPath = join(appDir, rel);
		if (!existsSync(srcPath)) {
			drifts.push({ relPath: rel, kind: 'missing_in_src' });
			continue;
		}
		if (!filesHaveEquivalentContent(mirrorPath, srcPath)) {
			drifts.push({ relPath: rel, kind: 'modified' });
		}
	}

	// Detect added files in whispering-src (relative to upstream base) that are NOT yet in files/
	const addedRes = runGit(params.whisperingSrc, [
		'diff',
		'--name-only',
		'--diff-filter=A',
		UPSTREAM_BASE_COMMIT,
		'--',
		'apps/whispering',
	]);
	const untrackedRes = runGit(params.whisperingSrc, [
		'ls-files',
		'--others',
		'--exclude-standard',
		'--',
		'apps/whispering',
	]);
	const candidateAdded = [
		...addedRes.stdout.split(/\r?\n/),
		...untrackedRes.stdout.split(/\r?\n/),
	]
		.map((l) => l.trim())
		.filter(Boolean);

	const seenMissing = new Set<string>();
	for (const repoRel of candidateAdded) {
		if (!repoRel.startsWith('apps/whispering/')) continue;
		const rel = repoRel.slice('apps/whispering/'.length);
		if (
			rel === 'src/lib/i18n/zh-cn.ts' ||
			rel.startsWith('src-tauri/resources/asr_server/') ||
			rel.startsWith('node_modules/') ||
			rel.startsWith('.svelte-kit/') ||
			rel.startsWith('build/') ||
			rel.startsWith('src-tauri/target/')
		) {
			continue;
		}
		if (!mirroredSet.has(rel) && !seenMissing.has(rel)) {
			seenMissing.add(rel);
			drifts.push({ relPath: rel, kind: 'missing_in_mirror' });
		}
	}

	const zhMirror = join(l10nDir, 'zh-cn.ts');
	const zhSrc = join(appDir, 'src', 'lib', 'i18n', 'zh-cn.ts');
	const zhCnInSync =
		existsSync(zhMirror) &&
		existsSync(zhSrc) &&
		filesHaveEquivalentContent(zhMirror, zhSrc);
	if (!zhCnInSync) {
		drifts.push({
			relPath: 'src/lib/i18n/zh-cn.ts',
			kind: existsSync(zhSrc) ? 'modified' : 'missing_in_src',
		});
	}

	// 2. Check upstream.patch (LF-only, reverse-check, live diff match)
	const patchPath = join(l10nDir, 'upstream.patch');
	const patchExists = existsSync(patchPath);
	let isPureLf = false;
	let reverseCheckOk = false;
	let matchesLiveDiff = false;
	let patchDetail = 'ok';

	if (!patchExists) {
		patchDetail = `Missing ${patchPath}`;
	} else {
		const patchBuf = readFileSync(patchPath);
		isPureLf = !hasCrlfBytes(patchBuf);
		const rev = runGit(params.whisperingSrc, [
			'apply',
			'--quiet',
			'--reverse',
			'--check',
			patchPath,
		]);
		reverseCheckOk = rev.exitCode === 0;

		const live = computeLiveUpstreamDiff({
			whisperingSrc: params.whisperingSrc,
			mirroredRelPaths,
		});
		if (live.ok) {
			const storedLf = patchBuf.toString('utf8').replace(/\r\n/g, '\n');
			matchesLiveDiff = storedLf === live.diffLf;
			if (!isPureLf) patchDetail = 'upstream.patch contains CRLF line endings';
			else if (!reverseCheckOk)
				patchDetail = 'git apply --reverse --check failed against whispering-src';
			else if (!matchesLiveDiff)
				patchDetail =
					'upstream.patch differs from live git diff against v7.11.0 (a6b15c2)';
		} else {
			patchDetail = live.error ?? 'git diff check failed';
		}
	}

	// 3. Check prompts/deepseek-prompts.md vs data/transformations/ds-*.md
	const repoPromptsPath = join(params.voiceImeRoot, 'prompts', 'deepseek-prompts.md');
	const repoMap = existsSync(repoPromptsPath)
		? parseRepoPromptsMarkdown(readFileSync(repoPromptsPath, 'utf8'))
		: new Map<string, ParsedRepoPromptSection>();
	const { byId: dataMap } = loadTransformations(params.transformationsDir);

	const promptIds = new Set<string>([
		...repoMap.keys(),
		...[...dataMap.keys()].filter((id) => id.startsWith('ds-')),
	]);
	const promptItems: PromptDriftItem[] = [];
	for (const id of [...promptIds].sort()) {
		const repoSec = repoMap.get(id);
		const dataLoaded = dataMap.get(id);
		const dataPrompt = dataLoaded
			? getPrimaryPromptFromLoaded(dataLoaded.rawFrontMatter)?.prompt ?? null
			: null;

		if (!repoSec) {
			promptItems.push({
				id,
				status: 'missing_in_repo',
				repoChars: 0,
				dataChars: dataPrompt?.length ?? 0,
			});
		} else if (dataPrompt === null) {
			promptItems.push({
				id,
				status: 'missing_in_data',
				repoChars: repoSec.prompt.length,
				dataChars: 0,
			});
		} else {
			const same =
				normalizePromptText(repoSec.prompt) === normalizePromptText(dataPrompt);
			promptItems.push({
				id,
				status: same ? 'in_sync' : 'drifted',
				repoChars: repoSec.prompt.length,
				dataChars: dataPrompt.length,
			});
		}
	}

	const allPromptsInSync = promptItems.every((p) => p.status === 'in_sync');
	const patchOk = patchExists && isPureLf && reverseCheckOk && matchesLiveDiff;
	const inSync = drifts.length === 0 && zhCnInSync && patchOk && allPromptsInSync;

	return {
		inSync,
		files: {
			checked: mirroredRelPaths.length + 1,
			zhCnInSync,
			drifts,
		},
		patch: {
			exists: patchExists,
			isPureLf,
			reverseCheckOk,
			matchesLiveDiff,
			detail: patchDetail,
		},
		prompts: {
			items: promptItems,
			allInSync: allPromptsInSync,
		},
	};
}

export function applySyncFiles(params: {
	voiceImeRoot: string;
	whisperingSrc: string;
	dryRun: boolean;
}): { copied: string[]; skippedMissingInSrc: string[] } {
	const appDir = join(params.whisperingSrc, 'apps', 'whispering');
	const l10nDir = join(params.voiceImeRoot, 'whispering-l10n');
	const filesMirrorDir = join(l10nDir, 'files');

	const check = runSyncCheck({
		voiceImeRoot: params.voiceImeRoot,
		whisperingSrc: params.whisperingSrc,
		transformationsDir: join(params.voiceImeRoot, '__nonexistent__'),
	});

	const copied: string[] = [];
	const skippedMissingInSrc: string[] = [];

	for (const d of check.files.drifts) {
		if (d.kind === 'missing_in_src') {
			skippedMissingInSrc.push(d.relPath);
			continue;
		}
		const srcPath = join(appDir, d.relPath);
		const destPath =
			d.relPath === 'src/lib/i18n/zh-cn.ts'
				? join(l10nDir, 'zh-cn.ts')
				: join(filesMirrorDir, d.relPath);
		if (!params.dryRun) {
			mkdirSync(dirname(destPath), { recursive: true });
			copyFileSync(srcPath, destPath);
		}
		copied.push(d.relPath);
	}

	return { copied, skippedMissingInSrc };
}

export function applySyncPatch(params: {
	voiceImeRoot: string;
	whisperingSrc: string;
	dryRun: boolean;
}): {
	patchPath: string;
	changed: boolean;
	bytes: number;
	reverseCheckOk: boolean;
} {
	const l10nDir = join(params.voiceImeRoot, 'whispering-l10n');
	const filesMirrorDir = join(l10nDir, 'files');
	const patchPath = join(l10nDir, 'upstream.patch');
	const mirroredRelPaths = walkFiles(filesMirrorDir);

	const live = computeLiveUpstreamDiff({
		whisperingSrc: params.whisperingSrc,
		mirroredRelPaths,
	});
	if (!live.ok) {
		throw new Error(`Failed computing upstream diff: ${live.error}`);
	}

	const oldBuf = existsSync(patchPath) ? readFileSync(patchPath) : Buffer.alloc(0);
	const newBuf = Buffer.from(live.diffLf, 'utf8');
	const changed = Buffer.compare(oldBuf, newBuf) !== 0;

	if (!params.dryRun) {
		const tmp = `${patchPath}.tmp`;
		writeFileSync(tmp, newBuf);
		const tmpRev = runGit(params.whisperingSrc, [
			'apply',
			'--quiet',
			'--reverse',
			'--check',
			tmp,
		]);
		if (tmpRev.exitCode !== 0) {
			rmSync(tmp, { force: true });
			throw new Error(
				`Generated upstream.patch failed git apply --reverse --check; leaving existing ${patchPath} untouched.`,
			);
		}
		renameSync(tmp, patchPath);
		return {
			patchPath,
			changed,
			bytes: newBuf.length,
			reverseCheckOk: true,
		};
	}

	const rev = runGit(params.whisperingSrc, [
		'apply',
		'--quiet',
		'--reverse',
		'--check',
		patchPath,
	]);

	return {
		patchPath,
		changed,
		bytes: newBuf.length,
		reverseCheckOk: rev.exitCode === 0,
	};
}

/**
 * Surgically updates ONLY `steps[primaryIdx]['prompt_transform.systemPromptTemplate']`
 * and top-level `updatedAt` in a `ds-*.md` file, preserving every V2 or V3 model/provider field.
 */
export function updateTransformationSystemPromptSurgically(params: {
	filePath: string;
	newSystemPrompt: string;
	dryRun: boolean;
}): { changed: boolean; oldLength: number; newLength: number } {
	const rawContent = readFileSync(params.filePath, 'utf8');
	const parsed = matter(rawContent);
	// Clone immediately to avoid mutating gray-matter's internal cache.
	const rawData = structuredClone(parsed.data as Record<string, unknown>);
	const primary = getPrimaryPromptFromLoaded(rawData);
	if (!primary) {
		throw new Error(
			`Transformation file "${params.filePath}" has no prompt_transform step.`,
		);
	}

	const normalizedNew = normalizePromptText(params.newSystemPrompt);
	const changed = primary.prompt !== normalizedNew;
	if (!changed) {
		return {
			changed: false,
			oldLength: primary.prompt.length,
			newLength: normalizedNew.length,
		};
	}

	const steps = rawData.steps as Record<string, unknown>[];
	const targetStep = steps[primary.stepIndex]!;
	targetStep['prompt_transform.systemPromptTemplate'] = normalizedNew;
	rawData.updatedAt = new Date().toISOString();

	// Validate integrity on a separate clone (so Transformation's V2->V3 pipe does NOT alter rawData!).
	const check = Transformation(structuredClone(rawData));
	if (check instanceof type.errors) {
		throw new Error(
			`Refusing to write invalid Transformation "${params.filePath}": ${check.summary}`,
		);
	}

	if (!params.dryRun) {
		const out = matter.stringify(parsed.content, rawData);
		const tmp = `${params.filePath}.tmp`;
		writeFileSync(tmp, out, 'utf8');
		renameSync(tmp, params.filePath);
	}

	return {
		changed: true,
		oldLength: primary.prompt.length,
		newLength: normalizedNew.length,
	};
}

export function applySyncPrompts(params: {
	voiceImeRoot: string;
	transformationsDir: string;
	from: 'repo' | 'data' | 'file';
	target: string;
	fromFile?: string;
	dryRun: boolean;
}): {
	direction: string;
	updated: Array<{ id: string; changed: boolean; oldLength: number; newLength: number }>;
} {
	const repoPromptsPath = join(params.voiceImeRoot, 'prompts', 'deepseek-prompts.md');
	const updated: Array<{
		id: string;
		changed: boolean;
		oldLength: number;
		newLength: number;
	}> = [];

	if (params.from === 'file') {
		if (!params.fromFile || !existsSync(params.fromFile)) {
			throw new Error(`--from-file not found: "${params.fromFile ?? ''}"`);
		}
		if (!params.target || params.target === 'all') {
			throw new Error(
				'When using --from file, --target must specify a single transformation id (e.g. ds-dev-ai).',
			);
		}
		const newPrompt = readFileSync(params.fromFile, 'utf8');
		const dataFile = join(params.transformationsDir, `${params.target}.md`);
		if (!existsSync(dataFile)) {
			throw new Error(`Target transformation file not found: "${dataFile}"`);
		}
		const res = updateTransformationSystemPromptSurgically({
			filePath: dataFile,
			newSystemPrompt: newPrompt,
			dryRun: params.dryRun,
		});
		updated.push({ id: params.target, ...res });

		// Also mirror into prompts/deepseek-prompts.md when that section exists so
		// `ime sync --check --strict` stays clean with zero drift immediately after --from-file.
		let syncedRepo = false;
		if (existsSync(repoPromptsPath)) {
			const originalMd = readFileSync(repoPromptsPath, 'utf8');
			const repoMap = parseRepoPromptsMarkdown(originalMd);
			const sec = repoMap.get(params.target);
			if (sec) {
				syncedRepo = true;
				const eol: '\r\n' | '\n' = originalMd.includes('\r\n') ? '\r\n' : '\n';
				const cleanNew = normalizePromptText(newPrompt);
				if (!params.dryRun && sec.prompt !== cleanNew) {
					const nextMd =
						originalMd.slice(0, sec.fenceStartIndex) +
						renderDynamicFencedBlock(cleanNew, eol) +
						originalMd.slice(sec.fenceEndIndex);
					const tmp = `${repoPromptsPath}.tmp`;
					writeFileSync(tmp, nextMd, 'utf8');
					renameSync(tmp, repoPromptsPath);
				}
			}
		}

		return {
			direction: syncedRepo
				? `file(${params.fromFile}) -> data + repo`
				: `file(${params.fromFile}) -> data`,
			updated,
		};
	}

	if (params.from === 'repo') {
		if (!existsSync(repoPromptsPath)) {
			throw new Error(`Repo prompts file not found: "${repoPromptsPath}"`);
		}
		const repoMap = parseRepoPromptsMarkdown(readFileSync(repoPromptsPath, 'utf8'));
		const targets =
			params.target === 'all' ? [...repoMap.keys()] : [params.target];
		for (const id of targets) {
			const sec = repoMap.get(id);
			if (!sec) {
				throw new Error(`Section \`${id}.md\` not found in ${repoPromptsPath}`);
			}
			const dataFile = join(params.transformationsDir, `${id}.md`);
			if (!existsSync(dataFile)) {
				throw new Error(`Target transformation file not found: "${dataFile}"`);
			}
			const res = updateTransformationSystemPromptSurgically({
				filePath: dataFile,
				newSystemPrompt: sec.prompt,
				dryRun: params.dryRun,
			});
			updated.push({ id, ...res });
		}
		return { direction: 'repo -> data', updated };
	}

	// params.from === 'data': update prompts/deepseek-prompts.md sections from data/transformations/ds-*.md
	if (!existsSync(repoPromptsPath)) {
		throw new Error(`Repo prompts file not found: "${repoPromptsPath}"`);
	}
	const originalMd = readFileSync(repoPromptsPath, 'utf8');
	const eol: '\r\n' | '\n' = originalMd.includes('\r\n') ? '\r\n' : '\n';
	const repoMap = parseRepoPromptsMarkdown(originalMd);
	const { byId: dataMap } = loadTransformations(params.transformationsDir);

	const targets =
		params.target === 'all' ? [...repoMap.keys()] : [params.target];
	const replacements: Array<{
		id: string;
		start: number;
		end: number;
		replacement: string;
		changed: boolean;
		oldLength: number;
		newLength: number;
	}> = [];

	for (const id of targets) {
		const sec = repoMap.get(id);
		if (!sec) {
			throw new Error(`Section \`${id}.md\` not found in ${repoPromptsPath}`);
		}
		const loaded = dataMap.get(id);
		const dataPrimary = loaded
			? getPrimaryPromptFromLoaded(loaded.rawFrontMatter)
			: null;
		if (!dataPrimary) {
			throw new Error(`Transformation "${id}" not found in ${params.transformationsDir}`);
		}
		const changed = sec.prompt !== dataPrimary.prompt;
		replacements.push({
			id,
			start: sec.fenceStartIndex,
			end: sec.fenceEndIndex,
			replacement: renderDynamicFencedBlock(dataPrimary.prompt, eol),
			changed,
			oldLength: sec.prompt.length,
			newLength: dataPrimary.prompt.length,
		});
	}

	// Apply replacements from end to start so earlier offsets remain exact
	let nextMd = originalMd;
	for (const rep of replacements.sort((a, b) => b.start - a.start)) {
		updated.push({
			id: rep.id,
			changed: rep.changed,
			oldLength: rep.oldLength,
			newLength: rep.newLength,
		});
		if (rep.changed) {
			nextMd =
				nextMd.slice(0, rep.start) + rep.replacement + nextMd.slice(rep.end);
		}
	}

	if (!params.dryRun && nextMd !== originalMd) {
		const tmp = `${repoPromptsPath}.tmp`;
		writeFileSync(tmp, nextMd, 'utf8');
		renameSync(tmp, repoPromptsPath);
	}

	return { direction: 'data -> repo', updated: updated.reverse() };
}
