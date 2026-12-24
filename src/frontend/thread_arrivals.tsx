/**
 * Messages that arrive while their thread is open: noticing when they have been
 * on screen, and pointing the user to them.
 */
import React, { useEffect, useState } from 'react';
import { FOOTER_ID } from './messenger_shim.js';

const BUTTON_GAP_PX = 8;
/** Room the button takes at the bottom of the screen, where it would cover a message. */
const BUTTON_ROOM_PX = 40;
/** How much of a message's header must show. The header, so that a message taller than the screen qualifies. */
const HEADER_VISIBLE_RATIO = 0.25;

function messageElements(container: ParentNode, messageIds: ReadonlySet<string>): readonly HTMLElement[] {
	return [...container.querySelectorAll<HTMLElement>('[data-message-id]')]
		.filter((element) => messageIds.has(element.dataset['messageId'] ?? ''));
}

/** How much of the bottom of the window is covered: by the status footer, and by an on-screen keyboard. */
function coveredAtBottom(): number {
	const viewport = window.visualViewport;
	const keyboard = viewport === null ? 0 : Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height);
	return Math.round(keyboard + (document.getElementById(FOOTER_ID)?.offsetHeight ?? 0));
}

/**
 * Reports which of the unseen messages inside threadsRef have been on screen,
 * within the modal that scrolls them. Without IntersectionObserver none are
 * reported, so they stay unseen.
 */
export function useArrivalsOnScreen(unseenIds: ReadonlySet<string>, onVisible: (messageIds: readonly string[]) => void) {
	const [container, threadsRef] = useState<HTMLElement | null>(null);
	const [bottomInset, setBottomInset] = useState(0);
	useEffect(function() {
		if (container === null || unseenIds.size === 0) {
			return undefined;
		}
		if (typeof IntersectionObserver === 'undefined') {
			console.warn('IntersectionObserver is missing, so new messages stay unseen', { messageIds: [...unseenIds] });
		}
		let observer: IntersectionObserver | null = null;
		// Started afresh on any change to what is visible, as a new observer reports where things are now.
		function observe(): void {
			observer?.disconnect();
			observer = null;
			const covered = coveredAtBottom();
			setBottomInset(covered);
			if (container === null || typeof IntersectionObserver === 'undefined' || document.visibilityState !== 'visible') {
				return;
			}
			const next = new IntersectionObserver(function(entries) {
				if (document.visibilityState !== 'visible') {
					return;
				}
				const ids = entries
					.filter((entry) => entry.isIntersecting && entry.intersectionRatio >= HEADER_VISIBLE_RATIO)
					.flatMap((entry): string[] => {
						const id = entry.target.closest<HTMLElement>('[data-message-id]')?.dataset['messageId'];
						return id === undefined ? [] : [id];
					});
				if (ids.length > 0) {
					onVisible(ids);
				}
			}, {
				root: container.closest('.modal'),
				rootMargin: `0px 0px -${covered + BUTTON_ROOM_PX}px 0px`,
				threshold: HEADER_VISIBLE_RATIO,
			});
			messageElements(container, unseenIds).forEach(function(element) {
				next.observe(element.querySelector('.card-header') ?? element);
			});
			observer = next;
		}
		observe();
		document.addEventListener('visibilitychange', observe);
		window.visualViewport?.addEventListener('resize', observe);
		window.visualViewport?.addEventListener('scroll', observe);
		return function() {
			observer?.disconnect();
			document.removeEventListener('visibilitychange', observe);
			window.visualViewport?.removeEventListener('resize', observe);
			window.visualViewport?.removeEventListener('scroll', observe);
		};
	}, [container, unseenIds, onVisible]);
	return { threadsRef, bottomInset };
}

/** Floats over the viewer, so that appearing moves nothing, and doesn't take focus from the reply box. */
export function NewMessageButton({ messageId, bottomInset }: { messageId: string; bottomInset: number }) {
	return (
		<button
			type="button"
			className="btn btn-sm btn-primary rounded-pill shadow"
			style={{ position: 'fixed', left: '50%', transform: 'translateX(-50%)', bottom: bottomInset + BUTTON_GAP_PX + 'px', zIndex: 1 }}
			onMouseDown={function(event) { event.preventDefault(); }}
			onClick={function(event) {
				const modal = event.currentTarget.closest<HTMLElement>('.modal');
				// The button goes once the message is seen; don't let focus drop out of the modal with it.
				if (document.activeElement === event.currentTarget) {
					modal?.focus({ preventScroll: true });
				}
				if (modal !== null) {
					messageElements(modal, new Set([messageId]))[0]?.scrollIntoView({ block: 'start' });
				}
			}}
		>
			Show new message
		</button>
	);
}
