const WORKLET_NAME = 'sharkord-voice-filter-wasm-processor';
const MAX_PENDING = 12;

class VoiceFilterWasmProcessor extends AudioWorkletProcessor {
	constructor({ processorOptions }) {
		super();
		this.hop = processorOptions.hop;
		this.shared = processorOptions.transportMode === 'shared-array-buffer';
		// Allow one block for capture and 24 ms for worker scheduling, as in Voice Lab.
		this.wait = this.hop + Math.round(sampleRate * 0.024);
		this.time = 0;
		this.pending = 0;
		this.results = new Map();
		this.pool = [];
		this.input = this.allocateBlock();
		this.outputUnderruns = 0;
		this.outputDrops = 0;
		this.consecutiveMisses = 0;

		this.port.onmessage = ({ data: port }) => {
			this.controlPort = port;
			port.onmessage = ({ data: { frame, samples } }) => {
				this.pending--;
				if (frame + this.wait < this.time) {
					this.outputDrops += this.hop;
					this.pool.push(samples);
				} else {
					this.results.set(frame, samples);
				}
			};
		};
	}

	allocateBlock() {
		if (this.pool.length) return this.pool.pop();
		return this.shared
			? new Float32Array(new SharedArrayBuffer(this.hop * Float32Array.BYTES_PER_ELEMENT))
			: new Float32Array(this.hop);
	}

	process(inputs, outputs) {
		if (!this.controlPort) return true;
		const input = inputs[0][0];
		const output = outputs[0][0];
		for (let i = 0; i < output.length; i++) {
			const t = this.time++;
			this.input[t % this.hop] = input?.[i] ?? 0;
			if ((t + 1) % this.hop === 0) {
				if (this.pending >= MAX_PENDING) throw new Error('Noise suppression worker stalled');
				// The worker owns this block until it returns the filtered samples.
				this.controlPort.postMessage(
					{
						frame: t + 1 - this.hop,
						samples: this.input,
						inputQueueFrames: this.pending * this.hop,
						outputQueueFrames: this.results.size * this.hop,
						outputUnderruns: this.outputUnderruns,
						outputDrops: this.outputDrops,
					},
					this.shared ? [] : [this.input.buffer],
				);
				this.pending++;
				this.input = this.allocateBlock();
			}

			const position = t - this.wait;
			if (position < 0) continue;
			if (position % this.hop === 0) {
				if (this.current) this.pool.push(this.current);
				this.current = this.results.get(position);
				this.results.delete(position);
				if (this.current) {
					this.consecutiveMisses = 0;
				} else {
					this.outputUnderruns++;
					if (++this.consecutiveMisses >= MAX_PENDING) throw new Error('Noise suppression cannot keep up');
				}
			}
			// Never splice raw audio into a delayed stream or replay a late word.
			output[i] = this.current?.[position % this.hop] ?? 0;
		}
		return true;
	}
}

registerProcessor(WORKLET_NAME, VoiceFilterWasmProcessor);
