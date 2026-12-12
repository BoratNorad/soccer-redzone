// Turns a user-supplied stream URL into an embeddable iframe URL.

export type EmbedKind = 'youtube' | 'twitch' | 'iframe';

export interface EmbedInfo {
  kind: EmbedKind;
  src: string;
}

export interface EmbedOptions {
  parentHost: string; // required by Twitch (the page's hostname)
  muted: boolean;
  autoplay?: boolean;
}

const YT_ID = /^[A-Za-z0-9_-]{11}$/;

export function youTubeEmbed(u: URL, opts: EmbedOptions): string | null {
  const host = u.hostname.replace(/^www\.|^m\./, '');
  let id: string | null = null;
  let channel: string | null = null;
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'music.youtube.com') {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch') id = u.searchParams.get('v');
    else if (['embed', 'live', 'shorts', 'v'].includes(parts[0]) && parts[1]) {
      if (parts[0] === 'embed' && parts[1] === 'live_stream') channel = u.searchParams.get('channel');
      else id = parts[1];
    } else if (parts[0] === 'channel' && parts[1] && parts[2] === 'live') channel = parts[1];
  } else return null;

  const params = new URLSearchParams({
    autoplay: opts.autoplay === false ? '0' : '1',
    mute: opts.muted ? '1' : '0',
    playsinline: '1',
    enablejsapi: '1',
    rel: '0',
  });
  if (channel) {
    params.set('channel', channel);
    return `https://www.youtube.com/embed/live_stream?${params}`;
  }
  if (id && YT_ID.test(id)) return `https://www.youtube.com/embed/${id}?${params}`;
  return null;
}

export function twitchEmbed(u: URL, opts: EmbedOptions): string | null {
  const host = u.hostname.replace(/^www\.|^m\./, '');
  const params = new URLSearchParams({
    parent: opts.parentHost,
    autoplay: opts.autoplay === false ? 'false' : 'true',
    muted: opts.muted ? 'true' : 'false',
  });
  if (host === 'player.twitch.tv') {
    const channel = u.searchParams.get('channel');
    const video = u.searchParams.get('video');
    if (channel) params.set('channel', channel);
    else if (video) params.set('video', video);
    else return null;
    return `https://player.twitch.tv/?${params}`;
  }
  if (host !== 'twitch.tv') return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (!parts.length) return null;
  if (parts[0] === 'videos' && parts[1]) params.set('video', parts[1].replace(/^v/, ''));
  else params.set('channel', parts[0].toLowerCase());
  return `https://player.twitch.tv/?${params}`;
}

export function toEmbed(raw: string, opts: EmbedOptions): EmbedInfo | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const yt = youTubeEmbed(u, opts);
  if (yt) return { kind: 'youtube', src: yt };
  const tw = twitchEmbed(u, opts);
  if (tw) return { kind: 'twitch', src: tw };
  return { kind: 'iframe', src: u.toString() };
}

export function isValidStreamUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}
