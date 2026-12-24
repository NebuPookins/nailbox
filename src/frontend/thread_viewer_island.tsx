import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { firstUnseenId, inReplyToOf, markVisible, offersNotARealReply, replyStartedAgainst, seenOf, updatedView, type ShownThread, type ViewerMessage } from './thread_view_update.js';
import type { ThreadDataResponse } from './api.js';
import type { PersonDto } from '../shared/types/thread.js';
import type { EmailSummaryDto } from '../server/types/email_summary.js';
import type { ThreadOpenPayload } from './thread_grouping.js';
import type { SeenThread } from './seen_thread.js';
import { NewMessageButton, useArrivalsOnScreen } from './thread_arrivals.js';
import { AddSenderRuleButton } from './add_sender_rule_button.js';
import { formatFileSize, formatPrettyTimestamp } from './display_format.js';
import { formatPerson } from './person_presenter.js';
import {
	buildEmailSrcdoc,
	buildReaderSrcdoc,
	EMAIL_FRAME_SANDBOX,
	mayReferenceRemoteContent,
	type RemoteContent,
} from './email_srcdoc.js';
import { forwardKeydownToParent, observeContentHeight, whenFrameDocumentReady } from './iframe_autosize.js';
import { ensureReadableContrast } from './email_contrast.js';
import { linkifySegments } from './linkify.js';
import { parseWithReadability } from './readability_parser.js';
import { readerViewFor } from './reader_view.js';
import { remoteContentFor as remoteContentForMessage, senderToTrustFor } from './image_trust.js';
import { RENDER_MODES, type RenderMode, type SenderRenderModes, type TrustedImageSenders } from '../server/types/config.js';
import { pickRenderMode, renderModeFor, withPicks, type SenderModePick } from './render_mode.js';


interface ThreadViewerState {
	threadId: string | null;
	subject: string;
	senders: PersonDto[];
	receivers: PersonDto[];
	loadingText: string;
	isLoading: boolean;
	messages: readonly ViewerMessage[];
	unseenIds: ReadonlySet<string>;
	deletedCount: number;
	replyText: string;
	/** The message the reply was started against; null while there is no reply text. */
	replyStartedAgainst: string | null;
	/** Saved render mode per sender; null until first loaded. Kept across threads. */
	senderRenderModes: SenderRenderModes | null;
	/** Modes picked for messages that have no sender to remember them by. */
	messageRenderModes: Readonly<Record<string, RenderMode>>;
	/** Senders whose remote images always load (when verified); kept across threads. */
	trustedImageSenders: TrustedImageSenders;
	/** Messages whose remote images the user chose to load. */
	remoteContentAllowedFor: ReadonlySet<string>;
	summarizingMessageIds: ReadonlySet<string>;
	/** Whether the thread is in the Gmail inbox; Done, Delete, Label and Spam are only offered then. */
	inInbox: boolean;
	/** Replies to my latest message; "Not a real reply" is offered while there are any. */
	replyMessageIds: readonly string[];
}

/** The state with no thread shown, keeping only what outlives a thread. */
function emptyThreadState({ senderRenderModes, trustedImageSenders }: Pick<ThreadViewerState, 'senderRenderModes' | 'trustedImageSenders'>): ThreadViewerState {
	return {
		threadId: null,
		subject: '',
		senders: [],
		receivers: [],
		loadingText: '',
		isLoading: false,
		messages: [],
		unseenIds: new Set(),
		deletedCount: 0,
		replyText: '',
		replyStartedAgainst: null,
		senderRenderModes,
		messageRenderModes: {},
		trustedImageSenders,
		remoteContentAllowedFor: new Set(),
		summarizingMessageIds: new Set(),
		inInbox: true,
		replyMessageIds: [],
	};
}

function pluralize(n: number, singular: string, plural: string): string {
	return n === 1 ? singular : plural;
}

interface PeopleListProps {
	people: Array<PersonDto | null> | undefined;
	onAddSenderRule?: (senderEmail: string) => void;
}

/** Keeps only the people there is something to show for. */
function displayablePeople(people: Array<PersonDto | null> | undefined): PersonDto[] {
	return (people || []).filter(function(person): person is PersonDto {
		return Boolean(person && (person.name || person.email));
	});
}

/**
 * Renders people as `Name (email)`, optionally with a button that turns each
 * address into an email grouping rule. People with neither a name nor an email
 * are skipped.
 */
