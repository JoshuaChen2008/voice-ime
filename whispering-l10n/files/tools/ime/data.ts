import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { type } from 'arktype';
import matter from 'gray-matter';
import type { AppContextTier } from '../../src/lib/services/isomorphic/context/types';
import {
	defaultState,
	defaultStore,
	type DictionaryStore,
	type ExtractorState,
} from '../../src/lib/services/isomorphic/dictionary/schema';
import {
	createDictionary,
	type DictionaryService,
	type StorageAdapter,
} from '../../src/lib/services/isomorphic/dictionary/storage';
import {
	type Recording,
	Transformation,
	TransformationRun,
} from '../../src/lib/services/isomorphic/db/models';
import { parseRecordingMarkdown } from '../../src/lib/services/isomorphic/db/recording-markdown';

const AUDIO_EXTS = new Set(['.wav', '.opus', '.mp3', '.m4a', '.webm', '.ogg']);

export interface LoadedTransformation {
	id: string;
	filePath: string;
	/** Validated V3-migrated Transformation for execution/pipeline simulation. */
	transformation: Transformation;
	/** Deep-cloned raw YAML frontmatter preserving exact V2/V3 fields for surgical writes. */
	rawFrontMatter: Record<string, unknown>;
	body: string;
}

export interface DatasetEntry {
	id: string;
	timestamp: string;
	transcriptionStatus: Recording['transcriptionStatus'];
	rawText: string;
	activeApp: string | null;
	appTier: AppContextTier;
	windowTitle: string | null;
	hasAudio: boolean;
	audioPath: string | null;
	runStatus: 'completed' | 'failed' | 'running' | 'none_on_disk';
	runStatusNote: string;
	latestRun: {
		id: string;
		transformationId: string;
		startedAt: string;
		completedAt: string | null;
		latencyMs: number | null;
		/** Pre-fixed input stored on disk (post-autoApply + normalizeSpokenVersions). */
		input: string;
		output: string | null;
		error: string | null;
	} | null;
	runCount: number;
}

export interface DatasetFilters {
	id?: string[];
	tier?: AppContextTier;
	since?: string;
	until?: string;
	hasAudio?: boolean;
	onlyTransformed?: boolean;
	limit?: number;
}

export interface DatasetStats {
	totalRecordings: number;
	doneRecordings: number;
	withCompletedRun: number;
	withFailedRun: number;
	withoutRunOnDisk: number;
	withAudioFiles: number;
	totalTransformationRuns: number;
	transformationsCount: number;
	avgRawChars: number;
	byTier: Record<string, number>;
	byStatus: Record<string, number>;
}

/**
 * Strictly read-only StorageAdapter for `createDictionary` (Tier 0 / Tier 1 safety):
 * guarantees zero disk mutations (not even `.corrupt` recovery files) in `data/dictionary`.
 */
export function createReadOnlyDictionaryStorage(dictDir: string): StorageAdapter {
	return {
		async read(name: string) {
			const full = join(dictDir, name);
			if (!existsSync(full)) return null;
			return readFileSync(full, 'utf8');
		},
		async write(name: string) {
			throw new Error(
				`Read-only dictionary storage refused to write "${name}" inside "${dictDir}".`,
			);
		},
	};
}

export function createReadOnlyDictionaryService(
	dictDir: string,
): DictionaryService {
	return createDictionary(createReadOnlyDictionaryStorage(dictDir));
}

export async function loadDictionaryReadOnly(dictDir: string): Promise<{
	store: DictionaryStore;
	state: ExtractorState;
	service: DictionaryService;
	warnings: string[];
}> {
	const warnings: string[] = [];
	const service = createReadOnlyDictionaryService(dictDir);

	let store: DictionaryStore;
	const storeRes = await service.load();
	if (storeRes.error) {
		warnings.push(`hotwords.json unreadable or invalid: ${storeRes.error.message}`);
		store = defaultStore();
	} else {
		store = storeRes.data;
	}

	let state: ExtractorState;
	const stateRes = await service.loadExtractorState();
	if (stateRes.error) {
		warnings.push(`extractor-state.json unreadable or invalid: ${stateRes.error.message}`);
		state = defaultState();
	} else {
		state = stateRes.data;
	}

	return { store, state, service, warnings };
}

export async function loadDictionaryFromFileReadOnly(filePath: string): Promise<{
	store: DictionaryStore;
	warnings: string[];
}> {
	const warnings: string[] = [];
	const storage: StorageAdapter = {
		async read(name: string) {
			if (name !== 'hotwords.json') return null;
			if (!existsSync(filePath)) return null;
			return readFileSync(filePath, 'utf8');
		},
		async write(name: string) {
			throw new Error(
				`Read-only dictionary file adapter refused write to "${name}" (${filePath}).`,
			);
		},
	};
	const service = createDictionary(storage);
	const res = await service.load();
	if (res.error) {
		warnings.push(`${filePath} unreadable or invalid: ${res.error.message}`);
		return { store: defaultStore(), warnings };
	}
	return { store: res.data, warnings };
}

