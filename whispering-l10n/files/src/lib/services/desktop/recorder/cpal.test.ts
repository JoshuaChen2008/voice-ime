import { describe, expect, test } from 'bun:test';
import { Err, Ok } from 'wellcrafted/result';
import { asDeviceIdentifier } from '../../types';
import { createCpalRecorderService, type CpalInvokeFn } from './cpal';

function makeParams(selectedDeviceId: string | null) {
	return {
		method: 'cpal' as const,
		recordingId: 'rec-1',
		outputFolder: 'D:\\Whispering\\data\\recordings',
		sampleRate: '16000',
		selectedDeviceId: selectedDeviceId
			? asDeviceIdentifier(selectedDeviceId)
			: null,
	};
}

describe('CPAL recorder device hot cache', () => {
	test('fast path skips enumerate_recording_devices when selectedDeviceId is configured (cold or warm cache)', async () => {
		const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
		const invoke: CpalInvokeFn = async (command, args) => {
			calls.push({ command, args });
			if (command === 'enumerate_recording_devices') {
				return Ok(['USB Mic', 'Built-in Mic'] as never);
			}
			return Ok(undefined as never);
		};

		const recorder = createCpalRecorderService({ invoke });

		// Cold cache + explicit selectedDeviceId -> 0 enumerations
		const coldRes = await recorder.startRecording(makeParams('USB Mic'), {
			sendStatus: () => {},
		});
		expect(coldRes.error).toBeNull();
		expect(coldRes.data).toEqual({
			outcome: 'success',
			deviceId: asDeviceIdentifier('USB Mic'),
		});
		expect(calls.map((c) => c.command)).toEqual([
			'init_recording_session',
			'start_recording',
		]);

		// Warm cache via warmupDevices -> single enumeration, then 0 enumerations on startRecording
		calls.length = 0;
		await recorder.warmupDevices();
		await recorder.warmupDevices(); // Idempotent once warm
		expect(calls.map((c) => c.command)).toEqual([
			'enumerate_recording_devices',
		]);

		calls.length = 0;
		const warmRes = await recorder.startRecording(makeParams('USB Mic'), {
			sendStatus: () => {},
		});
		expect(warmRes.error).toBeNull();
		expect(warmRes.data).toEqual({
			outcome: 'success',
			deviceId: asDeviceIdentifier('USB Mic'),
		});
		expect(calls.map((c) => c.command)).toEqual([
			'init_recording_session',
			'start_recording',
		]);
	});

	test('fast path uses cached fallback device with 0 enumerations when selectedDeviceId is null', async () => {
		const calls: string[] = [];
		const statuses: string[] = [];
		const invoke: CpalInvokeFn = async (command) => {
			calls.push(command);
			if (command === 'enumerate_recording_devices') {
				return Ok(['Default Mic', 'Secondary Mic'] as never);
			}
			return Ok(undefined as never);
		};

		const recorder = createCpalRecorderService({ invoke });
		await recorder.warmupDevices();
		calls.length = 0;

		const res = await recorder.startRecording(makeParams(null), {
			sendStatus: (s) => statuses.push(s.title),
		});
		expect(res.error).toBeNull();
		expect(res.data).toEqual({
			outcome: 'fallback',
			reason: 'no-device-selected',
			deviceId: asDeviceIdentifier('Default Mic'),
		});
		expect(calls).toEqual(['init_recording_session', 'start_recording']);
		expect(statuses).toContain('No Device Selected');
	});

	test('unplugged selected device clears cache, re-enumerates once, and falls back with preferred-device-unavailable', async () => {
		let availableDevices = ['USB Mic', 'Built-in Mic'];
		const initAttempts: string[] = [];
		let enumCount = 0;
		const statuses: string[] = [];

		const invoke: CpalInvokeFn = async (command, args) => {
			if (command === 'enumerate_recording_devices') {
				enumCount += 1;
				return Ok([...availableDevices] as never);
			}
			if (command === 'init_recording_session') {
				const dev = String(args?.deviceIdentifier ?? '');
				initAttempts.push(dev);
				if (!availableDevices.includes(dev)) {
					return Err({
						name: 'TauriInvokeError',
						command,
						error: `Device '${dev}' not found`,
					});
				}
				return Ok(undefined as never);
			}
			return Ok(undefined as never);
		};

		const recorder = createCpalRecorderService({ invoke });
		await recorder.warmupDevices();
		expect(enumCount).toBe(1);

		// User unplugs USB Mic while cache still contains it
		availableDevices = ['Built-in Mic'];
		const res = await recorder.startRecording(makeParams('USB Mic'), {
			sendStatus: (s) => statuses.push(s.title),
		});

		expect(res.error).toBeNull();
		expect(res.data).toEqual({
			outcome: 'fallback',
			reason: 'preferred-device-unavailable',
			deviceId: asDeviceIdentifier('Built-in Mic'),
		});
		expect(initAttempts).toEqual(['USB Mic', 'Built-in Mic']);
		expect(enumCount).toBe(2);
		expect(statuses).toContain('Finding a New Microphone');

		// Next recording with the newly adopted Built-in Mic takes the 0-enum fast path again
		initAttempts.length = 0;
		const res2 = await recorder.startRecording(makeParams('Built-in Mic'), {
			sendStatus: () => {},
		});
		expect(res2.error).toBeNull();
		expect(enumCount).toBe(2);
		expect(initAttempts).toEqual(['Built-in Mic']);
	});

	test('explicit enumerateDevices refreshes cache so newly plugged microphone is discovered', async () => {
		let availableDevices = ['Built-in Mic'];
		let enumCount = 0;
		const invoke: CpalInvokeFn = async (command) => {
			if (command === 'enumerate_recording_devices') {
				enumCount += 1;
				return Ok([...availableDevices] as never);
			}
			return Ok(undefined as never);
		};

		const recorder = createCpalRecorderService({ invoke });
		await recorder.warmupDevices();
		expect(enumCount).toBe(1);

		// Plug in USB Mic and explicitly refresh (e.g., Settings page)
		availableDevices = ['Built-in Mic', 'USB Mic'];
		const listRes = await recorder.enumerateDevices();
		expect(listRes.error).toBeNull();
		expect(listRes.data?.map((d) => d.label)).toEqual([
			'Built-in Mic',
			'USB Mic',
		]);
		expect(enumCount).toBe(2);

		// Subsequent startRecording with USB Mic hits the refreshed cache with 0 enumerations
		const startRes = await recorder.startRecording(makeParams('USB Mic'), {
			sendStatus: () => {},
		});
		expect(startRes.error).toBeNull();
		expect(startRes.data).toEqual({
			outcome: 'success',
			deviceId: asDeviceIdentifier('USB Mic'),
		});
		expect(enumCount).toBe(2);
	});

	test('in-flight stale warmup does not overwrite cache after clearDeviceCache on unplug recovery', async () => {
		let resolveWarmup!: (val: string[]) => void;
		let enumCall = 0;
		const invoke: CpalInvokeFn = async (command, args) => {
			if (command === 'enumerate_recording_devices') {
				enumCall += 1;
				if (enumCall === 1) {
					const stale = await new Promise<string[]>((r) => {
						resolveWarmup = r;
					});
					return Ok(stale as never);
				}
				return Ok(['Built-in Mic'] as never);
			}
			if (command === 'init_recording_session') {
				if (args?.deviceIdentifier === 'USB Mic') {
					return Err({
						name: 'TauriInvokeError',
						command,
						error: "Device 'USB Mic' not found",
					});
				}
				return Ok(undefined as never);
			}
			return Ok(undefined as never);
		};

		const recorder = createCpalRecorderService({ invoke });
		const warmupPromise = recorder.warmupDevices();

		const startRes = await recorder.startRecording(makeParams('USB Mic'), {
			sendStatus: () => {},
		});
		expect(startRes.error).toBeNull();
		expect(startRes.data).toEqual({
			outcome: 'fallback',
			reason: 'preferred-device-unavailable',
			deviceId: asDeviceIdentifier('Built-in Mic'),
		});

		// Now resolve the stale warmup with old device list containing unplugged USB Mic
		resolveWarmup(['USB Mic', 'Built-in Mic']);
		await warmupPromise;

		// Starting with null should still use the fresh Built-in Mic cache, not stale USB Mic
		const nextRes = await recorder.startRecording(makeParams(null), {
			sendStatus: () => {},
		});
		expect(nextRes.error).toBeNull();
		expect(nextRes.data).toEqual({
			outcome: 'fallback',
			reason: 'no-device-selected',
			deviceId: asDeviceIdentifier('Built-in Mic'),
		});
	});
});
