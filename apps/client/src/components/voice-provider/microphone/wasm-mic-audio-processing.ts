import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url&no-inline';
import { logDebug } from '@/helpers/browser-logger';
import modelUrl from './dpdfnet/dpdfnet8_48khz_hr.onnx?url&no-inline';
import VoiceFilterWasmWorker from './voice-filter-wasm.worker.ts?worker';
import voiceFilterWasmWorkletModuleUrl from './voice-filter-wasm.worklet.js?url&no-inline';

const WORKLET_NAME = 'sharkord-voice-filter-wasm-processor';
const DIAGNOSTICS_LOG_INTERVAL_MS = 5_000;
// Leave time for unfiltered audio to start within voice recovery's 12 s deadline.
const STARTUP_TIMEOUT_MS = 10_000;

const loadAsset = async (url: string) => {
	let response = await fetch(url, { cache: 'force-cache' });
	// A proxy error can be cached under the same fingerprint as the real asset.
	if (!response.ok) response = await fetch(url, { cache: 'reload' });
	if (!response.ok) throw new Error(`Failed to load ${url}: ${response.status}`);
	return response.blob();
};

// The page owns these downloads so a timed-out mic start can't cancel them.
// Blobs can be shared with new workers without detaching the original bytes.
let filterAssets: Promise<[Blob, Blob]> | undefined;
const loadFilterAssets = () => {
	filterAssets ??= Promise.all([loadAsset(modelUrl), loadAsset(wasmUrl)]).catch((error) => {
		filterAssets = undefined;
		throw error;
	});
	return filterAssets;
};

type TWasmTransportMode = 'shared-array-buffer' | 'message-port';

type TCreateWasmMicAudioProcessingPipelineInput = {
	inputTrack: MediaStreamTrack;
	onError?: (error: Error) => void;
};

type TWasmMicAudioProcessingPipeline = {
	sessionId: string;
	sampleRate: number;
	channels: number;
	framesPerBuffer: number;
	stream: MediaStream;
	track: MediaStreamTrack;
	backend: 'browser-wasm';
	// Mute at the pipeline input, not just the output track: audio captured while
	// muted stays buffered in the worklet/worker and otherwise leaks out on un-mute.
	setInputMuted: (muted: boolean) => void;
	destroy: () => Promise<void>;
};

type TWorkerStats = {
	sessionId: string;
	transportMode: TWasmTransportMode;
	processedBlocks: number;
	averageProcessTimeMs: number | null;
	maxProcessTimeMs: number | null;
	inputQueueFrames: number;
	outputQueueFrames: number;
	inputDrops: number;
	outputDrops: number;
	outputUnderruns: number;
};

type TWorkerReadyMessage = {
	type: 'ready';
	sessionId: string;
	transportMode: TWasmTransportMode;
	framesPerBlock48Khz: number;
};

type TWorkerStatsMessage = {
	type: 'stats';
	stats: TWorkerStats;
};

type TWorkerErrorMessage = {
	type: 'error';
	error: string;
};

type TWorkerMessage = TWorkerReadyMessage | TWorkerStatsMessage | TWorkerErrorMessage;

const waitForWorker = (worker: Worker) =>
	new Promise<TWorkerReadyMessage>((resolve, reject) => {
		worker.onmessage = (event: MessageEvent<TWorkerMessage>) => {
			const message = event.data;
			if (message.type === 'ready') resolve(message);
			if (message.type === 'error') reject(new Error(message.error));
		};

		worker.onerror = (event) => {
			reject(new Error(event.message || 'Browser WASM voice filter worker crashed'));
		};
	});

type TWasmDenoiseDiagSnapshot = {
	sessionId: string;
	transportMode: TWasmTransportMode;
	processedBlocks: number;
	averageProcessTimeMs: number | null;
	maxProcessTimeMs: number | null;
	inputQueueFrames: number;
	outputQueueFrames: number;
	inputDrops: number;
	outputDrops: number;
	outputUnderruns: number;
	timestampMs: number;
};

declare global {
	interface Window {
		wasmDenoiseDiag: TWasmDenoiseDiagSnapshot | null;
		webkitAudioContext?: typeof AudioContext;
	}
}

if (typeof window !== 'undefined') {
	window.wasmDenoiseDiag = null;
}

const nowSteadyEpochMs = (): number => {
	if (typeof performance === 'undefined') {
		return Date.now();
	}

	const now = typeof performance.now === 'function' ? performance.now() : undefined;
	if (typeof now !== 'number' || !Number.isFinite(now)) {
		return Date.now();
	}

	const timeOrigin =
		typeof performance.timeOrigin === 'number' && Number.isFinite(performance.timeOrigin)
			? performance.timeOrigin
			: Date.now() - now;

	return timeOrigin + now;
};

const createSessionId = (): string => {
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}

	return `browser-wasm-${Date.now()}`;
};

const supportsSharedArrayBufferTransport = () => {
	if (typeof window === 'undefined') {
		return false;
	}

	return (
		window.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined' && typeof Atomics !== 'undefined'
	);
};

const createDiagnosticsTracker = (sessionId: string) => {
	let lastLoggedAt = 0;

	return {
		update(stats: TWorkerStats) {
			const snapshot: TWasmDenoiseDiagSnapshot = {
				sessionId,
				transportMode: stats.transportMode,
				processedBlocks: stats.processedBlocks,
				averageProcessTimeMs: stats.averageProcessTimeMs,
				maxProcessTimeMs: stats.maxProcessTimeMs,
				inputQueueFrames: stats.inputQueueFrames,
				outputQueueFrames: stats.outputQueueFrames,
				inputDrops: stats.inputDrops,
				outputDrops: stats.outputDrops,
				outputUnderruns: stats.outputUnderruns,
				timestampMs: nowSteadyEpochMs(),
			};

			if (typeof window !== 'undefined') {
				window.wasmDenoiseDiag = snapshot;
			}

			if (Date.now() - lastLoggedAt >= DIAGNOSTICS_LOG_INTERVAL_MS) {
				lastLoggedAt = Date.now();
				logDebug('[wasm-denoise-diag]', snapshot);
			}
		},
		reset() {
			if (window.wasmDenoiseDiag?.sessionId === sessionId) {
				window.wasmDenoiseDiag = null;
			}
		},
	};
};

