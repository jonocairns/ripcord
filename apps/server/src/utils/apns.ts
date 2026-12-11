import { createPrivateKey, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect, sensitiveHeaders } from 'node:http2';
import jwt from 'jsonwebtoken';
import { logger } from '../logger';

type ApnsConfig = { origin: string; teamId: string; keyId: string; key: KeyObject };
type Alert = { deviceToken: string; body: object };

const loadApnsConfig = (): ApnsConfig | undefined => {
	const { RIPCORD_APNS_TEAM_ID: teamId, RIPCORD_APNS_KEY_ID: keyId, RIPCORD_APNS_KEY_PATH: keyPath } = process.env;
	if (!teamId && !keyId && !keyPath) return;
	try {
		if (!teamId || !keyId || !keyPath) throw new Error();
		const key = createPrivateKey(readFileSync(keyPath));
		if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error();
		return {
			origin:
				process.env.RIPCORD_APNS_SANDBOX === '1' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com',
			teamId,
			keyId,
			key,
		};
	} catch {
		logger.warn('Voice alerts are disabled: configure a readable APNs signing key, key ID and team ID');
	}
};

export const createApnsSender = ({ origin, teamId, keyId, key }: ApnsConfig) => {
	let authorization: { value: string; refreshAt: number } | undefined;
	return async (alerts: Alert[]) => {
		if (!alerts.length) return [];
		const now = Date.now();
		if (!authorization || now >= authorization.refreshAt) {
			const token = jwt.sign({}, key, { algorithm: 'ES256', issuer: teamId, keyid: keyId });
			authorization = { value: `bearer ${token}`, refreshAt: now + 45 * 60_000 };
		}
		const bearer = authorization.value;
		const connection = connect(origin);
		connection.on('error', () => {}); // Individual requests report transport failure without logging request headers.
		const timeout = setTimeout(() => connection.destroy(), 5_000);
		const invalidTokens: string[] = [];
		try {
			// APNs allows only one stream on a new token-authenticated connection until it validates the JWT.
			for (const { deviceToken, body } of alerts) {
				const { status, responseBody } = await new Promise<{ status?: number; responseBody: string }>(
					(resolve, reject) => {
						const request = connection.request({
							':method': 'POST',
							':path': `/3/device/${deviceToken}`,
							authorization: bearer,
							'apns-topic': 'io.github.jonocairns.ripcord',
							'apns-push-type': 'alert',
							'apns-expiration': Math.floor(now / 1_000) + 60,
							'content-type': 'application/json',
							[sensitiveHeaders]: ['authorization', ':path'],
						});
						let status: number | undefined;
						let responseBody = '';
						request.on('response', (headers) => {
							status = headers[':status'];
						});
						request.once('error', reject);
						request.once('close', () => resolve({ status, responseBody }));
						request.setEncoding('utf8');
						request.on('data', (chunk: string) => {
							responseBody = (responseBody + chunk).slice(0, 512);
						});
						request.end(JSON.stringify(body));
					},
				);
				if (status === 410) invalidTokens.push(deviceToken);
				else if (status !== 200) {
					let reason: unknown;
					try {
						reason = JSON.parse(responseBody).reason;
					} catch {
						// An incomplete or absent response still has its status logged.
					}
					const detail = typeof reason === 'string' && /^[A-Za-z]{1,64}$/.test(reason) ? `: ${reason}` : '';
					logger.warn(`APNs rejected a voice alert (HTTP ${status ?? 'no response'}${detail})`);
				}
				if (connection.destroyed || status === undefined || status === 403) break;
			}
		} finally {
			clearTimeout(timeout);
			connection.close();
		}
		return invalidTokens;
	};
};

const config = loadApnsConfig();
const send = config && createApnsSender(config);

export const apns = {
	isEnabled: () => send !== undefined,
	send: (alerts: Alert[]) => send?.(alerts) ?? Promise.resolve([]),
};
