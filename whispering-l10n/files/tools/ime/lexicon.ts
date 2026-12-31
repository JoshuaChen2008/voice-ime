import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { applyAutoApplyRules } from '../../src/lib/services/isomorphic/dictionary/autoApply';
import {
	classifyCorrectionPair,
	type PairClassification,
} from '../../src/lib/services/isomorphic/dictionary/phonetics';
import {
	buildHotwordPromptContext,
	checkTermRecalled,
	hasDictionaryRecallCandidate,
	selectAsrVocabulary,
} from '../../src/lib/services/isomorphic/dictionary/recall';
import {
	type DictionaryStore,
	type HotwordEntry,
	newEntry,
	normalize,
	resolveDictionarySettings,
} from '../../src/lib/services/isomorphic/dictionary/schema';
import {
	type AgentLearnInput,
	type AgentLearnResult,
	createDictionary,
	type StorageAdapter,
} from '../../src/lib/services/isomorphic/dictionary/storage';
import {
	type DatasetEntry,
	loadDictionaryReadOnly,
} from './data';
import {
	detectWindowsProcesses,
	GuardrailError,
	type LoopbackHttpResponse,
	type ProcessCheckResult,
	rawLoopbackHttpRequest,
} from './env';

export interface LexiconListResult {
	totalEntries: number;
	enabledEntries: number;
	autoApplyEntries: number;
	blocklistCount: number;
	blockedPairsCount: number;
	settings: ReturnType<typeof resolveDictionarySettings>;
	entries: Array<{
		id: string;
		term: string;
		aliases: string[];
		category: string;
		source: string;
		enabled: boolean;
		pinned: boolean;
		autoApply: boolean;
		hitCount: number;
		confidence: number;
		votes: number;
		rejections: number;
		asrRank: number | null;
		inCorePrompt: boolean;
		inAsrVocab: boolean;
		note: string;
	}>;
	recentLearningEvents: Array<{
		ts: string;
		kind: string;
		wrong: string;
		right: string;
		detail: string;
		reverted: boolean;
	}>;
	warnings: string[];
}

export interface LexiconDiagnoseResult {
	wrong: string;
	right: string;
	strictClassification: PairClassification;
	explicitClassification: PairClassification;
	inBlocklist: boolean;
	inBlockedPairs: boolean;
	existingEntry: {
		id: string;
		term: string;
		enabled: boolean;
		pinned: boolean;
		autoApply: boolean;
		aliases: string[];
		hitCount: number;
	} | null;
	currentRecall: {
		recalledInPrompt: boolean;
		includedInAsrVocabulary: boolean;
		hasRecallCandidateOnWrong: boolean;
		autoApplyOutput: string;
		autoApplyChanged: boolean;
	};
	afterSimulatedLearn: {
		recalledInPrompt: boolean;
		includedInAsrVocabulary: boolean;
		asrRank: number | null;
		corePromptRank: number | null;
		inCoreTop40: boolean;
		inDynamicPrompt: boolean;
		truncatedFromAsr80: boolean;
	};
}

export interface AutoApplyCollisionHit {
	recordingId: string;
	timestamp: string;
	appTier: string;
	before: string;
	after: string;
	appliedRules: Array<{ wrong: string; right: string }>;
}

export interface LexiconAuditResult {
	scannedRecordings: number;
	totalEntries: number;
	enabledEntries: number;
	asrCap: number;
	coreCap: number;
	activeAutoApplyMatches: AutoApplyCollisionHit[];
	candidateBlastRadius: {
		wrong: string;
		right: string;
		hitCount: number;
		hits: AutoApplyCollisionHit[];
	} | null;
	zeroHitEnabledTerms: string[];
	truncatedFromAsr80: string[];
	truncatedFromCore40: string[];
	conflictingAliases: Array<{ alias: string; terms: string[] }>;
}

export interface LexiconLearnDeps {
	loopbackRequest?: typeof rawLoopbackHttpRequest;
	detectProcesses?: (exeName?: string) => ProcessCheckResult;
}