const createWasmMicAudioProcessingPipeline = async ({
	inputTrack,
	onError,
}: TCreateWasmMicAudioProcessingPipelineInput): Promise<TWasmMicAudioProcessingPipeline> => {
	const AudioContextClass = window.AudioContext || window.webkitAudioContext;

	if (!AudioContextClass) {
		throw new Error('AudioContext is unavailable for browser WASM voice filtering');
	}

	if (typeof AudioWorkletNode === 'undefined') {
		throw new Error('AudioWorklet is unavailable for browser WASM voice filtering');
	}

	const sessionId = createSessionId();
	const diagnostics = createDiagnosticsTracker(sessionId);
	const transportMode: TWasmTransportMode = supportsSharedArrayBufferTransport()
		? 'shared-array-buffer'
		: 'message-port';
	const audioContext = new AudioContextClass({
		sampleRate: 48_000,
		latencyHint: 'interactive',
	});
	const sourceStream = new MediaStream([inputTrack]);
	const sourceNode = audioContext.createMediaStreamSource(sourceStream);
	const inputGainNode = audioContext.createGain();
	const destinationNode = audioContext.createMediaStreamDestination();

	let worker: Worker | undefined;
	let workletNode: AudioWorkletNode | undefined;
	const stopFilter = () => {
		inputGainNode.disconnect();
		workletNode?.disconnect();
		workletNode = undefined;
		if (worker) {
			worker.onmessage = null;
			worker.terminate();
			worker = undefined;
		}
		diagnostics.reset();
	};
	const destroy = async () => {
		for (const track of destinationNode.stream.getTracks()) track.stop();
		sourceNode.disconnect();
		stopFilter();
		await audioContext.close();
	};

	let startupTimer: number | undefined;
	const timeout = new Promise<never>((_, reject) => {
		startupTimer = window.setTimeout(() => reject(new Error('Voice filter startup timed out')), STARTUP_TIMEOUT_MS);
	});

	try {
		const [[model, wasm]] = await Promise.race([
			timeout,
			Promise.all([
				loadFilterAssets(),
				audioContext.audioWorklet.addModule(voiceFilterWasmWorkletModuleUrl),
				audioContext.resume(),
			]),
		]);
		worker = new VoiceFilterWasmWorker();
		const controlChannel = new MessageChannel();
		const workerReady = waitForWorker(worker);
		worker.postMessage({ sessionId, transportMode, model, wasm, controlPort: controlChannel.port1 }, [
			controlChannel.port1,
		]);
		const readyMessage = await Promise.race([timeout, workerReady]);
		workletNode = new AudioWorkletNode(audioContext, WORKLET_NAME, {
			channelCount: 1,
			channelCountMode: 'explicit',
			outputChannelCount: [1],
			processorOptions: { transportMode, hop: readyMessage.framesPerBlock48Khz, baseLatency: audioContext.baseLatency },
		});
		workletNode.port.postMessage(controlChannel.port2, [controlChannel.port2]);

		// Preserve the published track and the input mute gate if inference fails mid-call.
		const fallback = (error: Error) => {
			if (!workletNode) return;
			stopFilter();
			inputGainNode.connect(destinationNode);
			onError?.(error);
		};

		// Replace init-phase handlers with post-ready handlers so runtime
		// errors are surfaced instead of silently swallowed by the settled promise.
		worker.onmessage = (event: MessageEvent<TWorkerMessage>) => {
			const message = event.data;

			if (message.type === 'stats') {
				diagnostics.update(message.stats);
				return;
			}

			if (message.type === 'error') {
				fallback(new Error(message.error));
			}
		};

		worker.onerror = (event) => {
			fallback(new Error(event.message || 'Browser WASM voice filter worker crashed'));
		};

		workletNode.onprocessorerror = () => {
			fallback(new Error('Browser WASM voice filter worklet processor crashed'));
		};

		sourceNode.connect(inputGainNode).connect(workletNode).connect(destinationNode);
		const track = destinationNode.stream.getAudioTracks()[0];

		if (!track) {
			throw new Error('Failed to create MediaStreamTrack from browser WASM voice filter output');
		}

		return {
			sessionId,
			sampleRate: 48_000,
			channels: 1,
			framesPerBuffer: readyMessage.framesPerBlock48Khz,
			stream: destinationNode.stream,
			track,
			backend: 'browser-wasm',
			setInputMuted: (muted: boolean) => {
				const now = audioContext.currentTime;
				inputGainNode.gain.cancelScheduledValues(now);
				inputGainNode.gain.setValueAtTime(inputGainNode.gain.value, now);

				if (muted) {
					inputGainNode.gain.setValueAtTime(0, now);
					return;
				}

				// Short ramp avoids a click when audio resumes.
				inputGainNode.gain.linearRampToValueAtTime(1, now + 0.015);
			},
			destroy,
		};
	} catch (error) {
		await destroy();
		throw error;
	} finally {
		window.clearTimeout(startupTimer);
	}
};

export type { TWasmMicAudioProcessingPipeline };
export { createWasmMicAudioProcessingPipeline };