function PeopleList({ people, onAddSenderRule }: PeopleListProps) {
	const displayable = displayablePeople(people);
	if (displayable.length === 0) {
		return null;
	}
	return (
		<>
			{displayable.map(function(person, index) {
				return (
					<span className="person" key={index}>
						{index > 0 ? ', ' : ''}
						{formatPerson(person)}
						{onAddSenderRule ? (
							<AddSenderRuleButton person={person} onAddSenderRule={onAddSenderRule} />
						) : null}
					</span>
				);
			})}
		</>
	);
}

interface DeletedMessagesNoticeProps {
	num: number;
	threadId: string;
}

function DeletedMessagesNotice({ num, threadId }: DeletedMessagesNoticeProps) {
	const trashUrl = 'https://mail.google.com/mail/u/0/#trash/' + (threadId || '');
	const label = pluralize(num, 'message', 'messages');
	const pronoun = pluralize(num, 'it', 'them');
	return (
		<div className="card border-danger mb-3">
			<div className="card-header bg-danger-subtle text-danger-emphasis">{num} deleted {label}</div>
			<div className="card-body">
				This thread contains {num} deleted {label}.{' '}
				You can view {pronoun} at{' '}
				<a href={trashUrl} target="_blank" rel="noreferrer">{trashUrl}</a>.
			</div>
		</div>
	);
}

const RENDER_MODE_LABELS: Readonly<Record<RenderMode, string>> = {
	original: 'Original',
	reader: 'Reader',
	plain: 'Plain',
};

const MIN_FRAME_HEIGHT_PX = 24;

interface SandboxedFrameProps {
	srcdoc: string;
	title: string;
}

/** Shows an HTML document in a script-less sandboxed iframe that grows to fit its content. */
function SandboxedFrame({ srcdoc, title }: SandboxedFrameProps) {
	const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
	const [height, setHeight] = useState(MIN_FRAME_HEIGHT_PX);
	// The last document we attached to, so a changed srcdoc waits for its replacement document.
	const observedDocument = useRef<Document | null>(null);
	useEffect(function() {
		if (!frame) {
			return undefined;
		}
		let stopObserving = function() {};
		let stopForwarding = function() {};
		let stopContrastRepair = function() {};
		const cancelWaiting = whenFrameDocumentReady(
			frame,
			function(doc) { return doc !== observedDocument.current; },
			function(doc) {
				observedDocument.current = doc;
				stopObserving = observeContentHeight(frame, setHeight);
				stopForwarding = forwardKeydownToParent(frame);
				stopContrastRepair = ensureReadableContrast(doc);
			},
		);
		return function() {
			cancelWaiting();
			stopObserving();
			stopForwarding();
			stopContrastRepair();
		};
	}, [frame, srcdoc]);
	return (
		<iframe
			ref={setFrame}
			title={title}
			sandbox={EMAIL_FRAME_SANDBOX}
			srcDoc={srcdoc}
			style={{ width: '100%', height: height + 'px', border: 0, display: 'block' }}
		/>
	);
}

function PlainTextBody({ text }: { text: string }) {
	return (
		<pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'inherit', fontSize: 'inherit', background: 'none', border: 0, padding: 0 }}>
			{linkifySegments(text).map(function(segment, index) {
				return segment.kind === 'link'
					? <a key={index} href={segment.url} target="_blank" rel="noopener noreferrer">{segment.url}</a>
					: <React.Fragment key={index}>{segment.text}</React.Fragment>;
			})}
		</pre>
	);
}

interface RemoteImagesBarProps {
	onLoadImages: () => void;
	/** Present only when the sender is verified, so "always" is never offered for a possibly forged one. */
	onAlwaysLoadImages?: () => void;
}

/**
 * Wraps a click handler for a button that disappears once clicked. Removing the focused
 * button drops focus to <body>, outside the modal, so keyboard shortcuts (Delete, Escape)
 * would stop reaching the thread viewer. Hand focus back to the modal first.
 */
function keepingModalFocus(handler: () => void): (event: React.MouseEvent<HTMLButtonElement>) => void {
	return function(event) {
		event.currentTarget.closest<HTMLElement>('.modal')?.focus();
		handler();
	};
}

function RemoteImagesBar({ onLoadImages, onAlwaysLoadImages }: RemoteImagesBarProps) {
	return (
		<div className="small text-body-secondary" style={{ padding: '2px 8px', background: '#fcf8e3' }}>
			Remote images blocked &mdash;{' '}
			<button type="button" className="btn btn-link btn-sm" style={{ padding: 0 }} onClick={keepingModalFocus(onLoadImages)}>
				Load images
			</button>
			{onAlwaysLoadImages !== undefined && (
				<>
					{' '}&middot;{' '}
					<button type="button" className="btn btn-link btn-sm" style={{ padding: 0 }} onClick={keepingModalFocus(onAlwaysLoadImages)}>
						Always load images from this sender
					</button>
				</>
			)}
		</div>
	);
}

