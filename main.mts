import util from 'util';
import compression from 'compression';
import { createServer } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import {createLogger} from './helpers/logger.js';

import type { AppConfig } from './src/server/types/config.js';
import type { GmailApiRequestOptions } from './services/google_oauth.mjs';

const logger = createLogger({filename: 'main.mts', level: 'debug'});
import helpers_fileio from './helpers/fileio.js';

import threadModel from './models/thread.js';
import { Message } from './models/message.js';
import bundleModel from './models/bundle.js';
import { createThreadRepository } from './src/server/repositories/thread_repository.js';
import { createThreadService } from './src/server/services/thread_service.js';
import { createRfc2822Service } from './src/server/services/rfc2822_service.js';
import hideUntilRepository from './src/server/repositories/hide_until_repository.js';
import lastRefreshedRepository from './src/server/repositories/last_refreshed_repository.js';
import {
	expireGoogleSignIn,
	getGoogleAuthStatus,
	gmailApiRequest,
	isGoogleOAuthConfigured,
} from './services/google_oauth.mjs';
import registerAuthRoutes from './src/server/routes/auth_routes.js';
import registerThreadActionRoutes from './src/server/routes/thread_action_routes.js';
import configRepository from './src/server/repositories/config_repository.js';
import registerSetupRoutes from './src/server/routes/setup_routes.js';
import registerThreadRoutes from './src/server/routes/thread_routes.js';
import registerBundleRoutes from './src/server/routes/bundle_routes.js';
import { createThreadUpdatesNotifier } from './src/server/services/thread_updates_notifier.js';
import { startGmailPoller } from './src/server/services/gmail_poller.js';
import { startReadTimeRecalculation } from './src/server/services/read_time_recalculation.js';
import { createReadTimeRecalculationRepository } from './src/server/repositories/read_time_recalculation_repository.js';
import { createGmailQuotaLimiter, gmailRequestCost } from './src/server/services/gmail_quota_limiter.js';
import { createGmailSyncer } from './src/server/services/gmail_sync_service.js';
import { createGmailSyncStateRepository } from './src/server/repositories/gmail_sync_state_repository.js';
import { createSummaryRepository } from './src/server/repositories/summary_repository.js';
import { loadFollowUpRepository } from './src/server/repositories/follow_up_repository.js';
import registerFollowUpRoutes from './src/server/routes/follow_up_routes.js';
import { startFollowUpReminderWatcher } from './src/server/services/follow_up_reminder_watcher.js';
import { DEFAULT_FOLLOW_UP_BUSINESS_DAYS } from './src/shared/follow_up.js';
import { parseRuntimeSettings, type RuntimeSettings } from './src/server/settings/runtime_settings.js';
import { createRequestGuardMiddleware, guardUpgrade } from './src/server/security/request_guard.js';
import { createAccountGuard } from './src/server/security/account_guard.js';
import { createShutdownHandler } from './src/server/services/shutdown.js';
import { GOOGLE_AUTH_MISCONFIGURED_CODE, GOOGLE_REAUTH_REQUIRED_CODE } from './src/shared/api_error_codes.js';

const DEFAULT_CONFIG: {port: number} = {
	port: 3000,
};

function readConfigWithDefault(config: AppConfig, strFieldName: keyof typeof DEFAULT_CONFIG): number {
	return config[strFieldName] ?? DEFAULT_CONFIG[strFieldName];
}

function saveConfig(): Promise<AppConfig> {
	return configRepository.saveConfig(config);
}

function makeGoogleAuthErrorResponse(res: Response, code: string, message: string, status = 401): void {
	res.status(status).send({code, message});
}

type GmailRequest = (options: GmailApiRequestOptions) => Promise<unknown>;

// Every Gmail call goes through one limiter so all traffic together stays
// under the per-user quota.
const gmailQuotaLimiter = createGmailQuotaLimiter();

async function requestGmail(options: GmailApiRequestOptions): Promise<unknown> {
	await gmailQuotaLimiter.acquire(gmailRequestCost(options));
	const gmailResult = await gmailApiRequest(config, options);
	if (gmailResult.didUpdateCredentials) {
		await saveConfig();
	}
	return gmailResult.data;
}

