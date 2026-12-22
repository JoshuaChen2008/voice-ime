export const WINDOWS_LEGACY_INSTALL_DIR = 'd:\\whispering';
export const WINDOWS_LEGACY_DATA_DIR = 'D:\\Whispering\\data';

/**
 * Resolve Windows data root portably:
 * - Preserve `D:\Whispering\data` when running from `D:\Whispering` or when it already exists (zero migration).
 * - Otherwise fall back to `<appLocalDataDir>\data` so C-drive-only machines work seamlessly.
 */
export async function resolveWindowsDataRootDir({
	resourceDirPath,
	appLocalDataDirPath,
	exists,
	join,
}: {
	resourceDirPath: string | null;
	appLocalDataDirPath: string;
	exists: (path: string) => Promise<boolean>;
	join: (...paths: string[]) => Promise<string>;
}): Promise<string> {
	const normalizedResource = resourceDirPath
		?.replace(/^\\\\\?\\/, '')
		.replace(/[\\/]+$/, '')
		.toLowerCase();
	if (normalizedResource === WINDOWS_LEGACY_INSTALL_DIR) {
		return WINDOWS_LEGACY_DATA_DIR;
	}
	try {
		if (await exists(WINDOWS_LEGACY_DATA_DIR)) {
			return WINDOWS_LEGACY_DATA_DIR;
		}
	} catch {
		// D: drive unavailable or unreadable; fall back cleanly to AppLocalData.
	}
	return await join(appLocalDataDirPath, 'data');
}