interface MessageBodyProps {
	message: ViewerMessage;
	mode: RenderMode;
	remoteContent: RemoteContent;
	onLoadImages: () => void;
	onAlwaysLoadImages: (senderKey: string) => void;
}

function MessageBody({ message, mode, remoteContent, onLoadImages, onAlwaysLoadImages }: MessageBodyProps) {
	const html = message.body.html;
	// Memoized because the whole thread re-renders on every keystroke in the reply box.
	const frame = useMemo(function() {
		return mode === 'plain' ? null : framedBodyFor(html, mode, remoteContent);
	}, [mode, html, remoteContent]);
	const trustKey = senderToTrustFor(message);
	if (frame === null) {
		return <PlainTextBody text={message.body.plainText} />;
	}
	return (
		<>
			{frame.readerUnavailable && (
				<div className="small text-body-secondary">Reader view unavailable for this message</div>
			)}
			{remoteContent === 'blocked' && frame.mayReferenceRemoteContent && (
				<RemoteImagesBar
					onLoadImages={onLoadImages}
					onAlwaysLoadImages={trustKey === undefined ? undefined : function() { onAlwaysLoadImages(trustKey); }}
				/>
			)}
			<SandboxedFrame srcdoc={frame.srcdoc} title={'Message from ' + formatSenderForTitle(message)} />
		</>
	);
}

interface FramedBody {
	srcdoc: string;
	mayReferenceRemoteContent: boolean;
	readerUnavailable: boolean;
}

function framedBodyFor(html: string, mode: Exclude<RenderMode, 'plain'>, remoteContent: RemoteContent): FramedBody {
	const origin = window.location.origin;
	const readerView = mode === 'reader' ? readerViewFor(html, parseWithReadability) : null;
	if (readerView !== null && readerView.kind === 'article') {
		return {
			srcdoc: buildReaderSrcdoc({ html: readerView.html, remoteContent, origin }),
			mayReferenceRemoteContent: mayReferenceRemoteContent(readerView.html),
			readerUnavailable: false,
		};
	}
	return {
		srcdoc: buildEmailSrcdoc({ html, remoteContent, origin }),
		mayReferenceRemoteContent: mayReferenceRemoteContent(html),
		readerUnavailable: readerView !== null,
	};
}

function formatSenderForTitle(message: ViewerMessage): string {
	const sender = message.from.find(function(person) { return person !== null; });
	return sender ? formatPerson(sender) : 'unknown sender';
}

interface RenderModeSwitchProps {
	mode: RenderMode;
	onChange: (mode: RenderMode) => void;
}

function RenderModeSwitch({ mode, onChange }: RenderModeSwitchProps) {
	return (
		<div className="btn-group btn-group-sm float-end" role="group" aria-label="Render mode">
			{RENDER_MODES.map(function(candidate) {
				return (
					<button
						key={candidate}
						type="button"
						className={'btn btn-outline-secondary' + (candidate === mode ? ' active' : '')}
						aria-pressed={candidate === mode}
						onClick={function() { onChange(candidate); }}
					>
						{RENDER_MODE_LABELS[candidate]}
					</button>
				);
			})}
		</div>
	);
}

interface MessagePanelProps {
	message: ViewerMessage;
	renderMode: RenderMode | null;
	remoteContent: RemoteContent;
	onAddSenderRule: (senderEmail: string) => void;
	onDownloadAttachment: (opts: { messageId: string; attachmentId: string; attachmentName: string }) => void;
	onRenderModeChange: (mode: RenderMode) => void;
	onLoadImages: () => void;
	onAlwaysLoadImages: (senderKey: string) => void;
	onSummarize: () => void;
	isSummarizing: boolean;
}

