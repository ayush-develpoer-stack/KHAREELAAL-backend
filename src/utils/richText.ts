import { parseEmbedInput } from './embed';

/**
 * Article bodies are stored as ProseMirror/TipTap-compatible JSON.
 * Everything entering the database passes through `sanitizeDoc`, which rebuilds the
 * tree from an allow-list. Unknown nodes are dropped, unknown attributes are removed,
 * links are restricted to safe protocols and embeds are re-derived from their URLs.
 */
export interface RichNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: RichNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
}

export interface RichDoc {
  type: 'doc';
  content: RichNode[];
}

const ALLOWED_MARKS = new Set(['bold', 'italic', 'underline', 'strike', 'link', 'code']);
const MAX_DEPTH = 12;

export function emptyDoc(): RichDoc {
  return { type: 'doc', content: [{ type: 'paragraph' }] };
}

function str(v: unknown, max = 2000): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

export function sanitizeHref(href: unknown): string | null {
  const value = str(href, 2048).trim();
  if (!value) return null;
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  if (value.startsWith('#')) return value;
  try {
    const u = new URL(value);
    if (['http:', 'https:', 'mailto:', 'tel:'].includes(u.protocol)) return u.toString();
  } catch {
    /* fallthrough */
  }
  return null;
}

function sanitizeImageSrc(src: unknown): string | null {
  const value = str(src, 2048).trim();
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || (u.protocol === 'http:' && process.env.NODE_ENV !== 'production') ? u.toString() : null;
  } catch {
    return value.startsWith('/') && !value.startsWith('//') ? value : null;
  }
}

function sanitizeMarks(marks: unknown): RichNode['marks'] {
  if (!Array.isArray(marks)) return undefined;
  const out: NonNullable<RichNode['marks']> = [];
  for (const m of marks) {
    if (!m || typeof m !== 'object' || !ALLOWED_MARKS.has((m as any).type)) continue;
    if ((m as any).type === 'link') {
      const href = sanitizeHref((m as any).attrs?.href);
      if (!href) continue;
      const external = /^https?:/i.test(href);
      out.push({ type: 'link', attrs: { href, target: external ? '_blank' : null } });
    } else {
      out.push({ type: (m as any).type });
    }
  }
  return out.length ? out : undefined;
}

function sanitizeChildren(content: unknown, depth: number): RichNode[] {
  if (!Array.isArray(content) || depth > MAX_DEPTH) return [];
  const out: RichNode[] = [];
  for (const child of content) {
    const clean = sanitizeNode(child, depth + 1);
    if (clean) out.push(clean);
  }
  return out;
}

function sanitizeNode(node: unknown, depth: number): RichNode | null {
  if (!node || typeof node !== 'object') return null;
  const n = node as RichNode;
  switch (n.type) {
    case 'text': {
      const text = str(n.text, 20000);
      if (!text) return null;
      const marks = sanitizeMarks(n.marks);
      return marks ? { type: 'text', text, marks } : { type: 'text', text };
    }
    case 'hardBreak':
    case 'horizontalRule':
      return { type: n.type };
    case 'paragraph':
    case 'blockquote':
    case 'bulletList':
    case 'listItem': {
      const content = sanitizeChildren(n.content, depth);
      return content.length ? { type: n.type, content } : n.type === 'paragraph' ? { type: 'paragraph' } : null;
    }
    case 'orderedList': {
      const content = sanitizeChildren(n.content, depth);
      if (!content.length) return null;
      const start = Number(n.attrs?.start) || 1;
      return { type: 'orderedList', attrs: { start: Math.max(1, Math.min(9999, start)) }, content };
    }
    case 'heading': {
      const raw = Number(n.attrs?.level);
      const level = raw >= 2 && raw <= 4 ? raw : 2; // h1 is reserved for the article title
      const content = sanitizeChildren(n.content, depth);
      return content.length ? { type: 'heading', attrs: { level }, content } : null;
    }
    case 'image': {
      const src = sanitizeImageSrc(n.attrs?.src);
      if (!src) return null;
      return {
        type: 'image',
        attrs: {
          src,
          alt: str(n.attrs?.alt, 300),
          title: str(n.attrs?.title, 300) || null,
          caption: str(n.attrs?.caption, 500) || null,
          publicId: str(n.attrs?.publicId, 300) || null,
        },
      };
    }
    case 'embed': {
      const parsed = parseEmbedInput(str(n.attrs?.url, 4000));
      return parsed ? { type: 'embed', attrs: { ...parsed } } : null;
    }
    default:
      // Unknown container: keep its children if they are valid, otherwise drop it.
      if (Array.isArray(n.content)) {
        const content = sanitizeChildren(n.content, depth);
        if (content.length && content.every((c) => c.type === 'text' || c.type === 'hardBreak')) {
          return { type: 'paragraph', content };
        }
      }
      return null;
  }
}

