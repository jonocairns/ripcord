import { expect, type Page, test } from '@playwright/test';
import { createPeer, credentialsFor, disposePeer, joinVoice, startCamera, watchRemoteCamera } from '../helpers/app';
import { expectMicrophoneFlow } from '../helpers/microphone';
import { callTrpc } from '../helpers/trpc';

// Use a quiet, steady tone instead of Chromium's intermittent fake microphone.
const sendTone = async (page: Page) => {
	await page.evaluate(async () => {
		const sender = window.__ripcordE2ePeerConnections
			?.flatMap((pc) => pc.getSenders())
			.find((s) => s.track?.kind === 'audio');
		if (!sender) throw new Error('No microphone sender');
		const context = new AudioContext();
		const tone = context.createOscillator();
		const gain = context.createGain();
		gain.gain.value = 0.1;
		const output = context.createMediaStreamDestination();
		tone.connect(gain).connect(output);
		tone.start();
		await sender.replaceTrack(output.stream.getAudioTracks()[0]);
	});
};

const playbackPeak = (page: Page) =>
	page.locator('audio[data-user-id]').evaluate(async (audio) => {
		if (
			!(audio instanceof HTMLAudioElement) ||
			!(audio.srcObject instanceof MediaStream) ||
			audio.paused ||
			audio.muted
		) {
			return 0;
		}
		// Measure the stream actually attached to the listener, including element attenuation.
		const context = new AudioContext();
		try {
			const analyser = context.createAnalyser();
			context.createMediaStreamSource(audio.srcObject).connect(analyser);
			await new Promise((resolve) => setTimeout(resolve, 150));
			const samples = new Float32Array(analyser.fftSize);
			analyser.getFloatTimeDomainData(samples);
			return Math.max(...samples) * audio.volume;
		} finally {
			await context.close();
		}
	});

test('voice volume boosts a remote speaker and restores the boost after mute', async ({ browser }, testInfo) => {
	const speaker = await createPeer(browser, credentialsFor(testInfo, 'speaker'));
	const listener = await createPeer(browser, credentialsFor(testInfo, 'listener'));
	const { page } = listener;
	try {
		await callTrpc(speaker.page, {
			path: ['users', 'update'],
			method: 'mutate',
			input: { name: 'Quiet Speaker', bannerColor: '#FFFFFF' },
		});
		await joinVoice(speaker.page);
		await expectMicrophoneFlow(speaker.page, 'outbound');
		await sendTone(speaker.page);
		await joinVoice(page);
		await expectMicrophoneFlow(page, 'inbound');

		await page
			.locator('[data-slot="popover-trigger"]:has(.speaking-ring)')
			.filter({ hasText: 'Quiet Speaker' })
			.click();
		const popover = page.getByRole('dialog').filter({ hasText: 'Voice volume' });
		const slider = popover.getByRole('slider');
		await expect(slider).toHaveAttribute('aria-valuenow', '100');
		await expect.poll(() => playbackPeak(page)).toBeCloseTo(0.1, 2);
		for (let i = 0; i < 5; i++) await slider.press('PageUp');
		await expect(slider).toHaveAttribute('aria-valuenow', '150');
		await expect.poll(() => playbackPeak(page)).toBeCloseTo(0.15, 2);

		await popover.getByRole('button').click();
		await expect(page.locator('audio[data-user-id]')).toHaveJSProperty('volume', 0);
		await popover.getByRole('button').click();
		await expect.poll(() => playbackPeak(page)).toBeCloseTo(0.15, 2);
		await page.keyboard.press('Escape');
		await page.getByTitle('Deafen', { exact: true }).click();
		await expect(page.locator('audio[data-user-id]')).toHaveJSProperty('muted', true);
		await page.getByTitle('Undeafen', { exact: true }).click();

		// Opening a second view of the same speaker must not replace the boosted stream.
		await startCamera(speaker.page);
		await watchRemoteCamera(page);
		await page.getByTitle('Volume', { exact: true }).click();
		const cardSlider = page.getByRole('dialog').getByRole('slider');
		await expect(cardSlider).toHaveAttribute('aria-valuenow', '150');
		await cardSlider.press('End');
		await expect(cardSlider).toHaveAttribute('aria-valuenow', '200');
		await expect.poll(() => playbackPeak(page)).toBeCloseTo(0.2, 2);
		await page.keyboard.press('Escape');
		await expect(cardSlider).toHaveCount(0);

		await page.getByTitle('Speaker volume').click();
		const master = page.getByRole('dialog').getByRole('slider');
		for (let i = 0; i < 6; i++) await master.press('PageDown');
		await expect(master).toHaveAttribute('aria-valuenow', '40');
		await expect.poll(() => playbackPeak(page)).toBeCloseTo(0.08, 2);
	} finally {
		await disposePeer(listener);
		await disposePeer(speaker);
	}
});
