import { ChannelPermission, Permission } from '@sharkord/shared';
import { and, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../db';
import { loadChannelGrants, loadUserGrants } from '../db/queries/permissions';
import { channels, refreshTokens, settings, voiceAlertDevices } from '../db/schema';
import { logger } from '../logger';
import { VoiceRuntime } from '../runtimes/voice';
import { apns } from './apns';
import { hasChannelAccess, hasGlobalPermission } from './permission-policy';
import { createRateLimiter } from './rate-limiters/rate-limiter';

const cooldown = createRateLimiter({ maxRequests: 1, windowMs: 60_000 });

const sendVoiceAlerts = async (channelId: number, actor: { id: number; name: string }) => {
	const channel = db
		.select({ name: channels.name, private: channels.private })
		.from(channels)
		.where(eq(channels.id, channelId))
		.get();
	const server = db.select({ id: settings.serverId }).from(settings).get();
	if (!channel || !server) return;

	const devices = db
		.select()
		.from(voiceAlertDevices)
		.innerJoin(refreshTokens, eq(voiceAlertDevices.refreshSessionId, refreshTokens.id))
		.where(
			and(
				ne(voiceAlertDevices.userId, actor.id),
				isNull(refreshTokens.revokedAt),
				gt(refreshTokens.expiresAt, Date.now()),
				sql`exists (select 1 from json_each(${voiceAlertDevices.channelIds}) where value = ${channelId})`,
			),
		)
		.all()
		.map(({ voice_alert_devices: device }) => device);
	const targets = devices.flatMap(({ userId, deviceToken, registeredAt }) => {
		if (!deviceToken || VoiceRuntime.findRuntimeByUserId(userId)?.id === channelId) return [];
		const user = loadUserGrants(userId);
		if (
			!hasGlobalPermission(user, Permission.JOIN_VOICE_CHANNELS) ||
			!hasChannelAccess(user, loadChannelGrants(userId, channelId), ChannelPermission.JOIN)
		)
			return [];
		return [
			{
				deviceToken,
				registeredAt,
				body: {
					aps: {
						alert: {
							title: 'Ripcord',
							body: channel.private ? 'Someone started a voice chat.' : `${actor.name} joined ${channel.name}.`,
						},
						sound: 'default',
					},
					kind: 'voice-activity',
					serverId: server.id,
					userId,
					channelId,
				},
			},
		];
	});
	if (!targets.length || !cooldown.consume(String(channelId)).allowed) return;
	const invalidTokens = new Set(await apns.send(targets));
	for (const { deviceToken, registeredAt } of targets) {
		if (invalidTokens.has(deviceToken)) {
			db.update(voiceAlertDevices)
				.set({ deviceToken: null })
				.where(and(eq(voiceAlertDevices.deviceToken, deviceToken), eq(voiceAlertDevices.registeredAt, registeredAt)))
				.run();
		}
	}
};

export const queueVoiceAlerts = (channelId: number, actor: { id: number; name: string }) => {
	if (!apns.isEnabled()) return;
	const runtime = VoiceRuntime.findById(channelId);
	if (runtime?.getState().users.length !== 1) return;
	const seat = runtime.getVoiceSessionIncarnation(actor.id);
	setImmediate(() => {
		if (VoiceRuntime.findById(channelId) !== runtime || runtime.getVoiceSessionIncarnation(actor.id) !== seat) return;
		void sendVoiceAlerts(channelId, actor).catch(() => logger.warn('Could not deliver voice alerts via APNs'));
	});
};