export function sanitizeDoc(input: unknown): RichDoc {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return plainTextToDoc(value as string);
    }
  }
  if (!value || typeof value !== 'object' || (value as RichNode).type !== 'doc') return emptyDoc();
  const content = sanitizeChildren((value as RichNode).content, 0);
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
}

/** Flatten to plain text for search indexing, excerpts and reading time. */
export function docToPlainText(doc: RichDoc | RichNode | undefined | null): string {
  if (!doc) return '';
  const parts: string[] = [];
  const walk = (node: RichNode) => {
    if (node.type === 'text' && node.text) parts.push(node.text);
    else if (node.type === 'hardBreak') parts.push(' ');
    if (node.content) node.content.forEach(walk);
    if (['paragraph', 'heading', 'listItem', 'blockquote'].includes(node.type)) parts.push('\n');
  };
  walk(doc as RichNode);
  return parts.join('').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** Reading time in minutes, assuming ~200 Hindi words per minute. */
export function readingTimeMinutes(text: string): number {
  return Math.max(1, Math.round(countWords(text) / 200));
}

/** Inline **bold** and *italic* → text nodes with marks. Used for AI output. */
function inlineToNodes(text: string): RichNode[] {
  const nodes: RichNode[] = [];
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) nodes.push({ type: 'text', text: text.slice(last, m.index) });
    const token = m[0];
    if (token.startsWith('**')) nodes.push({ type: 'text', text: token.slice(2, -2), marks: [{ type: 'bold' }] });
    else nodes.push({ type: 'text', text: token.slice(1, -1), marks: [{ type: 'italic' }] });
    last = m.index + token.length;
  }
  if (last < text.length) nodes.push({ type: 'text', text: text.slice(last) });
  return nodes.filter((n) => n.text);
}

export interface SimpleBlock {
  type: 'heading' | 'paragraph' | 'list' | 'quote';
  text?: string;
  items?: string[];
}

export function blocksToDoc(blocks: SimpleBlock[]): RichDoc {
  const content: RichNode[] = [];
  for (const b of blocks) {
    if (b.type === 'heading' && b.text?.trim()) {
      content.push({ type: 'heading', attrs: { level: 2 }, content: inlineToNodes(b.text.replace(/^#+\s*/, '').trim()) });
    } else if (b.type === 'list' && b.items?.length) {
      content.push({
        type: 'bulletList',
        content: b.items.filter(Boolean).map((item) => ({ type: 'listItem', content: [{ type: 'paragraph', content: inlineToNodes(item) }] })),
      });
    } else if (b.type === 'quote' && b.text?.trim()) {
      content.push({ type: 'blockquote', content: [{ type: 'paragraph', content: inlineToNodes(b.text.trim()) }] });
    } else if (b.text?.trim()) {
      content.push({ type: 'paragraph', content: inlineToNodes(b.text.trim()) });
    }
  }
  return sanitizeDoc({ type: 'doc', content });
}

export function plainTextToDoc(text: string): RichDoc {
  const paragraphs = text
    .split(/\n{2,}|\r\n\r\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  return blocksToDoc(paragraphs.map((p) => (/^#{1,4}\s/.test(p) ? { type: 'heading', text: p } : { type: 'paragraph', text: p })));
}

/** Collect Cloudinary public IDs referenced inside a document (for media usage checks). */
export function collectImagePublicIds(doc: RichDoc | undefined | null): string[] {
  const ids: string[] = [];
  const walk = (node: RichNode) => {
    if (node.type === 'image' && typeof node.attrs?.publicId === 'string' && node.attrs.publicId) ids.push(node.attrs.publicId);
    node.content?.forEach(walk);
  };
  if (doc) walk(doc as unknown as RichNode);
  return ids;
}
