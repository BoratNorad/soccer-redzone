import { useEffect, useMemo, useRef } from 'react';
import { toEmbed } from '../../../shared/embed';

interface Props {
  url: string;
  muted: boolean;
  title: string;
}

/**
 * Generic stream player: YouTube and Twitch URLs become proper embeds, anything else
 * is loaded as a raw iframe. YouTube mute/unmute goes through the IFrame API (no reload);
 * other players reload with the new mute parameter.
 */
export function StreamEmbed({ url, muted, title }: Props) {
  const ref = useRef<HTMLIFrameElement>(null);
  const host = window.location.hostname;
  const base = useMemo(() => toEmbed(url, { parentHost: host, muted: true }), [url, host]);
  const isYT = base?.kind === 'youtube';
  // YouTube: always load muted (autoplay policy), then unmute via postMessage.
  const embed = useMemo(() => (isYT ? base : toEmbed(url, { parentHost: host, muted })), [isYT, base, url, host, muted]);

  useEffect(() => {
    if (!isYT || !ref.current) return;
    const send = () =>
      ref.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: muted ? 'mute' : 'unMute', args: [] }), '*');
    send();
    const t1 = setTimeout(send, 1200); // again once the player has initialised
    const t2 = setTimeout(send, 3500);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [isYT, muted, embed?.src]);

  if (!embed) return <div className="player-empty">Invalid stream URL</div>;
  return (
    <iframe
      ref={ref}
      key={embed.src}
      src={embed.src}
      title={title}
      allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
      allowFullScreen
      referrerPolicy="strict-origin-when-cross-origin"
    />
  );
}
