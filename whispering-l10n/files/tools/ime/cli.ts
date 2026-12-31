import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type {
	AppContextTier,
	InlineEditContext,
} from '../../src/lib/services/isomorphic/context/types';
import { resolveDictionarySettings } from '../../src/lib/services/isomorphic/dictionary/schema';
import type { Transformation } from '../../src/lib/services/isomorphic/db/models';
import {
	datasetEntriesToBenchItems,
	goldenCasesToBenchItems,
	loadGoldenJsonl,
	runDeterministicBench,
	runLlmBench,
} from './bench';
import {
	computeDatasetStats,
	joinDataset,
	loadDictionaryFromFileReadOnly,
	loadDictionaryReadOnly,
	loadTransformations,
	toGoldenTemplates,
} from './data';
import {
	assertPathOutsideDataDir,
	detectWindowsProcesses,
	ensureLoopbackNoProxy,
	GuardrailError,
	loadBenchEnv,
	probeAsrHealth,
	probeLexiconHealth,
	resolvePaths,
} from './env';
import {
	isLexiconLearnFailure,
	lexiconAudit,
	lexiconDiagnose,
	lexiconLearn,
	lexiconList,
} from './lexicon';
import {
	DEFAULT_HEADLESS_POLISH_PROFILE,
	evaluatePostLlmOutput,
	type HeadlessPolishProfile,
	resolveHeadlessSelectedTransformationId,
	simulatePipeline,
} from './pipeline';
import {
	applySyncFiles,
	applySyncPatch,
	applySyncPrompts,
	runSyncCheck,
} from './sync';

const CLI_VERSION = '0.1.0';

interface ParsedArgs {
	positionals: string[];
	flags: Map<string, string | boolean>;
	multiFlags: Map<string, string[]>;
}

const VALUE_FLAGS = new Set([
	'data-dir',
	'whispering-src',
	'voice-ime-root',
	'env-file',
	'out',
	'out-dir',
	'cache-dir',
	'id',
	'tier',
	'since',
	'until',
	'limit',
	'format',
	'recording',
	'input-file',
	'text',
	'window-title',
	'active-app',
	'inline-file',
	'screen-file',
	'context-terms',
	'check-output-file',
	'punct',
	'routing-mode',
	'selected-transformation',
	'prompt-file',
	'override-legend-file',
	'hotwords-file',
	'query',
	'wrong',
	'right',
	'category',
	'note',
	'max-hits',
	'mode',
	'dataset',
	'baseline',
	'concurrency',
	'model',
	'base-url',
	'from',
	'from-file',
	'target',
	'asr-port',
]);

const BOOLEAN_FLAGS = new Set([
	'help',
	'version',
	'json',
	'latest',
	'has-audio',
	'only-transformed',
	'no-adaptive',
	'no-skip-llm',
	'half-width-casual',
	'no-output-guard',
	'enabled',
	'force',
	'no-cache',
	'apply',
	'check',
	'strict',
]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
	const positionals: string[] = [];
	const flags = new Map<string, string | boolean>();
	const multiFlags = new Map<string, string[]>();

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i]!;
		if (token === '--') {
			for (let j = i + 1; j < argv.length; j++) {
				positionals.push(argv[j]!);
			}
			break;
		}
		if (token === '-h') {
			flags.set('help', true);
			continue;
		}
		if (!token.startsWith('--')) {
			positionals.push(token);
			continue;
		}
		const eq = token.indexOf('=');
		if (eq !== -1) {
			const key = token.slice(2, eq);
			const val = token.slice(eq + 1);
			if (!VALUE_FLAGS.has(key) && !BOOLEAN_FLAGS.has(key)) {
				throw new Error(`Unknown option "--${key}". Run "ime --help" for usage.`);
			}
			if (BOOLEAN_FLAGS.has(key)) {
				throw new Error(`Flag "--${key}" does not take a value.`);
			}
			flags.set(key, val);
			const arr = multiFlags.get(key) ?? [];
			arr.push(val);
			multiFlags.set(key, arr);
			continue;
		}
		const key = token.slice(2);
		if (VALUE_FLAGS.has(key)) {
			const next = argv[i + 1];
			if (next === undefined || next.startsWith('--')) {
				throw new Error(`Option "--${key}" requires a value.`);
			}
			flags.set(key, next);
			const arr = multiFlags.get(key) ?? [];
			arr.push(next);
			multiFlags.set(key, arr);
			i++;
		} else if (BOOLEAN_FLAGS.has(key)) {
			flags.set(key, true);
		} else {
			throw new Error(`Unknown option "--${key}". Run "ime --help" for usage.`);
		}
	}

	return { positionals, flags, multiFlags };
}

function strFlag(args: ParsedArgs, name: string): string | undefined {
	const v = args.flags.get(name);
	return typeof v === 'string' ? v : undefined;
}

function boolFlag(args: ParsedArgs, name: string): boolean {
	return args.flags.get(name) === true;
}

function numFlag(args: ParsedArgs, name: string): number | undefined {
	const s = strFlag(args, name);
	if (s === undefined) return undefined;
	const n = Number(s);
	if (!Number.isFinite(n)) {
		throw new Error(`Invalid numeric value for --${name}: "${s}"`);
	}
	return n;
}

function listFlag(args: ParsedArgs, name: string): string[] {
	const raw = args.multiFlags.get(name) ?? [];
	return raw
		.flatMap((item) => item.split(','))
		.map((s) => s.trim())
		.filter(Boolean);
}

function asTier(raw?: string): AppContextTier | undefined {
	if (!raw) return undefined;
	const allowed: AppContextTier[] = [
		'coding_terminal',
		'agent_chat',
		'chat_social',
		'note_writing',
		'browser_general',
		'unknown',
	];
	if (allowed.includes(raw as AppContextTier)) {
		return raw as AppContextTier;
	}
	throw new Error(`Invalid --tier "${raw}". Expected one of: ${allowed.join(', ')}`);
}

function printJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function writeOutFileSafely(outPath: string, dataDir: string, content: string): void {
	assertPathOutsideDataDir(outPath, dataDir);
	mkdirSync(dirname(resolve(outPath)), { recursive: true });
	writeFileSync(resolve(outPath), content, 'utf8');
}

