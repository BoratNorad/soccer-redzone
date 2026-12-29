// "Watch on <service>" for one match. Opens the official page in the shared player window.
import { MouseEvent, useState } from 'react';
import { WhipMatch, watchFor, watchLabel, watchTitle } from '../../../shared/watch';
import { saveCustomLink, useWhip, whip } from '../lib/player';
import '../whip.css';

/**
 * Put it NEXT TO a card's <Link>, not inside it. `edit` adds "Use my own link" (for the gamecast).
 */
export function WatchButton({ m, edit = false }: { m: WhipMatch; edit?: boolean }) {
  const { settings, whip: s, phone, message } = useWhip();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [bad, setBad] = useState(false);
  const [asked, setAsked] = useState(false);

  const link = watchFor(m, settings);
  const custom = settings.custom[m.id];
  if (m.state === 'post' || (!link && !edit && !m.broadcasts?.length)) return null;

  const onScreen = s.on && s.pick?.matchId === m.id;
  const cls = `watch-btn ${link?.confidence ?? ''} ${onScreen ? 'on' : ''}`;
  const click = (e: MouseEvent) => {
    e.stopPropagation();
    if (!link) return;
    if (!phone || s.on) {
      e.preventDefault();
      whip().watch(m, link);
      setAsked(true);
    }
  };
  const save = () => {
    const ok = saveCustomLink(m.id, draft);
    setBad(!ok);
    if (ok) setEditing(false);
  };

  return (
    <div className="watch">
      {!link ? (
        <span className="watch-none">{m.broadcasts?.length ? `On ${m.broadcasts.join(', ')} (no link for this channel)` : 'No US channel listed'}</span>
      ) : (
        <a className={cls} href={link.url} target="_blank" rel="noopener" role={phone ? undefined : 'button'} title={watchTitle(link)} onClick={click}>
          <span aria-hidden>▶</span> {onScreen ? `On screen: ${link.name}` : watchLabel(link)}
        </a>
      )}
      {link && !link.owned && <span className="watch-none">not in your services</span>}
      {asked && !s.on && message && <span className="watch-warn" role="alert">{message}</span>}
      {edit && !editing && (
        <button type="button" className="watch-edit" onClick={() => { setDraft(custom ?? ''); setBad(false); setEditing(true); }}>
          {custom ? 'Change my link' : 'Use my own link'}
        </button>
      )}
      {edit && editing && (
        <form className="watch-form" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="https://…" aria-label="Your link for this match" autoFocus />
          <button type="submit" className="whip-btn">Save</button>
          <button type="button" className="whip-btn" onClick={() => setEditing(false)}>Cancel</button>
          <span className={bad ? 'watch-warn' : 'watch-none'} role={bad ? 'alert' : undefined}>
            {bad ? 'Enter a full http or https address.' : 'Saved in this browser only. Leave it empty to remove it.'}
          </span>
        </form>
      )}
    </div>
  );
}
