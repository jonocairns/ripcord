import { expect, test } from '@playwright/test';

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
	const start = () =>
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
	expect(await start()).toBeUndefined();
	expect(requests).toHaveLength(2);
	finishDownloads();
	expect(await start()).toBe('browser-wasm');
	expect(requests).toHaveLength(2);
});