export interface LexiconLearnOutcome {
	channel: 'http_8179' | 'offline_disk';
	port: number;
	httpStatus?: number;
	result: AgentLearnResult | Record<string, unknown>;
}

export function isLexiconLearnFailure(outcome: LexiconLearnOutcome): boolean {
	if (outcome.httpStatus !== undefined && outcome.httpStatus >= 400) {
		return true;
	}
	if (
		typeof outcome.result === 'object' &&
		outcome.result !== null &&
		(outcome.result as { ok?: unknown }).ok === false
	) {
		return true;
	}
	return false;
}

function createNodeAtomicDictionaryStorage(dictDir: string): StorageAdapter {
	return {
		async read(name: string) {
			const full = join(dictDir, name);
			if (!existsSync(full)) return null;
			return readFileSync(full, 'utf8');
		},
		async write(name: string, contents: string) {
			mkdirSync(dictDir, { recursive: true });
			const full = join(dictDir, name);
			const tmp = `${full}.tmp`;
			writeFileSync(tmp, contents, 'utf8');
			renameSync(tmp, full);
		},
	};
}

function computeRankMaps(store: DictionaryStore): {
	asrRankByKey: Map<string, number>;
	coreIds: Set<string>;
} {
	const asrVocab = selectAsrVocabulary(store, 80);
	const asrRankByKey = new Map<string, number>();
	asrVocab.forEach((term, idx) => {
		asrRankByKey.set(normalize(term), idx + 1);
	});
	// Passing empty input yields only the static core (<=80 when small, top 40 when >80)
	const coreCtx = buildHotwordPromptContext('', store);
	const coreIds = new Set(coreCtx.injectedEntryIds);
	return { asrRankByKey, coreIds };
}

export async function lexiconList(
	dictDir: string,
	options?: { query?: string; onlyEnabled?: boolean; limit?: number },
): Promise<LexiconListResult> {
	const { store, state, warnings } = await loadDictionaryReadOnly(dictDir);
	const settings = resolveDictionarySettings(store.settings);
	const { asrRankByKey, coreIds } = computeRankMaps(store);

	const q = options?.query ? normalize(options.query) : '';
	let filtered = store.entries.slice();
	if (options?.onlyEnabled) {
		filtered = filtered.filter((e) => e.enabled);
	}
	if (q) {
		filtered = filtered.filter(
			(e) =>
				normalize(e.term).includes(q) ||
				e.aliases.some((a) => normalize(a).includes(q)) ||
				normalize(e.note).includes(q),
		);
	}

	const mapped = filtered.map((e) => {
		const rank = asrRankByKey.get(normalize(e.term)) ?? null;
		return {
			id: e.id,
			term: e.term,
			aliases: e.aliases,
			category: e.category,
			source: e.source,
			enabled: e.enabled,
			pinned: e.pinned,
			autoApply: Boolean(e.autoApply),
			hitCount: e.hitCount,
			confidence: e.confidence,
			votes: e.votes ?? 0,
			rejections: e.rejections ?? 0,
			asrRank: rank,
			inCorePrompt: coreIds.has(e.id),
			inAsrVocab: rank !== null,
			note: e.note,
		};
	});

	const limited =
		options?.limit && options.limit > 0
			? mapped.slice(0, options.limit)
			: mapped;

	return {
		totalEntries: store.entries.length,
		enabledEntries: store.entries.filter((e) => e.enabled).length,
		autoApplyEntries: store.entries.filter((e) => e.enabled && e.autoApply).length,
		blocklistCount: store.blocklist.length,
		blockedPairsCount: (store.blockedPairs ?? []).length,
		settings,
		entries: limited,
		recentLearningEvents: (state.recentLearningEvents ?? []).slice(-15).map((ev) => ({
			ts: ev.ts,
			kind: ev.kind,
			wrong: ev.wrong,
			right: ev.right,
			detail: ev.detail,
			reverted: ev.reverted,
		})),
		warnings,
	};
}

