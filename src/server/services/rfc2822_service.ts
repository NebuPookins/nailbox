import util from 'util';

import {marked} from 'marked';
import hljs from 'highlight.js';
import {encode} from 'html-entities';
import MailComposer from 'nodemailer/lib/mail-composer';
import type Mail from 'nodemailer/lib/mailer';
import type MimeNode from 'nodemailer/lib/mime-node';

import {uniqBy} from '../../../helpers/arrays.js';
import {isHeaderNamed, type EmailAddress, type Message} from '../../../models/message.js';
import type {Thread} from '../../../models/thread.js';
import type {Logger} from '../../../helpers/logger.js';

// Email clients drop <style> blocks, so highlight.js's classes are turned into
// inline Solarized Dark styles.
const HLJS_CLASS_STYLES: ReadonlyMap<string, string> = new Map([
	['hljs-comment', 'color:#586e75'],
	['hljs-quote', 'color:#586e75'],
	['hljs-addition', 'color:#859900'],
	['hljs-keyword', 'color:#859900'],
	['hljs-selector-tag', 'color:#859900'],
	['hljs-doctag', 'color:#2aa198'],
	['hljs-literal', 'color:#2aa198'],
	['hljs-meta hljs-meta-string', 'color:#2aa198'],
	['hljs-number', 'color:#2aa198'],
	['hljs-regexp', 'color:#2aa198'],
	['hljs-string', 'color:#2aa198'],
	['hljs-name', 'color:#268bd2'],
	['hljs-section', 'color:#268bd2'],
	['hljs-selector-class', 'color:#268bd2'],
	['hljs-selector-id', 'color:#268bd2'],
	['hljs-title', 'color:#268bd2'],
	['hljs-attr', 'color:#b58900'],
	['hljs-attribute', 'color:#b58900'],
	['hljs-class hljs-title', 'color:#b58900'],
	['hljs-template-variable', 'color:#b58900'],
	['hljs-type', 'color:#b58900'],
	['hljs-variable', 'color:#b58900'],
	['hljs-bullet', 'color:#cb4b16'],
	['hljs-link', 'color:#cb4b16'],
	['hljs-meta', 'color:#cb4b16'],
	['hljs-meta hljs-keyword', 'color:#cb4b16'],
	['hljs-selector-attr', 'color:#cb4b16'],
	['hljs-selector-pseudo', 'color:#cb4b16'],
	['hljs-subst', 'color:#cb4b16'],
	['hljs-symbol', 'color:#cb4b16'],
	['hljs-built_in', 'color:#dc322f'],
	['hljs-deletion', 'color:#dc322f'],
	['hljs-formula', 'background:#073642'],
	['hljs-emphasis', 'font-style:italic'],
	['hljs-strong', 'font-weight:700'],
]);

const PRE_STYLE = 'background:#002b36; color:#839496';

// Adds the inline style to each highlight.js span that has a known class.
function inlineHighlightStyles(highlightedHtml: string): string {
	return highlightedHtml.replace(/<span class="([^"]*)">/g, (tag, className: string) => {
		const style = HLJS_CLASS_STYLES.get(className);
		return style ? `<span class="${className}" style="${style}">` : tag;
	});
}

// A fence's language tag is free text, and hljs.highlight throws on names it
// doesn't know, so anything unrecognized falls back to auto-detection.
function renderHighlightedCode(code: string, lang: string): string {
	const highlighted = hljs.getLanguage(lang) ?
		hljs.highlight(code, {language: lang, ignoreIllegals: true}).value :
		hljs.highlightAuto(code).value;
	return inlineHighlightStyles(highlighted);
}

marked.use({
	renderer: {
		code({text, lang}: {text: string; lang?: string}): string {
			const highlighted = renderHighlightedCode(text, lang ?? '');
			const langClass = lang ? ` class="language-${encode(lang)}"` : '';
			return `<pre style="${PRE_STYLE}"><code${langClass}>${highlighted}</code></pre>`;
		},
	},
});

async function markdownToHtml(bodyPlusSignature: string): Promise<string> {
	return marked.parse(bodyPlusSignature, {
		gfm: true,
		breaks: true,
	});
}

function normalizeEmailAddress(emailAddress: unknown): string {
	return typeof emailAddress === 'string' ? emailAddress.trim().toLowerCase() : '';
}

// True only when the message was sent by me to nobody but me: its From is me, it has at least
// one visible To/Cc address and all of them (and any Bcc) are mine. A message with a group-only
// To ("undisclosed-recipients:;") or Bcc'd recipients was not genuinely addressed to just me.
function isAddressedOnlyToMyself(message: Message, normalizedMyEmail: string): boolean {
	const addressesOf = (headerName: string) => message
		.emailAddresses(isHeaderNamed(headerName))
		.map((person) => normalizeEmailAddress(person.email));
	const from = addressesOf('From');
	const visibleRecipients = addressesOf('To').concat(addressesOf('Cc'));
	const hidden = addressesOf('Bcc');
	const isMe = (address: string) => address === normalizedMyEmail;
	return from.length === 1 && from.every(isMe) &&
		visibleRecipients.length > 0 && visibleRecipients.every(isMe) &&
		hidden.every(isMe);
}

