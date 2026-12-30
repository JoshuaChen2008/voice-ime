import { invoke } from '@tauri-apps/api/core';
import { createTaggedError, extractErrorMessage } from 'wellcrafted/error';
import { tryAsync } from 'wellcrafted/result';

export type AsrStatus = {
	state: 'running' | 'starting' | 'stopped' | 'error';
	managed: boolean;
	baseUrl: string;
	loadedModel: string | null;
	device: string | null;
	idleSeconds: number | null;
	idleUnloadSeconds: number | null;
	availableModels: string[];
	liveWsSupported?: boolean;
	lastError: string | null;
	pid: number | null;
};

const { AsrServiceErr } = createTaggedError('AsrServiceError');

function request<T>(command: string, args?: Record<string, unknown>) {
	return tryAsync({
		try: () => invoke<T>(command, args),
		catch: (error) => AsrServiceErr({ message: extractErrorMessage(error) }),
	});
}

export const AsrServiceLive = {
	status: (baseUrl?: string) =>
		request<AsrStatus>('asr_get_status', { baseUrl }),
	start: (baseUrl?: string, defaultModel?: string) =>
		request<AsrStatus>('asr_ensure_started', { baseUrl, defaultModel }),
	restart: (baseUrl?: string, defaultModel?: string) =>
		request<AsrStatus>('asr_restart', { baseUrl, defaultModel }),
	stop: () => request<void>('asr_stop'),
	unload: (baseUrl?: string) =>
		request<boolean>('asr_unload_model', { baseUrl }),
	setStopOnExit: (stopOnExit: boolean) =>
		request<void>('asr_set_stop_on_exit', { stopOnExit }),
};