export async function lexiconDiagnose(
	dictDir: string,
	params: { wrong: string; right: string; force?: boolean },
): Promise<LexiconDiagnoseResult> {
	const { store } = await loadDictionaryReadOnly(dictDir);
	const wrong = params.wrong.trim();
	const right = params.right.trim();

	const strictClassification = classifyCorrectionPair(
		wrong,
		right,
		'strict',
		Boolean(params.force),
	);
	const explicitClassification = classifyCorrectionPair(
		wrong,
		right,
		'explicit',
		Boolean(params.force),
	);

	const rightKey = normalize(right);
	const wrongKey = normalize(wrong);
	const inBlocklist = store.blocklist.some((b) => normalize(b) === rightKey);
	const inBlockedPairs = (store.blockedPairs ?? []).some(
		(bp) => normalize(bp.wrong) === wrongKey && normalize(bp.right) === rightKey,
	);

	const existing =
		store.entries.find((e) => normalize(e.term) === rightKey) ?? null;

	const currentCheck = checkTermRecalled(store, wrong, right);
	const autoRes = applyAutoApplyRules(wrong, store);

	// Simulate store with `(wrong -> right)` added as an enabled agent entry (read-only clone)
	const simStore: DictionaryStore = structuredClone(store);
	const simExisting = simStore.entries.find(
		(e) => normalize(e.term) === rightKey,
	);
	if (simExisting) {
		simExisting.enabled = true;
		if (
			wrong &&
			normalize(wrong) !== rightKey &&
			!simExisting.aliases.some((a) => normalize(a) === wrongKey)
		) {
			simExisting.aliases.push(wrong);
		}
	} else {
		simStore.entries.push(
			newEntry({
				term: right,
				aliases: wrong && wrongKey !== rightKey ? [wrong] : [],
				source: 'agent',
				enabled: true,
			}),
		);
	}

	const simCheck = checkTermRecalled(simStore, wrong, right);
	const simVocab = selectAsrVocabulary(simStore, 80);
	const simAsrIdx = simVocab.findIndex((t) => normalize(t) === rightKey);

	const simCoreCtx = buildHotwordPromptContext('', simStore);
	const simFullCtx = buildHotwordPromptContext(wrong, simStore);
	const simEntry = simStore.entries.find((e) => normalize(e.term) === rightKey);
	const simEntryId = simEntry?.id ?? '';
	const coreIdx = simCoreCtx.injectedEntryIds.indexOf(simEntryId);
	const inCoreTop40 = coreIdx !== -1;
	const inDynamicPrompt =
		!inCoreTop40 && simFullCtx.injectedEntryIds.includes(simEntryId);

	return {
		wrong,
		right,
		strictClassification,
		explicitClassification,
		inBlocklist,
		inBlockedPairs,
		existingEntry: existing
			? {
					id: existing.id,
					term: existing.term,
					enabled: existing.enabled,
					pinned: existing.pinned,
					autoApply: Boolean(existing.autoApply),
					aliases: existing.aliases,
					hitCount: existing.hitCount,
				}
			: null,
		currentRecall: {
			recalledInPrompt: currentCheck.recalledInPrompt,
			includedInAsrVocabulary: currentCheck.includedInAsrVocabulary,
			hasRecallCandidateOnWrong: hasDictionaryRecallCandidate(wrong, store),
			autoApplyOutput: autoRes.text,
			autoApplyChanged: autoRes.text !== wrong,
		},
		afterSimulatedLearn: {
			recalledInPrompt: simCheck.recalledInPrompt,
			includedInAsrVocabulary: simCheck.includedInAsrVocabulary,
			asrRank: simAsrIdx === -1 ? null : simAsrIdx + 1,
			corePromptRank: coreIdx === -1 ? null : coreIdx + 1,
			inCoreTop40,
			inDynamicPrompt,
			truncatedFromAsr80:
				simStore.settings.autoInject && simAsrIdx === -1,
		},
	};
}

