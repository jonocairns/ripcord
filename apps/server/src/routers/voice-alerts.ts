import { ChannelPermission, ChannelType, Permission, sha256 } from '@sharkord/shared';
import { and, eq, gt, isNull, ne, or } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { channels, refreshTokens, voiceAlertDevices } from '../db/schema';
import { apns } from '../utils/apns';
import { invariant } from '../utils/invariant';
import { type Context, protectedProcedure, rateLimitedProcedure, t } from '../utils/trpc';

const device = z.object({ deviceId: z.uuid().toLowerCase() });

const joinableChannels = (ctx: Context) =>
	db
		.select({ id: channels.id })
		.from(channels)
		.where(eq(channels.type, ChannelType.VOICE))
		.all()
		.filter(({ id }) => ctx.createChannelPermissionChecker(id)(ChannelPermission.JOIN))
		.map(({ id }) => id);

export const voiceAlertsRouter = t.router({
	get: protectedProcedure.input(device).query(async ({ ctx, input }) => {
		const enabled = apns.isEnabled();
		const allowed = enabled && (await ctx.hasPermission(Permission.JOIN_VOICE_CHANNELS)) ? joinableChannels(ctx) : [];
		const registration = db
			.select({ channelIds: voiceAlertDevices.channelIds })
			.from(voiceAlertDevices)
			.where(and(eq(voiceAlertDevices.userId, ctx.userId), eq(voiceAlertDevices.deviceId, input.deviceId)))
			.get();
		return { enabled, eligibleChannelIds: allowed, channelIds: registration?.channelIds ?? [] };
	}),
	claim: protectedProcedure.input(device).mutation(({ ctx, input }) => {
		// This random installation ID is private to the device. Keep the former account's selections for its next sign-in.
		db.update(voiceAlertDevices)
			.set({ deviceToken: null })
			.where(and(eq(voiceAlertDevices.deviceId, input.deviceId), ne(voiceAlertDevices.userId, ctx.userId)))
			.run();
	}),
	set: rateLimitedProcedure(protectedProcedure, { maxRequests: 15, windowMs: 60_000, logLabel: 'voiceAlerts' })
		.input(
			device.extend({
				registration: z
					.object({
						channelIds: z.array(z.number().int().positive()).min(1).max(100),
						deviceToken: z
							.string()
							.min(2)
							.max(512)
							.regex(/^(?:[0-9a-f]{2})+$/i)
							.toLowerCase(),
						refreshToken: z.string().min(1).max(256),
					})
					.nullable(),
			}),
		)
		.mutation(async ({ ctx, input: { deviceId, registration } }) => {
			const userId = ctx.userId;
			if (!registration) {
				db.delete(voiceAlertDevices)
					.where(and(eq(voiceAlertDevices.userId, userId), eq(voiceAlertDevices.deviceId, deviceId)))
					.run();
				return;
			}
			invariant(apns.isEnabled(), { code: 'PRECONDITION_FAILED', message: 'This server has not set up voice alerts.' });
			const tokenHash = await sha256(registration.refreshToken);
			await ctx.needsPermission(Permission.JOIN_VOICE_CHANNELS);
			const allowed = new Set(joinableChannels(ctx));
			const channelIds = [...new Set(registration.channelIds)];
			invariant(
				channelIds.every((id) => allowed.has(id)),
				{ code: 'FORBIDDEN', message: 'You cannot join one of these voice channels.' },
			);
			const registeredAt = Date.now();
			db.transaction((tx) => {
				const session = tx
					.select({ id: refreshTokens.id })
					.from(refreshTokens)
					.where(
						and(
							eq(refreshTokens.userId, userId),
							eq(refreshTokens.tokenHash, tokenHash),
							isNull(refreshTokens.revokedAt),
							gt(refreshTokens.expiresAt, registeredAt),
						),
					)
					.get();
				invariant(session, { code: 'UNAUTHORIZED', message: 'Sign in again to set up voice alerts.' });
				const { deviceToken } = registration;
				// An installation signing in as another account must not receive the old account's alerts.
				tx.update(voiceAlertDevices)
					.set({ deviceToken: null })
					.where(
						and(
							eq(voiceAlertDevices.deviceToken, deviceToken),
							or(ne(voiceAlertDevices.userId, userId), ne(voiceAlertDevices.deviceId, deviceId)),
						),
					)
					.run();
				const values = { deviceToken, refreshSessionId: session.id, channelIds, registeredAt };
				tx.insert(voiceAlertDevices)
					.values({ userId, deviceId, ...values })
					.onConflictDoUpdate({
						target: [voiceAlertDevices.userId, voiceAlertDevices.deviceId],
						set: values,
					})
					.run();
			});
		}),
});
