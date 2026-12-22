import { expect, test } from 'bun:test';
import { win32 } from 'node:path';
import {
	WINDOWS_LEGACY_DATA_DIR,
	resolveWindowsDataRootDir,
} from '../../constants/windows-data-dir';
import {
	getGitHubReleaseUrl,
	installUpdateSafely,
	runUpdateCheck,
	type UpdateInfo,
} from './updater';

function fakeUpdate(
	version = '7.12.0',
	hooks?: {
		onDownload?: () => Promise<void>;
		onInstall?: () => Promise<void>;
		legacyOnly?: boolean;
	},
): UpdateInfo {
	const download = async (
		cb?: (event: { event: 'Started'; data: { contentLength?: number } } | { event: 'Progress'; data: { chunkLength: number } } | { event: 'Finished' }) => void,
	) => {
		cb?.({ event: 'Started', data: { contentLength: 100 } });
		cb?.({ event: 'Progress', data: { chunkLength: 100 } });
		cb?.({ event: 'Finished' });
		await hooks?.onDownload?.();
	};
	const install = async () => {
		await hooks?.onInstall?.();
	};
	const base: UpdateInfo = {
		version,
		date: '2026-12-20T00:00:00Z',
		body: 'Release notes',
		downloadAndInstall: async (cb) => {
			await download(cb);
			await install();
		},
	};
	if (hooks?.legacyOnly) return base;
	return { ...base, download, install };
}

test('getGitHubReleaseUrl points to JoshuaChen2008/voice-ime releases', () => {
	expect(getGitHubReleaseUrl('7.12.0')).toBe(
		'https://github.com/JoshuaChen2008/voice-ime/releases/tag/v7.12.0',
	);
	expect(getGitHubReleaseUrl('v7.12.1')).toBe(
		'https://github.com/JoshuaChen2008/voice-ime/releases/tag/v7.12.1',
	);
});

test('silent update check swallows errors and up-to-date notifications while still surfacing available updates', async () => {
	const events: string[] = [];

	const errOutcome = await runUpdateCheck({
		checkUpdate: async () => {
			throw new Error('404 Not Found');
		},
		silent: true,
		onAvailable: () => {
			events.push('available');
		},
		onUpToDate: () => {
			events.push('up-to-date');
		},
		onError: () => {
			events.push('error');
		},
	});
	expect(errOutcome).toEqual({ status: 'error', message: '404 Not Found' });
	expect(events).toEqual([]);

	const upToDateOutcome = await runUpdateCheck({
		checkUpdate: async () => null,
		silent: true,
		onUpToDate: () => {
			events.push('up-to-date');
		},
	});
	expect(upToDateOutcome).toEqual({ status: 'up-to-date' });
	expect(events).toEqual([]);

	const update = fakeUpdate('7.12.0');
	const availOutcome = await runUpdateCheck({
		checkUpdate: async () => update,
		silent: true,
		onAvailable: (u) => {
			events.push(`available:${u.version}`);
		},
	});
	expect(availOutcome).toEqual({ status: 'available', update });
	expect(events).toEqual(['available:7.12.0']);
});

test('manual update check notifies on up-to-date and errors', async () => {
	const events: string[] = [];

	await runUpdateCheck({
		checkUpdate: async () => null,
		silent: false,
		onUpToDate: () => {
			events.push('up-to-date');
		},
	});
	await runUpdateCheck({
		checkUpdate: async () => {
			throw new Error('offline');
		},
		silent: false,
		onError: (msg) => {
			events.push(`error:${msg}`);
		},
	});

	expect(events).toEqual(['up-to-date', 'error:offline']);
});

