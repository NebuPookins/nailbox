import util from 'util';

import type {Application, Request, Response} from 'express';

import {DEFAULT_FOLLOW_UP_BUSINESS_DAYS} from '../../shared/follow_up.js';
import {getEmailGroupingRules} from '../domain/grouping_rules.js';
import {mailboxView, mailboxWindow, type Mailbox} from '../../shared/mailbox.js';
import {removeThreadFromBundle} from '../../../models/bundle.js';
import {
	normalizeGroupingRulesConfig,
	normalizeHideUntilDto,
	normalizeSenderRenderModeDto,
	normalizeTrustedImageSenderDto,
} from '../validation/contracts.js';
import {summarizeWithAnthropic, SummaryProviderError} from '../services/anthropic_summary_service.js';
import type {ThreadMessageDto} from '../types/thread.js';
import type {PersonDto} from '../../shared/types/thread.js';

/** How many rows each group on the main page shows. */
const MAX_ITEMS_PER_GROUP = 10;
/**
 * How many items of each group GET /api/mailbox sends: far more than are shown,
 * so the client can fill in rows as the user clears them.
 */
const MAILBOX_ITEMS_PER_GROUP = 200;
/** GET /api/mailbox also sends threads that will start to show this soon. */
const MAILBOX_LOOKAHEAD_MS = 7 * 24 * 60 * 60 * 1000;