function loadTransformationsMap(transformationsDir: string): {
	map: Map<string, Transformation>;
	count: number;
} {
	const loaded = loadTransformations(transformationsDir);
	const map = new Map<string, Transformation>();
	for (const item of loaded.items) {
		map.set(item.id, item.transformation);
	}
	return { map, count: loaded.items.length };
}

function buildHeadlessProfile(
	args: ParsedArgs,
	availableIds: ReadonlySet<string>,
	envDefaultTransform?: string,
): HeadlessPolishProfile {
	const punctRaw = strFlag(args, 'punct');
	const punctuationStyleSetting: 'auto' | 'casual' | 'formal' =
		punctRaw === 'casual' || punctRaw === 'formal' || punctRaw === 'auto'
			? punctRaw
			: 'auto';
	const routingRaw = strFlag(args, 'routing-mode');
	const routingMode: 'auto' | 'manual' =
		routingRaw === 'manual' ? 'manual' : 'auto';

	return {
		...DEFAULT_HEADLESS_POLISH_PROFILE,
		adaptiveEnabled: !boolFlag(args, 'no-adaptive'),
		skipLlmForShortClean: !boolFlag(args, 'no-skip-llm'),
		punctuationStyleSetting,
		halfWidthCasual: boolFlag(args, 'half-width-casual'),
		outputGuardEnabled: !boolFlag(args, 'no-output-guard'),
		routingMode,
		selectedTransformationId: resolveHeadlessSelectedTransformationId(
			availableIds,
			strFlag(args, 'selected-transformation'),
			envDefaultTransform,
		),
	};
}

function printUsage(): void {
	process.stdout.write(
		`voice-ime headless CLI v${CLI_VERSION}

Usage:
  ime <command> [subcommand] [options]

Commands:
  doctor                          Environment, process, 8178/8179, and drift health check (Tier 0)
  dataset stats                   Corpus summary (recordings, runs, skip_llm, audio, tiers) (Tier 0)
  dataset inspect                 Inspect historical recordings + runs (--latest | --id <id>) (Tier 0)
  dataset export                  Export joined JSONL (--out <file> [--format golden-template]) (Tier 0)
  explain                         Headless dry-run pipeline X-ray (--latest | --recording <id> | --input-file <f> | --text <s>) (Tier 0)
  lexicon list                    List hotwords, ranks, and recent learning events (Tier 0)
  lexicon diagnose                Test phonetics, recall, and Core-40 / ASR-80 rank (--wrong <w> --right <r> | --input-file <f>) (Tier 0)
  lexicon audit                   Scan all historical recordings for autoApply blast radius & cap drops (Tier 0)
  lexicon learn                   Safe dual-channel hotword writeback (--wrong <w> --right <r> | --input-file <f>) (Tier 2)
  bench                           Run offline deterministic (--mode deterministic) or cached LLM (--mode llm) benchmark (Tier 1)
  sync                            Check/apply 3-way sync: files, pure-LF upstream.patch, prompts (Tier 0 default / Tier 2 --apply)

Global options:
  --json                          Machine-readable JSON output
  --data-dir <dir>                Override Whispering data directory
  --whispering-src <dir>          Override whispering-src checkout path
  --voice-ime-root <dir>          Override voice-ime repo root
  --env-file <file>               Override .env.bench path
  --help, -h                      Show help
`,
	);
}

async function cmdDoctor(args: ParsedArgs): Promise<number> {
	const paths = resolvePaths({
		dataDir: strFlag(args, 'data-dir'),
		whisperingSrc: strFlag(args, 'whispering-src'),
		voiceImeRoot: strFlag(args, 'voice-ime-root'),
		envFile: strFlag(args, 'env-file'),
	});

	const joined = joinDataset({
		recordingsDir: paths.recordingsDir,
		runsDir: paths.runsDir,
	});
	const { count: transformationsCount } = loadTransformationsMap(
		paths.transformationsDir,
	);
	const stats = computeDatasetStats(
		joined.entries,
		joined.totalRuns,
		transformationsCount,
	);
	const { store, warnings: dictWarnings } = await loadDictionaryReadOnly(
		paths.dictionaryDir,
	);
	const dictSettings = resolveDictionarySettings(store.settings);

	const asrPort = numFlag(args, 'asr-port') ?? 8178;
	const [asr, lexiconBridge] = await Promise.all([
		probeAsrHealth(asrPort),
		probeLexiconHealth(
			dictSettings.agentWritebackPort,
			dictSettings.agentWritebackToken,
		),
	]);
	const proc = detectWindowsProcesses('whispering.exe');
	const benchEnv = loadBenchEnv(paths.envBenchPath);

	let syncStatus: ReturnType<typeof runSyncCheck> | null = null;
	if (paths.voiceImeRoot && existsSync(paths.whisperingSrc)) {
		try {
			syncStatus = runSyncCheck({
				voiceImeRoot: paths.voiceImeRoot,
				whisperingSrc: paths.whisperingSrc,
				transformationsDir: paths.transformationsDir,
			});
		} catch {
			syncStatus = null;
		}
	}

	const payload = {
		version: CLI_VERSION,
		paths: {
			dataDir: paths.dataDir,
			dataDirExists: existsSync(paths.dataDir),
			whisperingSrc: paths.whisperingSrc,
			voiceImeRoot: paths.voiceImeRoot,
			envBenchPath: paths.envBenchPath,
		},
		process: {
			whisperingRunning: proc.ok ? proc.pids.length > 0 : null,
			pids: proc.ok ? proc.pids : [],
			error: proc.ok ? null : proc.error,
		},
		services: {
			asr,
			lexiconBridge: {
				...lexiconBridge,
				configuredEnabled: dictSettings.agentWritebackEnabled,
			},
		},
		corpus: {
			recordings: stats.totalRecordings,
			doneRecordings: stats.doneRecordings,
			withCompletedRun: stats.withCompletedRun,
			withoutRunOnDisk: stats.withoutRunOnDisk,
			withAudioFiles: stats.withAudioFiles,
			transformations: stats.transformationsCount,
			hotwordEntries: store.entries.length,
			enabledHotwords: store.entries.filter((e) => e.enabled).length,
		},
		benchEnv: {
			exists: benchEnv.exists,
			apiKeyConfigured: Boolean(benchEnv.apiKey),
			baseUrl: benchEnv.baseUrl,
			model: benchEnv.model,
			proxyConfigured: Boolean(benchEnv.proxy),
		},
		sync: syncStatus
			? {
					inSync: syncStatus.inSync,
					fileDrifts: syncStatus.files.drifts.length,
					patchOk:
						syncStatus.patch.exists &&
						syncStatus.patch.isPureLf &&
						syncStatus.patch.reverseCheckOk &&
						syncStatus.patch.matchesLiveDiff,
					promptsInSync: syncStatus.prompts.allInSync,
				}
			: null,
		warnings: dictWarnings,
	};

	if (boolFlag(args, 'json')) {
		printJson(payload);
		return 0;
	}

	process.stdout.write(`voice-ime doctor (v${CLI_VERSION})\n`);
	process.stdout.write(`  dataDir        : ${paths.dataDir} (${existsSync(paths.dataDir) ? 'OK' : 'MISSING'})\n`);
	process.stdout.write(`  whisperingSrc  : ${paths.whisperingSrc}\n`);
	process.stdout.write(`  voiceImeRoot   : ${paths.voiceImeRoot ?? '(not found)'}\n`);
	process.stdout.write(
		`  whispering.exe : ${proc.ok ? (proc.pids.length ? `RUNNING (PID ${proc.pids.join(', ')})` : 'STOPPED') : `UNKNOWN (${proc.error})`}\n`,
	);
	process.stdout.write(
		`  ASR (:${asr.port})    : ${asr.reachable ? `UP (model=${asr.loadedModel ?? 'unloaded'})` : `DOWN`}\n`,
	);
	process.stdout.write(
		`  Lexicon (:${lexiconBridge.port}): ${lexiconBridge.reachable ? `UP (ready=${lexiconBridge.bridgeReady}, token=${lexiconBridge.tokenConfigured})` : `DOWN (configuredEnabled=${dictSettings.agentWritebackEnabled})`}\n`,
	);
	process.stdout.write(
		`  Corpus         : ${stats.totalRecordings} recordings (${stats.withCompletedRun} runs, ${stats.withoutRunOnDisk} no-run/skip_llm, ${stats.withAudioFiles} audio), ${store.entries.length} hotwords\n`,
	);
	process.stdout.write(
		`  Bench Env      : ${benchEnv.apiKey ? `READY (${benchEnv.model} @ ${benchEnv.baseUrl})` : `NOT CONFIGURED (${paths.envBenchPath})`}\n`,
	);
	if (syncStatus) {
		process.stdout.write(
			`  Sync Status    : ${syncStatus.inSync ? 'IN SYNC' : `DRIFTED (files=${syncStatus.files.drifts.length}, patch=${syncStatus.patch.detail}, promptsInSync=${syncStatus.prompts.allInSync})`}\n`,
		);
	}
	return 0;
}

