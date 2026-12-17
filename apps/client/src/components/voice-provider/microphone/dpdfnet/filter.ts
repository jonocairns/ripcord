import { env, InferenceSession, Tensor } from 'onnxruntime-web/wasm';
import initialState from './dpdfnet8_48khz_hr.json';
import { DpdfnetSpectrum, HOP } from './spectrum';

const loadAsset = async (url: string) => {
	// Vite fingerprints both assets, so later calls can reuse the same bytes.
	const response = await fetch(url, { cache: 'force-cache' });
	if (!response.ok) throw new Error(`Failed to load ${url}: ${response.status}`);
	return response.arrayBuffer();
};

const createDpdfnetFilter = async (modelUrl: string, wasmUrl: string) => {
	// Supply bytes directly so packaged Electron doesn't need streaming WASM over file://.
	const [model, wasm] = await Promise.all([loadAsset(modelUrl), loadAsset(wasmUrl)]);
	env.wasm.numThreads = 1;
	env.wasm.wasmBinary = wasm;
	const session = await InferenceSession.create(model, { executionProviders: ['wasm'] });
	const metadata = session.inputMetadata.find((input) => input.name === 'state_in');
	if (!metadata?.isTensor || typeof metadata.shape[0] !== 'number') {
		throw new Error('Invalid DPDFNet state shape');
	}
	const state = new Float32Array(metadata.shape[0]);
	state.set(initialState);
	const spectrum = new DpdfnetSpectrum();
	const spec = new Tensor('float32', spectrum.bins, [1, 1, HOP + 1, 2]);
	let previousState: Tensor = new Tensor('float32', state, [state.length]);

	const process = async (samples: Float32Array) => {
		spectrum.analyze(samples);
		const { spec_e, state_out } = await session.run({ spec, state_in: previousState });
		previousState = state_out;
		if (!(spec_e.data instanceof Float32Array)) throw new Error('Invalid DPDFNet spectrum');
		spectrum.synthesize(spec_e.data, samples);
		if (!samples.every(Number.isFinite)) throw new Error('Non-finite DPDFNet output');
	};

	// Compile lazy kernels and prime the recurrent state before connecting the microphone.
	await process(new Float32Array(HOP));
	await process(new Float32Array(HOP));
	return process;
};

export { createDpdfnetFilter };