export async function lexiconAudit(
	dictDir: string,
	recordings: readonly DatasetEntry[],
	options?: { wrong?: string; right?: string; maxHits?: number },
): Promise<LexiconAuditResult> {
	const { store } = await loadDictionaryReadOnly(dictDir);
	const maxHits = options?.maxHits ?? 25;

	const activeAutoApplyMatches: AutoApplyCollisionHit[] = [];
	for (const rec of recordings) {
		if (!rec.rawText) continue;
		const res = applyAutoApplyRules(rec.rawText, store);
		if (res.appliedRules.length > 0 && activeAutoApplyMatches.length < maxHits) {
			activeAutoApplyMatches.push({
				recordingId: rec.id,
				timestamp: rec.timestamp,
				appTier: rec.appTier,
				before: rec.rawText,
				after: res.text,
				appliedRules: res.appliedRules.map((r) => ({
					wrong: r.wrong,
					right: r.right,
				})),
			});
		}
	}

	let candidateBlastRadius: LexiconAuditResult['candidateBlastRadius'] = null;
	if (options?.wrong?.trim() && options?.right?.trim()) {
		const wrong = options.wrong.trim();
		const right = options.right.trim();
		const candEntry: HotwordEntry = newEntry({
			term: right,
			aliases: [wrong],
			source: 'manual',
			enabled: true,
			autoApply: true,
			aliasEvidence: [
				{
					alias: wrong,
					votes: 5,
					userVotes: 5,
					rejections: 0,
					autoApply: true,
					ownerLockedAutoApply: true,
					lastSeenAt: null,
				},
			],
		});
		const candStore: DictionaryStore = {
			...structuredClone(store),
			updatedAt: `audit-${Date.now()}`,
			settings: {
				...resolveDictionarySettings(store.settings),
				autoApplyEnabled: true,
			},
			entries: [candEntry],
		};

		const hits: AutoApplyCollisionHit[] = [];
		let totalHitCount = 0;
		for (const rec of recordings) {
			if (!rec.rawText) continue;
			const res = applyAutoApplyRules(rec.rawText, candStore);
			if (res.appliedRules.length > 0) {
				totalHitCount++;
				if (hits.length < maxHits) {
					hits.push({
						recordingId: rec.id,
						timestamp: rec.timestamp,
						appTier: rec.appTier,
						before: rec.rawText,
						after: res.text,
						appliedRules: res.appliedRules.map((r) => ({
							wrong: r.wrong,
							right: r.right,
						})),
					});
				}
			}
		}
		candidateBlastRadius = { wrong, right, hitCount: totalHitCount, hits };
	}

	const enabled = store.entries.filter((e) => e.enabled);
	const asrVocabSet = new Set(selectAsrVocabulary(store, 80).map(normalize));
	const coreIds = new Set(buildHotwordPromptContext('', store).injectedEntryIds);

	const zeroHitEnabledTerms = enabled
		.filter((e) => e.hitCount === 0)
		.map((e) => e.term);
	const truncatedFromAsr80 = store.settings.autoInject
		? enabled
				.filter((e) => !asrVocabSet.has(normalize(e.term)))
				.map((e) => e.term)
		: [];
	const truncatedFromCore40 = store.settings.autoInject
		? enabled.filter((e) => !coreIds.has(e.id)).map((e) => e.term)
		: [];

	const aliasOwners = new Map<string, Set<string>>();
	for (const e of store.entries) {
		for (const alias of e.aliases) {
			const key = normalize(alias);
			if (!key) continue;
			const set = aliasOwners.get(key) ?? new Set<string>();
			set.add(e.term);
			aliasOwners.set(key, set);
		}
	}
	const conflictingAliases: Array<{ alias: string; terms: string[] }> = [];
	for (const [alias, owners] of aliasOwners) {
		if (owners.size > 1) {
			conflictingAliases.push({ alias, terms: [...owners] });
		}
	}

	return {
		scannedRecordings: recordings.length,
		totalEntries: store.entries.length,
		enabledEntries: enabled.length,
		asrCap: 80,
		coreCap: enabled.length > 80 ? 40 : enabled.length,
		activeAutoApplyMatches,
		candidateBlastRadius,
		zeroHitEnabledTerms,
		truncatedFromAsr80,
		truncatedFromCore40,
		conflictingAliases,
	};
}

