/**
 * Social media embeds are stored as { provider, url, embedId } — never as raw HTML.
 * Pasted embed codes are reduced to the canonical post URL, and the frontend renders
 * each provider with its official, sandboxed embed mechanism.
 */
export type EmbedProvider = 'youtube' | 'instagram' | 'twitter' | 'facebook';

export interface ParsedEmbed {
  provider: EmbedProvider;
  url: string;
  embedId: string;
}

const URL_IN_TEXT = /https?:\/\/[^\s"'<>]+/gi;

function tryParse(raw: string): ParsedEmbed | null {
  let u: URL;
  try {
    u = new URL(raw.replace(/&amp;/g, '&'));
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.replace(/^(www\.|m\.|mobile\.)/, '').toLowerCase();

  // YouTube
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1).split('/')[0];
    if (/^[\w-]{11}$/.test(id)) return { provider: 'youtube', embedId: id, url: `https://www.youtube.com/watch?v=${id}` };
  }
  if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'music.youtube.com') {
    let id = u.searchParams.get('v') || '';
    const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([\w-]{11})/);
    if (m) id = m[1];
    if (/^[\w-]{11}$/.test(id)) return { provider: 'youtube', embedId: id, url: `https://www.youtube.com/watch?v=${id}` };
  }

  // Instagram
  if (host === 'instagram.com') {
    const m = u.pathname.match(/^\/(?:[\w.]+\/)?(p|reel|reels|tv)\/([\w-]+)/);
    if (m) {
      const kind = m[1] === 'reels' ? 'reel' : m[1];
      return { provider: 'instagram', embedId: m[2], url: `https://www.instagram.com/${kind}/${m[2]}/` };
    }
  }

  // X / Twitter
  if (host === 'twitter.com' || host === 'x.com') {
    const m = u.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{5,25})/);
    if (m) return { provider: 'twitter', embedId: m[2], url: `https://twitter.com/${m[1]}/status/${m[2]}` };
  }

  // Facebook (posts, videos, reels, photos). Plugin iframes carry the real URL in ?href=
  if (host === 'facebook.com' || host === 'fb.watch') {
    if (u.pathname.startsWith('/plugins/')) {
      const href = u.searchParams.get('href');
      return href ? tryParse(href) : null;
    }
    if (host === 'fb.watch' || /\/(posts|videos|reel|watch|photo|permalink|story)/.test(u.pathname + u.search)) {
      const clean = `https://${host === 'fb.watch' ? 'fb.watch' : 'www.facebook.com'}${u.pathname}${
        u.pathname.startsWith('/watch') || u.pathname.includes('permalink') || u.pathname.startsWith('/photo') || u.pathname.startsWith('/story')
          ? u.search
          : ''
      }`;
      const id = (u.pathname.match(/(\d{6,})/) || [])[1] || u.searchParams.get('v') || u.searchParams.get('story_fbid') || u.pathname;
      return { provider: 'facebook', embedId: String(id).slice(0, 120), url: clean };
    }
  }
  return null;
}

/** Accepts either a URL or a pasted embed snippet (iframe/blockquote). */
export function parseEmbedInput(input: string): ParsedEmbed | null {
  const text = input.trim();
  if (!text) return null;
  const direct = tryParse(text);
  if (direct) return direct;
  const candidates = text.match(URL_IN_TEXT) || [];
  // Prefer explicit permalinks used by official embed codes.
  candidates.sort((a, b) => Number(/status|\/p\/|\/reel|watch|embed|posts|videos/.test(b)) - Number(/status|\/p\/|\/reel|watch|embed|posts|videos/.test(a)));
  for (const c of candidates) {
    const parsed = tryParse(c);
    if (parsed) return parsed;
  }
  return null;
}