async function withGmailApi<T>(
	res: Response,
	fnCallback: (gmailRequest: GmailRequest) => Promise<T>,
): Promise<T | null> {
	if (!isGoogleOAuthConfigured(config)) {
		makeGoogleAuthErrorResponse(res, GOOGLE_AUTH_MISCONFIGURED_CODE, 'Google OAuth is not configured.', 503);
		return null;
	}
	const authStatus = getGoogleAuthStatus(config);
	if (!authStatus.connected) {
		makeGoogleAuthErrorResponse(res, GOOGLE_REAUTH_REQUIRED_CODE, 'Google authorization is required.');
		return null;
	}
	try {
		const result = await fnCallback(requestGmail);
		return result;
	} catch (error) {
		const err = error as Error & {code?: string; status?: number};
		if (err.code === GOOGLE_REAUTH_REQUIRED_CODE) {
			expireGoogleSignIn(config);
			await saveConfig();
			makeGoogleAuthErrorResponse(res, GOOGLE_REAUTH_REQUIRED_CODE, 'Google authorization expired or was revoked.');
			return null;
		}
		if (err.status === 401) {
			makeGoogleAuthErrorResponse(res, GOOGLE_REAUTH_REQUIRED_CODE, 'Google authorization failed.');
			return null;
		}
		throw error;
	}
}

async function withBackgroundGmailApi<T>(
	fnCallback: (gmailRequest: GmailRequest) => Promise<T>,
): Promise<T | null> {
	if (!isGoogleOAuthConfigured(config)) {
		return null;
	}
	const authStatus = getGoogleAuthStatus(config);
	if (!authStatus.connected) {
		return null;
	}
	try {
		const result = await fnCallback(requestGmail);
		return result;
	} catch (error) {
		const err = error as Error & {code?: string; status?: number};
		if (err.code === GOOGLE_REAUTH_REQUIRED_CODE || err.status === 401) {
			expireGoogleSignIn(config);
			await saveConfig();
			logger.warn('Google authorization expired for background Gmail polling.');
			return null;
		}
		throw error;
	}
}

function loadRuntimeSettingsOrExit(): RuntimeSettings {
	try {
		return parseRuntimeSettings(process.env);
	} catch (error) {
		logger.error(util.format('Refusing to start: %s', util.inspect(error)));
		return process.exit(1);
	}
}
const runtimeSettings = loadRuntimeSettingsOrExit();
logger.info(util.format(
	'Runtime settings: port override=%s, bind host=%s, allowed hosts=%s.',
	runtimeSettings.port ?? '(none)',
	runtimeSettings.bindHost ?? '(all interfaces)',
	[...runtimeSettings.allowedHosts].join(', '),
));

logger.info("Checking directory structure...");
await helpers_fileio.ensureDirectoryExists('data/threads');
await helpers_fileio.ensureDirectoryExists('data/summaries');
logger.info("Directory structure looks fine.");
const hideUntils = await hideUntilRepository.load();
const lastRefresheds = await lastRefreshedRepository.load();
const bundles = await bundleModel.load();
const config = await configRepository.readConfig();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const threadRepository = createThreadRepository({ threadModelModule: threadModel as any });
const summaryRepository = createSummaryRepository();
const followUps = await loadFollowUpRepository();
const threadService = createThreadService({ threadRepository, MessageClass: Message, bundles, followUps });
// Warms the thread summary index so the first page load doesn't pay for it.
threadRepository.listThreadSummaries().catch((error) => {
	logger.error(util.format('Failed to warm the thread summary cache: %s', util.inspect(error)));
});
const rfc2822Service = createRfc2822Service({ threadRepository });
const threadUpdatesNotifier = createThreadUpdatesNotifier({ logger });
// Shared by the background poller and the manual sync route: both resume from
// the same Gmail history checkpoint, and a sync already running is joined
// rather than started twice.
const gmailSyncer = createGmailSyncer({
	bundles,
	followUps,
	lastRefresheds,
	stateRepository: createGmailSyncStateRepository(),
	threadRepository,
	threadService,
});

const app = express();
// Behind Tailscale Serve (which connects from loopback) this makes req.protocol
// and req.secure reflect the browser's https. The request guard deliberately
// reads the raw Host header, never X-Forwarded-Host.
app.set('trust proxy', 'loopback');
// First, before static files and body parsing: reject DNS-rebinding and cross-site requests.
app.use(createRequestGuardMiddleware(runtimeSettings, logger));
// Before the static files and routes, so it covers both (WebSocket upgrades
// don't pass through here). A partial response (206) is left alone, as its
// Content-Range describes the uncompressed bytes.
app.use(compression({filter: (req, res) => res.statusCode !== 206 && compression.filter(req, res)}));
// Bundled assets have content hashes in their names (see
// scripts/build_frontend.mjs), so they never change.
const FINGERPRINTED_ASSET = /-[A-Z0-9]{8}\.[a-z0-9]+$/;
app.use('/public', express.static('public', {
	setHeaders(res, filePath) {
		if (FINGERPRINTED_ASSET.test(filePath)) {
			res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
		}
	},
}));
app.use(express.json({limit: '10mb'}));
app.use(express.urlencoded({limit: '10mb', parameterLimit: 10000, extended: true }));
app.use(function (req: Request, res: Response, next: NextFunction) {
	//Log each request.
	logger.info(util.format("%s %s => %s %s %s", new Date().toISOString(), req.ip, req.protocol, req.method, req.url));
	next();
});
app.use(createAccountGuard(() => getGoogleAuthStatus(config).emailAddress, logger));

