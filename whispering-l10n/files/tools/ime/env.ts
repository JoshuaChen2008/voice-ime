import { dlopen, FFIType, ptr } from 'bun:ffi';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join, resolve, sep } from 'node:path';

export interface ResolvedImePaths {
	dataDir: string;
	recordingsDir: string;
	transformationsDir: string;
	runsDir: string;
	dictionaryDir: string;
	whisperingSrc: string;
	voiceImeRoot: string | null;
	benchOutDir: string;
	cacheDir: string;
	envBenchPath: string;
}

export interface BenchEnvConfig {
	apiKey: string;
	baseUrl: string;
	model: string;
	proxy: string;
	timeoutMs: number;
	concurrency: number;
	defaultTransformationId: string;
	envFilePath: string;
	exists: boolean;
}

export interface LoopbackHttpResponse {
	statusCode: number;
	headers: Record<string, string>;
	body: string;
}

export type ProcessCheckResult =
	| { ok: true; pids: number[] }
	| { ok: false; error: string };

export interface AsrHealthStatus {
	reachable: boolean;
	port: number;
	statusCode?: number;
	loadedModel?: string | null;
	status?: string;
	error?: string;
}

export interface LexiconBridgeHealthStatus {
	reachable: boolean;
	port: number;
	statusCode?: number;
	bridgeReady?: boolean;
	tokenConfigured: boolean;
	error?: string;
}

export class GuardrailError extends Error {
	readonly exitCode = 2;
	constructor(message: string) {
		super(message);
		this.name = 'GuardrailError';
	}
}

/**
 * Ensures Bun's fetch respects loopback bypass even when HTTP_PROXY / HTTPS_PROXY is set.
 * Loopback 8178/8179 calls additionally use raw TCP sockets via `rawLoopbackHttpRequest`.
 */
export function ensureLoopbackNoProxy(): void {
	const required = ['127.0.0.1', 'localhost', '::1'];
	for (const key of ['NO_PROXY', 'no_proxy'] as const) {
		const current = (process.env[key] ?? '')
			.split(/[,;]/)
			.map((s) => s.trim())
			.filter(Boolean);
		const lower = new Set(current.map((s) => s.toLowerCase()));
		for (const item of required) {
			if (!lower.has(item)) {
				current.push(item);
				lower.add(item);
			}
		}
		process.env[key] = current.join(',');
	}
}

function stripWinLongPrefix(p: string): string {
	if (p.startsWith('\\\\?\\UNC\\')) {
		return `\\\\${p.slice(8)}`;
	}
	if (p.startsWith('\\\\?\\')) {
		return p.slice(4);
	}
	return p;
}

/**
 * Resolves symlinks/junctions along the deepest existing ancestor so non-existent output
 * targets still resolve accurately on Windows & POSIX.
 */
function resolveCanonicalPath(targetPath: string): string {
	const abs = resolve(targetPath);
	const trailingParts: string[] = [];
	let current = abs;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) break;
		trailingParts.unshift(current.slice(parent.length).replace(/^[\\/]+/, ''));
		current = parent;
	}
	let realBase = current;
	if (existsSync(current)) {
		try {
			realBase = realpathSync(current);
		} catch {
			realBase = current;
		}
	}
	const combined =
		trailingParts.length > 0 ? join(realBase, ...trailingParts) : realBase;
	return stripWinLongPrefix(combined);
}