async function cmdDataset(args: ParsedArgs): Promise<number> {
	const sub = args.positionals[1] ?? 'stats';
	const paths = resolvePaths({
		dataDir: strFlag(args, 'data-dir'),
		whisperingSrc: strFlag(args, 'whispering-src'),
		voiceImeRoot: strFlag(args, 'voice-ime-root'),
	});

	const ids = listFlag(args, 'id');
	const limit = numFlag(args, 'limit');
	const tier = asTier(strFlag(args, 'tier'));
	const hasAudio = boolFlag(args, 'has-audio') ? true : undefined;
	const onlyTransformed = boolFlag(args, 'only-transformed');

	const joined = joinDataset(
		{ recordingsDir: paths.recordingsDir, runsDir: paths.runsDir },
		{
			id: ids.length > 0 ? ids : undefined,
			tier,
			since: strFlag(args, 'since'),
			until: strFlag(args, 'until'),
			hasAudio,
			onlyTransformed,
			limit: sub === 'inspect' && boolFlag(args, 'latest') && limit === undefined ? 1 : limit,
		},
	);

	if (sub === 'stats') {
		const { count: transformationsCount } = loadTransformationsMap(
			paths.transformationsDir,
		);
		const stats = computeDatasetStats(
			joined.entries,
			joined.totalRuns,
			transformationsCount,
		);
		if (boolFlag(args, 'json')) {
			printJson(stats);
			return 0;
		}
		process.stdout.write(`Dataset Stats (${paths.dataDir})\n`);
		process.stdout.write(
			`  Recordings     : ${stats.totalRecordings} (DONE=${stats.doneRecordings}, avg=${stats.avgRawChars} chars, audio=${stats.withAudioFiles})\n`,
		);
		process.stdout.write(
			`  Run linkage    : completed=${stats.withCompletedRun}, failed=${stats.withFailedRun}, none_on_disk(likely skip_llm/raw)=${stats.withoutRunOnDisk}\n`,
		);
		process.stdout.write(
			`  Transformations: ${stats.transformationsCount} templates, ${stats.totalTransformationRuns} run files\n`,
		);
		process.stdout.write(`  By appTier     : ${JSON.stringify(stats.byTier)}\n`);
		return 0;
	}

	if (sub === 'inspect') {
		const selected =
			ids.length === 0 && !boolFlag(args, 'latest') && limit === undefined
				? joined.entries.slice(0, 5)
				: joined.entries;

		const { store } = await loadDictionaryReadOnly(paths.dictionaryDir);
		const { map: transMap } = loadTransformationsMap(paths.transformationsDir);
		const profile = buildHeadlessProfile(args, new Set(transMap.keys()));

		const enriched = await Promise.all(
			selected.map(async (entry) => {
				let inferredSkipLlmText: string | null = null;
				if (entry.runStatus === 'none_on_disk' && entry.transcriptionStatus === 'DONE') {
					const sim = await simulatePipeline({
						rawText: entry.rawText,
						appTier: entry.appTier,
						activeApp: entry.activeApp,
						windowTitle: entry.windowTitle,
						store,
						transformations: transMap,
						profile,
					});
					inferredSkipLlmText = sim.inferredSkipLlmText;
				}
				return { ...entry, inferredSkipLlmText };
			}),
		);

		if (boolFlag(args, 'json')) {
			printJson(enriched);
			return 0;
		}
		if (enriched.length === 0) {
			process.stdout.write('No matching recordings found.\n');
			return 0;
		}
		for (const item of enriched) {
			process.stdout.write(`=== Recording ${item.id} (${item.timestamp}) ===\n`);
			process.stdout.write(
				`  Context : tier=${item.appTier} | app=${item.activeApp ?? '-'} | title=${item.windowTitle ?? '-'} | audio=${item.hasAudio ? 'yes' : 'no'}\n`,
			);
			process.stdout.write(`  Raw ASR : ${item.rawText}\n`);
			if (item.latestRun) {
				process.stdout.write(
					`  Run     : ${item.latestRun.transformationId} [${item.runStatus}] (${item.latestRun.latencyMs ?? '?'} ms)\n`,
				);
				if (item.latestRun.input !== item.rawText) {
					process.stdout.write(`  PreFixed: ${item.latestRun.input}\n`);
				}
				if (item.latestRun.output !== null) {
					process.stdout.write(`  Output  : ${item.latestRun.output}\n`);
				}
				if (item.latestRun.error) {
					process.stdout.write(`  Error   : ${item.latestRun.error}\n`);
				}
			} else {
				process.stdout.write(`  Run     : ${item.runStatusNote}\n`);
				if (item.inferredSkipLlmText !== null) {
					process.stdout.write(`  Inferred: ${item.inferredSkipLlmText}\n`);
				}
			}
			process.stdout.write('\n');
		}
		return 0;
	}

	if (sub === 'export') {
		const format = strFlag(args, 'format') ?? 'jsonl';
		if (format !== 'jsonl' && format !== 'golden-template') {
			throw new Error(`Unsupported --format "${format}". Use "jsonl" or "golden-template".`);
		}
		const records =
			format === 'golden-template'
				? toGoldenTemplates(joined.entries)
				: joined.entries;
		const content = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');

		const outPath = strFlag(args, 'out');
		if (outPath) {
			writeOutFileSafely(outPath, paths.dataDir, content);
			const summary = {
				exported: records.length,
				format,
				outPath: resolve(outPath),
			};
			if (boolFlag(args, 'json')) printJson(summary);
			else {
				process.stdout.write(
					`Exported ${records.length} records (${format}) -> ${resolve(outPath)}\n`,
				);
			}
			return 0;
		}
		process.stdout.write(content);
		return 0;
	}

	throw new Error(`Unknown dataset subcommand "${sub}". Use: stats | inspect | export`);
}