const routeDependencies = {
	bundles,
	config,
	followUps,
	helpersFileio: helpers_fileio,
	hideUntils,
	lastRefresheds,
	logger,
	notifyThreadsChanged: (reason: string) => threadUpdatesNotifier.notifyThreadsChanged(reason),
	configRepository,
	saveConfig,
	rfc2822Service,
	gmailSyncer,
	threadRepository,
	threadService,
	summaryRepository,
	withGmailApi,
};

registerSetupRoutes(app, routeDependencies);
registerAuthRoutes(app, routeDependencies);
registerThreadRoutes(app, routeDependencies);
registerBundleRoutes(app, routeDependencies);
registerThreadActionRoutes(app, routeDependencies);
registerFollowUpRoutes(app, routeDependencies);

app.use(function(req: Request, res: Response) {
	logger.debug(util.format("Sent 404 in response to %s %s", req.method, req.url));
	res.sendStatus(404);
});

app.use(function(err: Error, req: Request, res: Response, _next: NextFunction) {
	logger.error(err.stack ?? String(err));
	res.sendStatus(500);
});

const server = createServer(app);
server.on('upgrade', function(request, socket) {
	if (!guardUpgrade(request, socket, runtimeSettings, logger)) {
		return;
	}
	if (threadUpdatesNotifier.handleUpgrade(request, socket)) {
		return;
	}
	socket.destroy();
});
const listenPort = runtimeSettings.port ?? readConfigWithDefault(config, 'port');
server.listen(listenPort, runtimeSettings.bindHost);
logger.info(util.format("Nailbox is running on %s:%d.", runtimeSettings.bindHost ?? '(all interfaces)', listenPort));

	const followUpWatcher = startFollowUpReminderWatcher({
	intervalMs: 60 * 1000,
	logger,
	notifyThreadsChanged: (reason: string) => threadUpdatesNotifier.notifyThreadsChanged(reason),
	listRaisedThreadIds: () => threadService.listRaisedThreadIds({
		followUpBusinessDays: config.followUpReminder?.businessDays ?? DEFAULT_FOLLOW_UP_BUSINESS_DAYS,
	}),
	});
	void followUpWatcher.check();
	const gmailPoller = startGmailPoller({
	intervalMs: 5 * 60 * 1000,
	logger,
	notifyThreadsChanged: (reason: string) => threadUpdatesNotifier.notifyThreadsChanged(reason),
	async pollGmail() {
		return withBackgroundGmailApi((gmailRequest) => gmailSyncer.sync(gmailRequest));
	},
});
const readTimeRecalculation = startReadTimeRecalculation({
	listThreadIds: async () => {
		// Lets the summary scan finish first, so the pass doesn't delay the first page load.
		await threadRepository.listThreadSummaries();
		return threadRepository.listThreadIds();
	},
	logger,
	notifyThreadsChanged: (reason: string) => threadUpdatesNotifier.notifyThreadsChanged(reason),
	recalculateReadTimes: threadService.recalculateReadTimes,
	stateRepository: createReadTimeRecalculationRepository(),
});

/*
 * Stop background work and new connections, close WebSockets, then wait for
 * in-flight requests and all queued writes. The second signal is an emergency
 * exit, and the grace period stays below Docker's default stop timeout.
 */
const shutDown = createShutdownHandler({
	logger,
	stopBackgroundWork: async () => {
		await Promise.all([gmailPoller.stop(), followUpWatcher.stop(), readTimeRecalculation.stop()]);
	},
	closeWebSockets: threadUpdatesNotifier.close,
	closeServer: () => new Promise<void>((resolve) => server.close(() => resolve())),
	waitForPendingWrites: async () => {
		await Promise.all([helpers_fileio.waitForPendingWrites(), threadRepository.waitForPendingWrites()]);
	},
	exit: (code = 0): never => process.exit(code),
});
process.on('SIGINT', () => {
	console.log("\n"); // Print a newline because Ctrl-C usually prints "^C".
	shutDown('SIGINT (Ctrl-C)');
});
// `docker stop` sends SIGTERM.
process.on('SIGTERM', () => shutDown('SIGTERM'));