/**
 * Dual-channel safe lexicon writeback:
 * 1) Always prefers the live Tauri loopback bridge (`127.0.0.1:<port>/v1/lexicon/learn`) via raw TCP.
 * 2) Only falls back to direct atomic disk write (`createDictionary`) if `detectProcesses('whispering.exe')`
 *    affirmatively confirms ZERO running `whispering.exe` processes.
 * 3) If `whispering.exe` IS running (or process detection fails) while the bridge is unreachable,
 *    throws `GuardrailError` (exit code 2) to prevent `cachedStore` / `recordHits` Lost Updates.
 */
export async function lexiconLearn(
	dictDir: string,
	input: AgentLearnInput,
	deps: LexiconLearnDeps = {},
): Promise<LexiconLearnOutcome> {
	const doHttp = deps.loopbackRequest ?? rawLoopbackHttpRequest;
	const checkProcs = deps.detectProcesses ?? detectWindowsProcesses;

	const { store } = await loadDictionaryReadOnly(dictDir);
	const settings = resolveDictionarySettings(store.settings);
	const port = settings.agentWritebackPort;
	const token = settings.agentWritebackToken.trim();

	const authHeaders: Record<string, string> = {};
	if (token) {
		authHeaders.Authorization = `Bearer ${token}`;
	}

	let bridgeHealth: LoopbackHttpResponse | null = null;
	try {
		bridgeHealth = await doHttp({
			port,
			method: 'GET',
			path: '/v1/lexicon/health',
			headers: authHeaders,
			timeoutMs: 1500,
		});
	} catch {
		bridgeHealth = null;
	}

	if (bridgeHealth && bridgeHealth.statusCode === 200) {
		let healthJson: Record<string, unknown> = {};
		try {
			healthJson = JSON.parse(bridgeHealth.body) as Record<string, unknown>;
		} catch {
			// ignore
		}
		if (healthJson.bridgeReady === true) {
			const payload = JSON.stringify({
				wrong: input.wrong,
				right: input.right,
				...(input.category ? { category: input.category } : {}),
				...(input.note ? { note: input.note } : {}),
				...(input.force ? { force: true } : {}),
			});
			const resp = await doHttp({
				port,
				method: 'POST',
				path: '/v1/lexicon/learn',
				headers: {
					...authHeaders,
					'Content-Type': 'application/json',
				},
				body: payload,
				timeoutMs: 6000,
			});
			let parsedBody: Record<string, unknown>;
			try {
				parsedBody = JSON.parse(resp.body) as Record<string, unknown>;
			} catch {
				parsedBody = { ok: false, rawBody: resp.body };
			}
			return {
				channel: 'http_8179',
				port,
				httpStatus: resp.statusCode,
				result: parsedBody,
			};
		}
	}

	if (bridgeHealth && bridgeHealth.statusCode === 401) {
		throw new GuardrailError(
			`Lexicon bridge on 127.0.0.1:${port} rejected Authorization (HTTP 401). Check agentWritebackToken in hotwords.json.`,
		);
	}

	// Bridge unreachable or not ready: verify whispering.exe is NOT running before touching disk!
	const procCheck = checkProcs('whispering.exe');
	if (!procCheck.ok) {
		throw new GuardrailError(
			`Refusing offline write to hotwords.json: 127.0.0.1:${port} is unreachable AND process verification failed (${procCheck.error}).`,
		);
	}
	if (procCheck.pids.length > 0) {
		throw new GuardrailError(
			`Refusing offline write to hotwords.json: whispering.exe is currently running (PID ${procCheck.pids.join(', ')}), ` +
				`but loopback bridge 127.0.0.1:${port} is disabled or unreachable (agentWritebackEnabled=${settings.agentWritebackEnabled}). ` +
				`Enable Agent Writeback in Dictionary settings (so writes go through the live single-writer queue) or exit whispering.exe first.`,
		);
	}

	// Safe offline write via exact production `createDictionary` atomic `.tmp` -> `rename` path.
	const dict = createDictionary(createNodeAtomicDictionaryStorage(dictDir));
	const res = await dict.learnFromAgent(input);
	if (res.error) {
		throw new Error(`Offline dictionary learn failed: ${res.error.message}`);
	}

	return {
		channel: 'offline_disk',
		port,
		result: res.data,
	};
}