export function createInMemoryDictionaryService(
	store: DictionaryStore,
): DictionaryService {
	const serialized = JSON.stringify(store);
	const storage: StorageAdapter = {
		async read(name: string) {
			return name === 'hotwords.json' ? serialized : null;
		},
		async write(name: string) {
			throw new Error(`In-memory read-only dictionary refused write to "${name}"`);
		},
	};
	return createDictionary(storage);
}

export function loadRecordings(recordingsDir: string): {
	recordings: Recording[];
	audioById: Map<string, string>;
	invalidCount: number;
} {
	const recordings: Recording[] = [];
	const audioById = new Map<string, string>();
	let invalidCount = 0;

	if (!existsSync(recordingsDir)) {
		return { recordings, audioById, invalidCount };
	}

	const entries = readdirSync(recordingsDir);
	for (const file of entries) {
		const ext = extname(file).toLowerCase();
		const full = join(recordingsDir, file);
		if (AUDIO_EXTS.has(ext)) {
			const id = file.slice(0, -ext.length);
			if (!audioById.has(id) || ext === '.wav') {
				audioById.set(id, full);
			}
			continue;
		}
		if (ext !== '.md') continue;
		try {
			const content = readFileSync(full, 'utf8');
			const parsed = parseRecordingMarkdown(content);
			if (!parsed) {
				invalidCount++;
				continue;
			}
			recordings.push(parsed);
		} catch {
			invalidCount++;
		}
	}

	recordings.sort(
		(a, b) =>
			new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime() ||
			b.id.localeCompare(a.id),
	);

	return { recordings, audioById, invalidCount };
}

export function loadTransformationRuns(runsDir: string): {
	runs: TransformationRun[];
	invalidCount: number;
} {
	const runs: TransformationRun[] = [];
	let invalidCount = 0;
	if (!existsSync(runsDir)) {
		return { runs, invalidCount };
	}

	for (const file of readdirSync(runsDir)) {
		if (!file.endsWith('.md')) continue;
		const full = join(runsDir, file);
		try {
			const content = readFileSync(full, 'utf8');
			const parsed = matter(content);
			const cloned = structuredClone(parsed.data);
			const validated = TransformationRun(cloned);
			if (validated instanceof type.errors) {
				invalidCount++;
				continue;
			}
			runs.push(validated);
		} catch {
			invalidCount++;
		}
	}

	runs.sort((a, b) => {
		const ta = a.completedAt ?? a.startedAt;
		const tb = b.completedAt ?? b.startedAt;
		return new Date(tb).getTime() - new Date(ta).getTime();
	});

	return { runs, invalidCount };
}

export function loadTransformations(transformationsDir: string): {
	items: LoadedTransformation[];
	byId: Map<string, LoadedTransformation>;
	invalidCount: number;
} {
	const items: LoadedTransformation[] = [];
	const byId = new Map<string, LoadedTransformation>();
	let invalidCount = 0;

	if (!existsSync(transformationsDir)) {
		return { items, byId, invalidCount };
	}

	for (const file of readdirSync(transformationsDir)) {
		if (!file.endsWith('.md')) continue;
		const full = join(transformationsDir, file);
		try {
			const content = readFileSync(full, 'utf8');
			const parsed = matter(content);
			// Clone before ArkType validation because `matter` caches parsed objects AND
			// `Transformation` pipes V1/V2 -> V3.
			const rawFrontMatter = structuredClone(
				parsed.data as Record<string, unknown>,
			);
			const validated = Transformation(structuredClone(rawFrontMatter));
			if (validated instanceof type.errors) {
				invalidCount++;
				continue;
			}
			const item: LoadedTransformation = {
				id: validated.id,
				filePath: full,
				transformation: validated,
				rawFrontMatter,
				body: parsed.content,
			};
			items.push(item);
			byId.set(validated.id, item);
		} catch {
			invalidCount++;
		}
	}

	items.sort((a, b) => a.id.localeCompare(b.id));
	return { items, byId, invalidCount };
}