async function cmdExplain(args: ParsedArgs): Promise<number> {
	const paths = resolvePaths({
		dataDir: strFlag(args, 'data-dir'),
		whisperingSrc: strFlag(args, 'whispering-src'),
		voiceImeRoot: strFlag(args, 'voice-ime-root'),
		envFile: strFlag(args, 'env-file'),
	});

	const { store } = await loadDictionaryReadOnly(paths.dictionaryDir);
	const { map: transMap } = loadTransformationsMap(paths.transformationsDir);
	const benchEnv = loadBenchEnv(paths.envBenchPath);
	const profile = buildHeadlessProfile(
		args,
		new Set(transMap.keys()),
		benchEnv.defaultTransformationId,
	);

	let rawText = '';
	let appTier: AppContextTier = asTier(strFlag(args, 'tier')) ?? 'unknown';
	let activeApp: string | null = strFlag(args, 'active-app') ?? null;
	let windowTitle: string | null = strFlag(args, 'window-title') ?? null;
	let inlineEditContext: InlineEditContext | null = null;
	let screenText: string | null = null;
	let historicalOutput: string | null = null;
	let provenanceSource: 'recording' | 'input_file' | 'text' = 'text';
	let recordingId: string | undefined;
	let windowTitleSource: 'persisted_recording' | 'cli_arg' | 'none' = windowTitle
		? 'cli_arg'
		: 'none';

	const inputFile = strFlag(args, 'input-file');
	const recIdFlag = strFlag(args, 'recording');
	const useLatest = boolFlag(args, 'latest');

	if (inputFile) {
		const rawContent = readFileSync(inputFile, 'utf8');
		provenanceSource = 'input_file';
		try {
			const parsed = JSON.parse(rawContent) as Record<string, unknown>;
			if (typeof parsed.text === 'string' || typeof parsed.raw === 'string') {
				rawText = String(parsed.text ?? parsed.raw ?? '');
				if (!strFlag(args, 'tier') && typeof parsed.tier === 'string') {
					appTier = asTier(parsed.tier) ?? 'unknown';
				}
				if (!activeApp && typeof parsed.activeApp === 'string') {
					activeApp = parsed.activeApp;
				}
				if (!windowTitle && typeof parsed.windowTitle === 'string') {
					windowTitle = parsed.windowTitle;
					windowTitleSource = 'cli_arg';
				}
				if (
					parsed.inlineEditContext &&
					typeof parsed.inlineEditContext === 'object'
				) {
					inlineEditContext = parsed.inlineEditContext as InlineEditContext;
				}
				if (typeof parsed.screenText === 'string') {
					screenText = parsed.screenText;
				}
			} else {
				rawText = rawContent.trim();
			}
		} catch {
			rawText = rawContent.trim();
		}
	} else if (recIdFlag || useLatest) {
		const joined = joinDataset(
			{ recordingsDir: paths.recordingsDir, runsDir: paths.runsDir },
			{
				id: recIdFlag ? [recIdFlag] : undefined,
				limit: useLatest && !recIdFlag ? 1 : undefined,
			},
		);
		const rec = joined.entries[0];
		if (!rec) {
			throw new Error(
				recIdFlag
					? `Recording "${recIdFlag}" not found in ${paths.recordingsDir}`
					: `No recordings found in ${paths.recordingsDir}`,
			);
		}
		provenanceSource = 'recording';
		recordingId = rec.id;
		rawText = rec.rawText;
		if (!strFlag(args, 'tier')) appTier = rec.appTier;
		if (!activeApp) activeApp = rec.activeApp;
		if (!windowTitle && rec.windowTitle) {
			windowTitle = rec.windowTitle;
			windowTitleSource = 'persisted_recording';
		}
		historicalOutput = rec.latestRun?.output ?? null;
	} else {
		rawText = strFlag(args, 'text') ?? args.positionals.slice(1).join(' ');
	}

	if (!rawText.trim()) {
		throw new Error(
			'No input text provided. Pass --latest, --recording <id>, --input-file <path>, or --text <text>.',
		);
	}

	const inlineFile = strFlag(args, 'inline-file');
	if (inlineFile) {
		inlineEditContext = JSON.parse(
			readFileSync(inlineFile, 'utf8'),
		) as InlineEditContext;
	}
	const screenFile = strFlag(args, 'screen-file');
	if (screenFile) {
		screenText = readFileSync(screenFile, 'utf8');
	}
	const extraContextTerms = listFlag(args, 'context-terms');
	const promptFile = strFlag(args, 'prompt-file');
	const overrideSystemPrompt = promptFile
		? readFileSync(promptFile, 'utf8')
		: null;
	const legendFile = strFlag(args, 'override-legend-file');
	const overrideLegend = legendFile ? readFileSync(legendFile, 'utf8') : null;

	const sim = await simulatePipeline({
		rawText,
		appTier,
		activeApp,
		windowTitle,
		inlineEditContext,
		screenText,
		extraContextTerms,
		store,
		transformations: transMap,
		profile,
		overrideSystemPrompt,
		overrideLegend,
		provenance: {
			source: provenanceSource,
			recordingId,
			windowTitleSource,
			inlineContextSource: inlineEditContext
				? 'simulated_file'
				: 'ephemeral_unavailable',
			screenOcrSource: screenText ? 'simulated' : 'ephemeral_unavailable',
		},
	});

	const checkOutputFile = strFlag(args, 'check-output-file');
	const outputCheck = checkOutputFile
		? evaluatePostLlmOutput({
				simulation: sim,
				rawLlmOutput: readFileSync(checkOutputFile, 'utf8'),
				inlineEditContext,
			})
		: null;

	const outPayload = {
		...sim,
		historicalOutput,
		outputCheck,
	};

	const outPath = strFlag(args, 'out');
	if (outPath) {
		writeOutFileSafely(
			outPath,
			paths.dataDir,
			`${JSON.stringify(outPayload, null, 2)}\n`,
		);
	}

	if (boolFlag(args, 'json')) {
		printJson(outPayload);
		return 0;
	}

	process.stdout.write(
		`[Profile: adaptive=${sim.profileAssumptions.adaptiveEnabled}, skipLlm=${sim.profileAssumptions.skipLlmForShortClean}, punct=${sim.profileAssumptions.punctuationStyleSetting}, routing=${sim.profileAssumptions.routingMode}, selected=${sim.profileAssumptions.selectedTransformationId ?? 'null'}]\n`,
	);
	process.stdout.write(
		`[Context: tier=${sim.context.appTier}, windowTitle=${sim.provenance.windowTitleSource}, inline=${sim.provenance.inlineContextSource}, ocr=${sim.provenance.screenOcrSource}]\n`,
	);
	process.stdout.write(`1. Raw ASR   : ${sim.rawText}\n`);
	process.stdout.write(
		`2. AutoApply : ${sim.autoApply.appliedRules.length > 0 ? sim.autoApply.appliedRules.map((r) => `${r.wrong}->${r.right}`).join(', ') : '(none)'}\n`,
	);
	if (sim.preFixed !== sim.rawText) {
		process.stdout.write(`3. PreFixed  : ${sim.preFixed}\n`);
	}
	process.stdout.write(
		`4. Router    : level=${sim.analysis.level} | score=${sim.analysis.score} | units=${sim.analysis.units} | reasons=[${sim.analysis.reasons.join(', ')}] | dictOrCtx=${sim.hasDictOrCtxCandidate}\n`,
	);
	process.stdout.write(
		`5. Routing   : transformation=${sim.effectiveTransformationId ?? '(none)'} | punct=${sim.punctuationStyle}\n`,
	);
	process.stdout.write(
		`6. Hotwords  : core=${sim.hotwords.coreTerms.length}, dynamic=${sim.hotwords.dynamicTerms.length}, asrVocab=${sim.hotwords.asrVocabulary.length}, homophoneHints=${sim.context.homophoneHints.length}\n`,
	);
	if (sim.skippedLlm) {
		process.stdout.write(`7. FastPath  : SKIP_LLM -> ${sim.inferredSkipLlmText}\n`);
	} else if (sim.renderedPrompt) {
		process.stdout.write(
			`7. Prompt    : prefixSha256=${sim.renderedPrompt.systemPrefixSha256.slice(0, 16)}... | system=${sim.renderedPrompt.systemPrompt.length} chars | user=${sim.renderedPrompt.userPrompt.length} chars\n`,
		);
		process.stdout.write(`--- SYSTEM PROMPT ---\n${sim.renderedPrompt.systemPrompt}\n`);
		process.stdout.write(`--- USER PROMPT ---\n${sim.renderedPrompt.userPrompt}\n`);
	}
	if (historicalOutput !== null) {
		process.stdout.write(`--- HISTORICAL OUTPUT ---\n${historicalOutput}\n`);
	}
	if (outputCheck) {
		process.stdout.write(
			`--- OUTPUT CHECK ---\naction=${outputCheck.guardDecision?.action ?? 'disabled'} | finalSaved=${outputCheck.finalSavedText}\n`,
		);
	}
	return 0;
}