export default function registerThreadRoutes(app: Application, dependencies: any): void {
	const {
		bundles,
		config,
		configRepository,
		hideUntils,
		lastRefresheds,
		logger,
		notifyThreadsChanged,
		threadRepository,
		threadService,
		summaryRepository,
		summarizeMessage = summarizeWithAnthropic,
	} = dependencies;

	function followUpBusinessDays(): number {
		return config.followUpReminder?.businessDays ?? DEFAULT_FOLLOW_UP_BUSINESS_DAYS;
	}

	/** The raw facts about every cached thread. */
	function readMailbox(): Promise<Mailbox> {
		return threadService.getMailbox({
			hideUntils,
			bundles: dependencies.bundles ? dependencies.bundles.listBundles() : [],
			groupingRules: getEmailGroupingRules(config),
			followUpBusinessDays: followUpBusinessDays(),
		});
	}

	app.post('/api/threads', async function(req: Request, res: Response) {
		try {
			const result = await threadService.saveThreadPayload({
				threadPayload: req.body,
				lastRefresheds,
			});
			if (result.body) {
				res.status(result.status).send(result.body);
				return;
			}
			res.sendStatus(result.status);
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.get('/api/threads', async function(req: Request, res: Response) {
		try {
			const formattedThreads = await threadService.getMostRelevantThreads({
				hideUntils,
				limit: 100,
				followUpBusinessDays: followUpBusinessDays(),
			});
			res.status(200).type('application/json').send(formattedThreads);
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.get('/api/email-grouping-rules', function(req: Request, res: Response) {
		try {
			const rules = getEmailGroupingRules(config);
			res.status(200).type('application/json').send(rules);
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.post('/api/email-grouping-rules', async function(req: Request, res: Response) {
		try {
			logger.info('Updating email grouping rules');
			config.emailGroupingRules = normalizeGroupingRulesConfig(req.body);
			await configRepository.saveConfig(config);
			res.sendStatus(200);
		} catch (error) {
			const err = error as Error & {code?: string};
			if (err.code === 'INVALID_CONTRACT') {
				res.status(400).send({humanErrorMessage: err.message});
				return;
			}
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.get('/api/sender-render-modes', function(req: Request, res: Response) {
		res.status(200).type('application/json').send(config.senderRenderModes ?? {});
	});

	app.put('/api/sender-render-modes', async function(req: Request, res: Response) {
		try {
			const {senderEmail, mode} = normalizeSenderRenderModeDto(req.body);
			logger.info(`Setting render mode for ${senderEmail} to ${mode}`);
			config.senderRenderModes = {...config.senderRenderModes, [senderEmail]: mode};
			await configRepository.saveConfig(config);
			res.status(200).type('application/json').send(config.senderRenderModes);
		} catch (error) {
			const err = error as Error & {code?: string};
			if (err.code === 'INVALID_CONTRACT') {
				res.status(400).send({humanErrorMessage: err.message});
				return;
			}
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.get('/api/trusted-image-senders', function(req: Request, res: Response) {
		res.status(200).type('application/json').send(config.trustedImageSenders ?? []);
	});

	app.put('/api/trusted-image-senders', async function(req: Request, res: Response) {
		try {
			const {senderEmail} = normalizeTrustedImageSenderDto(req.body);
			logger.info(`Always loading images from ${senderEmail}`);
			const existing = config.trustedImageSenders ?? [];
			if (!existing.includes(senderEmail)) {
				const trustedImageSenders = [...existing, senderEmail];
				await configRepository.saveConfig({...config, trustedImageSenders});
				config.trustedImageSenders = trustedImageSenders;
			}
			res.status(200).type('application/json').send(config.trustedImageSenders);
		} catch (error) {
			const err = error as Error & {code?: string};
			if (err.code === 'INVALID_CONTRACT') {
				res.status(400).send({humanErrorMessage: err.message});
				return;
			}
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.get('/api/mailbox', async function(req: Request, res: Response) {
		try {
			const now = Date.now();
			const window = mailboxWindow(await readMailbox(), now, {
				itemsPerGroup: MAILBOX_ITEMS_PER_GROUP,
				lookaheadMs: MAILBOX_LOOKAHEAD_MS,
			});
			res.status(200).type('application/json').send(window);
		} catch (error) {
			logger.error(`Failed to build the mailbox for GET /api/mailbox: ${util.inspect(error)}`);
			res.sendStatus(500);
		}
	});

	app.get('/api/threads/grouped', async function(req: Request, res: Response) {
		try {
			const mailbox = await readMailbox();
			res.status(200).type('application/json').send(mailboxView(mailbox, Date.now(), MAX_ITEMS_PER_GROUP));
		} catch (error) {
			logger.error(`Failed to group threads for GET /api/threads/grouped: ${util.inspect(error)}`);
			res.sendStatus(500);
		}
	});

	app.delete(/^\/api\/threads\/([a-z0-9]+)$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		logger.info(util.format('Receive request to delete thread %s.', threadId));
		try {
			const isSuccessful = await threadRepository.deleteThread(threadId);
			if (isSuccessful) {
				await removeThreadFromBundle(bundles, threadId);
				notifyThreadsChanged?.('thread-removed');
			}
			res.sendStatus(isSuccessful ? 200 : 500);
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.put(/^\/api\/threads\/([a-z0-9]+)\/hideUntil$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		let hideUntil;
		try {
			hideUntil = normalizeHideUntilDto(req.body);
			switch (hideUntil.type) {
				case 'timestamp': {
					logger.info(`Hiding thread ${threadId} until timestamp ${hideUntil.value}.`);
					await hideUntils.hideUntilTimestamp(threadId, hideUntil.value);
					break;
				}
				case 'when-i-have-time':
					logger.info(`Hiding thread ${threadId} until I have time.`);
					await hideUntils.hideUntilIHaveTime(threadId);
					break;
				default:
					logger.error(`Don't know how to handle hideUntil type: ${JSON.stringify(hideUntil)}`);
					res.status(400).send('Invalid hideUntil.type');
					return;
			}
			notifyThreadsChanged?.('thread-hidden');
			res.sendStatus(200);
		} catch (error) {
			const err = error as Error & {code?: string};
			if (err.code === 'INVALID_CONTRACT') {
				res.status(400).send({humanErrorMessage: err.message});
				return;
			}
			logger.error(util.format('Failed to save hideUntils: %j', error));
			res.sendStatus(500);
		}
	});

	app.get(/^\/api\/threads\/([a-z0-9]+)\/messages$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			const result = await threadService.getThreadMessages(threadId);
			const messages = await Promise.all((result.data.messages as ThreadMessageDto[]).map(async (message) => {
				const summary = summaryRepository ? await summaryRepository.readSummary(message.messageId) : null;
				return summary ? {...message, summary} : message;
			}));
			res.status(200).send({
				messages,
				inInbox: result.data.inInbox,
				replyMessageIds: result.data.replyMessageIds,
			});
		} catch (error) {
			const err = error as Error & {code?: string};
			if (err.code === 'ENOENT') {
				res.sendStatus(404);
				return;
			}
			logger.error(util.format('Failed to read thread data: %s', util.inspect(error)));
			res.sendStatus(500);
		}
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/messages\/([a-z0-9]+)\/summary$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		const messageId = req.params[1];
		if (!summaryRepository) {
			res.status(503).send({humanErrorMessage: 'Email summaries are unavailable.'});
			return;
		}
		try {
			const result = await threadService.getThreadMessage(threadId, messageId);
			if (result.status === 404 || !result.data) {
				res.sendStatus(404);
				return;
			}
			const sender = (result.data as ThreadMessageDto).from.filter((person: PersonDto | null): person is PersonDto => person !== null)
				.map((person: PersonDto) => person.email ? `${person.name} <${person.email}>` : person.name).join(', ') || 'Unknown sender';
			const summaryText = await summarizeMessage(config.anthropic ?? {}, {
				subject: result.thread.subject(),
				sender,
				body: result.data.body.plainText,
			});
			const summary = await summaryRepository.saveSummary({
				messageId,
				summary: summaryText,
				createdAt: new Date().toISOString(),
				model: config.anthropic?.model ?? 'claude-haiku-5-5',
			});
			res.status(200).type('application/json').send(summary);
		} catch (error) {
			if (error instanceof SummaryProviderError) {
				res.status(error.status).send({humanErrorMessage: error.message});
				return;
			}
			const err = error as NodeJS.ErrnoException;
			if (err.code === 'ENOENT') {
				res.sendStatus(404);
				return;
			}
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.get(/^\/api\/threads\/([a-z0-9]+)\/messages\/([a-z0-9]+)$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		const messageId = req.params[1];
		try {
			const result = await threadService.getThreadMessage(threadId, messageId);
			if (result.status === 404) {
				res.sendStatus(404);
				return;
			}
			res.status(200).send(result.data);
		} catch (error) {
			const err = error as Error & {code?: string};
			if (err.code === 'ENOENT') {
				res.sendStatus(404);
				return;
			}
			logger.error(util.format('Failed to read thread data: %s', util.inspect(error)));
			res.sendStatus(500);
		}
	});
}
