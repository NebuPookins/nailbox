/**
 * Just enough of a DOM for react-dom to mount an island and for a test to read
 * and click its buttons. Call installFakeDom() before importing the island.
 */
function node(document, nodeType, nodeName) {
	const self = {
		nodeType, nodeName, tagName: nodeName, ownerDocument: document, namespaceURI: 'http://www.w3.org/1999/xhtml',
		childNodes: [], parentNode: null, style: {}, attributes: {}, nodeValue: '',
		appendChild(child) { return self.insertBefore(child, null); },
		insertBefore(child, before) {
			child.parentNode?.removeChild(child);
			const at = before === null ? self.childNodes.length : self.childNodes.indexOf(before);
			self.childNodes.splice(at, 0, child);
			child.parentNode = self;
			return child;
		},
		removeChild(child) {
			self.childNodes.splice(self.childNodes.indexOf(child), 1);
			child.parentNode = null;
			return child;
		},
		setAttribute(name, value) { self.attributes[name] = String(value); },
		removeAttribute(name) { delete self.attributes[name]; },
		addEventListener() {},
		removeEventListener() {},
		get firstChild() { return self.childNodes[0] ?? null; },
		get textContent() { return nodeType === 3 ? self.nodeValue : self.childNodes.map((child) => child.textContent).join(''); },
		set textContent(value) {
			self.childNodes.splice(0);
			if (value !== '') {
				self.appendChild(document.createTextNode(value));
			}
		},
	};
	return self;
}

export function installFakeDom() {
	const document = {
		nodeType: 9,
		createElement: (name) => node(document, 1, name.toUpperCase()),
		createTextNode: (text) => Object.assign(node(document, 3, '#text'), { nodeValue: String(text) }),
		addEventListener() {},
		removeEventListener() {},
	};
	globalThis.window = { document, HTMLIFrameElement: class {} };
	globalThis.document = document;
	return document;
}

function descendants(element) {
	return element.childNodes.flatMap((child) => [child, ...descendants(child)]);
}

/** Each button under the element, with the props React gave it. */
export function buttons(element) {
	return descendants(element).filter((one) => one.nodeName === 'BUTTON').map((button) => {
		const propsKey = Object.keys(button).find((key) => key.startsWith('__reactProps'));
		return { text: button.textContent, ...button[propsKey] };
	});
}