function MessagePanel({ message, renderMode, remoteContent, onAddSenderRule, onDownloadAttachment, onRenderModeChange, onLoadImages, onAlwaysLoadImages, onSummarize, isSummarizing }: MessagePanelProps) {
	return (
		<div className="message card mb-3" data-message-id={message.messageId}>
			<div className="card-header">
				<div className="row">
					<div className="col-6">
						<strong>From</strong>{' '}
						<PeopleList people={message.from} onAddSenderRule={onAddSenderRule} />
						{message.senderVerification === 'unverified' && (
							<>{' '}<span className="bi bi-exclamation-triangle-fill text-warning" title="Gmail couldn't verify this sender" aria-label="Sender not verified" /></>
						)}
						{displayablePeople(message.to).length > 0
							? <>{' '}<strong>To</strong>{' '}<PeopleList people={message.to} /></>
							: null}
					</div>
					<div className="col-2">{formatPrettyTimestamp(message.date)}</div>
					<div className="col-4">
						{message.wordcount} words: {message.duration || ''}
						{renderMode !== null && <RenderModeSwitch mode={renderMode} onChange={onRenderModeChange} />}
					</div>
				</div>
			</div>
			<div className="card-body">
				<div className="ai-summary bg-body-tertiary border rounded p-2 mb-3">
					{message.summary ? <><strong>Email summary</strong><div>{message.summary.summary}</div></> : <span className="text-body-secondary">No AI summary yet.</span>}
					<div>
						<button type="button" className="btn btn-link btn-sm" onClick={onSummarize} disabled={isSummarizing} style={{paddingLeft: 0}}>
							{isSummarizing ? 'Summarizing…' : message.summary ? 'Regenerate summary' : 'Summarize with AI'}
						</button>
					</div>
				</div>
				<div className="row">
					<div className="col-12 message-body">
						{renderMode !== null && (
							<MessageBody message={message} mode={renderMode} remoteContent={remoteContent} onLoadImages={onLoadImages} onAlwaysLoadImages={onAlwaysLoadImages} />
						)}
					</div>
				</div>
			</div>
			<div className="card-footer">
				<div className="row">
					<div className="col-12 message-body">
						{(message.attachments || []).map(function(att) {
							return (
								<button
									key={att.attachmentId}
									className="btn btn-outline-secondary dl-attachment"
									onClick={function() {
										onDownloadAttachment({
											messageId: message.messageId,
											attachmentId: att.attachmentId,
											attachmentName: att.filename,
										});
									}}
								>
									<span className="bi bi-file-earmark-fill" aria-hidden="true"></span>
									{att.filename} {formatFileSize(att.size)}
								</button>
							);
						})}
					</div>
				</div>
			</div>
		</div>
	);
}

interface ThreadIdLabelProps {
	threadId: string | null;
}

/** The thread's ID as small muted text, selectable and copied to the clipboard on click. */
function ThreadIdLabel({ threadId }: ThreadIdLabelProps) {
	if (!threadId) {
		return null;
	}
	return (
		<span
			className="thread-id me-auto"
			title="Click to copy thread ID"
			style={{ color: '#999', fontFamily: 'monospace', fontSize: '11px', lineHeight: '30px', cursor: 'copy', userSelect: 'text' }}
			onClick={function() {
				// Best-effort: the clipboard API is missing in insecure contexts and can reject.
				navigator.clipboard?.writeText(threadId).catch(function() {});
			}}
		>
			{threadId}
		</span>
	);
}

interface ThreadViewerAppProps {
	subject: string;
	senders: PersonDto[];
	receivers: PersonDto[];
	loadingText: string;
	isLoading: boolean;
	messages: readonly ViewerMessage[];
	deletedCount: number;
	replyText: string;
	inReplyTo: string | null;
	threadId: string | null;
	renderModeFor: (message: ViewerMessage) => RenderMode | null;
	remoteContentFor: (message: ViewerMessage) => RemoteContent;
	onRenderModeChange: (message: ViewerMessage, mode: RenderMode) => void;
	onLoadImages: (message: ViewerMessage) => void;
	onAlwaysLoadImages: (senderKey: string) => void;
	onAddSenderRule: (senderEmail: string) => void;
	onReplyTextChange: (text: string) => void;
	isReplySending: boolean;
	onReplyAll: (body: string, inReplyTo: string | null) => void;
	onDownloadAttachment: (opts: { messageId: string; attachmentId: string; attachmentName: string }) => void;
	onDelete: () => void;
	onArchive: () => void;
	onMarkSpam: () => void;
	inInbox: boolean;
	showNotARealReply: boolean;
	unseenIds: ReadonlySet<string>;
	firstUnseenId: string | null;
	onMessagesVisible: (messageIds: readonly string[]) => void;
	onNotARealReply: () => void;
	onOpenLaterPicker: () => void;
	onOpenLabelPicker: () => void;
	onViewOnGmail: () => void;
	onClose: () => void;
	onSummarizeMessage: (messageId: string) => void;
	isSummarizing: (messageId: string) => boolean;
}