// Structured, not "Name <email>" strings: nodemailer re-parses strings, so a
// display name with a comma, colon, quote or angle bracket (e.g. "Doe, Jane"
// or "Bob <work>") would be split, turned into a group or sent elsewhere.
type AddressWithEmail = EmailAddress & {email: string};

function toMailAddress({name, email}: AddressWithEmail): Mail.Address {
	return {name, address: email};
}

function hasEmail(person: EmailAddress | null): person is AddressWithEmail {
	return person != null && normalizeEmailAddress(person.email).length > 0;
}

function collectReplyRecipients({thread, replyMessage, myEmail}: {
	thread: Pick<Thread, 'senders' | 'recipients'>;
	replyMessage: Message;
	myEmail: string;
}): Mail.Address[] {
	const normalizedMyEmail = normalizeEmailAddress(myEmail);
	const participants = uniqBy(
		[...thread.senders(), ...thread.recipients(), replyMessage.replyTo()]
			.filter(hasEmail),
		(person) => normalizeEmailAddress(person.email)
	);
	const others = participants.filter((person) => normalizeEmailAddress(person.email) !== normalizedMyEmail);
	if (others.length > 0) {
		return others.map(toMailAddress);
	}
	// A message I genuinely sent only to myself (e.g. notifications my own scripts
	// send me) has no one else to reply to, so the reply goes back to me.
	return isAddressedOnlyToMyself(replyMessage, normalizedMyEmail) ? participants.map(toMailAddress) : [];
}

// Per RFC 5322 section 3.6.4, a reply's References is the parent's References
// (or, lacking that, its In-Reply-To) followed by the parent's Message-ID.
// Gmail and most clients need both headers to file the reply in its thread.
function replyThreadingHeaders(replyMessage: any): {inReplyTo?: string; references?: string[]} {
	const messageId: string | undefined = replyMessage.header('Message-ID')?.value;
	if (!messageId) {
		return {};
	}
	const parentReferences: string | undefined =
		(replyMessage.header('References') ?? replyMessage.header('In-Reply-To'))?.value;
	return {
		inReplyTo: messageId,
		references: parentReferences ? [parentReferences, messageId] : [messageId],
	};
}

function buildMail({thread, htmlizedMarkdown, bodyPlusSignature, myEmail, replyMessage}: {
	thread: Thread;
	htmlizedMarkdown: string;
	bodyPlusSignature: string;
	myEmail: string;
	replyMessage: Message;
}): MimeNode {
	const recipients = collectReplyRecipients({thread, replyMessage, myEmail});
	if (recipients.length === 0) {
		throw {
			status: 400,
			message: 'Could not determine recipients for reply: no recipients other than you are visible (was it sent with Bcc?).',
		};
	}
	return new MailComposer({
		from: myEmail,
		to: recipients,
		...replyThreadingHeaders(replyMessage),
		subject: thread.subject(),
		text: bodyPlusSignature,
		html: util.format(
			'<!DOCTYPE html><html><head><style type="test/css">blockquote {padding: 10px 20px;margin: 0 0 20px; border-left: 5px solid #eee;}</style></head><body>%s</body></html>',
			htmlizedMarkdown
		),
	}).compile();
}

async function buildMimeMessage(mail: MimeNode, logger: Logger): Promise<Buffer> {
	try {
		return await mail.build();
	} catch (error) {
		logger.error(util.format('Failed to compose mail: %s', util.inspect(error)));
		throw {
			status: 500,
			message: '',
		};
	}
}

export function createRfc2822Service(dependencies: {
	threadRepository?: any;
} = {}) {
	const repository = dependencies.threadRepository;

	async function buildRfc2822Message({
		threadId,
		body,
		inReplyTo,
		myEmail,
		logger,
	}: {
		threadId: string;
		body: string;
		inReplyTo: string;
		myEmail: string;
		logger: Logger;
	}): Promise<string> {
		const bodyPlusSignature = `${body}\n\n---\nSent using [Nailbox](https://github.com/NebuPookins/nailbox/).`;
		const thread = await repository.readThread(threadId);
		const replyMessage = thread.message(inReplyTo);
		if (!replyMessage) {
			throw {
				status: 400,
				message: util.format('Could not find message %s in thread %s', inReplyTo, threadId),
			};
		}
		const htmlizedMarkdown = await markdownToHtml(bodyPlusSignature);
		const threadParticipants = thread.senders().concat(thread.recipients(), replyMessage.replyTo());
		if (threadParticipants.some((person: any) => person == null)) {
			logger.warn(`Got null receiver in ${util.inspect(threadParticipants)} from thread ${util.inspect(thread)}`);
		}
		const mail = buildMail({
			thread,
			htmlizedMarkdown,
			bodyPlusSignature,
			myEmail,
			replyMessage,
		});
		const mimeMessage = await buildMimeMessage(mail, logger);
		return mimeMessage.toString('base64url');
	}

	return {
		buildRfc2822Message,
	};
}