function readWrongRightInput(args: ParsedArgs): {
	wrong: string;
	right: string;
	category?: string;
	note?: string;
	force?: boolean;
} {
	const inputFile = strFlag(args, 'input-file');
	if (inputFile) {
		const parsed = JSON.parse(readFileSync(inputFile, 'utf8')) as Record<
			string,
			unknown
		>;
		return {
			wrong: String(parsed.wrong ?? ''),
			right: String(parsed.right ?? ''),
			category:
				typeof parsed.category === 'string' ? parsed.category : undefined,
			note: typeof parsed.note === 'string' ? parsed.note : undefined,
			force: typeof parsed.force === 'boolean' ? parsed.force : undefined,
		};
	}
	return {
		wrong: strFlag(args, 'wrong') ?? '',
		right: strFlag(args, 'right') ?? '',
		category: strFlag(args, 'category'),
		note: strFlag(args, 'note'),
		force: boolFlag(args, 'force'),
	};
}

async function cmdLexicon(args: ParsedArgs): Promise<number> {
	const sub = args.positionals[1] ?? 'list';
	const paths = resolvePaths({
		dataDir: strFlag(args, 'data-dir'),
		whisperingSrc: strFlag(args, 'whispering-src'),
		voiceImeRoot: strFlag(args, 'voice-ime-root'),
	});

	if (sub === 'list') {
		const res = await lexiconList(paths.dictionaryDir, {
			query: strFlag(args, 'query'),
			onlyEnabled: boolFlag(args, 'enabled'),
			limit: numFlag(args, 'limit'),
		});
		if (boolFlag(args, 'json')) {
			printJson(res);
			return 0;
		}
		process.stdout.write(
			`Lexicon (${res.enabledEntries}/${res.totalEntries} enabled, autoApply=${res.autoApplyEntries}, blocklist=${res.blocklistCount})\n`,
		);
		for (const e of res.entries) {
			const flags = [
				e.enabled ? 'ON' : 'OFF',
				e.pinned ? 'PIN' : '',
				e.autoApply ? 'AUTO' : '',
				e.asrRank ? `ASR#${e.asrRank}` : 'ASR:OUT',
			]
				.filter(Boolean)
				.join(',');
			process.stdout.write(
				`  - ${e.term} [${flags}] hits=${e.hitCount} src=${e.source} aliases=[${e.aliases.join(', ')}]\n`,
			);
		}
		return 0;
	}

	if (sub === 'diagnose') {
		const pair = readWrongRightInput(args);
		if (!pair.wrong || !pair.right) {
			throw new Error('Pass --wrong <w> --right <r> (or --input-file <utf8.json>).');
		}
		const res = await lexiconDiagnose(paths.dictionaryDir, pair);
		if (boolFlag(args, 'json')) {
			printJson(res);
			return 0;
		}
		process.stdout.write(`Lexicon Diagnose: "${res.wrong}" -> "${res.right}"\n`);
		process.stdout.write(
			`  Strict phonetic  : ${res.strictClassification.accepted ? `ACCEPT (x${res.strictClassification.weightMult})` : `REJECT (${res.strictClassification.reason})`}\n`,
		);
		process.stdout.write(
			`  Explicit phonetic: ${res.explicitClassification.accepted ? `ACCEPT (x${res.explicitClassification.weightMult})` : `REJECT (${res.explicitClassification.reason})`}\n`,
		);
		process.stdout.write(
			`  Block status     : blocklist=${res.inBlocklist}, blockedPairs=${res.inBlockedPairs}\n`,
		);
		process.stdout.write(
			`  Current recall   : prompt=${res.currentRecall.recalledInPrompt}, asr80=${res.currentRecall.includedInAsrVocabulary}, candidate=${res.currentRecall.hasRecallCandidateOnWrong}\n`,
		);
		process.stdout.write(
			`  After learn      : prompt=${res.afterSimulatedLearn.recalledInPrompt} (coreRank=${res.afterSimulatedLearn.corePromptRank ?? '-'}, dynamic=${res.afterSimulatedLearn.inDynamicPrompt}), asrRank=${res.afterSimulatedLearn.asrRank ?? 'TRUNCATED'}\n`,
		);
		return 0;
	}

	if (sub === 'audit') {
		const joined = joinDataset({
			recordingsDir: paths.recordingsDir,
			runsDir: paths.runsDir,
		});
		const pair = readWrongRightInput(args);
		const res = await lexiconAudit(paths.dictionaryDir, joined.entries, {
			wrong: pair.wrong || undefined,
			right: pair.right || undefined,
			maxHits: numFlag(args, 'max-hits'),
		});
		if (boolFlag(args, 'json')) {
			printJson(res);
			return 0;
		}
		process.stdout.write(
			`Lexicon Audit (${res.scannedRecordings} recordings, ${res.enabledEntries}/${res.totalEntries} enabled)\n`,
		);
		process.stdout.write(
			`  Active autoApply hits : ${res.activeAutoApplyMatches.length}\n`,
		);
		process.stdout.write(
			`  Zero-hit enabled      : ${res.zeroHitEnabledTerms.length}\n`,
		);
		process.stdout.write(
			`  Truncated > ASR(80)   : ${res.truncatedFromAsr80.length}\n`,
		);
		process.stdout.write(
			`  Conflicting aliases   : ${res.conflictingAliases.length}\n`,
		);
		if (res.candidateBlastRadius) {
			process.stdout.write(
				`  Candidate "${res.candidateBlastRadius.wrong}" -> "${res.candidateBlastRadius.right}" blast radius: ${res.candidateBlastRadius.hitCount} recording(s)\n`,
			);
			for (const hit of res.candidateBlastRadius.hits.slice(0, 10)) {
				process.stdout.write(
					`    - [${hit.recordingId}] ${hit.before}  ==>  ${hit.after}\n`,
				);
			}
		}
		return 0;
	}

	if (sub === 'learn') {
		const pair = readWrongRightInput(args);
		if (!pair.wrong || !pair.right) {
			throw new Error('Pass --wrong <w> --right <r> (or --input-file <utf8.json>).');
		}
		const outcome = await lexiconLearn(paths.dictionaryDir, pair);
		if (boolFlag(args, 'json')) {
			printJson(outcome);
		} else {
			process.stdout.write(
				`Lexicon Learn via ${outcome.channel} -> ${JSON.stringify(outcome.result)}\n`,
			);
		}
		return isLexiconLearnFailure(outcome) ? 1 : 0;
	}

	throw new Error(`Unknown lexicon subcommand "${sub}". Use: list | diagnose | audit | learn`);
}

