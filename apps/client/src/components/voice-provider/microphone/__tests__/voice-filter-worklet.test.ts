import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../voice-filter-wasm.worklet.js', import.meta.url), 'utf8');
const hop = 480;
type Block = { frame: number; samples: Float32Array };

// Drive the actual processor in 128-sample render quanta with a controllable worker clock.
const createRender = () => {
	const queue: Block[] = [];
	const port = {
		postMessage: (block: Block) => queue.push(block),
		onmessage: (_event: { data: Block }) => {},
	};
	const Processor = runInNewContext(source, {
		sampleRate: 48_000,
		AudioWorkletProcessor: class {
			port = {};
		},
		registerProcessor: (_name: string, processor: unknown) => processor,
	});
	const processor = new Processor({ processorOptions: { hop, transportMode: 'message-port' } });
	processor.port.onmessage({ data: port });
	let time = 0;
	return (milliseconds: number, processingMs = 0) => {
		const output = new Float32Array(milliseconds * 48);
		let nextResult = processingMs * 48;
		for (let i = 0; i < output.length; i += 128) {
			while (i >= nextResult) {
				const block = queue.shift();
				if (!block) break;
				block.samples.fill(-0.5);
				port.onmessage({ data: block });
				nextResult += processingMs * 48;
			}
			const chunk = output.subarray(i, i + 128);
			const input = Float32Array.from(chunk, () => ++time / 48_000);
			processor.process([[input]], [[chunk]]);
		}
		return output;
	};
};

it.each([40, 150])('covers a %i ms worker hitch with aligned mic audio, then resumes filtering', (duration) => {
	const render = createRender();
	const before = render(120);
	expect(before.at(-1)).toBe(-0.5);
	const during = render(duration, Infinity);
	// 34 ms scheduling + 50 ms of model delay. Check the exact sample, not just its volume.
	expect(during.at(-1)).toBeCloseTo((120 + duration - 84) / 1000, 6);
	const after = render(300, 5);
	expect(after.includes(0)).toBe(false);
	expect(after.at(-1)).toBe(-0.5);
});

it.each([150, 800])('keeps a worker still catching up a second after a %i ms hitch', (duration) => {
	const render = createRender();
	render(120);
	render(duration, Infinity);
	const recovery = render(duration * 10, 9);
	expect(recovery.at(-1)).toBe(-0.5);
});

it.each([11, Infinity])('signals sustained overload at %p ms per block', (processingMs) => {
	const render = createRender();
	render(120);
	expect(() => render(1400, processingMs)).toThrow(/Noise suppression/);
});
