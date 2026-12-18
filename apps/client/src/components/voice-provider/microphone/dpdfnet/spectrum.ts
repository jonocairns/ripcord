const HOP = 480;
const SIZE = 2 * HOP;

const window = Float32Array.from({ length: SIZE }, (_, i) => {
	const sine = Math.sin((Math.PI * (i + 0.5)) / SIZE);
	return Math.sin((Math.PI / 2) * sine * sine);
});
const cos = Float64Array.from({ length: SIZE }, (_, i) => Math.cos((2 * Math.PI * i) / SIZE));
const sin = Float64Array.from({ length: SIZE }, (_, i) => Math.sin((2 * Math.PI * i) / SIZE));

// DPDFNet expects interleaved real/imaginary bins from a 960-point Vorbis window.
class DpdfnetSpectrum {
	readonly bins = new Float32Array(SIZE + 2);
	private readonly input = new Float64Array(2 * SIZE);
	private readonly output = new Float64Array(2 * SIZE);
	private readonly previous = new Float32Array(HOP);
	private readonly overlap = new Float32Array(HOP);

	// Split even/odd samples until a 15-point direct transform remains.
	private fft(start = 0, stride = 1, offset = 0) {
		const { input, output } = this;
		const length = SIZE / stride;
		if (length % 2) {
			for (let k = 0; k < length; k++) {
				let re = 0;
				let im = 0;
				for (let j = 0; j < length; j++) {
					const i = 2 * (start + j * stride);
					const t = (j * k * stride) % SIZE;
					re += input[i] * cos[t] + input[i + 1] * sin[t];
					im += input[i + 1] * cos[t] - input[i] * sin[t];
				}
				output[2 * (offset + k)] = re;
				output[2 * (offset + k) + 1] = im;
			}
			return;
		}

		const half = length / 2;
		this.fft(start, stride * 2, offset);
		this.fft(start + stride, stride * 2, offset + half);
		for (let k = 0; k < half; k++) {
			const even = 2 * (offset + k);
			const odd = even + length;
			const t = k * stride;
			const re = output[odd] * cos[t] + output[odd + 1] * sin[t];
			const im = output[odd + 1] * cos[t] - output[odd] * sin[t];
			output[odd] = output[even] - re;
			output[odd + 1] = output[even + 1] - im;
			output[even] += re;
			output[even + 1] += im;
		}
	}

	analyze(samples: Float32Array) {
		this.input.fill(0);
		for (let i = 0; i < HOP; i++) {
			this.input[2 * i] = Math.fround(this.previous[i] * window[i]);
			this.input[2 * (i + HOP)] = Math.fround(samples[i] * window[i + HOP]);
		}
		this.previous.set(samples);
		this.fft();
		this.bins.set(this.output.subarray(0, this.bins.length));
	}

	synthesize(enhanced: Float32Array, samples: Float32Array) {
		// Mirror and conjugate the positive frequencies to reuse the forward FFT.
		this.input[0] = enhanced[0];
		this.input[SIZE] = enhanced[SIZE];
		for (let k = 1; k < HOP; k++) {
			this.input[2 * k] = enhanced[2 * k];
			this.input[2 * (SIZE - k)] = enhanced[2 * k];
			this.input[2 * k + 1] = -enhanced[2 * k + 1];
			this.input[2 * (SIZE - k) + 1] = enhanced[2 * k + 1];
		}
		this.fft();
		for (let i = 0; i < HOP; i++) {
			samples[i] = this.overlap[i] + (this.output[2 * i] * window[i]) / SIZE;
			this.overlap[i] = (this.output[2 * (i + HOP)] * window[i + HOP]) / SIZE;
		}
	}
}

export { DpdfnetSpectrum, HOP };
