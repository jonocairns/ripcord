import { expect, type Page, test } from '@playwright/test';

const startFilter = (page: Page) =>
	page.evaluate(async () => {
		const modulePath = '/src/components/voice-provider/microphone/mic-audio-processing.ts';
		const { createMicAudioProcessingPipeline } = await import(modulePath);
		const context = new AudioContext();
		const [inputTrack] = context.createMediaStreamDestination().stream.getAudioTracks();
		const pipeline = await createMicAudioProcessingPipeline({ inputTrack, wasmNoiseSuppressionEnabled: true });
		await pipeline?.destroy();
		inputTrack.stop();
		await context.close();
		return pipeline?.backend;
	});

test('slow voice filter downloads survive the first microphone startup deadline', async ({ page }) => {
	const requests: string[] = [];
	let finishDownloads: () => void = () => {};
	const downloads = new Promise<void>((resolve) => {
		finishDownloads = resolve;
	});
	await page.route(/\.(onnx|wasm)\?no-inline$/, async (route) => {
		requests.push(route.request().url());
		await downloads;
		await route.continue();
	});
	await page.goto('/');
	expect(await startFilter(page)).toBeUndefined();
	expect(requests).toHaveLength(2);
	finishDownloads();
	expect(await startFilter(page)).toBe('browser-wasm');
	expect(requests).toHaveLength(2);
});

test('a cached 503 does not disable the voice filter', async ({ page }) => {
	await page.goto('/');
	// Playwright routing disables the HTTP cache, so simulate a cached error at the fetch boundary.
	await page.evaluate(() => {
		window.fetch = new Proxy(window.fetch, {
			apply(fetchAsset, target, args: Parameters<typeof fetch>) {
				const [input, init] = args;
				if (String(input).includes('.onnx') && init?.cache !== 'reload') {
					return Promise.resolve(new Response(null, { status: 503 }));
				}
				return Reflect.apply(fetchAsset, target, args);
			},
		});
	});
	expect(await startFilter(page)).toBe('browser-wasm');
});