async function cmdBench(args: ParsedArgs): Promise<number> {
	const paths = resolvePaths({
		dataDir: strFlag(args, 'data-dir'),
		whisperingSrc: strFlag(args, 'whispering-src'),
		voiceImeRoot: strFlag(args, 'voice-ime-root'),
		benchOutDir: strFlag(args, 'out-dir'),
		cacheDir: strFlag(args, 'cache-dir'),
		envFile: strFlag(args, 'env-file'),
	});

	const mode = strFlag(args, 'mode') ?? 'deterministic';
	if (mode !== 'deterministic' && mode !== 'llm') {
		throw new Error(`Invalid --mode "${mode}". Use "deterministic" or "llm".`);
	}

	const hotwordsFile = strFlag(args, 'hotwords-file');
	const { store } = hotwordsFile
		? await loadDictionaryFromFileReadOnly(resolve(hotwordsFile))
		: await loadDictionaryReadOnly(paths.dictionaryDir);
	const { map: transMap } = loadTransformationsMap(paths.transformationsDir);
	const benchEnv = loadBenchEnv(paths.envBenchPath);
	const profile = buildHeadlessProfile(
		args,
		new Set(transMap.keys()),
		benchEnv.defaultTransformationId,
	);

	const datasetPath = strFlag(args, 'dataset');
	const limit = numFlag(args, 'limit');
	const tier = asTier(strFlag(args, 'tier'));

	let items = datasetPath
		? goldenCasesToBenchItems(loadGoldenJsonl(datasetPath))
		: datasetEntriesToBenchItems(
				joinDataset(
					{ recordingsDir: paths.recordingsDir, runsDir: paths.runsDir },
					{ tier },
				).entries,
			);
	if (tier && datasetPath) {
		items = items.filter((i) => i.appTier === tier);
	}
	if (limit !== undefined && limit > 0) {
		items = items.slice(0, limit);
	}

	const promptFile = strFlag(args, 'prompt-file');
	const overrideSystemPrompt = promptFile
		? readFileSync(promptFile, 'utf8')
		: null;
	const legendFile = strFlag(args, 'override-legend-file');
	const overrideLegend = legendFile ? readFileSync(legendFile, 'utf8') : null;
	const baselinePath = strFlag(args, 'baseline') ?? null;

	if (mode === 'deterministic') {
		const res = await runDeterministicBench({
			items,
			store,
			transformations: transMap,
			profile,
			overrideSystemPrompt,
			overrideLegend,
			outDir: paths.benchOutDir,
			dataDir: paths.dataDir,
			baselinePath,
		});
		if (boolFlag(args, 'json')) {
			printJson({
				reportPath: res.reportPath,
				diffPath: res.diffPath,
				summary: {
					caseCount: res.report.caseCount,
					uniqueSystemPrefixes: res.report.uniqueSystemPrefixes,
					levelDistribution: res.report.levelDistribution,
					autoApplyHits: res.report.autoApplyHits,
					homophoneHintCases: res.report.homophoneHintCases,
					historicalGuardSummary: res.report.historicalGuardSummary,
					goldenSummary: res.report.goldenSummary,
					baselineDiff: res.baselineDiffSummary,
				},
			});
			return 0;
		}
		process.stdout.write(`Deterministic Bench Complete (${res.report.caseCount} cases)\n`);
		process.stdout.write(`  Levels         : ${JSON.stringify(res.report.levelDistribution)}\n`);
		process.stdout.write(
			`  AutoApply/Hints: autoApply=${res.report.autoApplyHits}, homophoneHints=${res.report.homophoneHintCases}, uniquePrefixes=${res.report.uniqueSystemPrefixes}\n`,
		);
		process.stdout.write(
			`  Hist Guard     : checked=${res.report.historicalGuardSummary.checked}, accept=${res.report.historicalGuardSummary.accept}, fallback=${res.report.historicalGuardSummary.fallbackRaw}, retry=${res.report.historicalGuardSummary.retryPlain}\n`,
		);
		if (res.baselineDiffSummary) {
			process.stdout.write(
				`  Baseline Diff  : level=${res.baselineDiffSummary.levelChanges}, preFixed=${res.baselineDiffSummary.autoApplyChanges}, guard=${res.baselineDiffSummary.guardChanges}\n`,
			);
		}
		process.stdout.write(`  Report JSON    : ${res.reportPath}\n`);
		if (res.diffPath) {
			process.stdout.write(`  Diff Markdown  : ${res.diffPath}\n`);
		}
		return 0;
	}

	// LLM mode
	const effectiveEnv = {
		...benchEnv,
		model: strFlag(args, 'model') ?? benchEnv.model,
		baseUrl: strFlag(args, 'base-url') ?? benchEnv.baseUrl,
	};
	const res = await runLlmBench({
		items,
		store,
		transformations: transMap,
		profile,
		envConfig: effectiveEnv,
		overrideSystemPrompt,
		overrideLegend,
		outDir: paths.benchOutDir,
		cacheDir: paths.cacheDir,
		dataDir: paths.dataDir,
		noCache: boolFlag(args, 'no-cache'),
		concurrency: numFlag(args, 'concurrency'),
		baselinePath,
	});
	if (boolFlag(args, 'json')) {
		printJson({
			reportPath: res.reportPath,
			diffPath: res.diffPath,
			summary: {
				model: res.report.model,
				endpoint: res.report.endpoint,
				caseCount: res.report.caseCount,
				llmCalledCount: res.report.llmCalledCount,
				skippedLlmCount: res.report.skippedLlmCount,
				cacheHits: res.report.cacheHits,
				errorCount: res.report.errorCount,
				guardFallbacks: res.report.guardFallbacks,
				avgLatencyMs: res.report.avgLatencyMs,
				goldenSummary: res.report.goldenSummary,
			},
		});
		return res.report.errorCount > 0 ? 1 : 0;
	}
	process.stdout.write(
		`LLM Bench Complete (${res.report.caseCount} cases, model=${res.report.model})\n`,
	);
	process.stdout.write(
		`  Calls          : llm=${res.report.llmCalledCount}, skip_llm=${res.report.skippedLlmCount}, cacheHits=${res.report.cacheHits}, errors=${res.report.errorCount}, guardFallbacks=${res.report.guardFallbacks}, avgLatency=${res.report.avgLatencyMs}ms\n`,
	);
	if (res.report.goldenSummary.totalWithAssertions > 0) {
		process.stdout.write(
			`  Golden         : ${res.report.goldenSummary.passed}/${res.report.goldenSummary.totalWithAssertions} passed\n`,
		);
	}
	process.stdout.write(`  Report JSON    : ${res.reportPath}\n`);
	process.stdout.write(`  Diff Markdown  : ${res.diffPath}\n`);
	return res.report.errorCount > 0 ? 1 : 0;
}