function ThreadViewerApp({
	subject,
	senders,
	receivers,
	loadingText,
	isLoading,
	messages,
	deletedCount,
	replyText,
	inReplyTo,
	threadId,
	renderModeFor,
	remoteContentFor,
	onRenderModeChange,
	onLoadImages,
	onAlwaysLoadImages,
	onAddSenderRule,
	onReplyTextChange,
	isReplySending,
	onReplyAll,
	onDownloadAttachment,
	onDelete,
	onArchive,
	onMarkSpam,
	inInbox,
	showNotARealReply,
	unseenIds,
	firstUnseenId,
	onMessagesVisible,
	onNotARealReply,
	onOpenLaterPicker,
	onOpenLabelPicker,
	onViewOnGmail,
	onClose,
	onSummarizeMessage,
	isSummarizing,
}: ThreadViewerAppProps) {
	const { threadsRef, bottomInset } = useArrivalsOnScreen(unseenIds, onMessagesVisible);
	return (
		<>
			<div className="modal-header align-items-start">
				<div>
					<h4 className="modal-title">{subject}</h4>
					<strong>Senders&nbsp;</strong>
					<span className="senders">
						<PeopleList people={senders} onAddSenderRule={onAddSenderRule} />
					</span>
					{' '}
					<strong>Receivers&nbsp;</strong>
					<span className="receivers">
						<PeopleList people={receivers} />
					</span>
				</div>
				<button type="button" className="btn-close" onClick={onClose} aria-label="Close" />
			</div>
			<div className="modal-body">
				{isLoading && (
					<div className="loading-img">
						<img
							className="spin img-fluid d-block mx-auto"
							src="https://upload.wikimedia.org/wikipedia/commons/thumb/0/0c/Vector_Loading.svg/1024px-Vector_Loading.svg.png"
							width="100px"
							height="100px"
							alt="Loading"
						/>
					</div>
				)}
				<div className="threads" ref={threadsRef}>
					{!isLoading && loadingText && messages.length === 0 && deletedCount === 0 && (
						<div>{loadingText}</div>
					)}
					{deletedCount > 0 && (
						<DeletedMessagesNotice num={deletedCount} threadId={threadId ?? ''} />
					)}
					{messages.map(function(message, i) {
						return (
							<MessagePanel
								key={message.messageId || i}
								message={message}
								renderMode={renderModeFor(message)}
								remoteContent={remoteContentFor(message)}
								onAddSenderRule={onAddSenderRule}
								onDownloadAttachment={onDownloadAttachment}
								onRenderModeChange={function(mode) { onRenderModeChange(message, mode); }}
								onLoadImages={function() { onLoadImages(message); }}
								onAlwaysLoadImages={onAlwaysLoadImages}
								onSummarize={function() { onSummarizeMessage(message.messageId); }}
								isSummarizing={isSummarizing(message.messageId)}
							/>
						);
					})}
				</div>
				<div className="reply">
					<textarea
						rows={3}
						placeholder="Type reply here"
						className="form-control"
						value={replyText}
						onChange={function(e) { onReplyTextChange(e.target.value); }}
					/>
					<button
						className="btn btn-primary reply-all"
						disabled={isReplySending}
						onClick={function() { onReplyAll(replyText, inReplyTo); }}
					>
						Reply all
					</button>
				</div>
			</div>
			{firstUnseenId !== null && <NewMessageButton messageId={firstUnseenId} bottomInset={bottomInset} />}
			<div className="modal-footer">
				<ThreadIdLabel threadId={threadId} />
				{showNotARealReply ? (
					<button className="btn btn-sm btn-outline-warning not-a-real-reply" title="Not a real reply (e.g. an autoreply): keep waiting for a reply" onClick={onNotARealReply}>
						<span className="bi bi-hourglass-split"></span> Not a real reply
					</button>
				) : null}
				{inInbox ? (
					<>
						<button className="btn btn-sm btn-success archive-thread" title="Done" onClick={onArchive}>
							<span className="bi bi-check-lg"></span>
						</button>
						<button className="btn btn-sm btn-danger delete" title="Delete" onClick={onDelete}>
							<span className="bi bi-x-lg"></span>
						</button>
					</>
				) : null}
				<button className="btn btn-sm btn-warning later" title="Later" onClick={onOpenLaterPicker}>
					<span className="bi bi-clock"></span>
				</button>
				{inInbox ? (
					<>
						<button className="btn btn-sm btn-primary label-thread" title="Label" onClick={onOpenLabelPicker}>
							<span className="bi bi-list-ul"></span>
						</button>
						<button className="btn btn-sm btn-info mark-spam" title="Report spam" onClick={onMarkSpam}>
							<span className="bi bi-slash-circle"></span>
						</button>
					</>
				) : null}
				<button className="btn btn-sm btn-outline-secondary view-on-gmail" title="View on Gmail" onClick={onViewOnGmail}>
					<span className="bi bi-three-dots"></span>
				</button>
				<button className="btn btn-outline-secondary" type="button" onClick={onClose}>Close</button>
			</div>
		</>
	);
}

