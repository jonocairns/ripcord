/// <reference lib="webworker" />

import { createDpdfnetFilter } from './dpdfnet/filter';
import { HOP } from './dpdfnet/spectrum';

declare const self: DedicatedWorkerGlobalScope;

type TInit = {
	sessionId: string;
	transportMode: 'shared-array-buffer' | 'message-port';
	modelUrl: string;
	wasmUrl: string;
	controlPort: MessagePort;
};

type TBlock = {
	frame: number;
	samples: Float32Array;
	inputQueueFrames: number;
	outputQueueFrames: number;
	outputUnderruns: number;
	outputDrops: number;
};

const fail = (error: unknown) => {
	self.postMessage({ type: 'error', error: error instanceof Error ? error.message : String(error) });
	self.close();
};

const initialize = async ({ sessionId, transportMode, modelUrl, wasmUrl, controlPort }: TInit) => {
	const filter = await createDpdfnetFilter(modelUrl, wasmUrl);
	let processedBlocks = 0;
	let totalProcessTimeMs = 0;
	let maxProcessTimeMs = 0;
	let pending = Promise.resolve();

	// Each inference consumes the preceding frame's state. Never run two at once.
	controlPort.onmessage = ({ data }: MessageEvent<TBlock>) => {
		pending = pending
			.then(async () => {
				const { frame, samples, ...queues } = data;
				const start = performance.now();
				await filter(samples);
				const elapsed = performance.now() - start;
				controlPort.postMessage({ frame, samples }, transportMode === 'message-port' ? [samples.buffer] : []);
				totalProcessTimeMs += elapsed;
				maxProcessTimeMs = Math.max(maxProcessTimeMs, elapsed);
				processedBlocks++;
				if (processedBlocks % 200 === 0) {
					self.postMessage({
						type: 'stats',
						stats: {
							sessionId,
							transportMode,
							processedBlocks,
							...queues,
							averageProcessTimeMs: totalProcessTimeMs / processedBlocks,
							maxProcessTimeMs,
							inputDrops: 0,
						},
					});
				}
			})
			.catch(fail);
	};
	self.postMessage({ type: 'ready', sessionId, transportMode, framesPerBlock48Khz: HOP });
};

self.onmessage = ({ data }: MessageEvent<TInit>) => {
	void initialize(data).catch(fail);
};
