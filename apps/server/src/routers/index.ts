import { t } from '../utils/trpc';
import { categoriesRouter } from './categories';
import { channelsRouter } from './channels';
import { emojisRouter } from './emojis';
import { filesRouter } from './files';
import { invitesRouter } from './invites';
import { iptvRouter } from './iptv';
import { messagesRouter } from './messages';
import { othersRouter } from './others';
import { pluginsRouter } from './plugins';
import { rolesRouter } from './roles';
import { telemetryRouter } from './telemetry';
import { usersRouter } from './users';
import { voiceRouter } from './voice';
import { voiceAlertsRouter } from './voice-alerts';

const appRouter = t.router({
	others: othersRouter,
	messages: messagesRouter,
	users: usersRouter,
	channels: channelsRouter,
	files: filesRouter,
	emojis: emojisRouter,
	roles: rolesRouter,
	invites: invitesRouter,
	iptv: iptvRouter,
	voice: voiceRouter,
	voiceAlerts: voiceAlertsRouter,
	telemetry: telemetryRouter,
	categories: categoriesRouter,
	plugins: pluginsRouter,
});

type AppRouter = typeof appRouter;

export type { AppRouter };
export { appRouter };