type ThreadSummaryInput = Partial<ThreadOpenPayload>;

interface ReplyAllOpts {
	body: string;
	threadId: string | null;
	inReplyTo: string | null;
	emailAddress: string | null;
	clearReply: () => void;
	hideModal: () => void;
}

/** Identifies the open thread and lets an action close the viewer when it succeeds. */
interface ThreadModalOpts {
	threadId: string | null;
	hideModal: () => void;
}

interface NotARealReplyOpts extends SeenThreadModalOpts {
	/** The replies the viewer showed, which are to stop counting. */
	replyMessageIds: readonly string[];
}

/** For an action that takes the open thread out of sight. */
interface SeenThreadModalOpts extends ThreadModalOpts {
	/** What the viewer shows of the thread; null until it shows a message. */
	seen: SeenThread | null;
}

interface LaterPickerOpts {
	seen: SeenThread | null;
	threadId: string | null;
	subject: string;
	hideModal: () => void;
}

interface LabelPickerOpts {
	seen: SeenThread | null;
	threadId: string | null;
	subject: string;
	hideThreadViewer: () => void;
}

interface ViewOnGmailOpts {
	threadId: string | null;
}

interface DownloadAttachmentOpts {
	messageId: string;
	attachmentId: string;
	attachmentName: string;
}

interface MountThreadViewerIslandDeps {
	container: Element;
	showModal: () => void;
	hideModal: () => void;
	getEmailAddress: () => string | null;
	reportError: (error: Error) => void;
	onAddSenderRule: (senderEmail: string) => void;
	onReplyAll: (opts: ReplyAllOpts) => Promise<void>;
	onDownloadAttachment: (opts: DownloadAttachmentOpts) => Promise<void>;
	onDeleteThread: (opts: SeenThreadModalOpts) => Promise<void>;
	onArchiveThread: (opts: SeenThreadModalOpts) => Promise<void>;
	onMarkThreadAsSpam: (opts: SeenThreadModalOpts) => Promise<void>;
	onNotARealReply: (opts: NotARealReplyOpts) => Promise<void>;
	onOpenLaterPicker: (opts: LaterPickerOpts) => void;
	onOpenLabelPicker: (opts: LabelPickerOpts) => void;
	onViewOnGmail: (opts: ViewOnGmailOpts) => void;
	loadSenderRenderModes: () => Promise<SenderRenderModes>;
	saveSenderRenderMode: (senderEmail: string, mode: RenderMode) => Promise<void>;
	loadTrustedImageSenders: () => Promise<TrustedImageSenders>;
	saveTrustedImageSender: (senderEmail: string) => Promise<void>;
	summarizeMessage: (threadId: string, messageId: string) => Promise<EmailSummaryDto>;
	/** Says so and returns true if nothing can be changed for being offline. */
	refuseWhileOffline: () => boolean;
	isOffline: () => boolean;
}

export interface ThreadViewerAdapter {
	showThread: (shown: ShownThread) => void;
	applyThreadData: (data: ThreadDataResponse) => void;
	getCurrentThreadId: () => string | null;
	hideLoading: () => void;
	inInbox: boolean | undefined;
	receivers: PersonDto[] | undefined;
	senders: PersonDto[] | undefined;
	setReceivers: (people: PersonDto[]) => void;
	setSenders: (people: PersonDto[]) => void;
	setThreadId: (threadId: string) => void;
	setThreadsLoadingText: (text: string) => void;
	setTitle: (subject: string) => void;
	showLoading: () => void;
	showModal: () => void;
	snippet: string | undefined;
	subject: string | undefined;
	threadId: string | undefined;
}

