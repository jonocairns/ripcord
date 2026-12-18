import { expect, it } from 'bun:test';
import { DpdfnetSpectrum, HOP } from '../dpdfnet/spectrum';

it('reconstructs unmodified speech frames across 10 ms boundaries with one hop of delay', () => {
	const spectrum = new DpdfnetSpectrum();
	const first = Float32Array.from({ length: HOP }, (_, i) => 0.6 * Math.sin(i * 0.083));
	const second = new Float32Array(HOP);
	second[0] = -0.8;
	second[HOP - 1] = 0.3;
	const silence = new Float32Array(HOP);
	let previous = silence;
	for (const frame of [first, second, silence, silence]) {
		const samples = frame.slice();
		spectrum.analyze(samples);
		spectrum.synthesize(spectrum.bins, samples);
		const errors = samples.map((sample, i) => Math.abs(sample - previous[i]));
		expect(Math.max(...errors)).toBeLessThan(1e-6);
		previous = frame;
	}
});
