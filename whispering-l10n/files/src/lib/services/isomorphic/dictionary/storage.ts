import { nanoid } from 'nanoid/non-secure';
import { Err, tryAsync, trySync } from 'wellcrafted/result';
import type { AppliedAutoRule } from './autoApply';
import { extractEditPairs } from './editDiff';
import { containsTerm } from './matching';
import {
	classifyCorrectionPair,
	isPureTwoCharCjk,
	isRecallableSurface,
	mapExternalCategory,
	NOTE_MAX_CODE_POINTS,
	sanitizeLexiconText,
	type ClassificationMode,
} from './phonetics';
import { checkTermRecalled } from './recall';
import {
	ADAPTIVE_ACTIVE_CONFIDENCE,
	AUTO_APPLY_THRESHOLD_DEFAULT,
	AUTO_APPLY_THRESHOLD_TWO_CHAR_CJK,
	cleanAliases,
	computeConfidence,
	defaultState,
	defaultStore,
	DictionaryStore,
	ExtractorState,
	isAutomaticSource,
	isHistoryAutoSource,
	MAX_RECENT_LEARNING_EVENTS,
	newEntry,
	normalize,
	resolveDictionarySettings,
	SOURCE_WEIGHTS,
	type AliasEvidence,
	type BlockedPair,
	type DictionarySettings,
	type EntryFields,
	type HotwordEntry,
	type LearningEvent,
} from './schema';

export type StorageAdapter = {
	read(name: string): Promise<string | null>;
	write(name: string, contents: string): Promise<void>;
};