export function mountThreadViewerIsland({
	container,
	showModal,
	hideModal,
	getEmailAddress,
	reportError,
	onAddSenderRule,
	onReplyAll,
	onDownloadAttachment,
	onDeleteThread,
	onArchiveThread,
	onMarkThreadAsSpam,
	onNotARealReply,
	onOpenLaterPicker,
	onOpenLabelPicker,
	onViewOnGmail,
	loadSenderRenderModes,
	saveSenderRenderMode,
	loadTrustedImageSenders,
	saveTrustedImageSender,
	summarizeMessage,
	refuseWhileOffline,
	isOffline,
}: MountThreadViewerIslandDeps) {
	const root = createRoot(container);

	// True while a reply is being sent, so Reply all can't be triggered twice.
	let replySending = false;
	// So that a load doesn't undo what was picked after it was asked for.
	let renderModePicks: readonly SenderModePick[] = [];
	let state: ThreadViewerState = emptyThreadState({ senderRenderModes: null, trustedImageSenders: [] });

	function seen(): SeenThread | null {
		return seenOf(state);
	}

	// Declared once, so that the observing of arrivals isn't restarted by every render.
	function onMessagesVisible(messageIds: readonly string[]): void {
		const next = markVisible(state, messageIds);
		if (next !== state) {
			state = next;
			render();
		}
	}

	function render() {
		root.render(
			<ThreadViewerApp
				subject={state.subject}
				senders={state.senders}
				receivers={state.receivers}
				loadingText={state.loadingText}
				isLoading={state.isLoading}
				messages={state.messages}
				deletedCount={state.deletedCount}
				replyText={state.replyText}
				inReplyTo={inReplyToOf(state, state.replyStartedAgainst)}
				threadId={state.threadId}
				renderModeFor={function(message) {
					const override = state.messageRenderModes[message.messageId];
					if (override !== undefined) {
						return override;
					}
					return state.senderRenderModes === null ? null : renderModeFor(state.senderRenderModes, message.from);
				}}
				remoteContentFor={function(message) {
					return remoteContentForMessage(state.trustedImageSenders, state.remoteContentAllowedFor, message);
				}}
				onRenderModeChange={function(message, mode) {
					const { toSave, ...choices } = pickRenderMode(
						{ senderModes: state.senderRenderModes, messageModes: state.messageRenderModes },
						state.messages, message, mode, isOffline(),
					);
					state.senderRenderModes = choices.senderModes;
					state.messageRenderModes = choices.messageModes;
					if (toSave !== null) {
						renderModePicks = [...renderModePicks, toSave];
						saveSenderRenderMode(toSave.senderKey, toSave.mode).catch(reportError);
					}
					render();
				}}
				onLoadImages={function(message) {
					state.remoteContentAllowedFor = new Set([...state.remoteContentAllowedFor, message.messageId]);
					render();
				}}
				onAlwaysLoadImages={function(senderKey) {
					if (refuseWhileOffline()) {
						return;
					}
					state.trustedImageSenders = [...state.trustedImageSenders, senderKey];
					saveTrustedImageSender(senderKey).catch(reportError);
					render();
				}}
				onSummarizeMessage={function(messageId) {
					if (state.threadId === null || refuseWhileOffline()) return;
					state.summarizingMessageIds = new Set([...state.summarizingMessageIds, messageId]);
					render();
					summarizeMessage(state.threadId, messageId).then(function(summary) {
						state.messages = state.messages.map((message) => message.messageId === messageId ? {...message, summary} : message);
					}).catch(reportError).finally(function() {
						state.summarizingMessageIds = new Set([...state.summarizingMessageIds].filter((id) => id !== messageId));
						render();
					});
				}}
				isSummarizing={function(messageId) { return state.summarizingMessageIds.has(messageId); }}
				onAddSenderRule={onAddSenderRule}
				onReplyTextChange={function(text) {
					state.replyStartedAgainst = replyStartedAgainst(state, state.replyStartedAgainst, text);
					state.replyText = text;
					render();
				}}
				isReplySending={replySending}
				onReplyAll={function(body, inReplyTo) {
					if (replySending) {
						return;
					}
					replySending = true;
					render();
					onReplyAll({
						body: body,
						threadId: state.threadId,
						inReplyTo: inReplyTo,
						emailAddress: getEmailAddress(),
						clearReply: function() {
							state.replyText = '';
							state.replyStartedAgainst = null;
							render();
						},
						hideModal: hideModal,
					}).catch(reportError).finally(function() {
						replySending = false;
						render();
					});
				}}
				onDownloadAttachment={function(opts) {
					onDownloadAttachment(opts).catch(reportError);
				}}
				onDelete={function() {
					onDeleteThread({
						threadId: state.threadId,
						seen: seen(),
						hideModal: hideModal,
					}).catch(reportError);
				}}
				onArchive={function() {
					onArchiveThread({
						threadId: state.threadId,
						seen: seen(),
						hideModal: hideModal,
					}).catch(reportError);
				}}
				onMarkSpam={function() {
					onMarkThreadAsSpam({
						threadId: state.threadId,
						seen: seen(),
						hideModal: hideModal,
					}).catch(reportError);
				}}
				inInbox={state.inInbox}
				showNotARealReply={offersNotARealReply(state)}
				unseenIds={state.unseenIds}
				firstUnseenId={firstUnseenId(state)}
				onMessagesVisible={onMessagesVisible}
				onNotARealReply={function() {
					onNotARealReply({
						threadId: state.threadId,
						// Offered only once all of these have been on screen.
						replyMessageIds: state.replyMessageIds,
						seen: seen(),
						hideModal: hideModal,
					}).catch(reportError);
				}}
				onOpenLaterPicker={function() {
					onOpenLaterPicker({
						threadId: state.threadId,
						seen: seen(),
						subject: state.subject,
						hideModal: hideModal,
					});
				}}
				onOpenLabelPicker={function() {
					onOpenLabelPicker({
						threadId: state.threadId,
						seen: seen(),
						subject: state.subject,
						hideThreadViewer: hideModal,
					});
				}}
				onViewOnGmail={function() {
					onViewOnGmail({ threadId: state.threadId });
				}}
				onClose={hideModal}
			/>
		);
	}

	render();

	// Merged, not assigned: the user may have trusted a sender while this was loading.
	function addTrustedImageSenders(senders: TrustedImageSenders): void {
		state.trustedImageSenders = [...new Set([...senders, ...state.trustedImageSenders])];
		render();
	}

	/** What was saved on the device, until the server has been asked. */
	function restoreSettings({ senderRenderModes, trustedImageSenders }: {
		senderRenderModes: SenderRenderModes | null;
		trustedImageSenders: TrustedImageSenders | null;
	}): void {
		state.senderRenderModes ??= senderRenderModes;
		addTrustedImageSenders(trustedImageSenders ?? []);
	}

	function loadRenderModes(): Promise<void> {
		const pickedBefore = renderModePicks.length;
		return loadSenderRenderModes().then(function(modes) {
			state.senderRenderModes = withPicks(modes, renderModePicks.slice(pickedBefore));
			render();
		});
	}

	// Failing to load the trusted senders just leaves images blocked.
	function reloadSettings(): void {
		loadTrustedImageSenders().then(addTrustedImageSenders).catch(reportError);
		loadRenderModes().catch(reportError);
	}

	function open(threadSummary: ThreadSummaryInput): ThreadViewerAdapter {
		state = {
			...emptyThreadState(state),
			subject: threadSummary.subject || '',
			senders: threadSummary.senders || [],
			receivers: threadSummary.receivers || [],
			loadingText: threadSummary.snippet || '',
			inInbox: threadSummary.inInbox ?? true,
		};
		render();
		// Loaded once; afterwards this island's own copy is kept current as modes are picked.
		if (state.senderRenderModes === null) {
			loadRenderModes().catch(function(error: Error) {
				state.senderRenderModes ??= {};
				render();
				reportError(error);
			});
		}
		return {
			showThread: function(shown) {
				state = { ...state, ...shown };
				render();
			},
			applyThreadData: function(data) {
				const next = updatedView(state, data);
				if (next !== state) {
					state = next;
					render();
				}
			},
			getCurrentThreadId: function() {
				return state.threadId;
			},
			hideLoading: function() {
				state.isLoading = false;
				render();
			},
			inInbox: threadSummary.inInbox,
			receivers: threadSummary.receivers,
			senders: threadSummary.senders,
			setReceivers: function(people) {
				state.receivers = people;
				render();
			},
			setSenders: function(people) {
				state.senders = people;
				render();
			},
			setThreadId: function(threadId) {
				state.threadId = threadId;
				render();
			},
			setThreadsLoadingText: function(text) {
				state.loadingText = text;
				render();
			},
			setTitle: function(subject) {
				state.subject = subject;
				render();
			},
			showLoading: function() {
				state.isLoading = true;
				render();
			},
			showModal: showModal,
			snippet: threadSummary.snippet,
			subject: threadSummary.subject,
			threadId: threadSummary.threadId,
		};
	}

	function getThreadId() {
		return state.threadId;
	}

	function isInInbox() {
		return state.inInbox;
	}

	function clear() {
		state = emptyThreadState(state);
		render();
	}

	return { open, getThreadId, getSeen: seen, isInInbox, clear, restoreSettings, reloadSettings };
}
