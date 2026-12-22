import type { DownloadEvent, Update } from '@tauri-apps/plugin-updater';

export type UpdateInfo = Pick<
	Update,
	'version' | 'date' | 'body' | 'downloadAndInstall'
> &
	Partial<Pick<Update, 'download' | 'install'>>;

export type CheckForUpdatesOptions = {
	silent?: boolean;
};

export type CheckForUpdatesOutcome =
	| { status: 'available'; update: UpdateInfo }
	| { status: 'up-to-date' }
	| { status: 'error'; message: string };

export const GITHUB_RELEASES_TAG_BASE_URL =
	'https://github.com/JoshuaChen2008/voice-ime/releases/tag';

export function getGitHubReleaseUrl(version: string): string {
	const tag = version.startsWith('v') ? version : `v${version}`;
	return `${GITHUB_RELEASES_TAG_BASE_URL}/${tag}`;
}

export async function runUpdateCheck({
	checkUpdate,
	silent = false,
	onAvailable,
	onUpToDate,
	onError,
}: {
	checkUpdate: () => Promise<UpdateInfo | null>;
	silent?: boolean;
	onAvailable?: (update: UpdateInfo) => void | Promise<void>;
	onUpToDate?: () => void | Promise<void>;
	onError?: (message: string) => void | Promise<void>;
}): Promise<CheckForUpdatesOutcome> {
	try {
		const update = await checkUpdate();
		if (update) {
			await onAvailable?.(update);
			return { status: 'available', update };
		}
		if (!silent) {
			await onUpToDate?.();
		}
		return { status: 'up-to-date' };
	} catch (error) {
		const message =
			error instanceof Error
				? error.message
				: typeof error === 'string'
					? error
					: 'Unknown error';
		if (!silent) {
			await onError?.(message);
		}
		return { status: 'error', message };
	}
}

export async function installUpdateSafely({
	update,
	stopManagedAsr,
	onEvent,
}: {
	update: UpdateInfo;
	stopManagedAsr: () => Promise<unknown>;
	onEvent?: (event: DownloadEvent) => void;
}): Promise<void> {
	const stopAsrBestEffort = async () => {
		// Stop managed local ASR right before applying the installer so port 8178
		// and bundled server.py locks are freed and relaunch starts the new version.
		try {
			await stopManagedAsr();
		} catch {
			// Never block update installation if ASR stop fails or ASR is not running.
		}
	};

	if (
		typeof update.download === 'function' &&
		typeof update.install === 'function'
	) {
		// Download and verify Minisign signature BEFORE stopping managed local ASR,
		// so a network failure or invalid signature never leaves local ASR stopped.
		await update.download(onEvent);
		await stopAsrBestEffort();
		await update.install();
		return;
	}

	await stopAsrBestEffort();
	await update.downloadAndInstall(onEvent);
}