async function cmdSync(args: ParsedArgs): Promise<number> {
	const paths = resolvePaths({
		dataDir: strFlag(args, 'data-dir'),
		whisperingSrc: strFlag(args, 'whispering-src'),
		voiceImeRoot: strFlag(args, 'voice-ime-root'),
	});
	if (!paths.voiceImeRoot) {
		throw new Error(
			'Could not locate voice-ime repository root. Pass --voice-ime-root <dir>.',
		);
	}

	const sub = args.positionals[1] ?? 'check';
	const apply = boolFlag(args, 'apply');
	const dryRun = !apply;

	if (sub === 'check' || boolFlag(args, 'check')) {
		const report = runSyncCheck({
			voiceImeRoot: paths.voiceImeRoot,
			whisperingSrc: paths.whisperingSrc,
			transformationsDir: paths.transformationsDir,
		});
		if (boolFlag(args, 'json')) {
			printJson(report);
		} else {
			process.stdout.write(`Sync Check (${report.inSync ? 'IN SYNC' : 'DRIFTED'})\n`);
			process.stdout.write(
				`  1. Files mirror : checked=${report.files.checked}, zh-cn=${report.files.zhCnInSync ? 'OK' : 'DRIFT'}, drifts=${report.files.drifts.length}\n`,
			);
			for (const d of report.files.drifts.slice(0, 20)) {
				process.stdout.write(`       [${d.kind}] ${d.relPath}\n`);
			}
			process.stdout.write(
				`  2. upstream.patch: exists=${report.patch.exists}, pureLF=${report.patch.isPureLf}, reverseCheck=${report.patch.reverseCheckOk}, matchesLive=${report.patch.matchesLiveDiff} (${report.patch.detail})\n`,
			);
			process.stdout.write(`  3. Prompts      : allInSync=${report.prompts.allInSync}\n`);
			for (const p of report.prompts.items) {
				process.stdout.write(
					`       ${p.id}: ${p.status} (repo=${p.repoChars}ch, data=${p.dataChars}ch)\n`,
				);
			}
		}
		return !report.inSync && boolFlag(args, 'strict') ? 2 : 0;
	}

	if (sub === 'files') {
		const res = applySyncFiles({
			voiceImeRoot: paths.voiceImeRoot,
			whisperingSrc: paths.whisperingSrc,
			dryRun,
		});
		const out = { dryRun, ...res };
		if (boolFlag(args, 'json')) printJson(out);
		else {
			process.stdout.write(
				`Sync Files (${dryRun ? 'DRY-RUN — pass --apply to write' : 'APPLIED'}): ${res.copied.length} file(s)\n`,
			);
			for (const f of res.copied) process.stdout.write(`  -> ${f}\n`);
			if (res.skippedMissingInSrc.length > 0) {
				process.stdout.write(
					`  Skipped missing in src: ${res.skippedMissingInSrc.join(', ')}\n`,
				);
			}
		}
		return 0;
	}

	if (sub === 'patch') {
		const res = applySyncPatch({
			voiceImeRoot: paths.voiceImeRoot,
			whisperingSrc: paths.whisperingSrc,
			dryRun,
		});
		const out = { dryRun, ...res };
		if (boolFlag(args, 'json')) printJson(out);
		else {
			process.stdout.write(
				`Sync Patch (${dryRun ? 'DRY-RUN — pass --apply to write' : 'APPLIED'}): changed=${res.changed}, bytes=${res.bytes}, reverseCheck=${res.reverseCheckOk}\n`,
			);
		}
		return res.reverseCheckOk ? 0 : 1;
	}

	if (sub === 'prompts') {
		const fromRaw = strFlag(args, 'from');
		const fromFile = strFlag(args, 'from-file');
		const from: 'repo' | 'data' | 'file' | undefined = fromFile
			? 'file'
			: fromRaw === 'repo' || fromRaw === 'data' || fromRaw === 'file'
				? fromRaw
				: undefined;
		if (!from) {
			throw new Error(
				'sync prompts requires explicit direction: --from repo | --from data | --from-file <path>',
			);
		}
		const target = strFlag(args, 'target') ?? (from === 'file' ? '' : 'all');
		const res = applySyncPrompts({
			voiceImeRoot: paths.voiceImeRoot,
			transformationsDir: paths.transformationsDir,
			from,
			target,
			fromFile,
			dryRun,
		});
		const out = { dryRun, ...res };
		if (boolFlag(args, 'json')) printJson(out);
		else {
			process.stdout.write(
				`Sync Prompts [${res.direction}] (${dryRun ? 'DRY-RUN — pass --apply to write' : 'APPLIED'}):\n`,
			);
			for (const u of res.updated) {
				process.stdout.write(
					`  - ${u.id}: ${u.changed ? `${u.oldLength}ch -> ${u.newLength}ch` : 'unchanged'}\n`,
				);
			}
		}
		return 0;
	}

	throw new Error(`Unknown sync subcommand "${sub}". Use: check | files | patch | prompts`);
}

export async function runCli(argv: readonly string[]): Promise<number> {
	ensureLoopbackNoProxy();
	const args = parseArgs(argv);
	const cmd = args.positionals[0];

	if (!cmd || boolFlag(args, 'help') || cmd === 'help') {
		printUsage();
		return 0;
	}
	if (boolFlag(args, 'version') || cmd === 'version') {
		process.stdout.write(`${CLI_VERSION}\n`);
		return 0;
	}

	switch (cmd) {
		case 'doctor':
			return cmdDoctor(args);
		case 'dataset':
			return cmdDataset(args);
		case 'explain':
			return cmdExplain(args);
		case 'lexicon':
			return cmdLexicon(args);
		case 'bench':
			return cmdBench(args);
		case 'sync':
			return cmdSync(args);
		default:
			throw new Error(`Unknown command "${cmd}". Run "ime --help" for usage.`);
	}
}

if (import.meta.main) {
	runCli(process.argv.slice(2))
		.then((code) => {
			process.exit(code);
		})
		.catch((err: unknown) => {
			const code = err instanceof GuardrailError ? err.exitCode : 1;
			const message = err instanceof Error ? err.message : String(err);
			process.stderr.write(`[ime error] ${message}\n`);
			process.exit(code);
		});
}
