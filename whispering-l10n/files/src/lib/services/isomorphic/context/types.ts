/**
 * Shared recording context & adaptive polish contract frozen in Phase 2.0.
 *
 * Track 2 (`context-polish`) owns this contract; Tracks 1, 3, and 4 import
 * these types read-only.
 */

export type AppContextTier =
	| 'coding_terminal'
	| 'agent_chat'
	| 'chat_social'
	| 'note_writing'
	| 'browser_general'
	| 'unknown';

export type PunctuationStyle = 'casual' | 'formal';

export type PolishLevel =
	| 'skip_llm'
	| 'light'
	| 'medium'
	| 'restructure'
	| 'inline_replace';

export type InlineEditContext = {
	before: string;
	selected: string;
	after: string;
	isInlineEdit: boolean;
	source: 'uia_text_pattern2' | 'uia_text_pattern';
};

export type ContextHomophoneHint = {
	span: string;
	candidate: string;
	origin: 'window_title' | 'screen_ocr' | 'inline_context';
	score: number;
};

export type RecordingContextSnapshot = {
	captureId: string;
	capturedAtMs: number;
	/** Raw Win32 HWND (0 if unavailable/self). Consumed by Track 1 (UIPI/focus) & Track 4 (UIA watcher). */
	targetHwnd: number;
	targetPid: number;
	/** Unwrapped UWP child PID when target is ApplicationFrameHost.exe; otherwise equals targetPid. */
	effectivePid: number;
	isSelfWindow: boolean;
	isSensitiveApp: boolean;
	isElevatedTarget?: boolean;
	activeApp: string | null;
	processName: string | null;
	windowClass: string | null;
	windowTitle: string | null;
	appTier: AppContextTier;
	/** Ephemeral Tier 4 context — NEVER persisted to disk. */
	inlineEditContext: InlineEditContext | null;
	/** Ephemeral Tier 3 OCR text — NEVER persisted to disk; cleared after pipeline ends. */
	screenText: string | null;
	/** Ranked identifiers from title + inlineEdit + screenText (<=150). */
	contextTerms: string[];
	/** Blocklist-filtered top context terms for Qwen3-ASR vocabulary biasing (<=24). */
	asrContextVocabulary: string[];
	diagnostics: {
		tier1Ms: number;
		uiaMs: number | null;
		uiaStatus:
			| 'ok'
			| 'disabled'
			| 'sensitive'
			| 'self'
			| 'unsupported'
			| 'password'
			| 'timeout'
			| 'busy'
			| 'error';
		ocrMs: number | null;
		ocrStatus:
			| 'ok'
			| 'disabled'
			| 'sensitive'
			| 'self'
			| 'unavailable'
			| 'hung'
			| 'cloaked'
			| 'blank'
			| 'timeout'
			| 'cancelled'
			| 'error';
		ocrLanguage: string | null;
	};
};