type DictionaryFiles = {
	exists(path: string): Promise<boolean>;
	mkdir(path: string, options: { recursive: true }): Promise<unknown>;
	readTextFile(path: string): Promise<string>;
	writeTextFile(path: string, contents: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
};

export function fileStorage(
	getDirectory: () => Promise<string>,
	fs: DictionaryFiles,
	join: (directory: string, name: string) => Promise<string> | string = (
		directory,
		name,
	) => `${directory}/${name}`,
): StorageAdapter {
	return {
		async read(name) {
			const path = await join(await getDirectory(), name);
			return (await fs.exists(path)) ? fs.readTextFile(path) : null;
		},
		async write(name, contents) {
			const directory = await getDirectory();
			await fs.mkdir(directory, { recursive: true });
			const path = await join(directory, name);
			await fs.writeTextFile(`${path}.tmp`, contents);
			await fs.rename(`${path}.tmp`, path);
		},
	};
}

export type AgentLearnInput = {
	wrong: string;
	right: string;
	category?: string | null;
	note?: string | null;
	force?: boolean;
};

export type AgentLearnResult =
	| {
			ok: true;
			status: 'learned';
			wrong: string;
			right: string;
			entryId: string;
			source: HotwordEntry['source'];
			confidence: number;
			autoApply: boolean;
			disabledByOwner: false;
			recallCheck: {
				recalledInPrompt: boolean;
				includedInAsrVocabulary: boolean;
			};
	  }
	| {
			ok: false;
			status: 'disabled_by_owner';
			wrong: string;
			right: string;
			disabledByOwner: true;
			reason: string;
	  }
	| {
			ok: false;
			status: 'rejected';
			wrong: string;
			right: string;
			reason: string;
			error: string;
	  };

export type ObserveUserEditInput = {
	original: string;
	edited: string;
	targetApp?: string | null;
	appliedAutoRules?: readonly AppliedAutoRule[];
	mode?: ClassificationMode;
	force?: boolean;
	kind?: 'user_edit' | 'manual_quick_correct';
};

export type ObservePairOutcome = {
	wrong: string;
	right: string;
	action: 'learned' | 'promoted_auto_apply' | 'rejected_reverse' | 'skipped';
	entryId?: string;
	userVotes?: number;
	autoApplyThreshold?: number;
	reason?: string;
};

export type ObserveUserEditResult = {
	pairs: ObservePairOutcome[];
	learnedCount: number;
	rejectionCount: number;
	promotedCount: number;
};

const STORE = 'hotwords.json';
const STATE = 'extractor-state.json';

function mergeSourceCounts(
	a?: Record<string, number>,
	b?: Record<string, number>,
): Record<string, number> {
	const merged: Record<string, number> = {};
	for (const src of [a, b]) {
		if (!src) continue;
		for (const [k, v] of Object.entries(src)) {
			if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
			const key = k === 'auto' ? 'auto_history' : k;
			merged[key] = (merged[key] ?? 0) + v;
		}
	}
	return merged;
}

function mergeAliasEvidence(
	aliases: string[],
	primary: AliasEvidence[] = [],
	secondary: AliasEvidence[] = [],
): AliasEvidence[] {
	const allowed = new Set(aliases.map(normalize));
	const byKey = new Map<string, AliasEvidence>();
	for (const ev of primary) {
		const key = normalize(ev.alias);
		if (!allowed.has(key)) continue;
		byKey.set(key, { ...ev, alias: ev.alias.trim() });
	}
	for (const ev of secondary) {
		const key = normalize(ev.alias);
		if (!allowed.has(key)) continue;
		const existing = byKey.get(key);
		if (!existing) {
			byKey.set(key, { ...ev, alias: ev.alias.trim() });
		} else {
			existing.votes += ev.votes;
			existing.userVotes += ev.userVotes;
			existing.rejections += ev.rejections;
			if (!existing.ownerLockedAutoApply) {
				existing.autoApply =
					existing.rejections === 0 && (existing.autoApply || ev.autoApply);
				existing.ownerLockedAutoApply = ev.ownerLockedAutoApply;
			} else if (existing.rejections > 0) {
				existing.autoApply = false;
			}
			if (
				ev.lastSeenAt &&
				(!existing.lastSeenAt || ev.lastSeenAt > existing.lastSeenAt)
			) {
				existing.lastSeenAt = ev.lastSeenAt;
			}
		}
	}
	return Array.from(byKey.values());
}

function normalizeEntryFields(entry: HotwordEntry): HotwordEntry {
	entry.term = entry.term.trim();
	if (!entry.term) throw new Error('Enter a term.');
	entry.aliases = cleanAliases(entry.term, entry.aliases);
	// Upgrade legacy `'auto'` to `'auto_history'` on load/save while remaining compatible in-memory.
	if (entry.source === 'auto') {
		entry.source = 'auto_history';
	}
	const defaultVotes =
		entry.source === 'manual'
			? SOURCE_WEIGHTS.manual
			: entry.source === 'agent'
				? SOURCE_WEIGHTS.agent
				: entry.source === 'user_edit'
					? SOURCE_WEIGHTS.user_edit
					: entry.confidence;
	entry.votes =
		typeof entry.votes === 'number' && Number.isFinite(entry.votes)
			? Math.max(0, entry.votes)
			: defaultVotes;
	entry.userVotes =
		typeof entry.userVotes === 'number' && Number.isInteger(entry.userVotes)
			? Math.max(0, entry.userVotes)
			: 0;
	entry.rejections =
		typeof entry.rejections === 'number' && Number.isInteger(entry.rejections)
			? Math.max(0, entry.rejections)
			: 0;
	entry.sourceCounts = mergeSourceCounts(entry.sourceCounts);
	if (Object.keys(entry.sourceCounts).length === 0) {
		entry.sourceCounts[entry.source] = 1;
	}
	entry.aliasEvidence = mergeAliasEvidence(entry.aliases, entry.aliasEvidence);
	entry.autoApply = entry.aliasEvidence.some(
		(ev) => ev.autoApply && ev.rejections === 0,
	);
	return entry;
}

function cleanBlockedPairs(pairs?: BlockedPair[]): BlockedPair[] {
	if (!pairs?.length) return [];
	const seen = new Set<string>();
	const out: BlockedPair[] = [];
	for (const pair of pairs) {
		const wrong = normalize(pair.wrong);
		const right = normalize(pair.right);
		if (!wrong || !right || wrong === right) continue;
		const key = `${wrong}\0${right}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ wrong, right });
	}
	return out;
}

function upgradeStoreInput(input: unknown): unknown {
	if (typeof input !== 'object' || input === null || Array.isArray(input)) {
		return input;
	}
	const obj = structuredClone(input) as Record<string, unknown>;
	if (
		typeof obj.settings === 'object' &&
		obj.settings !== null &&
		!Array.isArray(obj.settings)
	) {
		const s = obj.settings as Record<string, unknown>;
		// Backfill additive Track 4 settings only when the base v1 store structure is present.
		if (
			typeof s.autoInject === 'boolean' &&
			typeof s.autoExtractEnabled === 'boolean'
		) {
			if (s.autoLearnFromEdits === undefined) s.autoLearnFromEdits = true;
			if (s.autoApplyEnabled === undefined) s.autoApplyEnabled = true;
			if (s.agentWritebackEnabled === undefined) s.agentWritebackEnabled = false;
			if (s.agentWritebackPort === undefined) s.agentWritebackPort = 8179;
			if (s.agentWritebackToken === undefined) s.agentWritebackToken = '';
		}
	}
	if (obj.blockedPairs === undefined) {
		obj.blockedPairs = [];
	}
	return obj;
}

function canonicalStore(input: unknown) {
	const store = DictionaryStore.assert(upgradeStoreInput(input));
	store.settings = resolveDictionarySettings(store.settings);
	store.blocklist = [
		...new Set(store.blocklist.map(normalize).filter(Boolean)),
	];
	store.blockedPairs = cleanBlockedPairs(store.blockedPairs);

	const terms = new Map<string, HotwordEntry>();
	for (const rawEntry of store.entries) {
		const entry = normalizeEntryFields(rawEntry);
		const key = normalize(entry.term);
		const existing = terms.get(key);
		if (!existing) {
			terms.set(key, entry);
		} else {
			const priority = (e: HotwordEntry) =>
				Number(e.userEdited) +
				2 * Number(e.source === 'manual') +
				Number(e.source === 'user_edit');
			const [keep, other] =
				priority(entry) > priority(existing)
					? [entry, existing]
					: [existing, entry];
			keep.aliases = cleanAliases(keep.term, [
				...keep.aliases,
				...other.aliases,
			]);
			keep.hitCount += other.hitCount;
			keep.votes = (keep.votes ?? 0) + (other.votes ?? 0);
			keep.userVotes = (keep.userVotes ?? 0) + (other.userVotes ?? 0);
			keep.rejections = (keep.rejections ?? 0) + (other.rejections ?? 0);
			keep.sourceCounts = mergeSourceCounts(
				keep.sourceCounts,
				other.sourceCounts,
			);
			keep.aliasEvidence = mergeAliasEvidence(
				keep.aliases,
				keep.aliasEvidence,
				other.aliasEvidence,
			);
			keep.autoApply = keep.aliasEvidence.some(
				(ev) => ev.autoApply && ev.rejections === 0,
			);
			if (
				other.lastSeenAt &&
				(!keep.lastSeenAt || other.lastSeenAt > keep.lastSeenAt)
			) {
				keep.lastSeenAt = other.lastSeenAt;
			}
			terms.set(key, keep);
		}
	}
	store.entries = Array.from(terms.values());
	return store;
}

function isPairBlocked(
	store: DictionaryStore,
	wrong: string,
	right: string,
): boolean {
	const wKey = normalize(wrong);
	const rKey = normalize(right);
	if (store.blocklist.includes(rKey)) return true;
	return (store.blockedPairs ?? []).some(
		(pair) => pair.wrong === wKey && pair.right === rKey,
	);
}

function isOwnerDisabledEntry(entry: HotwordEntry | undefined): boolean {
	if (!entry) return false;
	return (
		!entry.enabled &&
		(entry.userEdited ||
			entry.source === 'manual' ||
			(entry.rejections ?? 0) >= 2)
	);
}

function autoApplyThresholdFor(alias: string): number {
	return isPureTwoCharCjk(alias)
		? AUTO_APPLY_THRESHOLD_TWO_CHAR_CJK
		: AUTO_APPLY_THRESHOLD_DEFAULT;
}

function upsertAliasEvidence(
	entry: HotwordEntry,
	alias: string,
	now: string,
): AliasEvidence {
	entry.aliasEvidence ??= [];
	const key = normalize(alias);
	let ev = entry.aliasEvidence.find((item) => normalize(item.alias) === key);
	if (!ev) {
		ev = {
			alias: alias.trim(),
			votes: 0,
			userVotes: 0,
			rejections: 0,
			autoApply: false,
			ownerLockedAutoApply: false,
			lastSeenAt: now,
		};
		entry.aliasEvidence.push(ev);
	}
	return ev;
}

function asError(cause: unknown) {
	return Err(cause instanceof Error ? cause : new Error(String(cause)));
}

export function createDictionary(storage: StorageAdapter) {
	// Only local I/O holds this queue. A slow completion must never block a paste or an edit.
	let tail = Promise.resolve();
	// Synchronous in-memory mirror updated on every readStore/writeStore for 0ms Track 3 hotkey lookup.
	// `load()` still calls `storage.read()` so corrupt-file recovery and external file updates stay exact.
	let cachedStore: DictionaryStore | null = null;

	function serial<T>(operation: () => Promise<T>) {
		const result = tail.then(() =>
			tryAsync({ try: operation, catch: asError }),
		);
		tail = result.then(() => undefined);
		return result;
	}

	async function read<T>(
		name: string,
		validate: (value: unknown) => T,
		defaults: () => T,
	) {
		const text = await storage.read(name);
		if (text === null) return defaults();
		const result = trySync({
			try: () => validate(JSON.parse(text)),
			catch: asError,
		});
		if (!result.error) return result.data;
		console.warn(`Invalid ${name}. Saving a recovery copy.`);
		await storage.write(`${name}.${Date.now()}.corrupt`, text);
		const fallback = defaults();
		await storage.write(name, JSON.stringify(fallback));
		return fallback;
	}

	const readStore = async () => {
		const store = await read(STORE, canonicalStore, defaultStore);
		cachedStore = structuredClone(store);
		return store;
	};
	const readState = () =>
		read(STATE, (value) => ExtractorState.assert(value), defaultState);

	async function writeStore(store: DictionaryStore) {
		store.updatedAt = new Date().toISOString();
		const canonical = canonicalStore(store);
		await storage.write(STORE, JSON.stringify(canonical, null, 2));
		cachedStore = structuredClone(canonical);
		return canonical;
	}

	async function writeState(state: ExtractorState) {
		state.processedRecordingIds = state.processedRecordingIds.slice(-500);
		if (state.recentLearningEvents) {
			state.recentLearningEvents = state.recentLearningEvents.slice(
				-MAX_RECENT_LEARNING_EVENTS,
			);
		}
		await storage.write(
			STATE,
			JSON.stringify(ExtractorState.assert(state), null, 2),
		);
	}

	async function appendLearningEventsLocked(events: LearningEvent[]) {
		if (!events.length) return;
		try {
			const state = await readState();
			state.recentLearningEvents = [
				...(state.recentLearningEvents ?? []),
				...events,
			].slice(-MAX_RECENT_LEARNING_EVENTS);
			await writeState(state);
		} catch (cause) {
			console.warn('Could not persist learning activity log:', cause);
		}
	}

	function changeStore<T>(edit: (store: DictionaryStore) => T) {
		return serial(async () => {
			const store = await readStore();
			const result = edit(store);
			await writeStore(store);
			return result;
		});
	}

	function changeState(edit: (state: ExtractorState) => void) {
		return serial(async () => {
			const state = await readState();
			edit(state);
			await writeState(state);
		});
	}

	function unblock(store: DictionaryStore, term: string) {
		const key = normalize(term);
		store.blocklist = store.blocklist.filter((item) => item !== key);
	}

	function editEntry(
		store: DictionaryStore,
		id: string,
		patch: Partial<EntryFields>,
	) {
		const entry = store.entries.find((e) => e.id === id);
		if (!entry) throw new Error('Term no longer exists.');
		if (patch.term !== undefined) {
			const key = normalize(patch.term);
			if (store.entries.some((e) => e.id !== id && normalize(e.term) === key))
				throw new Error('This term already exists.');
			unblock(store, patch.term);
		}
		Object.assign(entry, patch, {
			userEdited: true,
			staleCandidate: false,
			updatedAt: new Date().toISOString(),
		});
		if (patch.aliases !== undefined) {
			entry.aliases = cleanAliases(entry.term, entry.aliases);
			entry.aliasEvidence = mergeAliasEvidence(
				entry.aliases,
				entry.aliasEvidence,
			);
			entry.autoApply = entry.aliasEvidence.some(
				(ev) => ev.autoApply && ev.rejections === 0,
			);
		}
		return entry;
	}

	function toggle(id: string, key: 'pinned' | 'enabled') {
		return changeStore((store) =>
			editEntry(store, id, {
				[key]: !store.entries.find((e) => e.id === id)?.[key],
			}),
		);
	}

	function applyUserEditPairs(
		store: DictionaryStore,
		rawPairs: readonly { wrong: string; right: string }[],
		options: {
			targetApp?: string | null;
			appliedAutoRules?: readonly AppliedAutoRule[];
			mode: ClassificationMode;
			force: boolean;
			kind: 'user_edit' | 'manual_quick_correct';
			now: string;
		},
	): { result: ObserveUserEditResult; events: LearningEvent[]; dirty: boolean } {
		const outcomes: ObservePairOutcome[] = [];
		const events: LearningEvent[] = [];
		let learnedCount = 0;
		let rejectionCount = 0;
		let promotedCount = 0;
		let dirty = false;

		for (const rawPair of rawPairs) {
			const wRaw = sanitizeLexiconText(rawPair.wrong, 64);
			const rRaw = sanitizeLexiconText(rawPair.right, 64);
			if (!wRaw || !rRaw || wRaw === rRaw) continue;

			const wKey = normalize(wRaw);
			const rKey = normalize(rRaw);

			// Step 1: Reverse-edit check FIRST (`original` had `E.term`, user changed it back to an alias or undid autoApply).
			const reversedRule = options.appliedAutoRules?.find(
				(rule) =>
					normalize(rule.right) === wKey && normalize(rule.wrong) === rKey,
			);
			const reversedEntry =
				(reversedRule
					? store.entries.find((e) => e.id === reversedRule.entryId)
					: undefined) ??
				store.entries.find(
					(e) =>
						normalize(e.term) === wKey &&
						e.aliases.some((alias) => normalize(alias) === rKey),
				);

			if (reversedEntry) {
				const aliasText =
					reversedEntry.aliases.find((a) => normalize(a) === rKey) ??
					reversedRule?.wrong ??
					rRaw;
				const aliasEv = upsertAliasEvidence(reversedEntry, aliasText, options.now);
				aliasEv.rejections += 1;
				aliasEv.autoApply = false;
				aliasEv.ownerLockedAutoApply = false;
				aliasEv.lastSeenAt = options.now;

				reversedEntry.rejections = (reversedEntry.rejections ?? 0) + 1;
				reversedEntry.autoApply = (reversedEntry.aliasEvidence ?? []).some(
					(ev) => ev.autoApply && ev.rejections === 0,
				);
				reversedEntry.confidence = computeConfidence(
					reversedEntry.votes ?? 0,
					reversedEntry.rejections,
				);
				reversedEntry.updatedAt = options.now;
				reversedEntry.lastSeenAt = options.now;

				let detail = `Auto-apply disabled (${reversedEntry.rejections} rejection)`;
				if (reversedEntry.rejections >= 2 || aliasEv.rejections >= 2) {
					if (reversedEntry.source !== 'manual') {
						reversedEntry.enabled = false;
						detail = `Disabled after ${reversedEntry.rejections} rejections`;
					} else {
						store.blockedPairs = cleanBlockedPairs([
							...(store.blockedPairs ?? []),
							{ wrong: rKey, right: normalize(reversedEntry.term) },
						]);
						detail = `Auto-apply blocked on manual entry (${reversedEntry.rejections} rejections)`;
					}
				}

				dirty = true;
				rejectionCount++;
				outcomes.push({
					wrong: wRaw,
					right: rRaw,
					action: 'rejected_reverse',
					entryId: reversedEntry.id,
					reason: detail,
				});
				events.push({
					id: nanoid(),
					ts: options.now,
					kind: 'rejection',
					wrong: aliasText,
					right: reversedEntry.term,
					entryId: reversedEntry.id,
					targetApp: options.targetApp ?? null,
					detail,
					reverted: false,
				});
				continue;
			}

			// Step 2: Phonetic & sanitization validation.
			const verdict = classifyCorrectionPair(
				wRaw,
				rRaw,
				options.mode,
				options.force,
			);
			if (!verdict.accepted) {
				outcomes.push({
					wrong: verdict.wrong || wRaw,
					right: verdict.right || rRaw,
					action: 'skipped',
					reason: verdict.reason ?? 'not_sound_alike',
				});
				continue;
			}

			const { wrong, right, weightMult } = verdict;
			const rightKey = normalize(right);

			// Step 3: Blocklist & owner-disabled check.
			if (isPairBlocked(store, wrong, right)) {
				outcomes.push({
					wrong,
					right,
					action: 'skipped',
					reason: 'blocked',
				});
				continue;
			}
			const existing = store.entries.find(
				(e) => normalize(e.term) === rightKey,
			);
			if (isOwnerDisabledEntry(existing)) {
				outcomes.push({
					wrong,
					right,
					action: 'skipped',
					reason: 'disabled_by_owner',
				});
				continue;
			}

			// Step 4: Weighted `user_edit` vote & per-alias `autoApply` promotion.
			const voteDelta = SOURCE_WEIGHTS.user_edit * weightMult;
			const threshold = autoApplyThresholdFor(wrong);
			let targetEntry = existing;
			let promoted = false;

			if (!targetEntry) {
				const confidence = computeConfidence(voteDelta, 0);
				const aliasEv: AliasEvidence = {
					alias: wrong,
					votes: voteDelta,
					userVotes: 1,
					rejections: 0,
					autoApply: false,
					ownerLockedAutoApply: false,
					lastSeenAt: options.now,
				};
				targetEntry = newEntry({
					term: right,
					aliases: [wrong],
					category: 'correction',
					source: 'user_edit',
					confidence,
					enabled: confidence >= ADAPTIVE_ACTIVE_CONFIDENCE,
					votes: voteDelta,
					userVotes: 1,
					rejections: 0,
					sourceCounts: { user_edit: 1 },
					autoApply: false,
					aliasEvidence: [aliasEv],
					lastSeenAt: options.now,
					createdAt: options.now,
					updatedAt: options.now,
				});
				store.entries.push(targetEntry);
			} else {
				targetEntry.aliases = cleanAliases(
					targetEntry.term,
					[...targetEntry.aliases, wrong],
					store.blocklist,
				);
				targetEntry.votes = (targetEntry.votes ?? 0) + voteDelta;
				targetEntry.userVotes = (targetEntry.userVotes ?? 0) + 1;
				targetEntry.sourceCounts = mergeSourceCounts(targetEntry.sourceCounts, {
					user_edit: 1,
				});
				targetEntry.lastSeenAt = options.now;
				targetEntry.updatedAt = options.now;
				targetEntry.staleCandidate = false;

				if (targetEntry.source !== 'manual' && !targetEntry.userEdited) {
					if (isHistoryAutoSource(targetEntry.source)) {
						targetEntry.source = 'user_edit';
					}
					targetEntry.confidence = computeConfidence(
						targetEntry.votes,
						targetEntry.rejections ?? 0,
					);
					if (
						targetEntry.confidence >= ADAPTIVE_ACTIVE_CONFIDENCE &&
						(targetEntry.rejections ?? 0) < 2
					) {
						targetEntry.enabled = true;
					}
				}

				const aliasEv = upsertAliasEvidence(targetEntry, wrong, options.now);
				aliasEv.votes += voteDelta;
				aliasEv.userVotes += 1;
				aliasEv.lastSeenAt = options.now;

				if (
					!aliasEv.autoApply &&
					!aliasEv.ownerLockedAutoApply &&
					aliasEv.rejections === 0 &&
					(targetEntry.rejections ?? 0) === 0 &&
					targetEntry.enabled &&
					isRecallableSurface(wrong) &&
					aliasEv.userVotes >= threshold
				) {
					aliasEv.autoApply = true;
					promoted = true;
				}
				targetEntry.autoApply = (targetEntry.aliasEvidence ?? []).some(
					(ev) => ev.autoApply && ev.rejections === 0,
				);
			}

			const currentAliasEv = (targetEntry.aliasEvidence ?? []).find(
				(ev) => normalize(ev.alias) === normalize(wrong),
			);
			const userVotes = currentAliasEv?.userVotes ?? 1;

			dirty = true;
			learnedCount++;
			if (promoted) promotedCount++;

			outcomes.push({
				wrong,
				right: targetEntry.term,
				action: promoted ? 'promoted_auto_apply' : 'learned',
				entryId: targetEntry.id,
				userVotes,
				autoApplyThreshold: threshold,
			});
			events.push({
				id: nanoid(),
				ts: options.now,
				kind: promoted ? 'auto_apply_promoted' : options.kind,
				wrong,
				right: targetEntry.term,
				entryId: targetEntry.id,
				targetApp: options.targetApp ?? null,
				detail: promoted
					? `Auto-apply activated (${userVotes}/${threshold})`
					: `Edit vote ${userVotes}/${threshold}`,
				reverted: false,
			});
		}

		return {
			result: {
				pairs: outcomes,
				learnedCount,
				rejectionCount,
				promotedCount,
			},
			events,
			dirty,
		};
	}

	return {
		/** Synchronous 0ms snapshot of last-loaded/saved store (for Track 3 hotkey-press vocab lookup). */
		getCachedStore: () => cachedStore,
		load: () => serial(readStore),
		save: (store: DictionaryStore) =>
			serial(async () => {
				await writeStore(structuredClone(store));
			}),
		loadExtractorState: () => serial(readState),
		saveExtractorState: (state: ExtractorState) =>
			serial(() => writeState(structuredClone(state))),
		changeStore,
		changeState,
		upsertEntry: ({
			allowUpdate = true,
			...fields
		}: Partial<EntryFields> & { term: string; allowUpdate?: boolean }) =>
			changeStore((store) => {
				const key = normalize(fields.term);
				const existing = store.entries.find((e) => normalize(e.term) === key);
				if (existing && !allowUpdate)
					throw new Error('This term already exists.');
				unblock(store, fields.term);
				if (!existing) {
					const entry = newEntry(fields);
					store.entries.push(entry);
					return entry;
				}
				// Upserts supplement a match. Replacements require an explicit edit by ID.
				const patch: Partial<EntryFields> = {};
				const aliases = cleanAliases(existing.term, [
					...existing.aliases,
					...(fields.aliases ?? []),
				]);
				if (aliases.length > existing.aliases.length) patch.aliases = aliases;
				if (!existing.note.trim() && fields.note?.trim())
					patch.note = fields.note.trim();
				if (
					existing.category === 'general' &&
					fields.category &&
					fields.category !== 'general'
				)
					patch.category = fields.category;
				return Object.keys(patch).length
					? editEntry(store, existing.id, patch)
					: existing;
			}),
		updateEntry: ({ id, ...patch }: Partial<EntryFields> & { id: string }) =>
			changeStore((store) => editEntry(store, id, patch)),
		toggleEntry: (id: string) => toggle(id, 'enabled'),
		togglePin: (id: string) => toggle(id, 'pinned'),
		deleteEntry: ({ id, block = true }: { id: string; block?: boolean }) =>
			changeStore((store) => {
				const entry = store.entries.find((e) => e.id === id);
				// Broaden blocklist guard to ALL non-manual sources (auto, auto_history, user_edit, agent).
				if (block && entry && isAutomaticSource(entry.source))
					store.blocklist.push(normalize(entry.term));
				store.entries = store.entries.filter((e) => e.id !== id);
			}),
		unblockTerm: (term: string) => changeStore((store) => unblock(store, term)),
		unblockPair: ({ wrong, right }: BlockedPair) =>
			changeStore((store) => {
				const wKey = normalize(wrong);
				const rKey = normalize(right);
				store.blockedPairs = (store.blockedPairs ?? []).filter(
					(pair) => !(pair.wrong === wKey && pair.right === rKey),
				);
			}),
		updateSettings: (patch: Partial<DictionarySettings>) =>
			changeStore((store) => {
				store.settings = resolveDictionarySettings({
					...store.settings,
					...patch,
				});
			}),
		setAliasAutoApply: ({
			entryId,
			alias,
			autoApply,
		}: {
			entryId: string;
			alias: string;
			autoApply: boolean;
		}) =>
			changeStore((store) => {
				const entry = store.entries.find((e) => e.id === entryId);
				if (!entry) throw new Error('Term no longer exists.');
				const aliasKey = normalize(alias);
				const matchedAlias = entry.aliases.find(
					(a) => normalize(a) === aliasKey,
				);
				if (!matchedAlias) throw new Error('Alias no longer exists.');
				const now = new Date().toISOString();
				const ev = upsertAliasEvidence(entry, matchedAlias, now);
				ev.autoApply = autoApply;
				ev.ownerLockedAutoApply = true;
				if (autoApply) {
					ev.rejections = 0;
					entry.enabled = true;
				}
				entry.autoApply = (entry.aliasEvidence ?? []).some(
					(item) => item.autoApply && item.rejections === 0,
				);
				entry.userEdited = true;
				entry.updatedAt = now;
				return entry;
			}),
		disableEntryAutoApply: (entryId: string) =>
			changeStore((store) => {
				const entry = store.entries.find((e) => e.id === entryId);
				if (!entry) throw new Error('Term no longer exists.');
				for (const ev of entry.aliasEvidence ?? []) {
					ev.autoApply = false;
					ev.ownerLockedAutoApply = true;
				}
				entry.autoApply = false;
				entry.userEdited = true;
				entry.updatedAt = new Date().toISOString();
				return entry;
			}),
		learnFromAgent: (input: AgentLearnInput) =>
			serial<AgentLearnResult>(async () => {
				const verdict = classifyCorrectionPair(
					input.wrong,
					input.right,
					'explicit',
					Boolean(input.force),
				);
				if (!verdict.accepted) {
					return {
						ok: false,
						status: 'rejected',
						wrong: verdict.wrong,
						right: verdict.right,
						reason: verdict.reason ?? 'not_sound_alike',
						error:
							verdict.reason === 'too_long'
								? 'wrong/right must be <= 48 chars (a term, not a sentence)'
								: verdict.reason === 'empty'
									? 'wrong and right are both required'
									: verdict.reason === 'identical'
										? 'wrong and right are identical'
										: verdict.reason === 'too_short'
											? 'too short to be recalled phonetically (need >=2 CJK chars or >=3 letters)'
											: 'not a sound-alike ASR pair (pass force=true if certain)',
					};
				}

				const store = await readStore();
				const { wrong, right, weightMult } = verdict;
				const rightKey = normalize(right);
				const existing = store.entries.find(
					(e) => normalize(e.term) === rightKey,
				);

				if (
					isPairBlocked(store, wrong, right) ||
					isOwnerDisabledEntry(existing)
				) {
					return {
						ok: false,
						status: 'disabled_by_owner',
						wrong,
						right,
						disabledByOwner: true,
						reason: 'Term is in blocklist or disabled by owner',
					};
				}

				const now = new Date().toISOString();
				const voteDelta = SOURCE_WEIGHTS.agent * weightMult;
				const safeNote = sanitizeLexiconText(
					input.note ?? '',
					NOTE_MAX_CODE_POINTS,
				);
				const mappedCategory = mapExternalCategory(input.category);

				let targetEntry = existing;
				if (!targetEntry) {
					const confidence = computeConfidence(voteDelta, 0);
					const aliasEv: AliasEvidence = {
						alias: wrong,
						votes: voteDelta,
						userVotes: 0, // Agent NEVER increments userVotes or enables autoApply.
						rejections: 0,
						autoApply: false,
						ownerLockedAutoApply: false,
						lastSeenAt: now,
					};
					targetEntry = newEntry({
						term: right,
						aliases: [wrong],
						category: mappedCategory,
						note: safeNote,
						source: 'agent',
						confidence,
						enabled: confidence >= ADAPTIVE_ACTIVE_CONFIDENCE,
						votes: voteDelta,
						userVotes: 0,
						rejections: 0,
						sourceCounts: { agent: 1 },
						autoApply: false,
						aliasEvidence: [aliasEv],
						lastSeenAt: now,
						createdAt: now,
						updatedAt: now,
					});
					store.entries.push(targetEntry);
				} else {
					targetEntry.aliases = cleanAliases(
						targetEntry.term,
						[...targetEntry.aliases, wrong],
						store.blocklist,
					);
					targetEntry.votes = (targetEntry.votes ?? 0) + voteDelta;
					targetEntry.sourceCounts = mergeSourceCounts(
						targetEntry.sourceCounts,
						{ agent: 1 },
					);
					targetEntry.lastSeenAt = now;
					targetEntry.updatedAt = now;
					targetEntry.staleCandidate = false;

					const aliasEv = upsertAliasEvidence(targetEntry, wrong, now);
					aliasEv.votes += voteDelta;
					aliasEv.lastSeenAt = now;
					// Agent NEVER increments aliasEv.userVotes or flips aliasEv.autoApply!

					if (targetEntry.source !== 'manual' && !targetEntry.userEdited) {
						if (isHistoryAutoSource(targetEntry.source)) {
							targetEntry.source = 'agent';
						}
						if (safeNote && !targetEntry.note.trim()) {
							targetEntry.note = safeNote;
						}
						if (
							targetEntry.category === 'general' &&
							mappedCategory !== 'general'
						) {
							targetEntry.category = mappedCategory;
						}
						targetEntry.confidence = computeConfidence(
							targetEntry.votes,
							targetEntry.rejections ?? 0,
						);
						if (
							targetEntry.confidence >= ADAPTIVE_ACTIVE_CONFIDENCE &&
							(targetEntry.rejections ?? 0) < 2
						) {
							targetEntry.enabled = true;
						}
					}
				}

				const saved = await writeStore(store);
				await appendLearningEventsLocked([
					{
						id: nanoid(),
						ts: now,
						kind: 'agent',
						wrong,
						right: targetEntry.term,
						entryId: targetEntry.id,
						targetApp: 'agent',
						detail: safeNote || 'Agent write-back',
						reverted: false,
					},
				]);

				const recallCheck = checkTermRecalled(saved, wrong, targetEntry.term);
				return {
					ok: true,
					status: 'learned',
					wrong,
					right: targetEntry.term,
					entryId: targetEntry.id,
					source: targetEntry.source,
					confidence: targetEntry.confidence,
					autoApply: Boolean(targetEntry.autoApply),
					disabledByOwner: false,
					recallCheck,
				};
			}),
		observeUserEdit: (input: ObserveUserEditInput) =>
			serial<ObserveUserEditResult>(async () => {
				const extracted = extractEditPairs(input.original, input.edited);
				if (extracted.length === 0) {
					return {
						pairs: [],
						learnedCount: 0,
						rejectionCount: 0,
						promotedCount: 0,
					};
				}
				const store = await readStore();
				const { result, events, dirty } = applyUserEditPairs(store, extracted, {
					targetApp: input.targetApp ?? null,
					appliedAutoRules: input.appliedAutoRules,
					mode: input.mode ?? 'strict',
					force: Boolean(input.force),
					kind: input.kind ?? 'user_edit',
					now: new Date().toISOString(),
				});
				if (dirty) {
					await writeStore(store);
					await appendLearningEventsLocked(events);
				}
				return result;
			}),
		learnManualPair: (input: {
			wrong: string;
			right: string;
			force?: boolean;
			targetApp?: string | null;
		}) =>
			serial<ObserveUserEditResult>(async () => {
				const store = await readStore();
				const { result, events, dirty } = applyUserEditPairs(
					store,
					[{ wrong: input.wrong, right: input.right }],
					{
						targetApp: input.targetApp ?? 'quick-correct',
						mode: 'explicit',
						force: Boolean(input.force),
						kind: 'manual_quick_correct',
						now: new Date().toISOString(),
					},
				);
				if (dirty) {
					await writeStore(store);
					await appendLearningEventsLocked(events);
				}
				return result;
			}),
		revertLearningEvent: (eventId: string) =>
			serial(async () => {
				const state = await readState();
				const ev = (state.recentLearningEvents ?? []).find(
					(item) => item.id === eventId,
				);
				if (!ev || ev.reverted) return false;

				const store = await readStore();
				const entry = ev.entryId
					? store.entries.find((e) => e.id === ev.entryId)
					: store.entries.find((e) => normalize(e.term) === normalize(ev.right));

				if (entry) {
					const now = new Date().toISOString();
					if (ev.kind === 'rejection') {
						entry.rejections = Math.max(0, (entry.rejections ?? 0) - 1);
						const aliasEv = (entry.aliasEvidence ?? []).find(
							(a) => normalize(a.alias) === normalize(ev.wrong),
						);
						if (aliasEv) aliasEv.rejections = Math.max(0, aliasEv.rejections - 1);
						if (entry.source !== 'manual') {
							entry.confidence = computeConfidence(
								entry.votes ?? 0,
								entry.rejections,
							);
							if (entry.confidence >= ADAPTIVE_ACTIVE_CONFIDENCE) {
								entry.enabled = true;
							}
						}
						entry.updatedAt = now;
					} else {
						const aliasKey = normalize(ev.wrong);
						const isSoleAutoEntry =
							entry.source !== 'manual' &&
							!entry.userEdited &&
							(entry.userVotes ?? 0) <= 1 &&
							entry.aliases.length <= 1 &&
							(entry.aliases.length === 0 ||
								normalize(entry.aliases[0]!) === aliasKey);
						if (isSoleAutoEntry) {
							store.entries = store.entries.filter((e) => e.id !== entry.id);
						} else {
							entry.aliases = entry.aliases.filter(
								(a) => normalize(a) !== aliasKey,
							);
							entry.aliasEvidence = (entry.aliasEvidence ?? []).filter(
								(a) => normalize(a.alias) !== aliasKey,
							);
							entry.autoApply = entry.aliasEvidence.some(
								(a) => a.autoApply && a.rejections === 0,
							);
							entry.updatedAt = now;
						}
					}
					await writeStore(store);
				}

				ev.reverted = true;
				await writeState(state);
				return true;
			}),
		recordHits: ({
			injectedEntryIds,
			finalOutput,
		}: {
			injectedEntryIds: string[];
			finalOutput: string;
		}) =>
			serial(async () => {
				const store = await readStore();
				const ids = new Set(injectedEntryIds);
				const output = normalize(finalOutput);
				const now = new Date().toISOString();
				let count = 0;
				for (const entry of store.entries) {
					if (
						!ids.has(entry.id) ||
						!containsTerm(output, normalize(entry.term))
					)
						continue;
					entry.hitCount++;
					entry.lastSeenAt = entry.updatedAt = now;
					entry.staleCandidate = false;
					count++;
				}
				if (count) await writeStore(store);
				return count;
			}),
	};
}

export type DictionaryService = ReturnType<typeof createDictionary>;