test('installUpdateSafely downloads and verifies before stopping managed ASR and installing', async () => {
	const order: string[] = [];
	const update = fakeUpdate('7.12.0', {
		onDownload: async () => {
			order.push('verify-download');
		},
		onInstall: async () => {
			order.push('install');
		},
	});

	await installUpdateSafely({
		update,
		stopManagedAsr: async () => {
			order.push('stop-asr');
		},
		onEvent: (event) => {
			order.push(`event:${event.event}`);
		},
	});
	expect(order).toEqual([
		'event:Started',
		'event:Progress',
		'event:Finished',
		'verify-download',
		'stop-asr',
		'install',
	]);

	// If download or Minisign signature verification fails, managed ASR must NOT be stopped
	const failedOrder: string[] = [];
	const badSigUpdate = fakeUpdate('7.12.1', {
		onDownload: async () => {
			failedOrder.push('verify-failed');
			throw new Error('signature verification failed');
		},
		onInstall: async () => {
			failedOrder.push('install');
		},
	});
	await expect(
		installUpdateSafely({
			update: badSigUpdate,
			stopManagedAsr: async () => {
				failedOrder.push('stop-asr');
			},
		}),
	).rejects.toThrow('signature verification failed');
	expect(failedOrder).toEqual(['verify-failed']);

	// ASR stop throwing must never block update installation
	const orderOnAsrFail: string[] = [];
	await installUpdateSafely({
		update: fakeUpdate('7.12.2', {
			onDownload: async () => {
				orderOnAsrFail.push('verify-download');
			},
			onInstall: async () => {
				orderOnAsrFail.push('install');
			},
		}),
		stopManagedAsr: async () => {
			orderOnAsrFail.push('stop-asr-fail');
			throw new Error('not running');
		},
	});
	expect(orderOnAsrFail).toEqual([
		'verify-download',
		'stop-asr-fail',
		'install',
	]);

	// Legacy mocks exposing only downloadAndInstall still stop ASR before calling it
	const legacyOrder: string[] = [];
	await installUpdateSafely({
		update: fakeUpdate('7.12.3', {
			legacyOnly: true,
			onInstall: async () => {
				legacyOrder.push('legacy-install');
			},
		}),
		stopManagedAsr: async () => {
			legacyOrder.push('stop-asr');
		},
	});
	expect(legacyOrder).toEqual(['stop-asr', 'legacy-install']);
});

test('resolveWindowsDataRootDir preserves D:\\Whispering\\data when present and falls back to AppLocalData on C-only PCs', async () => {
	const joinWin = async (...parts: string[]) => win32.join(...parts);

	// 1. Running from D:\Whispering (including verbatim \\?\ prefix) -> always uses D:\Whispering\data
	expect(
		await resolveWindowsDataRootDir({
			resourceDirPath: '\\\\?\\D:\\Whispering\\',
			appLocalDataDirPath: 'C:\\Users\\Alice\\AppData\\Local\\com.bradenwong.whispering',
			exists: async () => false,
			join: joinWin,
		}),
	).toBe(WINDOWS_LEGACY_DATA_DIR);

	// 2. Running elsewhere while D:\Whispering\data already exists -> preserves D:\Whispering\data
	expect(
		await resolveWindowsDataRootDir({
			resourceDirPath: 'C:\\Temp\\dev',
			appLocalDataDirPath: 'C:\\Users\\Alice\\AppData\\Local\\com.bradenwong.whispering',
			exists: async (p) => p === WINDOWS_LEGACY_DATA_DIR,
			join: joinWin,
		}),
	).toBe(WINDOWS_LEGACY_DATA_DIR);

	// 3. C-drive-only machine where D:\ does not exist -> falls back to <appLocalDataDir>\data
	expect(
		await resolveWindowsDataRootDir({
			resourceDirPath: 'C:\\Users\\Alice\\AppData\\Local\\Whispering',
			appLocalDataDirPath: 'C:\\Users\\Alice\\AppData\\Local\\com.bradenwong.whispering',
			exists: async () => {
				throw new Error('drive not found');
			},
			join: joinWin,
		}),
	).toBe('C:\\Users\\Alice\\AppData\\Local\\com.bradenwong.whispering\\data');
});