export function joinDataset(
	dirs: { recordingsDir: string; runsDir: string },
	filters: DatasetFilters = {},
): {
	entries: DatasetEntry[];
	totalRecordings: number;
	totalRuns: number;
	invalidRecordings: number;
	invalidRuns: number;
} {
	const {
		recordings,
		audioById,
		invalidCount: invalidRecordings,
	} = loadRecordings(dirs.recordingsDir);
	const { runs, invalidCount: invalidRuns } = loadTransformationRuns(
		dirs.runsDir,
	);

	const runsByRecording = new Map<string, TransformationRun[]>();
	for (const run of runs) {
		if (!run.recordingId) continue;
		const list = runsByRecording.get(run.recordingId) ?? [];
		list.push(run);
		runsByRecording.set(run.recordingId, list);
	}

	const idFilter =
		filters.id && filters.id.length > 0 ? new Set(filters.id) : null;
	const sinceMs = filters.since ? Date.parse(filters.since) : Number.NaN;
	const untilMs = filters.until ? Date.parse(filters.until) : Number.NaN;

	const entries: DatasetEntry[] = [];
	for (const rec of recordings) {
		if (idFilter && !idFilter.has(rec.id)) continue;

		const tier: AppContextTier = rec.appTier ?? 'unknown';
		if (filters.tier && tier !== filters.tier) continue;

		const recMs = Date.parse(rec.timestamp);
		if (Number.isFinite(sinceMs) && Number.isFinite(recMs) && recMs < sinceMs) {
			continue;
		}
		if (Number.isFinite(untilMs) && Number.isFinite(recMs) && recMs > untilMs) {
			continue;
		}

		const audioPath = audioById.get(rec.id) ?? null;
		const hasAudio = audioPath !== null;
		if (filters.hasAudio !== undefined && hasAudio !== filters.hasAudio) {
			continue;
		}

		const linkedRuns = runsByRecording.get(rec.id) ?? [];
		const latest = linkedRuns[0] ?? null;

		if (filters.onlyTransformed && (!latest || latest.status !== 'completed')) {
			continue;
		}

		let runStatus: DatasetEntry['runStatus'] = 'none_on_disk';
		let runStatusNote =
			rec.transcriptionStatus === 'DONE'
				? 'none_on_disk (likely skip_llm fast-path or transformation disabled)'
				: `none_on_disk (recording status=${rec.transcriptionStatus})`;

		let latestRun: DatasetEntry['latestRun'] = null;
		if (latest) {
			runStatus = latest.status;
			runStatusNote = latest.status;
			const startMs = Date.parse(latest.startedAt);
			const endMs = latest.completedAt ? Date.parse(latest.completedAt) : Number.NaN;
			const latencyMs =
				Number.isFinite(startMs) && Number.isFinite(endMs)
					? Math.max(0, endMs - startMs)
					: null;
			latestRun = {
				id: latest.id,
				transformationId: latest.transformationId,
				startedAt: latest.startedAt,
				completedAt: latest.completedAt,
				latencyMs,
				input: latest.input,
				output: latest.status === 'completed' ? latest.output : null,
				error: latest.status === 'failed' ? latest.error : null,
			};
		}

		entries.push({
			id: rec.id,
			timestamp: rec.timestamp,
			transcriptionStatus: rec.transcriptionStatus,
			rawText: rec.transcribedText.trim(),
			activeApp: rec.activeApp ?? null,
			appTier: tier,
			windowTitle: rec.windowTitle ?? null,
			hasAudio,
			audioPath,
			runStatus,
			runStatusNote,
			latestRun,
			runCount: linkedRuns.length,
		});
	}

	const limited =
		filters.limit !== undefined && filters.limit > 0
			? entries.slice(0, filters.limit)
			: entries;

	return {
		entries: limited,
		totalRecordings: recordings.length,
		totalRuns: runs.length,
		invalidRecordings,
		invalidRuns,
	};
}

export function computeDatasetStats(
	entries: readonly DatasetEntry[],
	totalTransformationRuns: number,
	transformationsCount: number,
): DatasetStats {
	const byTier: Record<string, number> = {};
	const byStatus: Record<string, number> = {};
	let doneRecordings = 0;
	let withCompletedRun = 0;
	let withFailedRun = 0;
	let withoutRunOnDisk = 0;
	let withAudioFiles = 0;
	let totalChars = 0;

	for (const e of entries) {
		byTier[e.appTier] = (byTier[e.appTier] ?? 0) + 1;
		byStatus[e.transcriptionStatus] =
			(byStatus[e.transcriptionStatus] ?? 0) + 1;
		if (e.transcriptionStatus === 'DONE') doneRecordings++;
		if (e.runStatus === 'completed') withCompletedRun++;
		else if (e.runStatus === 'failed') withFailedRun++;
		else if (e.runStatus === 'none_on_disk') withoutRunOnDisk++;
		if (e.hasAudio) withAudioFiles++;
		totalChars += Array.from(e.rawText).length;
	}

	return {
		totalRecordings: entries.length,
		doneRecordings,
		withCompletedRun,
		withFailedRun,
		withoutRunOnDisk,
		withAudioFiles,
		totalTransformationRuns,
		transformationsCount,
		avgRawChars:
			entries.length > 0 ? Math.round((totalChars / entries.length) * 10) / 10 : 0,
		byTier,
		byStatus,
	};
}

export interface GoldenCaseTemplate {
	id: string;
	raw: string;
	tier: AppContextTier;
	activeApp: string | null;
	windowTitle: string | null;
	expectedMode: string | null;
	mustPreserve: string[];
	mustRemove: string[];
	structure: string[];
	historicalOutput: string | null;
	notes: string;
}

export function toGoldenTemplates(
	entries: readonly DatasetEntry[],
): GoldenCaseTemplate[] {
	return entries.map((e) => ({
		id: e.id,
		raw: e.rawText,
		tier: e.appTier,
		activeApp: e.activeApp,
		windowTitle: e.windowTitle,
		expectedMode: null,
		mustPreserve: [],
		mustRemove: [],
		structure: [],
		historicalOutput: e.latestRun?.output ?? null,
		notes: '',
	}));
}

export function getFileMtimeMs(filePath: string): number | null {
	try {
		return statSync(filePath).mtimeMs;
	} catch {
		return null;
	}
}
