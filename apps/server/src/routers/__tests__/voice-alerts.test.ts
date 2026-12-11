import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { ChannelPermission } from '@sharkord/shared';
import { initTest, login, logout } from '../../__tests__/helpers';
import { issueAuthTokens } from '../../http/auth-tokens';
import { VoiceRuntime } from '../../runtimes/voice';
import { apns } from '../../utils/apns';

const channelId = 2;
const state = { micMuted: false, soundMuted: false };
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

const setup = async () => {
	spyOn(apns, 'isEnabled').mockReturnValue(true);
	const send = spyOn(apns, 'send').mockResolvedValue([]);
	const runtime = new VoiceRuntime(channelId);
	await runtime.init();
	const { caller: actor } = await initTest(1);
	const { caller: listener } = await initTest(2);
	const { refreshToken } = await issueAuthTokens(2, 0);
	const device = (deviceToken: string, channelIds = [channelId]) => ({
		deviceId: crypto.randomUUID(),
		registration: { refreshToken, deviceToken, channelIds },
	});
	return { actor, listener, send, device, refreshToken };
};

afterEach(async () => {
	mock.restore();
	const runtime = VoiceRuntime.findById(channelId);
	if (runtime) {
		for (const { userId } of [...runtime.getState().users]) runtime.removeUser(userId);
		await runtime.destroy();
	}
});

test('first manual join sends to the opted-in devices, not the actor or a signed-out device', async () => {
	const { actor, listener, send, device, refreshToken } = await setup();
	const optedIn = device('abcd');
	const secondPhone = device('beef');
	const signedOut = device('cafe');
	signedOut.registration.refreshToken = (await issueAuthTokens(2, 0)).refreshToken;
	const ownPhone = device('dead');
	ownPhone.registration.refreshToken = (await issueAuthTokens(1, 0)).refreshToken;

	expect((await listener.voiceAlerts.get(optedIn)).channelIds).toEqual([]);
	await expect(actor.voiceAlerts.set(optedIn)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
	await listener.voiceAlerts.set(optedIn);
	await listener.voiceAlerts.set(secondPhone);
	await listener.voiceAlerts.set(signedOut);
	await actor.voiceAlerts.set(ownPhone);
	await logout(signedOut.registration.refreshToken);
	expect((await listener.voiceAlerts.get(optedIn)).channelIds).toEqual([channelId]);
	expect((await actor.voiceAlerts.get(optedIn)).channelIds).toEqual([]);

	await actor.voice.join({ channelId, state });
	await nextTurn();
	expect(send).toHaveBeenCalledTimes(1);
	const sent = send.mock.calls[0]?.[0] ?? [];
	expect(sent.map((alert) => alert.deviceToken).sort()).toEqual(['abcd', 'beef']);
	expect(sent[0]?.body).toMatchObject({
		kind: 'voice-activity',
		channelId,
		userId: 2,
		aps: { alert: { body: 'Test Owner joined Voice.' } },
	});

	await listener.voiceAlerts.set({ deviceId: optedIn.deviceId, registration: null });
	expect((await listener.voiceAlerts.get(optedIn)).channelIds).toEqual([]);
	await expect(listener.voiceAlerts.set(device('aaaa', [1]))).rejects.toMatchObject({ code: 'FORBIDDEN' });
	await logout(refreshToken);
});

test('signing in as another account detaches only that installation without losing its preferences', async () => {
	const { actor, listener, send, device } = await setup();
	const sharedPhone = device('abba');
	const otherPhone = device('baba');
	await listener.voiceAlerts.set(sharedPhone);
	await listener.voiceAlerts.set(otherPhone);

	await actor.voiceAlerts.claim({ deviceId: sharedPhone.deviceId });
	await listener.voiceAlerts.claim({ deviceId: otherPhone.deviceId });
	expect((await actor.voiceAlerts.get(sharedPhone)).channelIds).toEqual([]);
	expect((await listener.voiceAlerts.get(sharedPhone)).channelIds).toEqual([channelId]);

	await actor.voice.join({ channelId, state });
	await nextTurn();
	expect(send).toHaveBeenCalledTimes(1);
	expect(send.mock.calls[0]?.[0].map((alert) => alert.deviceToken)).toEqual(['baba']);
});

test('private-channel access is checked again after a device opts in', async () => {
	const { actor, listener, send, device } = await setup();
	await listener.voiceAlerts.set(device('dcba'));
	await actor.channels.update({ channelId, private: true });
	await actor.channels.updatePermissions({ channelId, userId: 2, permissions: [ChannelPermission.VIEW_CHANNEL] });

	await actor.voice.join({ channelId, state });
	await nextTurn();
	expect(send).not.toHaveBeenCalled();

	await actor.voice.leave();
	await actor.channels.updatePermissions({
		channelId,
		userId: 2,
		permissions: [ChannelPermission.VIEW_CHANNEL, ChannelPermission.JOIN],
	});
	await actor.voice.join({ channelId, state });
	await nextTurn();
	expect(send.mock.calls[0]?.[0][0]?.body).toMatchObject({ aps: { alert: { body: 'Someone started a voice chat.' } } });
});

test('restoring voice and joining a room that is already occupied do not send', async () => {
	const { actor, listener, send, device } = await setup();
	await listener.voiceAlerts.set(device('ffaa'));
	await actor.voice.restoreOrJoin({ channelId, state, reconnectAttemptId: crypto.randomUUID() });
	await nextTurn();
	expect(send).not.toHaveBeenCalled();

	// The opted-in listener stays outside while someone else joins the occupied room.
	expect((await login('third-listener', 'password123')).ok).toBe(true);
	const { caller: third } = await initTest(3);
	await third.voice.join({ channelId, state });
	await nextTurn();
	expect(send).not.toHaveBeenCalled();
	await actor.voice.join({ channelId, state });
	await nextTurn();
	expect(send).not.toHaveBeenCalled();
});
