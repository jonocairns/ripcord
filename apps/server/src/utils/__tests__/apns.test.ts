import { expect, spyOn, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http2';
import jwt from 'jsonwebtoken';
import { logger } from '../../logger';
import { createApnsSender } from '../apns';

test('sends signed HTTP/2 alert requests and identifies an unregistered token', async () => {
	const requests: { path: string; headers: IncomingHttpHeaders; body: unknown }[] = [];
	const receiver = createServer((request, response) => {
		const path = request.url;
		let payload = '';
		request.setEncoding('utf8');
		request.on('data', (chunk: string) => {
			payload += chunk;
		});
		request.on('end', () => {
			requests.push({ path, headers: request.headers, body: JSON.parse(payload) });
			if (path.endsWith('/cafe')) {
				response.writeHead(403);
				response.end(JSON.stringify({ reason: 'InvalidProviderToken' }));
			} else {
				response.writeHead(path.endsWith('/dead') ? 410 : 200);
				response.end();
			}
		});
	});
	receiver.listen(0, '127.0.0.1');
	await once(receiver, 'listening');
	const warn = spyOn(logger, 'warn').mockImplementation(() => logger);
	try {
		const address = receiver.address();
		if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
		const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
		const send = createApnsSender({
			origin: `http://127.0.0.1:${address.port}`,
			teamId: 'TESTTEAM',
			keyId: 'TESTKEY',
			key: privateKey,
		});
		const now = Math.floor(Date.now() / 1_000);
		const body = { aps: { alert: { body: 'A room opened' } }, channelId: 9 };
		expect(
			await send([
				{ deviceToken: 'dead', body },
				{ deviceToken: 'beef', body },
				{ deviceToken: 'cafe', body },
			]),
		).toEqual(['dead']);
		expect(warn).toHaveBeenCalledWith('APNs rejected a voice alert (HTTP 403: InvalidProviderToken)');
		expect(requests.map(({ path }) => path)).toEqual(['/3/device/dead', '/3/device/beef', '/3/device/cafe']);
		for (const request of requests) {
			const bearer = request.headers.authorization;
			expect(bearer).toStartWith('bearer ');
			const verified = jwt.verify(bearer?.slice(7) ?? '', publicKey, {
				algorithms: ['ES256'],
				issuer: 'TESTTEAM',
				complete: true,
			});
			expect(verified.header.kid).toBe('TESTKEY');
			expect(request.headers['apns-topic']).toBe('io.github.jonocairns.ripcord');
			expect(request.headers['apns-push-type']).toBe('alert');
			expect(Number(request.headers['apns-expiration']) - now).toBeWithin(60, 63);
			expect(request.body).toEqual(body);
		}
	} finally {
		warn.mockRestore();
		receiver.close();
	}
});