function normalizeForBoundaryCompare(p: string): string {
	const canonical = resolveCanonicalPath(p);
	const trimmed = canonical.replace(/[\\/]+$/, '');
	if (process.platform === 'win32') {
		return trimmed.replace(/\//g, '\\').toLowerCase();
	}
	return trimmed || sep;
}

export function isPathInsideDir(targetPath: string, parentDir: string): boolean {
	const normTarget = normalizeForBoundaryCompare(targetPath);
	const normParent = normalizeForBoundaryCompare(parentDir);
	const divider = process.platform === 'win32' ? '\\' : '/';
	return (
		normTarget === normParent ||
		normTarget.startsWith(`${normParent}${divider}`)
	);
}

/**
 * Hard Tier 0 / Tier 1 write guardrail: prevents read-only / sandbox commands from writing
 * anything inside `D:\Whispering\data` (case-insensitive, junction-aware, boundary-safe).
 */
export function assertPathOutsideDataDir(
	targetPath: string,
	dataDir: string,
): void {
	if (isPathInsideDir(targetPath, dataDir)) {
		throw new GuardrailError(
			`Refusing to write inside live data directory: "${targetPath}" is within "${dataDir}". Choose an output path outside dataDir.`,
		);
	}
}

export function defaultDataDir(): string {
	const envDir = process.env.WHISPERING_DATA_DIR?.trim();
	if (envDir) return resolve(envDir);
	const legacyData = 'D:\\Whispering\\data';
	if (existsSync(legacyData)) {
		return legacyData;
	}
	const localAppData = process.env.LOCALAPPDATA?.trim();
	if (localAppData) {
		return join(localAppData, 'com.bradenwong.whispering', 'data');
	}
	return resolve('data');
}

function findVoiceImeRoot(explicit?: string): string | null {
	const candidates: string[] = [];
	if (explicit?.trim()) candidates.push(explicit.trim());
	if (process.env.VOICE_IME_ROOT?.trim()) {
		candidates.push(process.env.VOICE_IME_ROOT.trim());
	}
	candidates.push(process.cwd());
	candidates.push('D:\\A1\\voice-ime');

	for (const cand of candidates) {
		const abs = resolve(cand);
		if (
			existsSync(join(abs, 'whispering-l10n', 'upstream.patch')) &&
			existsSync(join(abs, 'prompts', 'deepseek-prompts.md'))
		) {
			return abs;
		}
	}
	return null;
}

export function resolvePaths(options?: {
	dataDir?: string;
	whisperingSrc?: string;
	voiceImeRoot?: string;
	benchOutDir?: string;
	cacheDir?: string;
	envFile?: string;
}): ResolvedImePaths {
	const dataDir = options?.dataDir?.trim()
		? resolve(options.dataDir.trim())
		: defaultDataDir();

	// Resolve whispering-src from explicit flag, env, or this file's own location (`<src>/apps/whispering/tools/ime/env.ts`).
	const selfSrc = resolve(import.meta.dir, '..', '..', '..', '..');
	const whisperingSrc = options?.whisperingSrc?.trim()
		? resolve(options.whisperingSrc.trim())
		: process.env.WHISPERING_SRC?.trim()
			? resolve(process.env.WHISPERING_SRC.trim())
			: selfSrc;

	const voiceImeRoot = findVoiceImeRoot(options?.voiceImeRoot);
	const workspaceBase = voiceImeRoot ?? process.cwd();

	const benchOutDir = options?.benchOutDir?.trim()
		? resolve(options.benchOutDir.trim())
		: join(workspaceBase, 'bench-out');
	const cacheDir = options?.cacheDir?.trim()
		? resolve(options.cacheDir.trim())
		: join(workspaceBase, '.ime-cache');
	const envBenchPath = options?.envFile?.trim()
		? resolve(options.envFile.trim())
		: join(workspaceBase, '.env.bench');

	return {
		dataDir,
		recordingsDir: join(dataDir, 'recordings'),
		transformationsDir: join(dataDir, 'transformations'),
		runsDir: join(dataDir, 'transformation-runs'),
		dictionaryDir: join(dataDir, 'dictionary'),
		whisperingSrc,
		voiceImeRoot,
		benchOutDir,
		cacheDir,
		envBenchPath,
	};
}

export function parseDotEnv(content: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		const eq = line.indexOf('=');
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		let val = line.slice(eq + 1).trim();
		if (
			val.length >= 2 &&
			((val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'")))
		) {
			val = val.slice(1, -1);
		}
		if (key) out[key] = val;
	}
	return out;
}

export function loadBenchEnv(envFilePath: string): BenchEnvConfig {
	const exists = existsSync(envFilePath);
	const fileVars = exists
		? parseDotEnv(readFileSync(envFilePath, 'utf8'))
		: {};
	const pick = (...keys: string[]): string => {
		for (const k of keys) {
			const fromFile = fileVars[k]?.trim();
			if (fromFile) return fromFile;
			const fromEnv = process.env[k]?.trim();
			if (fromEnv) return fromEnv;
		}
		return '';
	};

	const timeoutRaw = Number(pick('IME_BENCH_TIMEOUT_MS') || '45000');
	const concRaw = Number(pick('IME_BENCH_CONCURRENCY') || '4');

	return {
		apiKey: pick('IME_BENCH_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY'),
		baseUrl: pick('IME_BENCH_BASE_URL') || 'https://api.deepseek.com/v1',
		model: pick('IME_BENCH_MODEL') || 'deepseek-chat',
		proxy: pick('IME_BENCH_PROXY'),
		timeoutMs:
			Number.isFinite(timeoutRaw) && timeoutRaw >= 1000 ? timeoutRaw : 45000,
		concurrency:
			Number.isFinite(concRaw) && concRaw >= 1
				? Math.min(16, Math.floor(concRaw))
				: 4,
		defaultTransformationId: pick('IME_BENCH_TRANSFORMATION_ID'),
		envFilePath,
		exists,
	};
}

/**
 * Pure raw TCP HTTP/1.1 loopback request (`127.0.0.1:<port>`).
 * Completely immune to Bun/Node HTTP_PROXY hijacking and satisfies `lexicon_http.rs`
 * strict checks (`Host: 127.0.0.1:<port>`, exact byte `Content-Length`, no `Origin`, no chunking).
 */
export function rawLoopbackHttpRequest(params: {
	port: number;
	method: 'GET' | 'POST';
	path: string;
	headers?: Record<string, string>;
	body?: string;
	timeoutMs?: number;
}): Promise<LoopbackHttpResponse> {
	const { port, method, path, headers = {}, body = '', timeoutMs = 3000 } = params;

	return new Promise((resolvePromise, rejectPromise) => {
		const socket = connect({ host: '127.0.0.1', port });
		const chunks: Buffer[] = [];
		let settled = false;

		const finish = (err?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (err) {
				rejectPromise(err);
				return;
			}
			const raw = Buffer.concat(chunks);
			const sepIdx = raw.indexOf('\r\n\r\n');
			if (sepIdx === -1) {
				rejectPromise(new Error('Malformed HTTP response (missing header terminator)'));
				return;
			}
			const headerText = raw.subarray(0, sepIdx).toString('utf8');
			const bodyBuf = raw.subarray(sepIdx + 4);
			const lines = headerText.split('\r\n');
			const statusLine = lines[0] ?? '';
			const statusMatch = /^HTTP\/1\.\d\s+(\d{3})/.exec(statusLine);
			const statusCode = statusMatch?.[1] ? Number(statusMatch[1]) : 0;
			const respHeaders: Record<string, string> = {};
			for (let i = 1; i < lines.length; i++) {
				const line = lines[i];
				if (!line) continue;
				const colon = line.indexOf(':');
				if (colon <= 0) continue;
				const k = line.slice(0, colon).trim().toLowerCase();
				const v = line.slice(colon + 1).trim();
				respHeaders[k] = v;
			}

			let bodyStr: string;
			const contentLengthRaw = respHeaders['content-length'];
			if (contentLengthRaw !== undefined && /^\d+$/.test(contentLengthRaw)) {
				const expected = Number(contentLengthRaw);
				if (bodyBuf.length < expected) {
					rejectPromise(
						new Error(
							`Truncated HTTP response from 127.0.0.1:${port}${path}: expected ${expected} bytes, got ${bodyBuf.length}`,
						),
					);
					return;
				}
				bodyStr = bodyBuf.subarray(0, expected).toString('utf8');
			} else if (
				(respHeaders['transfer-encoding'] ?? '').toLowerCase().includes('chunked')
			) {
				bodyStr = decodeChunkedBody(bodyBuf);
			} else {
				bodyStr = bodyBuf.toString('utf8');
			}

			resolvePromise({ statusCode, headers: respHeaders, body: bodyStr });
		};

		const timer = setTimeout(() => {
			finish(new Error(`Loopback request to 127.0.0.1:${port}${path} timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		socket.on('connect', () => {
			const bodyBytes = Buffer.from(body, 'utf8');
			const reqLines: string[] = [
				`${method} ${path} HTTP/1.1`,
				`Host: 127.0.0.1:${port}`,
				'Connection: close',
			];
			for (const [k, v] of Object.entries(headers)) {
				const low = k.toLowerCase();
				if (low === 'host' || low === 'origin' || low === 'connection' || low === 'content-length') {
					continue;
				}
				const safeKey = k.replace(/[\r\n:]+/g, '').trim();
				const safeVal = v.replace(/[\r\n]+/g, '').trim();
				if (safeKey) {
					reqLines.push(`${safeKey}: ${safeVal}`);
				}
			}
			if (method === 'POST' || bodyBytes.length > 0) {
				reqLines.push(`Content-Length: ${bodyBytes.length}`);
			}
			const headBuf = Buffer.from(`${reqLines.join('\r\n')}\r\n\r\n`, 'utf8');
			socket.write(headBuf);
			if (bodyBytes.length > 0) {
				socket.write(bodyBytes);
			}
		});

		socket.on('data', (chunk: Buffer) => {
			chunks.push(chunk);
		});

		socket.on('end', () => finish());
		socket.on('error', (err) => finish(err));
	});
}

function decodeChunkedBody(buf: Buffer): string {
	const out: Buffer[] = [];
	let offset = 0;
	while (offset < buf.length) {
		const crlf = buf.indexOf('\r\n', offset);
		if (crlf === -1) break;
		const sizeHex = buf.subarray(offset, crlf).toString('ascii').split(';')[0]?.trim() ?? '';
		const size = Number.parseInt(sizeHex, 16);
		if (!Number.isFinite(size) || size <= 0) break;
		const start = crlf + 2;
		out.push(buf.subarray(start, start + size));
		offset = start + size + 2;
	}
	return Buffer.concat(out).toString('utf8');
}

// Win32 PROCESSENTRY32W constants for x64 Windows (568 bytes):
// offset 0:  DWORD dwSize (4)
// offset 8:  DWORD th32ProcessID (4)
// offset 44: WCHAR szExeFile[260] (520)
const TH32CS_SNAPPROCESS = 0x00000002;
const PROCESSENTRY32W_SIZE = 568;
const PROCESSENTRY32W_PID_OFFSET = 8;
const PROCESSENTRY32W_EXE_OFFSET = 44;
const PROCESSENTRY32W_EXE_BYTES = 260 * 2;
const INVALID_HANDLE_VALUE = -1n;

let cachedKernel32:
	| ReturnType<
			typeof dlopen<{
				CreateToolhelp32Snapshot: {
					args: [typeof FFIType.u32, typeof FFIType.u32];
					returns: typeof FFIType.i64;
				};
				Process32FirstW: {
					args: [typeof FFIType.i64, typeof FFIType.ptr];
					returns: typeof FFIType.i32;
				};
				Process32NextW: {
					args: [typeof FFIType.i64, typeof FFIType.ptr];
					returns: typeof FFIType.i32;
				};
				CloseHandle: {
					args: [typeof FFIType.i64];
					returns: typeof FFIType.i32;
				};
			}>
	  >
	| null = null;

function getKernel32() {
	if (cachedKernel32) return cachedKernel32;
	cachedKernel32 = dlopen('kernel32.dll', {
		CreateToolhelp32Snapshot: {
			args: [FFIType.u32, FFIType.u32],
			returns: FFIType.i64,
		},
		Process32FirstW: {
			args: [FFIType.i64, FFIType.ptr],
			returns: FFIType.i32,
		},
		Process32NextW: {
			args: [FFIType.i64, FFIType.ptr],
			returns: FFIType.i32,
		},
		CloseHandle: {
			args: [FFIType.i64],
			returns: FFIType.i32,
		},
	});
	return cachedKernel32;
}

/**
 * Enumerates running process IDs matching `exeName` (case-insensitive, e.g. `whispering.exe`)
 * via Win32 Toolhelp32 snapshot (<0.5ms, zero subprocess, zero WMI hang).
 * Fails closed (`ok: false`) if enumeration fails so callers never silently race disk writes.
 */
export function detectWindowsProcesses(
	exeName = 'whispering.exe',
): ProcessCheckResult {
	if (process.platform !== 'win32') {
		return { ok: true, pids: [] };
	}
	try {
		const lib = getKernel32();
		const snap = lib.symbols.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
		if (snap === INVALID_HANDLE_VALUE || snap === 0n) {
			return { ok: false, error: 'CreateToolhelp32Snapshot returned invalid handle' };
		}
		const pids: number[] = [];
		const target = exeName.toLowerCase();
		const entry = new Uint8Array(PROCESSENTRY32W_SIZE);
		const view = new DataView(entry.buffer);
		view.setUint32(0, PROCESSENTRY32W_SIZE, true);
		const entryPtr = ptr(entry);

		try {
			let hasRow = lib.symbols.Process32FirstW(snap, entryPtr) !== 0;
			while (hasRow) {
				const pid = view.getUint32(PROCESSENTRY32W_PID_OFFSET, true);
				const nameSlice = Buffer.from(
					entry.buffer,
					PROCESSENTRY32W_EXE_OFFSET,
					PROCESSENTRY32W_EXE_BYTES,
				);
				// Find UTF-16LE NUL terminator (2-byte aligned)
				let nulOffset = PROCESSENTRY32W_EXE_BYTES;
				for (let i = 0; i + 1 < PROCESSENTRY32W_EXE_BYTES; i += 2) {
					if (nameSlice[i] === 0 && nameSlice[i + 1] === 0) {
						nulOffset = i;
						break;
					}
				}
				const name = nameSlice
					.subarray(0, nulOffset)
					.toString('utf16le')
					.toLowerCase();
				if (name === target) {
					pids.push(pid);
				}
				view.setUint32(0, PROCESSENTRY32W_SIZE, true);
				hasRow = lib.symbols.Process32NextW(snap, entryPtr) !== 0;
			}
		} finally {
			lib.symbols.CloseHandle(snap);
		}
		return { ok: true, pids };
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function probeAsrHealth(port = 8178): Promise<AsrHealthStatus> {
	try {
		const res = await rawLoopbackHttpRequest({
			port,
			method: 'GET',
			path: '/health',
			timeoutMs: 1500,
		});
		if (res.statusCode !== 200) {
			return {
				reachable: false,
				port,
				statusCode: res.statusCode,
				error: `HTTP ${res.statusCode}`,
			};
		}
		let parsed: Record<string, unknown> = {};
		try {
			parsed = JSON.parse(res.body) as Record<string, unknown>;
		} catch {
			// ignore non-json
		}
		return {
			reachable: true,
			port,
			statusCode: res.statusCode,
			status: typeof parsed.status === 'string' ? parsed.status : 'ok',
			loadedModel:
				typeof parsed.loaded_model === 'string'
					? parsed.loaded_model
					: typeof parsed.model === 'string'
						? parsed.model
						: null,
		};
	} catch (error) {
		return {
			reachable: false,
			port,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function probeLexiconHealth(
	port = 8179,
	token = '',
): Promise<LexiconBridgeHealthStatus> {
	const headers: Record<string, string> = {};
	const cleanToken = token.trim();
	if (cleanToken) {
		headers.Authorization = `Bearer ${cleanToken}`;
	}
	try {
		const res = await rawLoopbackHttpRequest({
			port,
			method: 'GET',
			path: '/v1/lexicon/health',
			headers,
			timeoutMs: 1500,
		});
		if (res.statusCode !== 200) {
			return {
				reachable: false,
				port,
				statusCode: res.statusCode,
				tokenConfigured: Boolean(cleanToken),
				error: `HTTP ${res.statusCode}: ${res.body.slice(0, 120)}`,
			};
		}
		let parsed: Record<string, unknown> = {};
		try {
			parsed = JSON.parse(res.body) as Record<string, unknown>;
		} catch {
			// ignore
		}
		return {
			reachable: true,
			port,
			statusCode: res.statusCode,
			bridgeReady: Boolean(parsed.bridgeReady),
			tokenConfigured: Boolean(cleanToken),
		};
	} catch (error) {
		return {
			reachable: false,
			port,
			tokenConfigured: Boolean(cleanToken),
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
