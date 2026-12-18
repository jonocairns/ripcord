const WORKLET_NAME = 'sharkord-voice-filter-wasm-processor';
const MAX_PENDING = 100; // One second of 10 ms blocks.
const MODEL_DELAY_HOPS = 5; // Four frames of lookahead plus one for overlap-add.

class VoiceFilterWasmProcessor extends AudioWorkletProcessor {
	constructor({ processorOptions }) {
		super();
		this.hop = processorOptions.hop;
		this.shared = processorOptions.transportMode === 'shared-array-buffer';
		// A device callback can render many 128-frame quanta before the worker gets a turn.
		// Set the delay once so neither filtered nor fallback audio skips or repeats samples.
		const callbackFrames = Math.ceil(((processorOptions.baseLatency ?? 0) * sampleRate) / 128) * 128;
		this.wait = this.hop + Math.max(Math.round(sampleRate * 0.024), callbackFrames);
		// Keep the post-mute input on the same timeline as the model's output.
		this.dry = new Float32Array(this.wait + MODEL_DELAY_HOPS * this.hop);
		this.time = 0;
		this.pending = 0;
		this.results = new Map();
		this.pool = [];
		this.input = this.allocateBlock();
		this.outputUnderruns = 0;
		this.outputDrops = 0;
		this.consecutiveMisses = 0;
		this.backlog = 0;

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
			const index = t % this.dry.length;
			const delayedInput = this.dry[index];
			const sample = input?.[i] ?? 0;
			this.dry[index] = sample;
			this.input[t % this.hop] = sample;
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
					this.backlog = 0;
				} else {
					this.outputUnderruns++;
					this.consecutiveMisses++;
					// After a second of misses, keep filtering only if the queue is
					// draining from its initial peak, then check progress each second.
					if (this.consecutiveMisses < MAX_PENDING) {
						this.backlog = Math.max(this.backlog, this.pending);
					} else if (this.consecutiveMisses % MAX_PENDING === 0) {
						if (this.pending >= this.backlog) throw new Error('Noise suppression cannot keep up');
						this.backlog = this.pending;
					}
				}
			}
			output[i] = this.current?.[position % this.hop] ?? delayedInput;
		}
		return true;
	}
}

registerProcessor(WORKLET_NAME, VoiceFilterWasmProcessor);
