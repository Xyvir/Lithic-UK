// A tiny read-only XML DOM for the Node reader tests. The plugin's browser readers use
// DOMParser, which Node 24 does not provide; this implements only the handful of members those
// readers call, so the real drop handler, DOCX reader and EPUB reader can run against real files.

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1].toLowerCase() === 'x'
        ? parseInt(entity.slice(2), 16)
        : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    const named = NAMED_ENTITIES[entity.toLowerCase()];
    return named === undefined ? match : named;
  });
}

function parseAttributes(source) {
  const attributes = Object.create(null);
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match;
  while ((match = pattern.exec(source))) {
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    attributes[match[1]] = decodeEntities(value);
  }
  return attributes;
}

function tagEnd(text, start) {
  let quote = '';
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return text.length - 1;
}

class DomNode {
  constructor(nodeType, parent) {
    this.nodeType = nodeType;
    this.parentNode = parent || null;
    this.ownerDocument = null;
  }
  get nextSibling() {
    const siblings = this.parentNode?.childNodes;
    if (!siblings) return null;
    const index = siblings.indexOf(this);
    return index >= 0 ? siblings[index + 1] ?? null : null;
  }
  get firstChild() {
    return this.childNodes?.[0] ?? null;
  }
  get firstElementChild() {
    return this.childNodes?.find((node) => node.nodeType === 1) ?? null;
  }
  get nextElementSibling() {
    let node = this.nextSibling;
    while (node && node.nodeType !== 1) node = node.nextSibling;
    return node;
  }
}

class DomText extends DomNode {
  constructor(value, parent) {
    super(3, parent);
    this.nodeValue = value;
  }
  get textContent() {
    return this.nodeValue;
  }
}

class DomElement extends DomNode {
  constructor(tagName, attributes, parent, document) {
    super(1, parent);
    this.tagName = tagName;
    this.nodeName = tagName;
    this.localName = tagName.includes(':') ? tagName.slice(tagName.indexOf(':') + 1) : tagName;
    this._attributes = attributes;
    this.childNodes = [];
    this.ownerDocument = document;
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this._attributes, name) ? this._attributes[name] : null;
  }
  get textContent() {
    return this.childNodes.map((node) => node.textContent || '').join('');
  }
  append(node) {
    this.childNodes.push(node);
    node.parentNode = this;
  }
  getElementsByTagName(name) {
    const found = [];
    const visit = (element) => {
      for (const child of element.childNodes) {
        if (child.nodeType !== 1) continue;
        if (name === '*' || child.tagName === name || child.localName === name) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelectorAll(selector) {
    const names = new Set(selector.split(',').map((part) => part.trim().toLowerCase()));
    const found = [];
    const visit = (element) => {
      for (const child of element.childNodes) {
        if (child.nodeType !== 1) continue;
        if (names.has(child.tagName.toLowerCase()) || names.has(child.localName.toLowerCase())) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
}

class DomDocument extends DomNode {
  constructor() {
    super(9, null);
    this.ownerDocument = this;
    this.childNodes = [];
    this.documentElement = null;
  }
  append(node) {
    this.childNodes.push(node);
    node.parentNode = this;
    if (node.nodeType === 1 && !this.documentElement) this.documentElement = node;
  }
  getElementsByTagName(name) {
    if (!this.documentElement) return [];
    if (name === '*') {
      const found = [this.documentElement];
      found.push(...this.documentElement.getElementsByTagName('*'));
      return found;
    }
    const found = [];
    if (this.documentElement.tagName === name || this.documentElement.localName === name) {
      found.push(this.documentElement);
    }
    found.push(...this.documentElement.getElementsByTagName(name));
    return found;
  }
  querySelectorAll(selector) {
    return this.documentElement ? this.documentElement.querySelectorAll(selector) : [];
  }
  get body() {
    const bodies = this.getElementsByTagName('body');
    return bodies[0] || null;
  }
}

export class MiniDOMParser {
  parseFromString(text, type = 'application/xml') {
    const html = type === 'text/html';
    const document = new DomDocument();
    const stack = [document];
    const addText = (raw) => {
      if (!raw) return;
      const value = decodeEntities(raw);
      if (value) stack[stack.length - 1].append(new DomText(value));
    };
    let cursor = 0;
    while (cursor < text.length) {
      const open = text.indexOf('<', cursor);
      if (open < 0) {
        addText(text.slice(cursor));
        break;
      }
      addText(text.slice(cursor, open));
      if (text.startsWith('<!--', open)) {
        const end = text.indexOf('-->', open + 4);
        cursor = end < 0 ? text.length : end + 3;
        continue;
      }
      if (text.startsWith('<![CDATA[', open)) {
        const end = text.indexOf(']]>', open + 9);
        const raw = text.slice(open + 9, end < 0 ? text.length : end);
        if (raw) stack[stack.length - 1].append(new DomText(raw));
        cursor = end < 0 ? text.length : end + 3;
        continue;
      }
      if (text[open + 1] === '!' || text[open + 1] === '?') {
        const end = tagEnd(text, open + 1);
        cursor = end + 1;
        continue;
      }
      const end = tagEnd(text, open + 1);
      const raw = text.slice(open + 1, end);
      if (raw.startsWith('/')) {
        const name = raw.slice(1).trim();
        while (stack.length > 1) {
          const node = stack.pop();
          if (node.tagName === name || node.localName === name) break;
        }
      } else {
        const selfClosing = /\/\s*$/.test(raw);
        const body = selfClosing ? raw.replace(/\/\s*$/, '') : raw;
        const space = body.search(/\s/);
        const rawName = space < 0 ? body : body.slice(0, space);
        const tagName = html ? rawName.toLowerCase() : rawName;
        const attributes = parseAttributes(space < 0 ? '' : body.slice(space + 1));
        const element = new DomElement(tagName, attributes, stack[stack.length - 1], document);
        stack[stack.length - 1].append(element);
        if (!selfClosing) stack.push(element);
      }
      cursor = end + 1;
    }
    return document;
  }
}
